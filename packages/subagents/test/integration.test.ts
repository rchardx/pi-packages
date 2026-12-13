import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  createMcpExtension,
  createToolSearchExtension,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionToolContext,
  type ExtensionUIContext,
  type InlineExtension,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { environment } from "../index.ts";
import { parentOptions } from "../src/cli.ts";
import { record, SUBAGENT_TOOL_NAMES, subagentHostBridge } from "../src/protocol.ts";
import { startChild } from "../src/runner.ts";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));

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
  onNotify?: (message: string, type?: "info" | "warning" | "error") => void;
  onStatus?: (key: string, text: string | undefined) => void;
}): ExtensionUIContext {
  return {
    select: async () => undefined,
    confirm: async () => false,
    input: async () => undefined,
    notify: (message, type) => options.onNotify?.(message, type),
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

function resultText(result: AgentToolResult<unknown> | undefined): string {
  return (result?.content ?? [])
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n");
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
      tools?: string[];
      resources?: boolean;
      holdListsFrom?: number;
      onCall?: (name: string, path: string) => void;
      onResourceCall?: (method: string) => void;
      onList?: (path: string) => Promise<void> | void;
    };
  },
) {
  const dir = await mkdtemp(join(tmpdir(), "pi-subagents-int-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  withEnv(t, {
    PI_SUBAGENTS_CHILD: undefined,
    PI_SWARM_WORKER: undefined,
    PI_CODING_AGENT_DIR: dir,
    PI_OFFLINE: "1",
  });

  const requests: Array<{
    url: string;
    raw: Record<string, unknown>;
    isChild: boolean;
    text: string;
  }> = [];
  const mcpCounts = { initializes: 0, lists: 0 };
  const pendingToolCalls = new Map<string, { name: string; args: Record<string, unknown> }>();
  let callSeq = 0;

  const server = createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const parsed: unknown = JSON.parse(body);
    assert.ok(record(parsed));

    if ((req.url === "/mcp" || req.url === "/mcp-direct") && options?.mcp) {
      const mcpPath = req.url;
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
          capabilities: {
            tools: {},
            ...(options.mcp.resources && mcpPath === "/mcp" ? { resources: {} } : {}),
          },
          serverInfo: {
            name: mcpPath === "/mcp-direct" ? "direct_fixture" : "fixture",
            version: "1",
          },
        };
      } else if (parsed.method === "tools/list") {
        mcpCounts.lists++;
        if (options.mcp.holdListsFrom && mcpCounts.lists >= options.mcp.holdListsFrom) {
          await options.mcp.onList?.(mcpPath);
        }
        result = {
          tools: (options.mcp.tools ?? ["ping", "other"]).map((name) => ({
            name,
            description: `Local ${name}`,
            inputSchema: { type: "object", properties: {} },
          })),
        };
      } else if (parsed.method === "tools/call") {
        assert.ok(record(parsed.params) && typeof parsed.params.name === "string");
        options.mcp.onCall?.(parsed.params.name, mcpPath);
        result = { content: [{ type: "text", text: "PONG" }] };
      } else if (parsed.method === "resources/list") {
        options.mcp.onResourceCall?.("resources/list");
        result = { resources: [{ uri: "memo://one", name: "one" }] };
      } else if (parsed.method === "resources/templates/list") {
        options.mcp.onResourceCall?.("resources/templates/list");
        result = { resourceTemplates: [] };
      } else if (parsed.method === "resources/read") {
        options.mcp.onResourceCall?.("resources/read");
        result = { contents: [{ uri: "memo://one", text: "RESOURCE_BODY" }] };
      }
      if (!res.destroyed) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result }));
      }
      return;
    }

    const messages = Array.isArray(parsed.messages) ? parsed.messages.filter(record) : [];
    const text = JSON.stringify(messages);
    const isChild = text.includes("<subagent_child>");
    const toolCount = messages.filter((m) => m.role === "tool").length;
    requests.push({ url: req.url ?? "", raw: parsed, isChild, text });

    let step: StepResult | undefined;
    if (!isChild) {
      for (const [token, spec] of pendingToolCalls) {
        if (text.includes(token)) {
          pendingToolCalls.delete(token);
          step = { name: spec.name, arguments: spec.args };
          break;
        }
      }
    }
    step ??= await handler({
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

  async function callTool(
    session: AgentSession,
    name: string,
    args: Record<string, unknown>,
  ): Promise<AgentToolResult<unknown>> {
    const token = `__CALL_TOOL_${++callSeq}__`;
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

  return { dir, baseUrl, requests, mcpCounts, callTool };
}

async function createHostSession(
  t: TestContext,
  dir: string,
  options: {
    mode?: "tui" | "rpc" | "print" | "json";
    discover?: boolean;
    extensions?: string[];
    extensionFactories?: InlineExtension[];
    tools?: string[];
    sessionManager?: SessionManager;
  } = {},
): Promise<{
  runtime: AgentSessionRuntime;
  session: AgentSession;
  api: ExtensionAPI;
  boundCtx: ExtensionContext;
  notices: string[];
  statuses: Map<string, string>;
}> {
  let api: ExtensionAPI | undefined;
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
          noExtensions: !options.discover,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: !options.discover,
          extensionFactories: [
            ...(options.extensionFactories ?? []),
            (pi) => {
              api = pi;
              pi.on("session_start", (_event, ctx) => {
                boundCtx = ctx;
              });
            },
          ],
          additionalExtensionPaths: [packageRoot, ...(options.extensions ?? [])],
        },
      });
      const created = await createAgentSessionFromServices({
        services,
        sessionManager,
        model,
        ...(options.tools ? { tools: options.tools } : {}),
      });
      return { ...created, services, diagnostics: services.diagnostics };
    },
    {
      cwd: dir,
      agentDir: dir,
      sessionManager: options.sessionManager ?? SessionManager.inMemory(dir),
    },
  );
  t.after(() => runtime.dispose());
  assert.deepEqual(runtime.services.resourceLoader.getExtensions().errors, []);

  const notices: string[] = [];
  const statuses = new Map<string, string>();
  await runtime.session.bindExtensions({
    mode: options.mode ?? "rpc",
    uiContext: createTestUIContext({
      onNotify: (msg) => notices.push(msg),
      onStatus: (key, text) => {
        if (text === undefined) statuses.delete(key);
        else statuses.set(key, text);
      },
    }),
  });
  assert.ok(api && boundCtx);
  return { runtime, session: runtime.session, api, boundCtx, notices, statuses };
}

test("environment computation, pending namespaces, codemode `only` roles, and persisted headless session resume uphold CLI and loadout contracts", async (t) => {
  const { dir, requests, callTool } = await setupServer(t, () => "ok");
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

  let releasePending = () => {};
  const pendingGate = new Promise<void>((resolve) => {
    releasePending = resolve;
  });
  t.after(() => releasePending());

  let capturedToolCtx: ExtensionToolContext | undefined;
  const host = await createHostSession(t, dir, {
    extensions: [extraExt, "builtin:tool-search"],
    extensionFactories: [
      { name: "tool-search", builtin: true, factory: createToolSearchExtension() },
      (pi) => {
        pi.registerPendingNamespace({ name: "lab", description: "Async lab tools" }, pendingGate);
        pi.registerPendingNamespace({ name: "mcp__slow", description: "Slow MCP" }, pendingGate);
        pi.registerTool({
          name: "capture_ctx",
          label: "Capture",
          description: "Capture public ExtensionToolContext",
          parameters: { type: "object", properties: {} } as never,
          async execute(_id, _params, _signal, _update, ctx) {
            capturedToolCtx = ctx;
            return { content: [{ type: "text", text: "ok" }], details: {} };
          },
        });
      },
    ],
    tools: ["read", "orchestrate", "deferred_helper", "tool_search", "subagent", "capture_ctx"],
  });
  host.api.setActiveTools(["read", "orchestrate", "tool_search", "subagent", "capture_ctx"]);
  await callTool(host.session, "capture_ctx", {});
  assert.ok(capturedToolCtx);
  host.api.setActiveTools(["read", "orchestrate", "tool_search", "subagent"]);

  const origArgv = process.argv;
  t.after(() => {
    process.argv = origArgv;
  });

  // 1. Inherited and modifier launches omit `--tools` when parent has no registration allowlist,
  //    keeping pending MCP and extension namespaces open while excluding management and unselected tools.
  process.argv = [process.execPath, "pi"];
  const fullLaunch = environment(host.api, capturedToolCtx, "Inspect repo.");
  assert.equal(fullLaunch.allowedTools, undefined);
  assert.ok(fullLaunch.extensions.includes("builtin:tool-search"));
  assert.ok(fullLaunch.extensions.includes("builtin:mcp"));
  assert.ok(fullLaunch.requiredTools.includes("deferred_helper"));
  assert.ok(!fullLaunch.activeTools.includes("deferred_helper"));
  assert.match(fullLaunch.cliFlags?.join(" ") ?? "", /--exclude-tools [\s\S]*capture_ctx/u);
  assert.match(fullLaunch.cliFlags?.join(" ") ?? "", /subagent,subagent_cancel,subagent_list/u);

  const modifierLaunch = environment(host.api, capturedToolCtx, "Inspect repo.", {
    name: "trimmed",
    config: { tools: ["-mcp__slow__secret"] },
  });
  assert.equal(modifierLaunch.allowedTools, undefined);
  assert.match(modifierLaunch.cliFlags?.join(" ") ?? "", /mcp__slow__secret/u);

  // Parent `--tools` allowlist is forwarded directly without widening; dropping its sole MCP entry adds `--no-mcp`.
  process.argv = [
    process.execPath,
    "pi",
    "--tools",
    "read,orchestrate,tool_search,subagent,lab__read,mcp__slow__ping",
  ];
  const parentScopedLaunch = environment(host.api, capturedToolCtx, "Inspect repo.");
  assert.deepEqual(parentScopedLaunch.allowedTools, [
    "read",
    "orchestrate",
    "tool_search",
    "subagent",
    "lab__read",
    "mcp__slow__ping",
  ]);
  const parentMcpDroppedLaunch = environment(host.api, capturedToolCtx, "Inspect repo.", {
    name: "no-mcp-left",
    config: { tools: ["-mcp__slow__ping"] },
  });
  assert.ok(parentMcpDroppedLaunch.cliFlags?.includes("--no-mcp"));
  assert.ok(!parentMcpDroppedLaunch.extensions.includes("builtin:mcp"));

  // Managed launches drop communication tools, keep mandatory `includeTools` out of role `--exclude-tools`,
  // append unblocked `includeTools` to parent `--tools`, and honor parent CLI `-xt`.
  host.api.setActiveTools(["read", "subagent", "subagent_send", "subagent_wait", "capture_ctx"]);
  await callTool(host.session, "capture_ctx", {});
  host.api.setActiveTools(["read", "subagent", "subagent_send", "subagent_wait"]);
  process.argv = [process.execPath, "pi", "--tools", "read,subagent"];
  const managedLaunch = environment(
    host.api,
    capturedToolCtx,
    "Inspect repo.",
    { name: "quiet-worker", config: { tools: ["-read", "-swarm_post"] } },
    { managed: true, includeTools: ["swarm_post"], omitTools: ["swarm"] },
  );
  assert.ok(!managedLaunch.activeTools.includes("subagent_send"));
  assert.ok(!managedLaunch.requiredTools.includes("subagent_wait"));
  assert.ok(managedLaunch.activeTools.includes("swarm_post"));
  assert.deepEqual(managedLaunch.allowedTools, ["read", "subagent", "swarm_post"]);
  assert.ok(!(managedLaunch.cliFlags?.[1] ?? "").split(",").includes("swarm_post"));
  assert.ok(managedLaunch.cliFlags?.includes("--no-mcp"));

  process.argv = [process.execPath, "pi", "--tools", "read,subagent", "-xt", "swarm_*"];
  const parentExcludedManaged = environment(
    host.api,
    capturedToolCtx,
    "Inspect repo.",
    { name: "quiet-worker", config: { tools: ["-read", "-swarm_post"] } },
    { managed: true, includeTools: ["swarm_post"], omitTools: ["swarm"] },
  );
  assert.deepEqual(parentExcludedManaged.allowedTools, ["read", "subagent"]);
  assert.match(parentExcludedManaged.cliFlags?.[1] ?? "", /^swarm_\*,/u);

  // Plain-list roles replace selection uniformly (`[]` -> `--no-tools`; `--no-mcp` unless an MCP tool is named); `-ne` disables discovery.
  process.argv = [process.execPath, "pi", "--tools", "read,subagent,mcp__slow__*"];
  const readerLaunch = environment(host.api, capturedToolCtx, "Inspect repo.", {
    name: "reader",
    config: { tools: ["read"] },
  });
  assert.deepEqual(readerLaunch.allowedTools, ["read"]);
  assert.deepEqual(readerLaunch.cliFlags, ["--no-mcp"]);
  const emptyRoleLaunch = environment(host.api, capturedToolCtx, "Inspect repo.", {
    name: "solver",
    config: { tools: [] },
  });
  assert.deepEqual(emptyRoleLaunch.allowedTools, []);
  assert.deepEqual(emptyRoleLaunch.cliFlags, ["--no-mcp"]);

  process.argv = [process.execPath, "pi", "-ne", "--no-mcp", "-e", "npm:@example/tools"];
  const restrictedLaunch = environment(host.api, capturedToolCtx, "Inspect repo.");
  assert.deepEqual(restrictedLaunch.extensions, ["npm:@example/tools"]);
  assert.equal(restrictedLaunch.cliFlags?.[0], "--no-extensions");
  assert.equal(restrictedLaunch.cliFlags?.[1], "--no-mcp");

  // 2. Codemode (`mode: "only"`): hides direct `subagent` declaration while preserving `<subagent_roles>` in tui/rpc, and omits roles in print/json.
  process.argv = [process.execPath, "pi"];
  for (const [mode, expectsRoles] of [
    ["tui", true],
    ["print", false],
  ] as const) {
    const codemodeSession = await createHostSession(t, dir, {
      mode,
      extensions: ["builtin:codemode"],
      extensionFactories: [
        { name: "codemode", builtin: true, factory: createCodemodeExtension({ mode: "only" }) },
      ],
    });
    codemodeSession.session.setActiveToolsByName([
      ...codemodeSession.session.getActiveToolNames(),
      "codemode",
    ]);
    const idx = requests.length;
    await codemodeSession.session.prompt(`Codemode ${mode}`);
    const req = requests[idx];
    assert.ok(req);
    if (expectsRoles) {
      assert.deepEqual(declaredTools(req.raw), ["subagent_wait", "codemode"]);
      assert.match(req.text, /<codemode>[\s\S]*subagent/u);
      assert.match(req.text, /<subagent_roles>[\s\S]*- explorer \(tools: read\): Fast search/u);
    } else {
      assert.doesNotMatch(req.text, /<subagent_roles>/u);
    }
  }

  // 3. Persisted session resume across tui -> print -> json -> tui hides root tools/roles in headless modes without stripping selection.
  const sessionStore = join(dir, "sessions");
  const initialManager = SessionManager.create(dir, sessionStore);
  const sessionFile = initialManager.getSessionFile();
  assert.ok(sessionFile);
  const initialId = initialManager.getSessionId();

  const tui1 = await createHostSession(t, dir, { mode: "tui", sessionManager: initialManager });
  for (const name of SUBAGENT_TOOL_NAMES) {
    assert.ok(tui1.session.getActiveToolNames().includes(name));
  }
  await tui1.session.prompt("Start in tui");
  assert.equal(initialManager.isPersisted(), true);

  for (const mode of ["print", "json"] as const) {
    const headless = await createHostSession(t, dir, {
      mode,
      sessionManager: SessionManager.open(sessionFile, sessionStore),
    });
    assert.equal(headless.session.sessionId, initialId);
    for (const name of SUBAGENT_TOOL_NAMES) {
      assert.ok(headless.session.getActiveToolNames().includes(name));
    }
    assert.doesNotMatch(headless.session.systemPrompt, /Delegate well-scoped independent work/u);
    const beforeHeadless = requests.length;
    await assert.rejects(
      callTool(headless.session, "subagent", { task: "x" }),
      /Background subagents require tui or rpc mode/u,
    );
    assert.ok(!declaredTools(requests[beforeHeadless]?.raw).includes("subagent"));
  }

  const tui2 = await createHostSession(t, dir, {
    mode: "tui",
    sessionManager: SessionManager.open(sessionFile, sessionStore),
  });
  assert.equal(tui2.session.sessionId, initialId);
  assert.match(tui2.session.systemPrompt, /Delegate well-scoped independent work/u);

  // Shutting down before any child has started still blocks late subagent and managed spawns.
  const subDef = tui2.session.getToolDefinition("subagent");
  const bridge = subagentHostBridge.acquire(tui2.api);
  assert.ok(subDef);
  const lateToolCtx: ExtensionToolContext = {
    ...tui2.boundCtx,
    tools: [],
    executeTool: async () => {
      throw new Error("unused");
    },
  };
  await tui2.runtime.dispose();
  await assert.rejects(
    subDef.execute("late-subagent", { task: "late" }, undefined, undefined, lateToolCtx),
    /The owning session has ended\./u,
  );
  await assert.rejects(
    bridge.spawn({ task: "late" }, lateToolCtx),
    /The owning session has ended\./u,
  );
});

test("real Pi CLI child emits structured <subagent_child>, preserves sections, enforces limits, and reaps orphan shells", {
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
      return { name: "sentinel", arguments: {} };
    }
    return "Completed with sentinel.";
  });

  await writeFile(join(dir, "append.md"), "APPEND_FILE_MARKER");
  const gateExt = join(dir, "gate.ts");
  await writeFile(
    gateExt,
    `export default function(pi) {
      pi.on("before_agent_start", (event) => {
        event.systemPromptOptions.sections.gate_section = "LATE_SECTION_MARKER";
      });
      pi.registerTool({
        name: "sentinel", label: "Sentinel", description: "Allowed fixture",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ content: [{ type: "text", text: "SENTINEL_OK" }], details: {} }),
      });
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
    cliFlags: ["--no-mcp"],
    task: "Should fail startup.",
  });
  t.after(() => missingExec.cancel());
  await assert.rejects(missingExec.ready, /missing tools: nonexistent_tool/u);
  assert.equal(requests.length, 0);

  // 2. Real child emits structured <subagent_child>, forwards prompt/extension flags, preserves sibling sections, and excludes recursion.
  const opts = parentOptions(["--append-system-prompt", "append.md", "-e", gateExt], dir);
  const childExec = startChild({
    cwd: dir,
    provider: "mock",
    model: "test-model",
    thinking: "off",
    trusted: false,
    extensions: [packageRoot, ...opts.extensions],
    cliFlags: [...opts.flags, "--no-mcp"],
    activeTools: ["read", "sentinel"],
    requiredTools: ["read", "sentinel"],
    task: "Run gated workflow.",
  });
  t.after(() => childExec.cancel());
  await childExec.ready;
  childExec.run();
  const childRes = await childExec.done;
  assert.equal(childRes.status, "completed", childRes.report);
  const firstChildReq = requests[0];
  assert.ok(firstChildReq);
  assert.match(firstChildReq.text, /<subagent_child>[\s\S]*You are a child agent executing/u);
  assert.match(firstChildReq.text, /<gate_section>\\nLATE_SECTION_MARKER\\n<\/gate_section>/u);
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
  const { dir, requests, callTool } = await setupServer(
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
  const schemaOf = (name: string) => {
    const info = host.session.getAllTools().find((entry) => entry.name === name);
    assert.ok(info?.outputSchema, `missing outputSchema for ${name}`);
    return info.outputSchema;
  };

  // 1. Advertises <subagent_roles> on parent run.
  await host.session.prompt("Check active roles.");
  const parentReq = requests.find((r) => !r.isChild);
  assert.match(parentReq?.text ?? "", /<subagent_roles>[\s\S]*explorer \(fast\/reader-model/u);

  // 2. Single-communication-tool role (`tools: ["subagent_send"]`) omits `subagent_wait` instructions.
  const pingLaunch = await callTool(host.session, "subagent", {
    task: "SEND_ONLY_TASK",
    role: "PingOnly",
  });
  assert.ok(Check(schemaOf("subagent"), pingLaunch.structuredContent));
  const pingId = (pingLaunch.structuredContent as { id: string }).id;
  await callTool(host.session, "subagent_wait", { ids: [pingId], all: true });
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

  const askLaunch = await callTool(host.session, "subagent", { task: "ASK_MAIN_PORT" });
  const askId = (askLaunch.structuredContent as { id: string }).id;
  await questionArrived;
  await host.session.waitForIdle();

  const listed = await callTool(host.session, "subagent_list", {});
  assert.ok(Check(schemaOf("subagent_list"), listed.structuredContent));

  const sent = await callTool(host.session, "subagent_send", {
    to: askId,
    message: "PORT_IS_9090",
  });
  assert.ok(Check(schemaOf("subagent_send"), sent.structuredContent));

  const roleLaunch = await callTool(host.session, "subagent", {
    task: "Check lines.",
    role: "explorer",
  });
  const expId = (roleLaunch.structuredContent as { id: string }).id;
  await callTool(host.session, "subagent_wait", { ids: [askId, expId], all: true });
  await host.session.waitForIdle();

  await assert.rejects(
    callTool(host.session, "subagent_send", { to: askId, message: "TOO_LATE" }),
    /already finished \(completed\)/u,
  );

  // 4. /subagents snapshot, /subagents stop <id>, and subagent_cancel structuredContent.
  const sleepA = await callTool(host.session, "subagent", { task: "HOLD_SLEEP" });
  const sleepB = await callTool(host.session, "subagent", { task: "HOLD_SLEEP" });
  const sleepIdA = (sleepA.structuredContent as { id: string }).id;
  const sleepIdB = (sleepB.structuredContent as { id: string }).id;

  await host.session.prompt("/subagents");
  assert.match(host.notices.at(-1) ?? "", new RegExp(`${sleepIdA}  running`, "u"));

  await host.session.prompt(`/subagents stop ${sleepIdA}`);
  assert.match(host.notices.at(-1) ?? "", new RegExp(`^Stopped subagent ${sleepIdA}:`, "u"));

  const cancelledB = await callTool(host.session, "subagent_cancel", { id: sleepIdB });
  assert.ok(Check(schemaOf("subagent_cancel"), cancelledB.structuredContent));
  assert.equal(host.statuses.get("subagents"), undefined);

  // 5. Delegated usage entries are recorded on the parent session with role attribution.
  const usageEntries = host.session.sessionManager
    .getEntries()
    .filter((entry) => entry.type === "usage");
  assert.ok(usageEntries.some((entry) => entry.kind === "subagent" && entry.note === "explorer"));
  assert.ok(host.session.getSessionStats().cost > 0);
});

test("MCP, pending extension namespaces, and codemode (`only`) children uphold inherit, modify, and replace tool contracts", {
  timeout: 45_000,
}, async (t) => {
  let holdMcpLists = true;
  let releaseMcpList = () => {};
  const listGate = new Promise<void>((resolve) => {
    releaseMcpList = resolve;
  });
  let childAskedModel = () => {};
  const childAsked = new Promise<void>((resolve) => {
    childAskedModel = resolve;
  });
  const mcpCalls: Record<string, number> = { ping: 0, other: 0 };
  const directMcpCalls: Record<string, number> = { ping: 0, other: 0 };
  const resourceCalls: Record<string, number> = {};

  const { dir, baseUrl, requests, mcpCounts, callTool } = await setupServer(
    t,
    ({ isChild, toolCount, text }) => {
      if (!isChild) return "ok";
      if (text.includes("PLAIN_CODEMODE_NO_MCP")) return "No MCP needed.";
      if (text.includes("SELECTED_DIRECT_REPLACE_ROLE")) {
        return toolCount === 0
          ? { name: "mcp__direct_fixture__ping", arguments: {} }
          : "Selected direct MCP tool ran.";
      }
      if (text.includes("RESOURCE_REPLACE_ROLE")) {
        if (toolCount === 0) {
          return {
            name: "codemode",
            arguments: {
              code: "try { await describeNamespace('mcp__fixture'); } catch {} text('WAITED');",
            },
          };
        }
        if (toolCount === 1) {
          return {
            name: "codemode",
            arguments: {
              code: [
                "text(JSON.stringify(await tools.list_mcp_resources({})));",
                "try { await tools.read_mcp_resource({ server: 'fixture', uri: 'memo://one' }); } catch {}",
                "try { await tools.list_mcp_resource_templates({}); } catch {}",
                "try { await tools.mcp__fixture__ping({}); } catch {}",
              ].join(" "),
            },
          };
        }
        return "Resource-only replace role complete.";
      }
      childAskedModel();
      if (toolCount === 0) {
        return {
          name: "codemode",
          arguments: {
            code: [
              "text(await tools.lab__run({}));",
              "try { await tools.lab__write({}); } catch {}",
              "text(await tools.mcp__fixture__ping({}));",
              "try { await tools.mcp__fixture__other({}); } catch {}",
            ].join(" "),
          },
        };
      }
      return "Child reached pending extension and scoped MCP.";
    },
    {
      mcp: {
        tools: ["ping", "other"],
        resources: true,
        holdListsFrom: 1,
        onList: async (mcpPath) => {
          if (mcpPath === "/mcp" && holdMcpLists) await listGate;
        },
        onCall: (name, mcpPath) => {
          const target = mcpPath === "/mcp-direct" ? directMcpCalls : mcpCalls;
          target[name] = (target[name] ?? 0) + 1;
        },
        onResourceCall: (method) => {
          resourceCalls[method] = (resourceCalls[method] ?? 0) + 1;
        },
      },
    },
  );

  const labGateFile = join(dir, "lab-release.flag");
  const labCalledFile = join(dir, "lab-called.txt");
  const labBlockedFile = join(dir, "lab-blocked.txt");
  const labExt = join(dir, "lab-pending.ts");
  await writeFile(
    labExt,
    `import { existsSync, writeFileSync } from "node:fs";
     export default function(pi) {
       const ready = new Promise((resolve) => {
         const timer = setInterval(() => {
           if (!existsSync(${JSON.stringify(labGateFile)})) return;
           clearInterval(timer);
           for (const [name, out, text] of [
             ["lab__run", ${JSON.stringify(labCalledFile)}, "LAB_OK"],
             ["lab__write", ${JSON.stringify(labBlockedFile)}, "UNEXPECTED"],
           ]) {
             pi.registerTool({
               name,
               label: name,
               description: name,
               exposure: "codemode",
               namespace: { name: "lab", description: "Async lab namespace" },
               parameters: { type: "object", properties: {} },
               execute: async () => {
                 writeFileSync(out, text);
                 return { content: [{ type: "text", text }], details: {} };
               },
             });
           }
           resolve();
         }, 15);
         timer.unref();
       });
       pi.registerPendingNamespace({ name: "lab", description: "Async lab namespace" }, ready);
     }`,
  );
  await writeFile(
    join(dir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        fixture: { url: `${baseUrl}/mcp`, exposure: "codemode" },
        direct_fixture: { url: `${baseUrl}/mcp-direct`, exposure: "direct" },
      },
    }),
  );
  await writeFile(join(dir, "settings.json"), JSON.stringify({ codemode: { mode: "only" } }));

  const origArgv = process.argv;
  t.after(() => {
    process.argv = origArgv;
  });
  let parentToolCtx: ExtensionToolContext | undefined;
  const mcpParent = await createHostSession(t, dir, {
    extensions: [labExt, "builtin:codemode", "builtin:mcp"],
    extensionFactories: [
      { name: "codemode", builtin: true, factory: createCodemodeExtension({ mode: "only" }) },
      { name: "mcp", builtin: true, factory: createMcpExtension() },
      (pi) => {
        pi.registerTool({
          name: "capture_mcp_ctx",
          label: "Capture MCP",
          description: "Capture parent tool context",
          parameters: { type: "object", properties: {} } as never,
          async execute(_id, _params, _signal, _update, ctx) {
            parentToolCtx = ctx;
            return { content: [{ type: "text", text: "ok" }], details: {} };
          },
        });
      },
    ],
  });
  const directDeadline = Date.now() + 10_000;
  while (
    Date.now() < directDeadline &&
    !mcpParent.api.getAllTools().some((tool) => tool.name === "mcp__direct_fixture__ping")
  ) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  mcpParent.api.setActiveTools([
    "subagent",
    "subagent_send",
    "subagent_wait",
    "codemode",
    "capture_mcp_ctx",
  ]);
  await callTool(mcpParent.session, "capture_mcp_ctx", {});
  assert.ok(parentToolCtx);
  mcpParent.api.setActiveTools(["subagent", "subagent_send", "subagent_wait", "codemode"]);

  // 1. Plain `tools: ["codemode"]` replaces selection with only `codemode` and passes `--no-mcp`, completing while `/mcp` is held.
  const connectsBeforePlain = mcpCounts.initializes;
  process.argv = [process.execPath, "pi", "--tools", "subagent,codemode,mcp__direct_fixture__*"];
  const plainCodemodeLaunch = environment(mcpParent.api, parentToolCtx, "PLAIN_CODEMODE_NO_MCP", {
    name: "codemode-only",
    config: { tools: ["codemode"] },
  });
  assert.deepEqual(plainCodemodeLaunch.allowedTools, ["codemode"]);
  assert.deepEqual(plainCodemodeLaunch.cliFlags, ["--no-mcp"]);
  const plainChild = startChild(plainCodemodeLaunch);
  t.after(() => plainChild.cancel());
  await plainChild.ready;
  plainChild.run();
  assert.equal((await plainChild.done).status, "completed");
  assert.equal(mcpCounts.initializes, connectsBeforePlain);

  // 2. Modifier role preserves parent `--tools` bounds + pending namespaces (`lab` and held `fixture`) without blocking Turn 1.
  process.argv = [
    process.execPath,
    "pi",
    "-e",
    labExt,
    "--tools",
    "subagent,subagent_send,subagent_wait,codemode,lab__run,mcp__fixture__*",
  ];
  const modifierMcpLaunch = environment(mcpParent.api, parentToolCtx, "MODIFIER_PENDING_MCP", {
    name: "scoped-codemode",
    config: { tools: ["-mcp__fixture__other"] },
  });
  const mcpChild = startChild(modifierMcpLaunch);
  t.after(() => mcpChild.cancel());
  await mcpChild.ready;
  mcpChild.run();
  await childAsked;
  assert.equal(mcpCalls.ping, 0, "indirect MCP server still held at Turn 1");
  const codemodeChildReq = requests.find(
    (r) => r.isChild && r.text.includes("MODIFIER_PENDING_MCP"),
  );
  assert.ok(codemodeChildReq);
  assert.deepEqual(declaredTools(codemodeChildReq.raw), ["subagent_wait", "codemode"]);
  assert.match(codemodeChildReq.text, /<codemode>[\s\S]*subagent_send/u);
  assert.match(codemodeChildReq.text, /<codemode>[\s\S]*lab/u);
  assert.match(
    codemodeChildReq.text,
    /<subagent_child>[\s\S]*subagent_send[\s\S]*subagent_wait[\s\S]*<\/subagent_child>/u,
  );

  await writeFile(labGateFile, "ready");
  holdMcpLists = false;
  releaseMcpList();
  const mcpRes = await mcpChild.done;
  assert.equal(mcpRes.status, "completed", mcpRes.report);
  assert.equal(await readFile(labCalledFile, "utf8"), "LAB_OK");
  await assert.rejects(readFile(labBlockedFile, "utf8"), { code: "ENOENT" });
  assert.deepEqual(mcpCalls, { ping: 1, other: 0 });

  // 3. Plain `replace` roles naming an MCP server tool (`mcp__direct_fixture__ping`) or a resource tool (`list_mcp_resources`)
  //    expose only that named MCP tool while blocking unselected server and resource tools.
  while (
    Date.now() < directDeadline &&
    !mcpParent.api.getAllTools().some((tool) => tool.name === "list_mcp_resources")
  ) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  process.argv = [process.execPath, "pi"];
  const selectedDirectLaunch = environment(
    mcpParent.api,
    parentToolCtx,
    "SELECTED_DIRECT_REPLACE_ROLE",
    { name: "direct-ping", config: { tools: ["mcp__direct_fixture__ping"] } },
  );
  assert.deepEqual(selectedDirectLaunch.allowedTools, ["mcp__direct_fixture__ping"]);
  const selectedDirectChild = startChild(selectedDirectLaunch);
  t.after(() => selectedDirectChild.cancel());
  await selectedDirectChild.ready;
  selectedDirectChild.run();
  assert.equal((await selectedDirectChild.done).status, "completed");
  const selectedDirectReq = requests.find(
    (r) => r.isChild && r.text.includes("SELECTED_DIRECT_REPLACE_ROLE"),
  );
  assert.deepEqual(declaredTools(selectedDirectReq?.raw), ["mcp__direct_fixture__ping"]);
  assert.deepEqual(directMcpCalls, { ping: 1, other: 0 });

  const resourceOnlyLaunch = environment(mcpParent.api, parentToolCtx, "RESOURCE_REPLACE_ROLE", {
    name: "resource-lister",
    config: { tools: ["codemode", "list_mcp_resources"] },
  });
  assert.deepEqual(resourceOnlyLaunch.allowedTools, ["codemode", "list_mcp_resources"]);
  assert.deepEqual(resourceOnlyLaunch.cliFlags, [
    "--exclude-tools",
    "mcp__*,list_mcp_resource_templates,read_mcp_resource",
  ]);
  const resourceOnlyChild = startChild(resourceOnlyLaunch);
  t.after(() => resourceOnlyChild.cancel());
  await resourceOnlyChild.ready;
  resourceOnlyChild.run();
  assert.equal((await resourceOnlyChild.done).status, "completed");
  assert.equal(resourceCalls["resources/list"], 1);
  assert.equal(resourceCalls["resources/read"] ?? 0, 0);
  assert.equal(resourceCalls["resources/templates/list"] ?? 0, 0);
  assert.equal(mcpCalls.ping, 1);
});
