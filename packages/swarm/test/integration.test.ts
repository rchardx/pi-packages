import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { isRecord, SUBAGENTS_CHILD_ENV, SWARM_WORKER_ENV } from "../src/protocol.ts";

const swarmPkgPath = fileURLToPath(new URL("../", import.meta.url));
const subagentsPkgPath = fileURLToPath(new URL("../../subagents/", import.meta.url));

const prevWorkerEnv = process.env[SWARM_WORKER_ENV];
const prevChildEnv = process.env[SUBAGENTS_CHILD_ENV];
before(() => {
  delete process.env[SWARM_WORKER_ENV];
  delete process.env[SUBAGENTS_CHILD_ENV];
});
after(() => {
  if (prevWorkerEnv === undefined) delete process.env[SWARM_WORKER_ENV];
  else process.env[SWARM_WORKER_ENV] = prevWorkerEnv;
  if (prevChildEnv === undefined) delete process.env[SUBAGENTS_CHILD_ENV];
  else process.env[SUBAGENTS_CHILD_ENV] = prevChildEnv;
});

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 20_000,
  stepMs = 25,
  debug?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  const extra = debug ? `\nDebug: ${debug()}` : "";
  throw new Error(`Condition did not become true within ${timeoutMs}ms.${extra}`);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (isRecord(error) && error.code === "ESRCH") return false;
    return true;
  }
}

function flattenMessages(messages: readonly Record<string, unknown>[]): string {
  return messages
    .map((m) => {
      const content = m.content;
      if (typeof content === "string") return content;
      if (Array.isArray(content)) {
        return content
          .map((part) =>
            isRecord(part) && typeof part.text === "string" ? part.text : JSON.stringify(part),
          )
          .join("\n");
      }
      return JSON.stringify(m);
    })
    .join("\n");
}

function extractDeclaredTools(raw: Record<string, unknown>): string[] {
  if (!Array.isArray(raw.tools)) return [];
  return raw.tools
    .flatMap((tool: unknown) =>
      isRecord(tool) && isRecord(tool.function) && typeof tool.function.name === "string"
        ? [tool.function.name]
        : [],
    )
    .sort();
}

function sseToolCalls(
  calls: readonly { id: string; name: string; args: Record<string, unknown> }[],
): string {
  const chunk = {
    id: "mock",
    object: "chat.completion.chunk",
    created: 1,
    model: "test-model",
    choices: [
      {
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: calls.map((call, index) => ({
            index,
            id: call.id,
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.args) },
          })),
        },
        finish_reason: null,
      },
    ],
  };
  const end = {
    ...chunk,
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
  };
  return `data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`;
}

function sseToolCall(id: string, name: string, args: Record<string, unknown>): string {
  return sseToolCalls([{ id, name, args }]);
}

function sseText(content: string): string {
  const chunk = {
    id: "mock",
    object: "chat.completion.chunk",
    created: 1,
    model: "test-model",
    choices: [
      {
        index: 0,
        delta: { role: "assistant", content },
        finish_reason: null,
      },
    ],
  };
  const end = {
    ...chunk,
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
  };
  return `data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`;
}

async function setupMockServer(
  t: TestContext,
  handler: (
    messages: Record<string, unknown>[],
    raw: Record<string, unknown>,
  ) => string | Promise<string>,
) {
  const dir = await mkdtemp(join(tmpdir(), "pi-swarm-int-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.PI_OFFLINE = "1";
  t.after(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = prevOffline;
  });

  const requests: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const parsed: unknown = JSON.parse(body);
    assert.ok(isRecord(parsed));
    requests.push(parsed);
    const messages = Array.isArray(parsed.messages) ? parsed.messages.filter(isRecord) : [];
    const payload = await handler(messages, parsed);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(payload);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  );
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  await writeFile(
    join(dir, "models.json"),
    JSON.stringify({
      providers: {
        mock: {
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          api: "openai-completions",
          apiKey: "test-only",
          models: [
            {
              id: "test-model",
              name: "Test",
              reasoning: false,
              input: ["text"],
              contextWindow: 32000,
              maxTokens: 1000,
              cost: { input: 1000, output: 2000, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        },
      },
    }),
  );

  return { dir, requests };
}

async function createHostSession(
  t: TestContext,
  dir: string,
  extensions: string[],
  mode: "rpc" | "print" = "rpc",
) {
  const settingsManager = SettingsManager.inMemory();
  const loader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalExtensionPaths: extensions,
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);

  const runtime = await ModelRuntime.create({
    authPath: join(dir, "auth.json"),
    modelsPath: join(dir, "models.json"),
    refreshOnCreate: false,
  });
  const model = runtime.getModel("mock", "test-model");
  assert.ok(model);

  const { session } = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    modelRuntime: runtime,
    model,
    resourceLoader: loader,
    settingsManager,
    sessionManager: SessionManager.inMemory(dir),
  });
  t.after(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    await session.abort();
    session.dispose();
  });

  const statuses = new Map<string, string>();
  const notices: string[] = [];
  await session.bindExtensions({
    mode,
    uiContext: {
      ...session.extensionRunner.createContext().ui,
      notify: (msg) => {
        notices.push(msg);
      },
      setStatus: (key, text) => {
        if (text === undefined) statuses.delete(key);
        else statuses.set(key, text);
      },
    },
  });

  return { session, statuses, notices };
}

test("end-to-end board swarm: workers collaborate via @mention on shared board, reuse waiting sessions, honor role tools, and record swarm usage", async (t: TestContext) => {
  let parserToolsOnFirstTurn: string[] | undefined;
  let coordinatorToolsWhenSwarmActive: string[] | undefined;
  let parserSecondCycleMessages: Record<string, unknown>[] | undefined;

  const { dir } = await setupMockServer(t, (messages, raw) => {
    const text = flattenMessages(messages);
    const toolResults = messages.filter((m) => m.role === "tool");

    // Coordinator turns (sees <swarm_roster>)
    if (text.includes("<swarm_roster>")) {
      coordinatorToolsWhenSwarmActive ??= extractDeclaredTools(raw);

      // Follow-up user prompt: kill validator and wake waiting "parser" in its existing session!
      if (text.includes("Ask parser to confirm negative offset clamping")) {
        if (!text.includes("Killed worker: @validator")) {
          return sseToolCall("coord-kill-val", "swarm", {
            action: "kill",
            name: "validator",
          });
        }
        const hasPostedFollowup = messages.some(
          (m) => m.role === "tool" && flattenMessages([m]).includes("Posted #"),
        );
        if (!hasPostedFollowup) {
          return sseToolCall("coord-post-1", "swarm", {
            action: "post",
            to: ["@parser"],
            message: "Confirm whether negative offsets clamp to 0.",
          });
        }
        return sseText("Posted follow-up to @parser.");
      }

      // First turn after /swarm: verify read-only orientation is allowed, then spawn parser (role: explorer) + validator!
      if (!text.includes("SCOPE_NOTE_OK")) {
        return sseToolCall("coord-read-1", "read", { path: "scope.txt" });
      }
      if (!text.includes('Started worker "@parser"')) {
        return sseToolCalls([
          {
            id: "coord-add-parser",
            name: "swarm",
            args: {
              action: "add",
              name: "parser",
              role: "explorer",
              brief: "WORKER_PARSER: inspect Span contract and hand off to @validator.",
            },
          },
          {
            id: "coord-add-validator",
            name: "swarm",
            args: {
              action: "add",
              name: "validator",
              brief: "WORKER_VALIDATOR: wait for @parser handoff and verify.",
            },
          },
        ]);
      }
      if (text.includes("Clamped negative offsets using prior Span context")) {
        return sseText("All follow-up checks complete.");
      }
      if (text.includes("Validator aligned with Span")) {
        return sseText("Initial swarm collaboration succeeded.");
      }
      return sseText("Spawned parser and validator.");
    }

    // Worker: parser (configured with read-only explorer role + swarm_post!)
    if (text.includes('You are swarm worker "@parser"')) {
      parserToolsOnFirstTurn ??= extractDeclaredTools(raw);
      if (text.includes("Confirm whether negative offsets clamp to 0.")) {
        if (!text.includes("CLAMP_POST_ACK:")) {
          return sseToolCall("p-post-2", "swarm_post", {
            to: ["coordinator"],
            message: "CLAMP_POST_ACK: Clamped negative offsets using prior Span context.",
          });
        }
        parserSecondCycleMessages = messages;
        return sseText("Done.");
      }
      if (toolResults.length === 0) {
        // First try a typo to verify live roster error feedback works end-to-end!
        return sseToolCall("p-bad-post", "swarm_post", {
          to: ["validatr"],
          message: "Span is `{ start, end }`.",
        });
      }
      if (toolResults.length === 1) {
        return sseToolCall("p-good-post", "swarm_post", {
          to: ["@validator"],
          message: "HANDOFF_SPAN_READY: Span is `{ start, end }` in `@rchardx/pi-swarm`.",
        });
      }
      return sseText("Handed off to validator.");
    }

    // Worker: validator
    if (text.includes('You are swarm worker "@validator"')) {
      if (text.includes("HANDOFF_SPAN_READY")) {
        if (!text.includes("VALIDATOR_ALIGNED_ACK:")) {
          return sseToolCall("v-post-done", "swarm_post", {
            to: ["@coordinator"],
            message: "VALIDATOR_ALIGNED_ACK: Validator aligned with Span `{ start, end }`.",
          });
        }
        return sseText("Completed.");
      }
      if (toolResults.length === 0) {
        return sseToolCall("v-post-ready", "swarm_post", {
          to: ["parser"],
          message: "Validator ready for Span contract.",
        });
      }
      return sseText("Waiting for parser.");
    }

    return sseText("ok");
  });

  await writeFile(join(dir, "scope.txt"), "SCOPE_NOTE_OK\n");
  await writeFile(
    join(dir, "subagents.json"),
    JSON.stringify({
      roles: {
        explorer: {
          description: "Read-only codebase explorer",
          tools: ["read"],
        },
      },
    }),
  );

  const { session, statuses, notices } = await createHostSession(
    t,
    dir,
    [subagentsPkgPath, swarmPkgPath],
    "rpc",
  );

  // Before /swarm, swarm is inactive and subagent tools remain active.
  assert.ok(!session.getActiveToolNames().includes("swarm"));
  assert.ok(session.getActiveToolNames().includes("subagent"));

  // Invoke /swarm <prompt> via session.prompt
  await session.prompt("/swarm Coordinate parser and validator");

  await waitFor(
    () =>
      JSON.stringify(session.sessionManager.getEntries()).includes(
        "Validator aligned with Span `{ start, end }`.",
      ) && !session.isStreaming,
    25_000,
    25,
    () => JSON.stringify(session.sessionManager.getEntries()).slice(-1500),
  );

  // Verify prepareLoadout hid raw subagent* tools while swarm was active!
  assert.ok(coordinatorToolsWhenSwarmActive?.includes("swarm"));
  assert.ok(!coordinatorToolsWhenSwarmActive?.includes("subagent"));
  assert.ok(!coordinatorToolsWhenSwarmActive?.includes("subagent_send"));

  // Verify explorer role restricted parser's tools to ["read", "swarm_post"] (no bash/edit/write/swarm/subagent_wait)!
  assert.deepEqual(parserToolsOnFirstTurn, ["read", "swarm_post"]);

  // Both workers should now be sleeping in waiting, and subagents' own status bar remains clean!
  await waitFor(() => statuses.get("swarm") === "swarm: 2 waiting");
  assert.equal(statuses.get("subagents"), undefined);

  // Bare /swarm command outputs read-only status + recent board posts without starting a turn.
  await session.prompt("/swarm");
  assert.ok(notices.some((note) => note.includes("parser [waiting, role: explorer]")));
  assert.ok(notices.some((note) => note.includes("HANDOFF_SPAN_READY")));

  // Follow-up normal user prompt kills validator and reuses parser's warm waiting session!
  await session.prompt("Ask parser to confirm negative offset clamping");
  await waitFor(
    () =>
      JSON.stringify(session.sessionManager.getEntries()).includes(
        "Clamped negative offsets using prior Span context.",
      ) && !session.isStreaming,
    20_000,
  );

  assert.ok(parserSecondCycleMessages);
  const systemMessageText = flattenMessages(
    parserSecondCycleMessages.filter((m) => m.role === "system"),
  );
  assert.doesNotMatch(systemMessageText, /@validator/u);
  const parserHistory = flattenMessages(parserSecondCycleMessages);
  assert.match(parserHistory, /Unknown or inactive target "validatr"/u);
  assert.match(parserHistory, /HANDOFF_SPAN_READY/u);
  assert.match(parserHistory, /Confirm whether negative offsets clamp to 0/u);
  // Cycle 1 swarm_post listed @validator as active; Cycle 2 swarm_post (after validator was killed) lists only @coordinator!
  assert.match(
    parserHistory,
    /Posted #[0-9]+ to @validator\. Active targets: @coordinator, @validator \(or "all"\)\./u,
  );
  assert.match(
    parserHistory,
    /Posted #[0-9]+ to @coordinator\. Active targets: @coordinator \(or "all"\)\./u,
  );

  // Verify swarm usage entries were recorded on coordinator session via pi.appendUsage({ kind: "swarm" })!
  const usageEntries = session.sessionManager
    .getEntries()
    .filter((entry) => entry.type === "usage");
  assert.ok(usageEntries.length >= 4);
  assert.ok(usageEntries.every((entry) => entry.kind === "swarm"));
  assert.ok(usageEntries.some((entry) => entry.note === "parser (explorer)"));
  assert.ok(usageEntries.some((entry) => entry.note === "validator"));

  const stats = session.getSessionStats();
  assert.ok(stats.tokens.total > stats.assistantMessages * 18);
  assert.ok(stats.cost > 0);
});

test("kill terminates worker process tree; missing subagents, print mode, and ordinary subagent child fail/hide cleanly", async (t: TestContext) => {
  const { dir } = await setupMockServer(t, (messages) => {
    const text = flattenMessages(messages);
    if (text.includes("HOLD_SLEEP_CHILD")) {
      return sseToolCall("hold-bash", "bash", {
        command: "echo $$ > child.pid.tmp && mv child.pid.tmp child.pid && sleep 60",
      });
    }
    return sseText("unused");
  });

  // 1. Missing @rchardx/pi-subagents reports a clear dependency error.
  const solo = await createHostSession(t, dir, [swarmPkgPath], "rpc");
  solo.session.setActiveToolsByName([...solo.session.getActiveToolNames(), "swarm"]);
  const soloSwarm = solo.session.agent.state.tools.find((tool) => tool.name === "swarm");
  assert.ok(soloSwarm);
  await assert.rejects(
    soloSwarm.execute("no-sub", { action: "add", name: "w1", brief: "test" }),
    /requires @rchardx\/pi-subagents/u,
  );

  // 2. Print mode hides swarm and rejects direct execution.
  const printHost = await createHostSession(t, dir, [subagentsPkgPath, swarmPkgPath], "print");
  assert.ok(!printHost.session.getActiveToolNames().includes("swarm"));
  printHost.session.setActiveToolsByName([...printHost.session.getActiveToolNames(), "swarm"]);
  const printSwarm = printHost.session.agent.state.tools.find((tool) => tool.name === "swarm");
  assert.ok(printSwarm);
  await assert.rejects(
    printSwarm.execute("print-call", { action: "status" }),
    /Swarm workers require tui or rpc mode/u,
  );

  // 3. Ordinary subagent child (PI_SUBAGENTS_CHILD=1 without PI_SWARM_WORKER=1) registers zero swarm tools.
  process.env[SUBAGENTS_CHILD_ENV] = "1";
  try {
    const childLoader = new DefaultResourceLoader({
      cwd: dir,
      agentDir: dir,
      settingsManager: SettingsManager.inMemory(),
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: [swarmPkgPath],
    });
    await childLoader.reload();
    const runtime = await ModelRuntime.create({
      authPath: join(dir, "auth.json"),
      modelsPath: join(dir, "models.json"),
      refreshOnCreate: false,
    });
    const childSession = await createAgentSession({
      cwd: dir,
      agentDir: dir,
      modelRuntime: runtime,
      resourceLoader: childLoader,
      settingsManager: SettingsManager.inMemory(),
      sessionManager: SessionManager.inMemory(dir),
    });
    try {
      const names = childSession.session.getAllTools().map((tool) => tool.name);
      assert.ok(!names.includes("swarm"));
      assert.ok(!names.includes("swarm_post"));
    } finally {
      childSession.session.dispose();
    }
  } finally {
    delete process.env[SUBAGENTS_CHILD_ENV];
  }

  // 4. Killing a worker reaps its spawned shell process group and clears status.
  const rpcHost = await createHostSession(t, dir, [subagentsPkgPath, swarmPkgPath], "rpc");
  rpcHost.session.setActiveToolsByName([...rpcHost.session.getActiveToolNames(), "swarm"]);
  const swarmTool = rpcHost.session.agent.state.tools.find((tool) => tool.name === "swarm");
  assert.ok(swarmTool);

  // Cross-action parameter mixups fail fast with pinpoint guidance before spawning anything.
  await assert.rejects(
    swarmTool.execute("mix-add-msg", { action: "add", name: "w1", message: "wrong field" }),
    /pass 'brief' instead of 'message'/u,
  );
  await assert.rejects(
    swarmTool.execute("mix-add-to", { action: "add", name: "w1", to: ["w2"], brief: "x" }),
    /Parameter 'to' is not used with action 'add'/u,
  );
  await assert.rejects(
    swarmTool.execute("mix-post-name", { action: "post", name: "@Sleeper", message: "hi" }),
    /pass to: \["sleeper"\] instead of 'name'/u,
  );
  await assert.rejects(
    swarmTool.execute("mix-post-brief", { action: "post", to: ["sleeper"], brief: "hi" }),
    /pass 'message' instead of 'brief'/u,
  );
  await assert.rejects(
    swarmTool.execute("mix-kill-to", { action: "kill", to: ["@Sleeper"] }),
    /pass name: "sleeper" instead of 'to'/u,
  );

  await swarmTool.execute("add-sleeper", {
    action: "add",
    name: "sleeper",
    brief: "HOLD_SLEEP_CHILD",
  });
  const pidFile = join(dir, "child.pid");
  await waitFor(() => fileExists(pidFile));
  const pid = Number.parseInt((await readFile(pidFile, "utf8")).trim(), 10);
  assert.ok(Number.isInteger(pid) && pid > 0);
  assert.equal(isPidAlive(pid), true);

  await swarmTool.execute("kill-all", { action: "kill", name: "all" });
  await waitFor(() => !isPidAlive(pid), 10_000);
  assert.equal(rpcHost.statuses.get("swarm"), undefined);

  // 5. Explicit tool deactivation keeps swarm inactive on subsequent turns (does not self-reenable).
  let toolsAfterDeactivation: string[] | undefined;
  const { dir: dir2 } = await setupMockServer(t, (_msgs, raw) => {
    toolsAfterDeactivation = extractDeclaredTools(raw);
    return sseText("ok");
  });
  await writeFile(join(dir2, "subagents.json"), JSON.stringify({ maxConcurrent: 1 }));
  const host2 = await createHostSession(t, dir2, [subagentsPkgPath, swarmPkgPath], "rpc");
  const waitSettled = () =>
    new Promise<void>((resolve) => {
      const unsub = host2.session.subscribe((ev) => {
        if (ev.type === "agent_settled") {
          unsub();
          resolve();
        }
      });
    });
  const settled1 = waitSettled();
  await host2.session.prompt("/swarm quick check");
  await settled1;
  assert.ok(host2.session.getActiveToolNames().includes("swarm"));

  host2.session.setActiveToolsByName(["read", "subagent"]);
  toolsAfterDeactivation = undefined;
  const settled2 = waitSettled();
  await host2.session.prompt("Normal non-swarm turn");
  await settled2;
  assert.deepEqual(toolsAfterDeactivation, ["read", "subagent"]);

  // 6. subagents.json maxConcurrent: 1 is enforced across managed swarm workers and cancellation during config read starts no child.
  host2.session.setActiveToolsByName(["read", "swarm"]);
  const swarm2 = host2.session.agent.state.tools.find((tool) => tool.name === "swarm");
  assert.ok(swarm2);

  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    swarm2.execute(
      "aborted-add",
      { action: "add", name: "aborted", brief: "x" },
      preAborted.signal,
    ),
    /abort|cancel/iu,
  );

  await swarm2.execute("slot-1", { action: "add", name: "first", brief: "occupy single slot" });
  await assert.rejects(
    swarm2.execute("slot-2", { action: "add", name: "second", brief: "exceed maxConcurrent 1" }),
    /At most 1 child agents may run in this session/u,
  );
  await swarm2.execute("cleanup-1", { action: "kill", name: "all" });
});
