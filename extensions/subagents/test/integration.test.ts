import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type AgentSession,
  type AgentToolResult,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  type ExtensionAPI,
  type ExtensionUIContext,
  type InlineExtension,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { TUI_KEYBINDINGS, KeybindingsManager as TuiBindings } from "@earendil-works/pi-tui";
import { Check } from "typebox/value";
import { mockInspector } from "../../../scripts/card-assertions.ts";
import { record } from "../../../shared/agents/payload.ts";
import { environment } from "../index.ts";
import {
  CHILD_ENV,
  type DeliveryAck,
  type Progress,
  type Result,
  SUBAGENT_TOOL_NAMES,
  subagentChildBridge,
  subagentHostBridge,
} from "../src/bridge.ts";
import { type Launch, startChild } from "../src/runner.ts";

const subagentsPath = fileURLToPath(new URL("../index.ts", import.meta.url));
const childTest = { timeout: 30_000 };
const waitOptions = { timeout: 10_000 };

type ToolCall = {
  name: string;
  arguments: Record<string, unknown>;
  chunks?: { reasoning_content?: string; content: string }[];
};
type Step = string | ToolCall;
type Request = {
  model: string;
  tools: string[];
  text: string;
  toolCount: number;
  isChild: boolean;
};

function sseResponse(model: string, step: Step, id: number): string {
  const chunk = { id: "mock", object: "chat.completion.chunk", created: 1, model };
  const deltas =
    typeof step === "string"
      ? [{ content: step }]
      : [
          ...(step.chunks ?? []),
          {
            tool_calls: [
              {
                index: 0,
                id: `call-${id}`,
                type: "function",
                function: { name: step.name, arguments: JSON.stringify(step.arguments) },
              },
            ],
          },
        ];
  const finish_reason = typeof step === "string" ? "stop" : "tool_calls";
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
  return (
    deltas
      .map((part, index) => {
        const delta = index === 0 ? { role: "assistant", ...part } : part;
        return `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`;
      })
      .join("") +
    `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason }], usage })}\n\n` +
    "data: [DONE]\n\n"
  );
}

async function setupServer(
  t: TestContext,
  childStep: (request: Request) => Step = () => "ok",
  mcp?: (method: string, params: Record<string, unknown>) => Promise<unknown>,
) {
  const dir = await mkdtemp(join(tmpdir(), "pi-subagents-int-"));
  const argv = process.argv;
  const keys = ["PI_OFFLINE", "PI_CODING_AGENT_DIR", CHILD_ENV];
  const env = new Map(keys.map((key) => [key, process.env[key]]));
  process.argv = [process.execPath, "pi"];
  process.env.PI_OFFLINE = "1";
  process.env.PI_CODING_AGENT_DIR = dir;
  delete process.env[CHILD_ENV];
  t.after(async () => {
    process.argv = argv;
    for (const [key, value] of env) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });

  const requests: Request[] = [];
  let pending: { token: string; call: ToolCall } | undefined;
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    const body = await json(req);
    if (req.url === "/mcp" && mcp) {
      const { id, method, params } = body as {
        id?: number;
        method: string;
        params: Record<string, unknown>;
      };
      if (id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const result = await mcp(method, params);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      return;
    }
    const { model, messages, tools } = body as {
      model: string;
      messages: { role: string }[];
      tools?: { function: { name: string } }[];
    };
    const text = JSON.stringify(messages);
    const request = {
      model,
      text,
      isChild: text.includes("<subagent_child>"),
      tools: tools?.map((tool) => tool.function.name) ?? [],
      toolCount: messages.filter((message) => message.role === "tool").length,
    };
    requests.push(request);
    let step: Step = "ok";
    if (request.isChild) step = childStep(request);
    else if (pending && text.includes(pending.token)) {
      step = pending.call;
      pending = undefined;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sseResponse(model, step, requests.length));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const provider = (id: string) => ({
    baseUrl: `${baseUrl}/v1`,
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
        cost: { input: 1000, output: 2000, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  });
  const providers = { mock: provider("test-model"), fast: provider("reader-model") };
  await writeFile(join(dir, "models.json"), JSON.stringify({ providers }));

  // Drive the root through real model turns so waits, wake-ups and boundary delivery run normally.
  async function callTool(session: AgentSession, name: string, args: Record<string, unknown> = {}) {
    const token = `__CALL_${requests.length}__`;
    pending = { token, call: { name, arguments: args } };
    let result: AgentToolResult<unknown> | undefined;
    let isError = false;
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "tool_execution_end" && event.toolName === name) {
        result = event.result as AgentToolResult<unknown>;
        isError = event.isError;
      }
    });
    try {
      await session.prompt(token);
      await session.waitForIdle();
    } finally {
      unsubscribe();
      pending = undefined;
    }
    assert.ok(result, `Expected tool execution for ${name}`);
    if (isError) throw new Error(JSON.stringify(result.content));
    if (name === "subagent_wait") return result.details;
    const schema = session.getToolDefinition(name)?.outputSchema;
    assert.ok(schema && Check(schema, result.structuredContent), `Invalid output for ${name}`);
    return result.structuredContent;
  }

  async function delegate(session: AgentSession, task: string, role?: string) {
    const result = await callTool(session, "subagent", { task, role });
    assert.ok(record(result) && typeof result.id === "string");
    return result.id;
  }

  return { dir, baseUrl, requests, callTool, delegate };
}

function codemodeOnly(): InlineExtension {
  return { name: "codemode", builtin: true, factory: createCodemodeExtension({ mode: "only" }) };
}

async function createHostSession(
  t: TestContext,
  dir: string,
  options: {
    mode?: "tui" | "rpc" | "print" | "json";
    setWidget?: ExtensionUIContext["setWidget"];
    extensions?: string[];
    factories?: InlineExtension[];
    sessionManager?: SessionManager;
  } = {},
) {
  let api: ExtensionAPI | undefined;
  const runtime = await createAgentSessionRuntime(
    async ({ cwd, agentDir, sessionManager }) => {
      const modelRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
        modelsStorePath: join(agentDir, "catalog.json"),
        refreshOnCreate: false,
        allowModelNetwork: false,
      });
      const model = modelRuntime.getModel("mock", "test-model");
      assert.ok(model);
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        modelRuntime,
        settingsManager: SettingsManager.inMemory(),
        resourceLoaderOptions: {
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          extensionFactories: [
            ...(options.factories ?? []),
            (pi) => {
              api = pi;
            },
          ],
          additionalExtensionPaths: [subagentsPath, ...(options.extensions ?? [])],
        },
      });
      const created = await createAgentSessionFromServices({ services, sessionManager, model });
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
  const { session } = runtime;
  const notices: string[] = [];
  const statuses = new Map<string, string>();
  await session.bindExtensions({
    mode: options.mode ?? "rpc",
    uiContext: {
      ...session.extensionRunner.getUIContext(),
      ...(options.setWidget && { setWidget: options.setWidget }),
      notify: (message) => notices.push(message),
      setStatus(key, text) {
        if (text === undefined) statuses.delete(key);
        else statuses.set(key, text);
      },
    },
  });
  assert.ok(api);
  const ctx = session.extensionRunner.createToolContext("test", undefined);
  return { runtime, session, api, ctx, notices, statuses };
}

function exclusions(launch: Launch) {
  const flags = launch.cliFlags ?? [];
  const index = flags.indexOf("--exclude-tools");
  return index < 0 ? [] : (flags[index + 1]?.split(",") ?? []);
}

function launchOptions(cwd: string, activeTools: string[]): Launch {
  return {
    cwd,
    provider: "mock",
    model: "test-model",
    thinking: "off",
    trusted: false,
    extensions: [],
    cliFlags: ["--no-mcp"],
    activeTools,
    requiredTools: activeTools,
    task: "Do the work.",
  };
}

async function runChild(t: TestContext, launch: Launch) {
  const child = startChild(launch);
  t.after(() => child.cancel());
  await child.ready;
  child.run();
  return child.done;
}

async function completeChild(t: TestContext, launch: Launch) {
  const result = await runChild(t, launch);
  assert.equal(result.status, "completed", result.report);
}

test("inheritance keeps indirect tools and pending namespaces within parent CLI bounds", async (t) => {
  const { dir } = await setupServer(t);
  const extra = join(dir, "extra.ts");
  await writeFile(
    extra,
    `export default function(pi) {
    pi.registerTool({
      name: "deferred_helper", label: "Deferred", description: "Indirect", exposure: "deferred",
      parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: {} }),
    });
  }`,
  );
  const { api, ctx } = await createHostSession(t, dir, {
    extensions: [extra, "builtin:tool-search"],
    factories: [{ name: "tool-search", builtin: true, factory: createToolSearchExtension() }],
  });
  const pending = new Promise<void>(() => {});
  api.registerPendingNamespace({ name: "lab", description: "Async lab tools" }, pending);
  api.registerPendingNamespace({ name: "mcp__slow", description: "Slow MCP" }, pending);
  api.setActiveTools(["read", "tool_search", "subagent"]);
  const inherit = environment(api, ctx, "Inspect repo.");
  assert.equal(inherit.allowedTools, undefined);
  assert.ok(inherit.extensions.includes(extra));
  assert.ok(inherit.extensions.includes("builtin:tool-search"));
  assert.ok(inherit.extensions.includes("builtin:mcp"));
  assert.ok(inherit.requiredTools.includes("deferred_helper"));
  assert.ok(!inherit.activeTools.includes("deferred_helper"));
  for (const name of ["write", "subagent", "subagent_cancel", "subagent_list"]) {
    assert.ok(exclusions(inherit).includes(name), name);
  }

  const role = { name: "trimmed", config: { tools: ["-mcp__slow__ping"] } };
  const modify = environment(api, ctx, "Inspect repo.", role);
  assert.equal(modify.allowedTools, undefined);
  assert.ok(exclusions(modify).includes("mcp__slow__ping"));
  const allowed = ["read", "tool_search", "subagent", "lab__read", "mcp__slow__ping"];
  process.argv.push("--tools", allowed.join(","));
  assert.deepEqual(environment(api, ctx, "Inspect repo.").allowedTools, allowed);
  const dropped = environment(api, ctx, "Inspect repo.", role);
  assert.ok(dropped.cliFlags?.includes("--no-mcp"));
  assert.ok(!dropped.extensions.includes("builtin:mcp"));

  for (const tools of [["read"], []]) {
    const replace = environment(api, ctx, "Inspect repo.", { name: "reader", config: { tools } });
    assert.deepEqual(replace.allowedTools, tools);
    assert.ok(replace.cliFlags?.includes("--no-mcp"));
  }
  process.argv = [process.execPath, "pi", "-ne", "--no-mcp", "-e", "npm:@example/tools"];
  const restricted = environment(api, ctx, "Inspect repo.");
  assert.deepEqual(restricted.extensions, ["npm:@example/tools"]);
  assert.ok(restricted.cliFlags?.includes("--no-extensions"));
  assert.ok(restricted.cliFlags?.includes("--no-mcp"));
});

test("a pending MCP server alone cannot enable MCP without a selected or indirect tool", async (t) => {
  const { dir } = await setupServer(t);
  const { api, ctx } = await createHostSession(t, dir);
  api.registerPendingNamespace(
    { name: "mcp__slow", description: "Slow MCP" },
    new Promise<void>(() => {}),
  );
  api.setActiveTools(["read", "subagent"]);
  const launch = environment(api, ctx, "Read.");
  assert.ok(launch.cliFlags?.includes("--no-mcp"));
  assert.ok(!launch.extensions.includes("builtin:mcp"));
});

test(
  "the host bridge honors CLI restrictions, reports block transitions and resets progress on wake",
  childTest,
  async (t) => {
    const { dir, requests } = await setupServer(t, ({ toolCount, text }) => {
      if (toolCount === 0)
        return {
          name: "worker_post",
          arguments: {},
          chunks: [
            { reasoning_content: "PRIVATE_THOUGHT", content: "Sending" },
            { reasoning_content: "PRIVATE_THOUGHT", content: " now." },
          ],
        };
      return text.includes("FOLLOW_UP") ? "Confirmed." : "Posted.";
    });
    const gate = join(dir, "gate.ts");
    const append = join(dir, "append.md");
    await writeFile(append, "APPEND_FILE_MARKER");
    await writeFile(
      gate,
      `export default function(pi) {
    pi.on("before_agent_start", (event) => {
      event.systemPromptOptions.sections.gate_section = "LATE_SECTION_MARKER";
    });
    pi.registerTool({
      name: "worker_post", label: "Post", description: "Managed tool",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: "POSTED_OK" }], details: {} }),
    });
  }`,
    );
    const { api, ctx } = await createHostSession(t, dir);
    api.setActiveTools(["read", "subagent", "subagent_send", "subagent_wait"]);
    process.argv.push("--tools", "read,subagent", "--append-system-prompt", append, "-e", gate);
    const role = {
      name: "quiet-worker",
      config: { tools: ["-read", "-worker_post"] },
    };
    await writeFile(
      join(dir, "subagents.json"),
      JSON.stringify({ roles: { [role.name]: role.config } }),
    );
    const request = {
      task: "Post.",
      role: role.name,
      includeTools: ["worker_post"],
      omitTools: ["coordinator"],
      extraExtensions: [subagentsPath],
    };
    const launch = () => environment(api, ctx, request.task, role, { ...request, managed: true });
    const allowed = launch();
    assert.deepEqual(allowed.activeTools, ["worker_post"]);
    assert.deepEqual(allowed.requiredTools, ["worker_post"]);
    assert.deepEqual(allowed.allowedTools, ["read", "subagent", "worker_post"]);
    assert.ok(!exclusions(allowed).includes("worker_post"));
    assert.ok(allowed.cliFlags?.includes("--no-mcp"));
    const host = subagentHostBridge.acquire(api.events);
    assert.equal(subagentChildBridge.tryAcquire(api.events), undefined);
    const reports: Result[] = [];
    const updates: Progress[] = [];
    const worker = await host.spawn(
      {
        ...request,
        onProgress() {
          if (worker.progress) updates.push(worker.progress);
        },
        onIdle: (result) => reports.push(result),
      },
      ctx,
    );
    t.after(() => worker.cancel());
    await t.waitFor(() => assert.equal(reports.length, 1), waitOptions);
    const [first, second] = requests;
    assert.ok(first && second);
    assert.match(first.text, /<subagent_child>[\s\S]*Operate strictly within your assigned scope/u);
    assert.doesNotMatch(first.text, /You are a subagent executing/u);
    assert.match(first.text, /<gate_section>\\nLATE_SECTION_MARKER\\n<\/gate_section>/u);
    assert.match(first.text, /APPEND_FILE_MARKER/u);
    assert.deepEqual(first.tools, ["worker_post"]);
    assert.match(second.text, /POSTED_OK/u);
    assert.deepEqual(
      updates.filter((update) => update.phase).map(({ requests, phase }) => [requests, phase]),
      [
        [1, "thinking"],
        [1, "responding"],
        [2, "responding"],
      ],
    );
    const running = updates.find((update) => update.activity?.running);
    assert.equal(running?.partial, "Sending now.");
    assert.equal(running?.phase, undefined);
    assert.doesNotMatch(JSON.stringify(updates), /PRIVATE_THOUGHT|POSTED_OK/u);
    assert.equal(worker.progress, undefined);

    const acks: DeliveryAck[] = [];
    updates.length = 0;
    worker.deliver("FOLLOW_UP", (ack) => acks.push(ack));
    await t.waitFor(() => assert.equal(reports.length, 2), waitOptions);
    assert.deepEqual(acks, [{ accepted: true }]);
    assert.deepEqual(updates[0], {
      requests: 1,
      tokens: 0,
      activity: { total: 0, running: 0, entries: [] },
    });
    assert.deepEqual(reports, [
      { status: "completed", report: "Posted.", requests: 2, tokens: 30 },
      { status: "completed", report: "Confirmed.", requests: 1, tokens: 15 },
    ]);

    process.argv.push("-xt", "worker_*");
    const blocked = launch();
    assert.ok(exclusions(blocked).includes("worker_*"));
    const before = requests.length;
    await assert.rejects(host.spawn(request, ctx), /missing tools: worker_post/u);
    assert.equal(requests.length, before, "no model turn before required tools are available");
  },
);

test("codemode-only delegation advertises roles only in persistent sessions", async (t) => {
  const { dir, requests } = await setupServer(t);
  await writeFile(
    join(dir, "subagents.json"),
    JSON.stringify({
      roles: { explorer: { description: "Fast search", tools: ["read"] } },
    }),
  );
  for (const mode of ["tui", "print"] as const) {
    const { session } = await createHostSession(t, dir, {
      mode,
      extensions: ["builtin:codemode"],
      factories: [codemodeOnly()],
    });
    session.setActiveToolsByName([...session.getActiveToolNames(), "codemode"]);
    await session.prompt(`Codemode ${mode}`);
    const req = requests.at(-1);
    assert.ok(req);
    if (mode === "tui") {
      assert.deepEqual(req.tools, ["subagent_wait", "codemode"]);
      assert.match(req.text, /<codemode>[\s\S]*subagent/u);
      assert.match(req.text, /<subagent_roles>[\s\S]*- explorer \(tools: read\): Fast search/u);
    } else assert.doesNotMatch(req.text, /<subagent_roles>/u);
  }
});

test("headless resume hides and rejects delegation without losing the persistent selection", async (t) => {
  const { dir, requests, callTool } = await setupServer(t);
  const store = join(dir, "sessions");
  const manager = SessionManager.create(dir, store);
  const file = manager.getSessionFile();
  assert.ok(file);
  const initial = await createHostSession(t, dir, { mode: "tui", sessionManager: manager });
  await initial.session.prompt("Start in tui");
  for (const mode of ["print", "json", "tui"] as const) {
    const { session } = await createHostSession(t, dir, {
      mode,
      sessionManager: SessionManager.open(file, store),
    });
    for (const name of SUBAGENT_TOOL_NAMES)
      assert.ok(session.getActiveToolNames().includes(name), name);
    if (mode === "tui") {
      assert.match(
        session.systemPrompt,
        /- subagent: Delegate an independent task to a background subagent/u,
      );
      assert.match(
        session.systemPrompt,
        /Proactively identify a natural division of responsibilities/u,
      );
      continue;
    }
    assert.doesNotMatch(session.systemPrompt, /- subagent:/u);
    assert.doesNotMatch(
      session.systemPrompt,
      /Proactively identify a natural division of responsibilities/u,
    );
    const before = requests.length;
    await assert.rejects(
      callTool(session, "subagent", { task: "x" }),
      /Background subagents require tui or rpc mode/u,
    );
    const req = requests[before];
    assert.ok(req && !req.tools.includes("subagent"));
  }
});

test("shutdown before the first launch rejects late ordinary and managed spawns", async (t) => {
  const { dir } = await setupServer(t);
  const { runtime, session, api, ctx } = await createHostSession(t, dir);
  const tool = session.getToolDefinition("subagent");
  assert.ok(tool);
  const bridge = subagentHostBridge.acquire(api.events);
  // Freeze live getters before Pi invalidates the session, to exercise the extension's own guard.
  const late = { ...ctx, tools: ctx.tools, executeTool: ctx.executeTool };
  await runtime.dispose();
  const closed = /The owning session has ended\./u;
  await assert.rejects(tool.execute("late", { task: "late" }, undefined, undefined, late), closed);
  await assert.rejects(bridge.spawn({ task: "late" }, late), closed);
});

test(
  "an empty final answer fails with the last assistant summary, usage and tool activity",
  childTest,
  async (t) => {
    const { dir, requests } = await setupServer(t, ({ toolCount }) =>
      toolCount === 0
        ? {
            name: "write",
            arguments: { path: "mod.txt", content: "v1" },
            chunks: [{ content: "Patched mod.txt; verifying next." }],
          }
        : "",
    );
    const result = await runChild(t, launchOptions(dir, ["write"]));
    assert.equal(result.status, "failed");
    assert.match(result.report, /No final answer/u);
    assert.equal(requests.length, 2);
    assert.equal(result.requests, 2);
    assert.equal(result.tokens, 30);
    assert.match(result.report, /Patched mod\.txt; verifying next\./u);
    assert.match(result.report, /- write mod\.txt/u);
  },
);

test("a real child reaps its running shell when the owning process disappears", {
  ...childTest,
  skip: process.platform === "win32",
}, async (t) => {
  const { dir } = await setupServer(t, () => ({
    name: "bash",
    arguments: { command: "echo $$ > shell.pid && sleep 60" },
  }));
  const runner = new URL("../src/runner.ts", import.meta.url).href;
  const launch = launchOptions(dir, ["bash"]);
  const owner = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `
    import { startChild } from ${JSON.stringify(runner)};
    const exec = startChild(${JSON.stringify(launch)});
    await exec.ready;
    exec.run();
    await exec.done;
  `,
    ],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  const exited = once(owner, "close");
  t.after(async () => {
    owner.kill("SIGKILL");
    await exited;
  });
  const pid = await t.waitFor(async () => {
    const pid = Number(await readFile(join(dir, "shell.pid"), "utf8"));
    assert.ok(pid > 0);
    return pid;
  }, waitOptions);
  owner.kill("SIGKILL");
  await exited;
  await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }), waitOptions);
});

test(
  "delegation applies the role's model, prompt and tools and records attributed usage",
  childTest,
  async (t) => {
    const { dir, requests, delegate, callTool } = await setupServer(t);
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
        },
      }),
    );
    const { session } = await createHostSession(t, dir, { mode: "tui" });
    const id = await delegate(session, "Check lines.", "explorer");
    await callTool(session, "subagent_wait", { ids: [id], all: true });
    assert.match(requests[0]?.text ?? "", /<subagent_roles>[\s\S]*explorer \(fast\/reader-model/u);
    const child = requests.find((request) => request.isChild);
    assert.ok(child);
    assert.equal(child.model, "reader-model");
    assert.equal(child.text.includes(id), false);
    assert.match(
      child.text,
      /Messages from the parent \(\\"main\\"\) refine or redirect your assignment\./u,
    );
    assert.match(child.text, /Cite exact lines\./u);
    assert.deepEqual(child.tools, ["read", "grep"]);
    const usage = session.sessionManager
      .getEntries()
      .find((entry) => entry.type === "usage" && entry.kind === "subagent");
    assert.ok(usage?.type === "usage");
    assert.equal(usage.note, "explorer");
    assert.equal(usage.provider, "fast");
    assert.equal(usage.model, "reader-model");
    assert.ok(usage.usage.cost.total > 0);
  },
);

test(
  "scoped waits isolate one-way messages from a live two-way exchange and reject late sends",
  childTest,
  async (t) => {
    const { dir, requests, delegate, callTool } = await setupServer(t, ({ text, toolCount }) => {
      if (text.includes("SEND_ONLY_TASK")) {
        return toolCount === 0
          ? { name: "subagent_send", arguments: { message: "ONE_WAY_PING" } }
          : "Ping finished.";
      }
      if (toolCount === 0) return { name: "subagent_send", arguments: { message: "NEED_PORT" } };
      if (!text.includes("PORT_IS_9090"))
        return { name: "subagent_wait", arguments: { timeoutSeconds: 30 } };
      return "Configured port 9090.";
    });
    await writeFile(
      join(dir, "subagents.json"),
      JSON.stringify({ roles: { PingOnly: { tools: ["subagent_send"] } } }),
    );
    const { session, notices } = await createHostSession(t, dir);
    const waitForMessage = async (text: string) => {
      await t.waitFor(
        () =>
          assert.ok(
            session.messages.some(
              (message) =>
                message.role === "custom" &&
                message.customType === "subagent:message" &&
                String(message.content).includes(text),
            ),
          ),
        waitOptions,
      );
      await session.waitForIdle();
    };
    const ask = await delegate(session, "ASK_MAIN_PORT");
    await waitForMessage("NEED_PORT");
    const ping = await delegate(session, "SEND_ONLY_TASK", "PingOnly");
    await waitForMessage("ONE_WAY_PING");
    await callTool(session, "subagent_wait", { ids: [ping], all: true });
    const pingRequest = requests.find(
      (request) => request.isChild && request.text.includes("SEND_ONLY_TASK"),
    );
    assert.ok(pingRequest);
    assert.deepEqual(pingRequest.tools, ["subagent_send"]);
    assert.match(pingRequest.text, /Use subagent_send to message the parent/u);
    assert.doesNotMatch(pingRequest.text, /subagent_wait/u);
    const listed = await callTool(session, "subagent_list");
    assert.ok(record(listed) && Array.isArray(listed.agents));
    assert.deepEqual(listed.agents, [
      { id: ask, elapsedMs: listed.agents[0]?.elapsedMs, task: "ASK_MAIN_PORT" },
    ]);
    await session.prompt("/subagents");
    assert.match(
      notices.at(-1) ?? "",
      new RegExp(
        `^Subagents · 1 running\\n\\n${ask}  running  \\d+s · … subagent_wait\\n  ASK_MAIN_PORT$`,
        "u",
      ),
    );
    assert.deepEqual(
      await callTool(session, "subagent_send", { to: ask, message: "PORT_IS_9090" }),
      { to: ask },
    );
    await callTool(session, "subagent_wait", { ids: [ask, ping], all: true });
    assert.ok(
      session.messages.some(
        (message) =>
          message.role === "custom" && String(message.content).includes("Configured port 9090."),
      ),
    );
    await assert.rejects(
      callTool(session, "subagent_send", { to: ask, message: "TOO_LATE" }),
      /already finished \(completed\)/u,
    );
  },
);

test(
  "/subagents follows live activity and selection without waking or stopping children",
  childTest,
  async (t) => {
    initTheme("dark");
    const { dir, requests, callTool, delegate } = await setupServer(t, ({ toolCount }) => ({
      name: "bash",
      arguments: { command: ["true", "cat sample.txt; exit 7"][toolCount] ?? "sleep 30" },
      ...(toolCount === 1 ? { chunks: [{ content: "**Checking** retry path." }] } : {}),
    }));
    await writeFile(join(dir, "sample.txt"), "TOOL_STDOUT_MARKER\n");
    const view = mockInspector(
      new TuiBindings(TUI_KEYBINDINGS, {
        "tui.select.up": "k",
        "tui.select.down": "j",
        "tui.select.confirm": "v",
        "tui.select.cancel": "q",
      }),
    );
    const { session, statuses, notices } = await createHostSession(t, dir, {
      mode: "tui",
      setWidget: view.setWidget,
    });
    const parentRequests = () => requests.filter((request) => !request.isChild).length;
    const first = await delegate(session, "First sleeper");
    const beforeOpening = parentRequests();
    const inspecting = session.prompt("/subagents");
    await t.waitFor(() => assert.ok(view.render().includes(`› ${first.slice(0, 8)}`)), waitOptions);
    assert.equal(parentRequests(), beforeOpening);
    await writeFile(join(dir, "subagents.json"), JSON.stringify({ roles: { reviewer: {} } }));
    const second = await delegate(
      session,
      `Second 行 é\u001b[31m\u202e\n sleeper ${"Inspect context carefully. ".repeat(12)}`,
      "reviewer",
    );
    assert.equal(statuses.get("subagents"), "subagents: 2 running");
    assert.ok(view.counts().renders > 0);
    const before = parentRequests();
    const messages = session.messages.length;
    const list = view.render();
    assert.match(list, /^Subagents ─+ 2 running ──\n› /u);
    assert.match(list, /\n {4}First sleeper\n {4}.+\n\n {2}\w{8} · reviewer/u);
    assert.match(
      list,
      /\n {4}Second 行 é\uFFFD sleeper .+\n {4}.+\nq close · v view · k\/j select/u,
    );
    await t.waitFor(() => assert.match(view.render(), /3 turns · \d+s/u), waitOptions);
    view.key("k");
    const selected = `› ${second.slice(0, 8)} · reviewer`;
    view.terminal.rows = 20;
    assert.ok(view.render().includes(selected));
    assert.match(view.render(), /k\/j select · 2\/2/u);
    view.key("\u001b[H");
    assert.match(view.render(), /First sleeper[\s\S]*k\/j select · 1\/2/u);
    view.key("\u001b[F");
    view.terminal.rows = 30;
    assert.ok(view.render(20).includes(`› ${second.slice(0, 8)}`));
    view.key("j");
    assert.ok(view.render().includes(`› ${first.slice(0, 8)}`));
    view.key("j");
    view.key("\r");
    assert.ok(!view.render().includes(second));
    view.key("v");
    view.terminal.rows = 24;
    await t.waitFor(() => assert.match(view.render(), /… bash sleep 30/u), waitOptions);
    assert.match(view.render(), /✗ bash cat sample.*exit 7 — Command exited with code 7/u);
    view.terminal.rows = 40;
    const detail = view.render();
    assert.ok(detail.includes(second) && !detail.includes("First sleeper"));
    assert.match(detail, /running · \d+s ──\nreviewer · 3 turns · 45 tokens/u);
    const later = Date.now() + 75_000;
    const clock = t.mock.method(Date, "now", () => later);
    assert.match(view.render(28), /^\w{8} +running · 1m\d+s/u);
    clock.mock.restore();
    assert.match(
      detail,
      /Recent activity\n {2}… bash sleep 30\n {2}✗ bash cat sample\.txt; exit 7 — Command exited with code 7\n {2}✓ bash true\nTask\nSecond 行 é\uFFFD sleeper [\s\S]*\nLatest output\nChecking retry path\./u,
    );
    view.terminal.rows = 15;
    for (const width of [1, 20, 120]) view.render(width);
    view.key("j");
    assert.ok(view.render().includes("Subagent ·"));
    assert.doesNotMatch(view.render(), /45 tokens/u);
    view.key("\u001b[F");
    assert.match(view.render(), /Checking retry path\./u);
    assert.ok(view.render().includes(second));
    view.key("\u001b[5~");
    assert.doesNotMatch(view.render(), /Checking retry path\./u);
    view.key("\u001b[6~");
    assert.match(view.render(), /Checking retry path\./u);
    view.key("\u001b[H");
    assert.ok(view.render().includes(second.slice(0, 8)));
    view.key("q");
    assert.equal(view.counts().closed, 0);
    assert.ok(view.render().includes(selected));
    await session.prompt(`/subagents stop ${first}`);
    assert.ok(notices.at(-1)?.startsWith(`Stopped subagent ${first}:`));
    assert.equal(statuses.get("subagents"), "subagents: 1 running");
    assert.ok(view.render().includes(selected));
    view.key("q");
    await inspecting;
    assert.equal(parentRequests(), before);
    assert.equal(session.messages.length, messages);
    const afterClose = view.counts();
    assert.equal(afterClose.closed, 1);
    const cancelled = await callTool(session, "subagent_cancel", { id: second });
    assert.ok(record(cancelled));
    assert.equal(cancelled.status, "cancelled");
    assert.match(String(cancelled.report), /bash cat sample\.txt; exit 7 \(error\)/u);
    for (const request of requests.filter((request) => !request.isChild)) {
      assert.doesNotMatch(request.text, /TOOL_STDOUT_MARKER|Command exited with code/u);
    }
    assert.deepEqual(view.counts(), afterClose);
    assert.equal(statuses.get("subagents"), undefined);
    await session.prompt("/subagents");
    assert.equal(notices.at(-1), "No subagents running.");
  },
);

test(
  "/subagents keeps a finished selection until navigation and closes on shutdown",
  childTest,
  async (t) => {
    const { dir, delegate, callTool } = await setupServer(t, ({ text }) =>
      text.includes("FINISH_CHILD")
        ? "Final report."
        : { name: "subagent_wait", arguments: { timeoutSeconds: 30 } },
    );
    const view = mockInspector();
    const { runtime, session, statuses } = await createHostSession(t, dir, {
      mode: "tui",
      setWidget: view.setWidget,
    });
    const first = await delegate(session, "First");
    const second = await delegate(session, "Second");
    const inspecting = session.prompt("/subagents");
    await t.waitFor(() => assert.ok(view.render().includes(`› ${first.slice(0, 8)}`)), waitOptions);
    view.key("\r");
    await t.waitFor(() => assert.match(view.render(), /… subagent_wait/u), waitOptions);
    const before = view.counts().renders;
    await callTool(session, "subagent_send", { to: first, message: "Continue waiting." });
    await t.waitFor(() => {
      assert.ok(view.counts().renders > before);
      assert.match(view.render(), /… subagent_wait\s+✓ subagent_wait/u);
    }, waitOptions);
    view.key("\u001b");
    await callTool(session, "subagent_send", { to: first, message: "FINISH_CHILD" });
    await t.waitFor(
      () => assert.equal(statuses.get("subagents"), "subagents: 1 running"),
      waitOptions,
    );
    await session.waitForIdle();
    view.key("\r");
    const finished = view.render();
    assert.ok(finished.includes(first) && !finished.includes(second));
    assert.match(finished, /completed/u);
    assert.match(finished, /completed · \d+s ──\n3 turns · 45 tokens/u);
    assert.match(finished, /Report\nFinal report\./u);
    assert.doesNotMatch(finished, /Recent activity|Processing/u);
    const later = Date.now() + 60_000;
    const clock = t.mock.method(Date, "now", () => later);
    assert.equal(view.render(), finished);
    clock.mock.restore();
    view.key("\u001b");
    view.key("\u001b[B");
    view.key("\r");
    assert.ok(view.render().includes(second));
    await runtime.dispose();
    await inspecting;
    assert.equal(view.counts().closed, 1);
  },
);

async function mcpFixture(
  t: TestContext,
  childStep: (request: Request) => Step,
  exposure = "codemode",
) {
  const calls: string[] = [];
  let release = () => {};
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.after(release);
  const { dir, baseUrl, requests } = await setupServer(t, childStep, async (method, params) => {
    calls.push(method === "tools/call" ? `call:${params.name}` : method);
    switch (method) {
      case "initialize":
        return {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "fixture", version: "1" },
        };
      case "tools/list":
        await ready;
        return {
          tools: ["ping", "other"].map((name) => ({
            name,
            description: `Local ${name}`,
            inputSchema: { type: "object", properties: {} },
          })),
        };
      case "tools/call":
        return { content: [{ type: "text", text: "PONG" }] };
      case "resources/list":
        return { resources: [{ uri: "memo://one", name: "one" }] };
      case "resources/templates/list":
        return { resourceTemplates: [] };
      case "resources/read":
        return { contents: [{ uri: "memo://one", text: "RESOURCE_BODY" }] };
      default:
        return {};
    }
  });
  await writeFile(
    join(dir, "mcp.json"),
    JSON.stringify({
      mcpServers: { fixture: { url: `${baseUrl}/mcp`, exposure } },
    }),
  );
  await writeFile(join(dir, "settings.json"), JSON.stringify({ codemode: { mode: "only" } }));
  const { api, ctx } = await createHostSession(t, dir, {
    extensions: ["builtin:codemode", "builtin:mcp"],
    factories: [codemodeOnly(), { name: "mcp", builtin: true, factory: createMcpExtension() }],
  });
  api.setActiveTools(["subagent", "subagent_send", "subagent_wait", "codemode"]);
  const available = (name: string) =>
    t.waitFor(
      () =>
        assert.ok(
          api.getAllTools().some((tool) => tool.name === name),
          name,
        ),
      waitOptions,
    );
  return { api, ctx, dir, requests, calls, release, available };
}

test(
  "a codemode-only replacement avoids even connecting to inherited MCP servers",
  childTest,
  async (t) => {
    const { api, ctx, calls } = await mcpFixture(t, () => "No MCP needed.");
    await t.waitFor(() => assert.ok(calls.includes("tools/list")), waitOptions);
    process.argv.push("--tools", "subagent,codemode,mcp__fixture__*");
    const launch = environment(api, ctx, "Work.", {
      name: "local",
      config: { tools: ["codemode"] },
    });
    assert.deepEqual(launch.allowedTools, ["codemode"]);
    assert.ok(launch.cliFlags?.includes("--no-mcp"));
    const before = calls.length;
    await completeChild(t, launch);
    assert.ok(!calls.slice(before).includes("initialize"));
  },
);

test(
  "a modifier preserves pending extension and MCP access without blocking the first turn or widening selection",
  childTest,
  async (t) => {
    const { api, ctx, dir, requests, calls, release } = await mcpFixture(t, ({ toolCount }) =>
      toolCount === 0
        ? {
            name: "codemode",
            arguments: {
              code: `
      text(await tools.lab__run({}));
      try { await tools.lab__write({}); } catch {}
      text(await tools.mcp__fixture__ping({}));
      try { await tools.mcp__fixture__other({}); } catch {}
    `,
            },
          }
        : "Done.",
    );
    const extension = join(dir, "pending.ts");
    await writeFile(
      extension,
      `import { existsSync, appendFileSync } from "node:fs";
    import { setTimeout } from "node:timers/promises";
    export default function(pi) {
      const namespace = { name: "lab", description: "Async lab namespace" };
      const ready = (async () => {
        while (!existsSync("lab-ready")) await setTimeout(15);
        for (const name of ["lab__run", "lab__write"]) {
          pi.registerTool({
            name, label: name, description: name, exposure: "codemode", namespace,
            parameters: { type: "object", properties: {} },
            execute: async () => {
              appendFileSync("lab-calls", name);
              return { content: [{ type: "text", text: name }], details: {} };
            },
          });
        }
      })();
      pi.registerPendingNamespace(namespace, ready);
    }`,
    );
    process.argv.push(
      "-e",
      extension,
      "--tools",
      "subagent,subagent_send,subagent_wait,codemode,lab__run,mcp__fixture__*",
    );
    const launch = environment(api, ctx, "Use pending tools.", {
      name: "scoped",
      config: { tools: ["-mcp__fixture__other"] },
    });
    const child = startChild(launch);
    t.after(() => child.cancel());
    await child.ready;
    child.run();
    await t.waitFor(() => assert.ok(requests.length), waitOptions);
    const first = requests[0];
    assert.ok(first);
    assert.deepEqual(first.tools, ["subagent_wait", "codemode"]);
    assert.match(first.text, /- subagent_wait: Wait for a message from the parent session/u);
    assert.doesNotMatch(first.text, /- subagent_send:/u);
    assert.match(first.text, /<codemode>[\s\S]*subagent_send/u);
    assert.match(first.text, /<codemode>[\s\S]*lab/u);
    assert.match(
      first.text,
      /<subagent_child>[\s\S]*subagent_send[\s\S]*subagent_wait[\s\S]*<\/subagent_child>/u,
    );
    assert.ok(!calls.includes("call:ping"));
    await writeFile(join(dir, "lab-ready"), "ready");
    release();
    const result = await child.done;
    assert.equal(result.status, "completed", result.report);
    assert.equal(await readFile(join(dir, "lab-calls"), "utf8"), "lab__run");
    assert.deepEqual(
      calls.filter((call) => call.startsWith("call:")),
      ["call:ping"],
    );
  },
);

test("an explicit direct MCP role exposes only its named server tool", childTest, async (t) => {
  const name = "mcp__fixture__ping";
  const { api, ctx, calls, requests, release, available } = await mcpFixture(
    t,
    ({ toolCount }) => (toolCount === 0 ? { name, arguments: {} } : "Done."),
    "direct",
  );
  release();
  await available(name);
  const launch = environment(api, ctx, "Ping.", { name: "direct", config: { tools: [name] } });
  assert.deepEqual(launch.allowedTools, [name]);
  await completeChild(t, launch);
  assert.deepEqual(requests[0]?.tools, [name]);
  assert.deepEqual(
    calls.filter((call) => call.startsWith("call:")),
    ["call:ping"],
  );
});

test(
  "a resource-only replacement cannot reach server tools, templates or reads via codemode",
  childTest,
  async (t) => {
    const { api, ctx, calls, release, available } = await mcpFixture(t, ({ toolCount }) => {
      if (toolCount === 0)
        return {
          name: "codemode",
          arguments: {
            code: "try { await describeNamespace('mcp__fixture'); } catch {} text('WAITED');",
          },
        };
      if (toolCount === 1)
        return {
          name: "codemode",
          arguments: {
            code: `
      text(await tools.list_mcp_resources({}));
      try { await tools.read_mcp_resource({ server: 'fixture', uri: 'memo://one' }); } catch {}
      try { await tools.list_mcp_resource_templates({}); } catch {}
      try { await tools.mcp__fixture__ping({}); } catch {}
    `,
          },
        };
      return "Done.";
    });
    release();
    await available("list_mcp_resources");
    const tools = ["codemode", "list_mcp_resources"];
    const launch = environment(api, ctx, "List resources.", { name: "lister", config: { tools } });
    assert.deepEqual(launch.allowedTools, tools);
    assert.deepEqual(exclusions(launch), [
      "mcp__*",
      "list_mcp_resource_templates",
      "read_mcp_resource",
    ]);
    await completeChild(t, launch);
    assert.deepEqual(
      calls.filter((call) => call.startsWith("resources/") || call.startsWith("call:")),
      ["resources/list"],
    );
  },
);
