import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type AgentSession,
  type AgentSessionRuntime,
  type AgentToolResult,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  createCodemodeExtension,
  type ExtensionContext,
  type ExtensionFactory,
  type ExtensionUIContext,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { CHILD_ENV, record } from "@rchardx/pi-subagents/protocol";
import { SWARM_WORKER_ENV } from "../src/protocol.ts";

const swarmPkgPath = fileURLToPath(new URL("../", import.meta.url));
const subagentsPkgPath = fileURLToPath(new URL("./", import.meta.resolve("@rchardx/pi-subagents")));

function withEnv(t: TestContext, entries: Readonly<Record<string, string | undefined>>): void {
  const previous = new Map<string, string | undefined>(
    Object.keys(entries).map((key) => [key, process.env[key]]),
  );
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function createTestUIContext(options: {
  onNotify?: (message: string) => void;
  onStatus?: (key: string, text: string | undefined) => void;
}): ExtensionUIContext {
  return {
    select: async () => undefined,
    confirm: async () => false,
    input: async () => undefined,
    notify: (message) => options.onNotify?.(message),
    onTerminalInput: () => () => {},
    setStatus: (key, text) => options.onStatus?.(key, text),
    setWorkingMessage() {},
    setWorkingVisible() {},
    setWorkingIndicator() {},
    setHiddenThinkingLabel() {},
    setWidget() {},
    setFooter() {},
    setHeader() {},
    setTitle() {},
    custom: async () => undefined as never,
    pasteToEditor() {},
    setEditorText() {},
    getEditorText: () => "",
    editor: async () => undefined,
    addAutocompleteProvider() {},
    setEditorComponent() {},
    getEditorComponent: () => undefined,
    theme: {
      fg: (_c: string, text: string) => text,
      bg: (_c: string, text: string) => text,
      bold: (text: string) => text,
    } as unknown as Theme,
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "UI not available" }),
    getToolsExpanded: () => false,
    setToolsExpanded() {},
  };
}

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
  throw new Error(
    `Condition did not become true within ${timeoutMs}ms.${debug ? `\nDebug: ${debug()}` : ""}`,
  );
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(record(error) && error.code === "ESRCH");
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
            record(part) && typeof part.text === "string" ? part.text : JSON.stringify(part),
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
      record(tool) && record(tool.function) && typeof tool.function.name === "string"
        ? [tool.function.name]
        : [],
    )
    .sort();
}

function resultText(result: AgentToolResult<unknown> | undefined): string {
  return (result?.content ?? [])
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n");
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
    choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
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
  withEnv(t, {
    [SWARM_WORKER_ENV]: undefined,
    [CHILD_ENV]: undefined,
    PI_CODING_AGENT_DIR: dir,
    PI_OFFLINE: "1",
  });

  const pendingToolCalls = new Map<string, { name: string; args: Record<string, unknown> }>();
  let callSeq = 0;

  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const parsed: unknown = JSON.parse(body);
    assert.ok(record(parsed));
    const messages = Array.isArray(parsed.messages) ? parsed.messages.filter(record) : [];
    const text = flattenMessages(messages);
    let dispatched: string | undefined;
    if (!text.includes("<subagent_child>")) {
      for (const [token, spec] of pendingToolCalls) {
        if (text.includes(token)) {
          pendingToolCalls.delete(token);
          dispatched = sseToolCall(`call-${token}`, spec.name, spec.args);
          break;
        }
      }
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(dispatched ?? (await handler(messages, parsed)));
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

  async function callTool(
    session: AgentSession,
    name: string,
    args: Record<string, unknown>,
  ): Promise<AgentToolResult<unknown>> {
    const token = `__CALL_SWARM_TOOL_${++callSeq}__`;
    pendingToolCalls.set(token, { name, args });
    let captured: { result: AgentToolResult<unknown>; isError: boolean } | undefined;
    const unsubscribe = session.subscribe((ev) => {
      if (ev.type === "tool_execution_end" && ev.toolName === name && !captured) {
        captured = {
          result: ev.result as AgentToolResult<unknown>,
          isError: ev.isError,
        };
      }
    });
    try {
      await session.prompt(token);
      await session.waitForIdle();
    } finally {
      unsubscribe();
      pendingToolCalls.delete(token);
    }
    assert.ok(captured, `Expected tool execution for ${name}`);
    if (captured.isError) {
      throw new Error(resultText(captured.result));
    }
    return captured.result;
  }

  return { dir, callTool };
}

async function createHostSession(
  t: TestContext,
  dir: string,
  extensions: string[],
  mode: "rpc" | "print" = "rpc",
  extensionFactories: ExtensionFactory[] = [],
): Promise<{
  runtime: AgentSessionRuntime;
  session: AgentSession;
  boundCtx: ExtensionContext;
  statuses: Map<string, string>;
  notices: string[];
}> {
  let boundCtx: ExtensionContext | undefined;
  const runtime = await createAgentSessionRuntime(
    async ({ cwd: targetCwd, agentDir: targetAgentDir, sessionManager }) => {
      const settingsManager = SettingsManager.inMemory();
      const modelRuntime = await ModelRuntime.create({
        authPath: join(targetAgentDir, "auth.json"),
        modelsPath: join(targetAgentDir, "models.json"),
        modelsStorePath: join(targetAgentDir, "catalog.json"),
        refreshOnCreate: false,
        allowModelNetwork: false,
      });
      const model = modelRuntime.getModel("mock", "test-model");
      assert.ok(model);
      const services = await createAgentSessionServices({
        cwd: targetCwd,
        agentDir: targetAgentDir,
        settingsManager,
        modelRuntime,
        resourceLoaderOptions: {
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          extensionFactories: [
            ...extensionFactories,
            (pi) => {
              pi.on("session_start", (_event, ctx) => {
                boundCtx = ctx;
              });
            },
          ],
          additionalExtensionPaths: extensions,
        },
      });
      const created = await createAgentSessionFromServices({
        services,
        sessionManager,
        model,
      });
      return { ...created, services, diagnostics: services.diagnostics };
    },
    {
      cwd: dir,
      agentDir: dir,
      sessionManager: SessionManager.inMemory(dir),
    },
  );
  t.after(() => runtime.dispose());
  assert.deepEqual(runtime.services.resourceLoader.getExtensions().errors, []);

  const statuses = new Map<string, string>();
  const notices: string[] = [];
  await runtime.session.bindExtensions({
    mode,
    uiContext: createTestUIContext({
      onNotify: (msg) => notices.push(msg),
      onStatus: (key, text) => {
        if (text === undefined) statuses.delete(key);
        else statuses.set(key, text);
      },
    }),
  });
  assert.ok(boundCtx);

  return { runtime, session: runtime.session, boundCtx, statuses, notices };
}

test("end-to-end swarm collaboration: @mention routing, warm waiting reuse, role tools, and usage attribution", async (t: TestContext) => {
  let parserToolsOnFirstTurn: string[] | undefined;
  let validatorToolsOnFirstTurn: string[] | undefined;
  let coordinatorToolsWhenSwarmActive: string[] | undefined;
  let coordinatorFirstSwarmText: string | undefined;
  let parserSecondCycleMessages: Record<string, unknown>[] | undefined;

  const { dir } = await setupMockServer(t, (messages, raw) => {
    const text = flattenMessages(messages);
    const toolResults = messages.filter((m) => m.role === "tool");

    if (text.includes("<swarm_roster>")) {
      coordinatorToolsWhenSwarmActive ??= extractDeclaredTools(raw);
      coordinatorFirstSwarmText ??= text;
      if (text.includes("Ask parser to confirm negative offset clamping")) {
        if (!text.includes("Killed worker: @validator")) {
          return sseToolCall("coord-kill-val", "swarm", { action: "kill", name: "validator" });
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
              role: "focused",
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

    if (text.includes('You are swarm worker "@validator"')) {
      validatorToolsOnFirstTurn ??= extractDeclaredTools(raw);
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
        explorer: { description: "Read-only codebase explorer", tools: ["read"] },
        focused: {
          description: "Modifier role trying to strip write and swarm_post",
          tools: ["-write", "-swarm_post"],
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

  assert.ok(!session.getActiveToolNames().includes("swarm"));
  assert.ok(session.getActiveToolNames().includes("subagent"));

  // Bare /swarm works at any time before activation, reporting empty status without starting a turn.
  await session.prompt("/swarm");
  assert.deepEqual(notices, ["No swarm workers active."]);
  assert.ok(!session.getActiveToolNames().includes("swarm"));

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

  assert.ok(coordinatorToolsWhenSwarmActive?.includes("swarm"));
  assert.ok(!coordinatorToolsWhenSwarmActive?.includes("subagent"));
  assert.match(coordinatorFirstSwarmText ?? "", /pass `role` to `swarm` `add`/u);
  assert.doesNotMatch(coordinatorFirstSwarmText ?? "", /<subagent_roles>/u);
  assert.deepEqual(parserToolsOnFirstTurn, ["read", "swarm_post"]);
  assert.ok(validatorToolsOnFirstTurn?.includes("swarm_post"));
  assert.ok(!validatorToolsOnFirstTurn?.includes("write"));
  await waitFor(() => statuses.get("swarm") === "swarm: 2 waiting");
  assert.equal(statuses.get("subagents"), undefined);

  await session.prompt("/swarm");
  assert.ok(notices.some((note) => note.includes("parser [waiting, role: explorer]")));
  assert.ok(notices.some((note) => note.includes("HANDOFF_SPAN_READY")));

  await session.prompt("Ask parser to confirm negative offset clamping");
  await waitFor(
    () =>
      JSON.stringify(session.sessionManager.getEntries()).includes(
        "Clamped negative offsets using prior Span context.",
      ) && !session.isStreaming,
    20_000,
  );

  assert.ok(parserSecondCycleMessages);
  const parserHistory = flattenMessages(parserSecondCycleMessages);
  assert.match(parserHistory, /Unknown or inactive target "validatr"/u);
  assert.match(parserHistory, /HANDOFF_SPAN_READY/u);
  assert.match(
    parserHistory,
    /Posted #[0-9]+ to @coordinator\. Active targets: @coordinator \(or "all"\)\./u,
  );

  const usageEntries = session.sessionManager
    .getEntries()
    .filter((entry) => entry.type === "usage");
  assert.ok(usageEntries.length >= 4);
  assert.ok(usageEntries.every((entry) => entry.kind === "swarm"));
  assert.ok(session.getSessionStats().cost > 0);
});

test("process-group cleanup, mode/child isolation, parameter validation, and subagents.json concurrency", async (t: TestContext) => {
  let latestDeclaredTools: string[] | undefined;
  let latestRootText: string | undefined;
  const { dir, callTool } = await setupMockServer(t, (messages, raw) => {
    const text = flattenMessages(messages);
    if (!text.includes("<subagent_child>")) {
      latestDeclaredTools = extractDeclaredTools(raw);
      latestRootText = text;
    }
    if (text.includes("<subagent_child>") && text.includes("HOLD_SLEEP_CHILD")) {
      return sseToolCall("hold-bash", "bash", {
        command: "echo $$ > child.pid.tmp && mv child.pid.tmp child.pid && sleep 60",
      });
    }
    return sseText("ok");
  });
  await writeFile(
    join(dir, "subagents.json"),
    JSON.stringify({
      maxConcurrent: 1,
      roles: { explorer: { description: "Read-only codebase explorer", tools: ["read"] } },
    }),
  );

  // 1. Print mode hides swarm and fails closed on direct execution.
  const printHost = await createHostSession(t, dir, [subagentsPkgPath, swarmPkgPath], "print");
  assert.ok(!printHost.session.getActiveToolNames().includes("swarm"));
  printHost.session.setActiveToolsByName([...printHost.session.getActiveToolNames(), "swarm"]);
  await assert.rejects(
    callTool(printHost.session, "swarm", { action: "status" }),
    /Swarm workers require tui or rpc mode/u,
  );
  assert.ok(!latestDeclaredTools?.includes("swarm"));

  // 2. Ordinary subagent child (PI_SUBAGENTS_CHILD=1 without PI_SWARM_WORKER) registers zero swarm tools.
  process.env[CHILD_ENV] = "1";
  try {
    const childHost = await createHostSession(t, dir, [swarmPkgPath], "rpc");
    const names = childHost.session.getAllTools().map((tool) => tool.name);
    assert.ok(!names.includes("swarm") && !names.includes("swarm_post"));
  } finally {
    delete process.env[CHILD_ENV];
  }

  // 3. Parameter mixups, pre-aborted signal, maxConcurrent: 1, process-group kill cleanup, and explicit deactivation.
  const rpcHost = await createHostSession(t, dir, [subagentsPkgPath, swarmPkgPath], "rpc");
  rpcHost.session.setActiveToolsByName([...rpcHost.session.getActiveToolNames(), "swarm"]);

  for (const [args, pattern] of [
    [{ action: "add", name: "w1", message: "wrong" }, /pass 'brief' instead of 'message'/u],
    [{ action: "add", name: "w1", to: ["w2"], brief: "x" }, /Parameter 'to' is not used/u],
    [
      { action: "post", name: "@Sleeper", message: "hi" },
      /pass to: \["sleeper"\] instead of 'name'/u,
    ],
    [{ action: "post", to: ["sleeper"], brief: "hi" }, /pass 'message' instead of 'brief'/u],
    [{ action: "kill", to: ["@Sleeper"] }, /pass name: "sleeper" instead of 'to'/u],
  ] as const) {
    await assert.rejects(
      callTool(rpcHost.session, "swarm", args as Record<string, unknown>),
      pattern,
    );
  }

  const swarmDef = rpcHost.session.getToolDefinition("swarm");
  assert.ok(swarmDef);
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    swarmDef.execute(
      "aborted",
      { action: "add", name: "aborted", brief: "x" },
      preAborted.signal,
      undefined,
      {
        ...rpcHost.boundCtx,
        tools: [],
        executeTool: async () => {
          throw new Error("unused");
        },
      },
    ),
    /abort|cancel/iu,
  );

  await callTool(rpcHost.session, "swarm", {
    action: "add",
    name: "sleeper",
    brief: "HOLD_SLEEP_CHILD",
  });
  await assert.rejects(
    callTool(rpcHost.session, "swarm", {
      action: "add",
      name: "second",
      brief: "exceed maxConcurrent 1",
    }),
    /At most 1 child agents may run in this session/u,
  );

  const pidFile = join(dir, "child.pid");
  await waitFor(async () => {
    try {
      await access(pidFile);
      return true;
    } catch {
      return false;
    }
  });
  const pid = Number.parseInt((await readFile(pidFile, "utf8")).trim(), 10);
  assert.equal(isPidAlive(pid), true);

  await callTool(rpcHost.session, "swarm", { action: "kill", name: "all" });
  await waitFor(() => !isPidAlive(pid), 10_000);
  assert.equal(rpcHost.statuses.get("swarm"), undefined);

  rpcHost.session.setActiveToolsByName(["read", "subagent"]);
  latestDeclaredTools = undefined;
  const settled = new Promise<void>((resolve) => {
    const unsub = rpcHost.session.subscribe((ev) => {
      if (ev.type === "agent_settled") {
        unsub();
        resolve();
      }
    });
  });
  await rpcHost.session.prompt("Normal non-swarm turn");
  await settled;
  assert.deepEqual(latestDeclaredTools, ["read", "subagent"]);

  // 4. Under codemode `only`, the active swarm keeps <swarm_roster> with roles for `swarm add`
  // and the coordinator gets no standalone <subagent_roles>.
  const codemodeHost = await createHostSession(t, dir, [subagentsPkgPath, swarmPkgPath], "rpc", [
    createCodemodeExtension({ mode: "only" }),
  ]);
  codemodeHost.session.setActiveToolsByName([
    ...codemodeHost.session.getActiveToolNames(),
    "codemode",
    "swarm",
  ]);
  latestRootText = undefined;
  await codemodeHost.session.prompt("Codemode swarm turn");
  assert.match(latestRootText ?? "", /<swarm_roster>[\s\S]*pass `role` to `swarm` `add`/u);
  assert.doesNotMatch(latestRootText ?? "", /<subagent_roles>/u);
});
