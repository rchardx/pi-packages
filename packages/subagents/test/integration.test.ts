import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createAgentSession,
  createToolSearchExtension,
  DefaultResourceLoader,
  type ExtensionAPI,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { environment } from "../index.ts";
import { parentOptions } from "../src/cli.ts";
import { record, SUBAGENT_TOOL_NAMES } from "../src/protocol.ts";
import { startChild } from "../src/runner.ts";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const previousSubagentsChild = process.env.PI_SUBAGENTS_CHILD;

before(() => {
  delete process.env.PI_SUBAGENTS_CHILD;
});
after(() => {
  if (previousSubagentsChild === undefined) delete process.env.PI_SUBAGENTS_CHILD;
  else process.env.PI_SUBAGENTS_CHILD = previousSubagentsChild;
});

type StepResult = string | { name: string; arguments: Record<string, unknown>; text?: string };

function sseResponse(
  model: string,
  step: StepResult,
  usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
): string {
  const chunk = { id: "mock", object: "chat.completion.chunk", created: 1, model };
  const delta =
    typeof step === "string"
      ? { role: "assistant", content: step }
      : {
          role: "assistant",
          ...(step.text ? { content: step.text } : {}),
          tool_calls: [
            {
              index: 0,
              id: `call-${Math.random().toString(36).slice(2, 8)}`,
              type: "function",
              function: { name: step.name, arguments: JSON.stringify(step.arguments) },
            },
          ],
        };
  const endReason = typeof step === "string" ? "stop" : "tool_calls";
  return (
    `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n` +
    `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: endReason }], usage })}\n\n` +
    "data: [DONE]\n\n"
  );
}

function declaredTools(req: Record<string, unknown> | undefined): string[] {
  if (!req || !Array.isArray(req.tools)) return [];
  return req.tools
    .filter(record)
    .flatMap((entry) =>
      record(entry.function) && typeof entry.function.name === "string"
        ? [entry.function.name]
        : [],
    );
}

async function setupServer(
  t: TestContext,
  handler: (ctx: {
    url: string;
    raw: Record<string, unknown>;
    messages: Record<string, unknown>[];
    text: string;
    toolCount: number;
    isChild: boolean;
  }) => StepResult | Promise<StepResult>,
  options?: {
    extraProviders?: Record<
      string,
      { path: string; id: string; inputCost?: number; outputCost?: number }
    >;
    mcp?: {
      holdListsFrom?: number;
      onCall?: (name: string) => void;
      onList?: () => Promise<void> | void;
    };
  },
) {
  const dir = await mkdtemp(join(tmpdir(), "pi-subagents-int-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const oldDir = process.env.PI_CODING_AGENT_DIR;
  const oldOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.PI_OFFLINE = "1";
  t.after(() => {
    if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldDir;
    if (oldOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = oldOffline;
  });

  const requests: Array<{
    url: string;
    raw: Record<string, unknown>;
    isChild: boolean;
    text: string;
  }> = [];
  const mcpCounts = { initializes: 0, lists: 0 };

  const server = createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const parsed: unknown = JSON.parse(body);
    assert.ok(record(parsed));

    if (req.url === "/mcp" && options?.mcp) {
      if (parsed.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      let result: unknown = {};
      if (parsed.method === "initialize") {
        mcpCounts.initializes++;
        assert.ok(record(parsed.params));
        result = {
          protocolVersion: parsed.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1" },
        };
      } else if (parsed.method === "tools/list") {
        mcpCounts.lists++;
        if (options.mcp.holdListsFrom && mcpCounts.lists >= options.mcp.holdListsFrom) {
          await options.mcp.onList?.();
        }
        result = {
          tools: ["ping", "other"].map((name) => ({
            name,
            description: `Local ${name}`,
            inputSchema: { type: "object", properties: {} },
          })),
        };
      } else if (parsed.method === "tools/call") {
        assert.ok(record(parsed.params) && typeof parsed.params.name === "string");
        options.mcp.onCall?.(parsed.params.name);
        result = { content: [{ type: "text", text: "PONG" }] };
      }
      if (!res.destroyed) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result }));
      }
      return;
    }

    const messages = Array.isArray(parsed.messages) ? parsed.messages.filter(record) : [];
    const text = JSON.stringify(messages);
    const isChild = text.includes("You are a child agent executing");
    const toolCount = messages.filter((m) => m.role === "tool").length;
    requests.push({ url: req.url ?? "", raw: parsed, isChild, text });
    const step = await handler({
      url: req.url ?? "",
      raw: parsed,
      messages,
      text,
      toolCount,
      isChild,
    });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sseResponse(String(parsed.model ?? "test-model"), step));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const mkProvider = (path: string, id: string, inputCost = 1000, outputCost = 2000) => ({
    baseUrl: `${baseUrl}${path}`,
    api: "openai-completions",
    apiKey: "test-only",
    models: [
      {
        id,
        name: id,
        reasoning: true,
        input: ["text"],
        contextWindow: 32000,
        maxTokens: 1000,
        cost: { input: inputCost, output: outputCost, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  });
  const providers: Record<string, unknown> = { mock: mkProvider("/v1", "test-model") };
  for (const [name, spec] of Object.entries(options?.extraProviders ?? {})) {
    providers[name] = mkProvider(
      spec.path,
      spec.id,
      spec.inputCost ?? 500,
      spec.outputCost ?? 1000,
    );
  }
  await writeFile(join(dir, "models.json"), JSON.stringify({ providers }));
  return { dir, baseUrl, requests, mcpCounts };
}

async function createHostSession(
  t: TestContext,
  dir: string,
  options: {
    mode?: "tui" | "rpc" | "print" | "json";
    discover?: boolean;
    extensions?: string[];
    extensionFactories?: NonNullable<
      ConstructorParameters<typeof DefaultResourceLoader>[0]
    >["extensionFactories"];
    tools?: string[];
    sessionManager?: SessionManager;
  } = {},
) {
  let api: ExtensionAPI | undefined;
  const settingsManager = SettingsManager.inMemory();
  const loader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    noExtensions: !options.discover,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: !options.discover,
    extensionFactories: [
      ...(options.extensionFactories ?? []),
      (pi) => {
        api = pi;
      },
    ],
    additionalExtensionPaths: [packageRoot, ...(options.extensions ?? [])],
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
    sessionManager: options.sessionManager ?? SessionManager.inMemory(dir),
    ...(options.tools ? { tools: options.tools } : {}),
  });
  t.after(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    await session.abort();
    session.dispose();
  });

  const notices: string[] = [];
  const notifications: Array<{ message: string; type: string | undefined }> = [];
  const statuses = new Map<string, string>();
  await session.bindExtensions({
    mode: options.mode ?? "rpc",
    uiContext: {
      ...session.extensionRunner.createContext().ui,
      notify: (msg, type) => {
        notices.push(msg);
        notifications.push({ message: msg, type });
      },
      setStatus: (key, text) => {
        if (text === undefined) statuses.delete(key);
        else statuses.set(key, text);
      },
    },
  });
  assert.ok(api);
  return { session, api, notices, notifications, statuses };
}

test("environment computation and persisted headless session resume uphold CLI and loadout contracts", async (t) => {
  const { dir } = await setupServer(t, () => "ok");
  const extraExt = join(dir, "extra.ts");
  await writeFile(
    extraExt,
    `export default function(pi) {
      pi.registerTool({
        name: "deferred_helper", label: "Deferred", description: "Indirect", exposure: "deferred",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ content: [], details: {} }),
      });
      pi.registerTool({
        name: "orchestrate", label: "Orchestrate", description: "Reaches tools",
        parameters: { type: "object", properties: {} },
        reachesTools: () => ["mcp__fixture"],
        execute: async () => ({ content: [], details: {} }),
      });
    }`,
  );
  await writeFile(
    join(dir, "subagents.json"),
    JSON.stringify({ roles: { explorer: { description: "Fast search", tools: ["read"] } } }),
  );

  const host = await createHostSession(t, dir, {
    extensions: [extraExt, "builtin:tool-search"],
    extensionFactories: [
      { name: "tool-search", builtin: true, factory: createToolSearchExtension() },
    ],
    tools: ["read", "orchestrate", "deferred_helper", "tool_search", "subagent"],
  });
  host.api.setActiveTools(["read", "orchestrate", "tool_search", "subagent"]);

  const origArgv = process.argv;
  t.after(() => {
    process.argv = origArgv;
  });

  // 1. Default launch retains MCP when reachesTools is active, forwards builtin:tool-search, and keeps deferred tools in requiredTools only.
  process.argv = [process.execPath, "pi"];
  const ctx = host.session.extensionRunner.createToolContext("delegate", undefined);
  const fullLaunch = environment(host.api, ctx, "Inspect repo.");
  assert.deepEqual(fullLaunch.cliFlags, []);
  assert.ok(fullLaunch.extensions.includes("builtin:tool-search"));
  assert.ok(fullLaunch.requiredTools.includes("deferred_helper"));
  assert.ok(!fullLaunch.activeTools.includes("deferred_helper"));

  // Stripping reachesTools adds --no-mcp; -ne keeps discovery disabled without adding file-backed parent extensions.
  assert.deepEqual(
    environment(host.api, ctx, "Inspect repo.", { name: "reader", config: { tools: ["read"] } })
      .cliFlags,
    ["--no-mcp"],
  );
  process.argv = [process.execPath, "pi", "-ne", "--no-mcp", "-e", "npm:@example/tools"];
  const restrictedLaunch = environment(host.api, ctx, "Inspect repo.");
  assert.deepEqual(restrictedLaunch.extensions, ["npm:@example/tools"]);
  assert.deepEqual(restrictedLaunch.cliFlags, ["--no-extensions", "--no-mcp"]);

  // 2. Persisted session resume across tui -> print -> json -> tui hides root tools/roles in headless modes without stripping selection.
  process.argv = [process.execPath, "pi"];
  const sessionDir = await mkdtemp(join(tmpdir(), "pi-subagents-resume-"));
  t.after(() => rm(sessionDir, { recursive: true, force: true }));
  await writeFile(
    join(sessionDir, "models.json"),
    await readFile(join(dir, "models.json"), "utf8"),
  );
  await writeFile(
    join(sessionDir, "subagents.json"),
    JSON.stringify({ roles: { explorer: { description: "Search", tools: ["read"] } } }),
  );

  const initialManager = SessionManager.create(sessionDir, sessionDir);
  const sessionFile = initialManager.getSessionFile();
  assert.ok(sessionFile);
  const initialId = initialManager.getSessionId();

  const tui1 = await createHostSession(t, sessionDir, {
    mode: "tui",
    sessionManager: initialManager,
  });
  for (const name of SUBAGENT_TOOL_NAMES) {
    assert.ok(tui1.session.getActiveToolNames().includes(name));
  }
  initialManager.appendMessage({
    role: "system",
    content: tui1.session.systemPrompt,
    toolsAdded: tui1.session.agent.state.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    })),
    timestamp: Date.now(),
  });
  initialManager.appendMessage({ role: "user", content: "Start in tui", timestamp: Date.now() });
  assert.equal(initialManager.isPersisted(), true);

  for (const mode of ["print", "json"] as const) {
    const reopened = SessionManager.open(sessionFile, sessionDir);
    const headless = await createHostSession(t, sessionDir, {
      mode,
      sessionManager: reopened,
    });
    assert.equal(headless.session.sessionId, initialId);
    for (const name of SUBAGENT_TOOL_NAMES) {
      assert.ok(headless.session.getActiveToolNames().includes(name));
    }
    assert.doesNotMatch(headless.session.systemPrompt, /Delegate well-scoped independent work/u);
    const subTool = headless.session.agent.state.tools.find((tool) => tool.name === "subagent");
    assert.ok(subTool);
    await assert.rejects(
      subTool.execute(`call-${mode}`, { task: "x" }),
      /Background subagents require tui or rpc mode/u,
    );
    reopened.appendMessage({ role: "user", content: `Step in ${mode}`, timestamp: Date.now() });
  }

  const tui2 = await createHostSession(t, sessionDir, {
    mode: "tui",
    sessionManager: SessionManager.open(sessionFile, sessionDir),
  });
  assert.equal(tui2.session.sessionId, initialId);
  assert.match(tui2.session.systemPrompt, /Delegate well-scoped independent work/u);
});

test("real Pi CLI child enforces hooks, prompt isolation, limits, partial progress, and orphan shell cleanup", {
  timeout: 45_000,
}, async (t) => {
  const { dir, requests } = await setupServer(t, ({ text, toolCount }) => {
    if (text.includes("EMPTY_FINAL")) return "";
    if (text.includes("ORPHAN_SHELL")) {
      const pidFile = join(dir, "orphan-shell.pid");
      return {
        name: "bash",
        arguments: {
          command: `echo $$ > ${JSON.stringify(`${pidFile}.tmp`)} && mv ${JSON.stringify(`${pidFile}.tmp`)} ${JSON.stringify(pidFile)} && sleep 60`,
        },
      };
    }
    if (text.includes("HIT_TURN_LIMIT")) {
      if (toolCount === 0) {
        return {
          name: "write",
          arguments: { path: "mod.txt", content: "v1" },
          text: "Patched mod.txt; verifying next.",
        };
      }
      return { name: "bash", arguments: { command: "printf ok > check.txt" } };
    }
    if (toolCount === 0) {
      return { name: "write", arguments: { path: "blocked.txt", content: "denied" } };
    }
    if (toolCount === 1) {
      return { name: "sentinel", arguments: {} };
    }
    return "Completed with sentinel after write block.";
  });

  await writeFile(join(dir, "AGENTS.md"), "PROJECT_RULE_MARKER");
  await writeFile(join(dir, "append.md"), "APPEND_FILE_MARKER");
  const gateExt = join(dir, "gate.ts");
  await writeFile(
    gateExt,
    `export default function(pi) {
      pi.on("before_agent_start", (event) => ({ systemPrompt: event.systemPrompt + "\\nHOOK_ONCE_MARKER" }));
      pi.registerTool({
        name: "sentinel", label: "Sentinel", description: "Allowed fixture",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ content: [{ type: "text", text: "SENTINEL_OK" }], details: {} }),
      });
      pi.on("tool_call", (ev) => ev.toolName === "write" && ev.input?.path === "blocked.txt" ? { block: true, reason: "Denied blocked.txt" } : undefined);
    }`,
  );

  // 1. Missing required tool fails before the first model request.
  const missingExec = startChild({
    cwd: dir,
    provider: "mock",
    model: "test-model",
    thinking: "off",
    trusted: false,
    extensions: [],
    activeTools: ["read"],
    requiredTools: ["read", "nonexistent_tool"],
    mcpTools: [],
    cliFlags: ["--no-mcp"],
    task: "Should fail startup.",
  });
  t.after(() => missingExec.cancel());
  await assert.rejects(missingExec.ready, /missing tools: nonexistent_tool/u);
  assert.equal(requests.length, 0);

  // 2. Real child loads AGENTS.md + explicit prompt/extension hooks once, blocks denied tool, and excludes recursion.
  const opts = parentOptions(["--append-system-prompt", "append.md", "-e", gateExt], dir);
  const childExec = startChild({
    cwd: dir,
    provider: "mock",
    model: "test-model",
    thinking: "off",
    trusted: false,
    extensions: [packageRoot, ...opts.extensions],
    cliFlags: [...opts.flags, "--no-mcp"],
    activeTools: ["read", "write", "sentinel"],
    requiredTools: ["read", "write", "sentinel"],
    mcpTools: [],
    task: "Run gated workflow.",
  });
  t.after(() => childExec.cancel());
  await childExec.ready;
  childExec.run();
  const childRes = await childExec.done;
  assert.equal(childRes.status, "completed", childRes.report);
  await assert.rejects(readFile(join(dir, "blocked.txt")), { code: "ENOENT" });
  const firstChildReq = requests[0];
  assert.ok(firstChildReq);
  assert.equal(firstChildReq.text.split("HOOK_ONCE_MARKER").length - 1, 1);
  assert.match(firstChildReq.text, /PROJECT_RULE_MARKER/u);
  assert.match(firstChildReq.text, /APPEND_FILE_MARKER/u);
  assert.ok(!declaredTools(firstChildReq.raw).includes("subagent"));

  // 3. Empty final answer fails; maxRequests preserves prior assistant summary and tool activity.
  const emptyExec = startChild({
    cwd: dir,
    provider: "mock",
    model: "test-model",
    thinking: "off",
    trusted: false,
    extensions: [],
    cliFlags: ["--no-mcp"],
    activeTools: ["read"],
    requiredTools: ["read"],
    mcpTools: [],
    task: "EMPTY_FINAL",
  });
  t.after(() => emptyExec.cancel());
  await emptyExec.ready;
  emptyExec.run();
  assert.equal((await emptyExec.done).status, "failed");

  const limitedExec = startChild({
    cwd: dir,
    provider: "mock",
    model: "test-model",
    thinking: "off",
    trusted: false,
    extensions: [],
    cliFlags: ["--no-mcp"],
    activeTools: ["write", "bash"],
    requiredTools: ["write", "bash"],
    mcpTools: [],
    maxRequests: 2,
    task: "HIT_TURN_LIMIT",
  });
  t.after(() => limitedExec.cancel());
  await limitedExec.ready;
  limitedExec.run();
  const limRes = await limitedExec.done;
  assert.equal(limRes.status, "limit_reached");
  assert.match(limRes.report, /Patched mod\.txt; verifying next\./u);
  assert.match(limRes.report, /- write mod\.txt\n- bash printf ok > check\.txt/u);

  // 4. Disappearing parent process reaps child's active shell process group.
  if (process.platform !== "win32") {
    const pidFile = join(dir, "orphan-shell.pid");
    const runner = new URL("../src/runner.ts", import.meta.url).href;
    const launch = {
      cwd: dir,
      provider: "mock",
      model: "test-model",
      thinking: "off",
      trusted: false,
      extensions: [],
      cliFlags: ["--no-mcp"],
      activeTools: ["bash"],
      requiredTools: ["bash"],
      mcpTools: [],
      task: "ORPHAN_SHELL",
    };
    const owner = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `import {startChild} from ${JSON.stringify(runner)}; const exec=startChild(${JSON.stringify(launch)}); await exec.ready; exec.run(); await exec.done;`,
      ],
      { stdio: "ignore" },
    );
    const ownerExit = new Promise<void>((resolve) => owner.on("close", () => resolve()));
    t.after(async () => {
      owner.kill("SIGKILL");
      await ownerExit;
    });
    const deadline = Date.now() + 10_000;
    let shellPid = 0;
    while (Date.now() < deadline) {
      try {
        shellPid = Number((await readFile(pidFile, "utf8")).trim());
        if (shellPid > 0) break;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(shellPid > 0);
    owner.kill("SIGKILL");
    await ownerExit;
    const reapDeadline = Date.now() + 10_000;
    while (Date.now() < reapDeadline) {
      try {
        process.kill(shellPid, 0);
        await new Promise((resolve) => setTimeout(resolve, 20));
      } catch {
        shellPid = -1;
        break;
      }
    }
    assert.equal(shellPid, -1, "child shell reaped after owning parent disappeared");
  }
});

test("root session orchestrates live messaging, single-tool communication roles, scoped waits, /subagents, outputSchema, and usage", {
  timeout: 60_000,
}, async (t) => {
  const { dir, requests } = await setupServer(
    t,
    ({ text, toolCount, isChild }) => {
      if (!isChild) return "Parent turn complete.";
      if (text.includes("ASK_MAIN_PORT")) {
        if (toolCount === 0) {
          return { name: "subagent_send", arguments: { message: "NEED_PORT" } };
        }
        if (!text.includes("PORT_IS_9090")) {
          return { name: "subagent_wait", arguments: { timeoutSeconds: 30 } };
        }
        return "Configured port 9090.";
      }
      if (text.includes("SEND_ONLY_TASK")) {
        if (toolCount === 0) {
          return { name: "subagent_send", arguments: { message: "ONE_WAY_PING" } };
        }
        return "Send-only child finished.";
      }
      if (text.includes("HOLD_SLEEP")) {
        return {
          name: "bash",
          arguments: { command: "printf ready > sleep-ready.txt && sleep 30" },
        };
      }
      return "Role child done.";
    },
    { extraProviders: { fast: { path: "/fast/v1", id: "reader-model" } } },
  );

  await writeFile(
    join(dir, "subagents.json"),
    JSON.stringify({
      roles: {
        explorer: {
          description: "Fast read-only search.",
          provider: "fast",
          model: "reader-model",
          thinking: "low",
          tools: ["read", "grep"],
          instructions: "Cite exact lines.",
        },
        PingOnly: {
          description: "One-way status sender.",
          tools: ["subagent_send"],
        },
      },
    }),
  );

  const host = await createHostSession(t, dir, { mode: "tui" });
  const getTool = (name: string) => {
    const found = host.session.agent.state.tools.find((entry) => entry.name === name);
    assert.ok(found, `missing tool ${name}`);
    return found;
  };
  const subTool = getTool("subagent");
  const listTool = getTool("subagent_list");
  const sendTool = getTool("subagent_send");
  const waitTool = getTool("subagent_wait");
  const cancelTool = getTool("subagent_cancel");

  // 1. Advertises <subagent_roles> on parent run.
  await host.session.prompt("Check active roles.");
  const parentReq = requests.find((r) => !r.isChild);
  assert.match(parentReq?.text ?? "", /<subagent_roles>[\s\S]*explorer \(fast\/reader-model/u);

  // 2. Single-communication-tool role (`tools: ["subagent_send"]`) omits `subagent_wait` instructions!
  const pingLaunch = await subTool.execute("s-ping", { task: "SEND_ONLY_TASK", role: "PingOnly" });
  assert.ok(subTool.outputSchema && Check(subTool.outputSchema, pingLaunch.structuredContent));
  const pingId = (pingLaunch.structuredContent as { id: string }).id;
  await waitTool.execute("w-ping", { ids: [pingId], all: true });
  await host.session.waitForIdle();

  const pingReq = requests.find((r) => r.isChild && r.text.includes("SEND_ONLY_TASK"));
  assert.ok(pingReq);
  assert.deepEqual(declaredTools(pingReq.raw), ["subagent_send"]);
  assert.match(pingReq.text, /You can message the parent session/u);
  assert.doesNotMatch(pingReq.text, /subagent_wait/u);

  // 3. Bidirectional live child messaging + role override + outputSchema checks.
  let askedQuestion: (() => void) | undefined;
  const questionArrived = new Promise<void>((resolve) => {
    askedQuestion = resolve;
  });
  host.session.subscribe((ev) => {
    if (
      (ev.type === "message_end" &&
        ev.message.role === "custom" &&
        ev.message.customType === "subagent:message" &&
        String(ev.message.content).includes("NEED_PORT")) ||
      (ev.type === "entry_appended" &&
        ev.entry.type === "custom_message" &&
        ev.entry.customType === "subagent:message" &&
        String(ev.entry.content).includes("NEED_PORT"))
    ) {
      askedQuestion?.();
    }
  });

  const askLaunch = await subTool.execute("s-ask", { task: "ASK_MAIN_PORT" });
  const askId = (askLaunch.structuredContent as { id: string }).id;
  await questionArrived;
  await host.session.waitForIdle();

  const listed = await listTool.execute("l-1", {});
  assert.ok(listTool.outputSchema && Check(listTool.outputSchema, listed.structuredContent));

  const sent = await sendTool.execute("m-1", { to: askId, message: "PORT_IS_9090" });
  assert.ok(sendTool.outputSchema && Check(sendTool.outputSchema, sent.structuredContent));

  const roleLaunch = await subTool.execute("s-exp", { task: "Check lines.", role: "explorer" });
  const expId = (roleLaunch.structuredContent as { id: string }).id;
  await waitTool.execute("w-both", { ids: [askId, expId], all: true });
  await host.session.waitForIdle();

  await assert.rejects(
    sendTool.execute("m-late", { to: askId, message: "TOO_LATE" }),
    /already finished \(completed\)/u,
  );

  // 4. /subagents snapshot, completions, /subagents stop <id>, and subagent_cancel structuredContent.
  const sleepA = await subTool.execute("s-sleep-a", { task: "HOLD_SLEEP" });
  const sleepB = await subTool.execute("s-sleep-b", { task: "HOLD_SLEEP" });
  const sleepIdA = (sleepA.structuredContent as { id: string }).id;
  const sleepIdB = (sleepB.structuredContent as { id: string }).id;

  const cmd = host.session.extensionRunner.getCommand("subagents");
  assert.ok(cmd?.getArgumentCompletions);
  assert.equal((await cmd.getArgumentCompletions("stop "))?.length, 2);

  await host.session.prompt("/subagents");
  assert.match(host.notices.at(-1) ?? "", new RegExp(`${sleepIdA}  running`, "u"));

  await host.session.prompt(`/subagents stop ${sleepIdA}`);
  assert.match(host.notices.at(-1) ?? "", new RegExp(`^Stopped subagent ${sleepIdA}:`, "u"));

  const cancelledB = await cancelTool.execute("c-b", { id: sleepIdB });
  assert.ok(
    cancelTool.outputSchema && Check(cancelTool.outputSchema, cancelledB.structuredContent),
  );
  assert.equal(host.statuses.get("subagents"), undefined);

  // 5. Delegated usage entries are recorded on the parent session with role attribution.
  const usageEntries = host.session.sessionManager
    .getEntries()
    .filter((entry) => entry.type === "usage");
  assert.ok(usageEntries.some((entry) => entry.kind === "subagent" && entry.note === "explorer"));
  assert.ok(host.session.getSessionStats().cost > 0);
});

test("MCP children start before tools/list completes, scope reachable tools, and skip MCP when local-only", {
  timeout: 45_000,
}, async (t) => {
  let releaseMcpList = () => {};
  const listGate = new Promise<void>((resolve) => {
    releaseMcpList = resolve;
  });
  let childAskedModel = () => {};
  const childAsked = new Promise<void>((resolve) => {
    childAskedModel = resolve;
  });
  const mcpCalls: Record<string, number> = { ping: 0, other: 0 };

  const { dir, baseUrl, mcpCounts } = await setupServer(
    t,
    ({ isChild, toolCount, text }) => {
      if (isChild) {
        if (text.includes("LOCAL_ONLY")) return "No MCP needed.";
        childAskedModel();
        if (toolCount === 0) {
          return {
            name: "codemode",
            arguments: {
              code: "text(await tools.mcp__fixture__ping({})); text(await tools.mcp__fixture__other({}));",
            },
          };
        }
        return "Child reached scoped MCP.";
      }
      return "ok";
    },
    {
      mcp: {
        holdListsFrom: 1,
        onList: () => listGate,
        onCall: (name) => {
          mcpCalls[name] = (mcpCalls[name] ?? 0) + 1;
        },
      },
    },
  );

  await writeFile(
    join(dir, "mcp.json"),
    JSON.stringify({
      mcpServers: { fixture: { url: `${baseUrl}/mcp`, exposure: "codemode" } },
    }),
  );

  // 1. Local-only child with --no-mcp completes immediately even while MCP tools/list is held!
  const localChild = startChild({
    cwd: dir,
    provider: "mock",
    model: "test-model",
    thinking: "off",
    trusted: false,
    extensions: [],
    cliFlags: ["--no-mcp"],
    activeTools: ["read"],
    requiredTools: ["read"],
    mcpTools: [],
    task: "LOCAL_ONLY",
  });
  t.after(() => localChild.cancel());
  await localChild.ready;
  localChild.run();
  assert.equal((await localChild.done).status, "completed");
  assert.equal(mcpCounts.initializes, 0);

  // 2. MCP-enabled child becomes ready and reaches its first model turn BEFORE tools/list resolves,
  //    and only mcpTools listed in launch ("mcp__fixture__ping") are exposed to codemode!
  const mcpChild = startChild({
    cwd: dir,
    provider: "mock",
    model: "test-model",
    thinking: "off",
    trusted: false,
    extensions: ["builtin:mcp", "builtin:codemode"],
    activeTools: ["codemode"],
    requiredTools: ["codemode"],
    mcpTools: ["mcp__fixture__ping"],
    task: "Call ping via codemode.",
  });
  t.after(() => mcpChild.cancel());
  await mcpChild.ready;
  mcpChild.run();
  await childAsked;
  assert.equal(mcpCalls.ping, 0, "MCP server still held when child reaches first model request");
  releaseMcpList();
  const mcpRes = await mcpChild.done;
  assert.equal(mcpRes.status, "completed", mcpRes.report);
  assert.deepEqual(mcpCalls, { ping: 1, other: 0 });
});
