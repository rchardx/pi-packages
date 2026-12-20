import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  type ExtensionAPI,
  type ExtensionContext,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { COMPACTION_CONFIG_CHANGED_EVENT } from "../src/config.ts";

const compactionRoot = fileURLToPath(new URL("../", import.meta.url));
const subagentsRoot = fileURLToPath(new URL("../../subagents/", import.meta.url));
const swarmRoot = fileURLToPath(new URL("../../swarm/", import.meta.url));

const ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "PI_OFFLINE",
  "PI_CODING_AGENT_DIR",
  "PI_SUBAGENTS_CHILD",
  "PI_SWARM_WORKER",
] as const;

interface RecordedRequest {
  model: string;
  isSummarization: boolean;
  text: string;
  tools: string[];
  results: string[];
}

type MockReply =
  | { kind: "text"; text: string; promptTokens?: number; completionTokens?: number }
  | {
      kind: "tools";
      calls: { name: string; args: Record<string, unknown> }[];
      promptTokens?: number;
      completionTokens?: number;
    }
  | { kind: "stall" }
  | { kind: "error"; status?: number; message: string };

async function waitFor(condition: () => boolean, description: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${description}`);
    await delay(20);
  }
}

async function startCompactionMockServer(respond: (req: RecordedRequest) => MockReply) {
  let callId = 0;
  const requests: RecordedRequest[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body) as {
      model: string;
      messages: { role: string; content: string | { text?: string }[] | null }[];
      tools?: { function: { name: string } }[];
    };
    const texts = parsed.messages.map(({ content }) =>
      Array.isArray(content) ? content.map((part) => part.text ?? "").join("\n") : (content ?? ""),
    );
    const fullText = texts.join("\n");
    const isSummarization =
      fullText.includes("You are a context summarization assistant") ||
      fullText.includes("<conversation>");
    const recorded: RecordedRequest = {
      model: parsed.model,
      isSummarization,
      text: fullText,
      tools: (parsed.tools ?? []).map((t) => t.function.name).sort(),
      results: texts.filter((_, index) => parsed.messages[index]?.role === "tool"),
    };
    requests.push(recorded);

    const decision = respond(recorded);
    if (decision.kind === "stall") return;
    if (decision.kind === "error") {
      res.writeHead(decision.status ?? 500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: decision.message } }));
      return;
    }

    const promptTokens = decision.promptTokens ?? 100;
    const completionTokens = decision.completionTokens ?? 20;
    const delta =
      decision.kind === "text"
        ? { content: decision.text }
        : {
            tool_calls: decision.calls.map(({ name, args }, index) => ({
              index,
              id: `call-${++callId}`,
              type: "function",
              function: { name, arguments: JSON.stringify(args) },
            })),
          };
    const header = {
      id: `mock-${callId}`,
      object: "chat.completion.chunk",
      created: 1,
      model: parsed.model,
    };
    const first = {
      ...header,
      choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }],
    };
    const last = {
      ...header,
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: decision.kind === "text" ? "stop" : "tool_calls",
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`);
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const modelsJson = JSON.stringify({
    providers: {
      mock: {
        baseUrl,
        api: "openai-completions",
        apiKey: "test-only",
        models: [
          {
            id: "big-1m",
            name: "Big 1M",
            reasoning: false,
            input: ["text"],
            contextWindow: 1_000_000,
            maxTokens: 8192,
            cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
          },
          {
            id: "small-200k",
            name: "Small 200K",
            reasoning: false,
            input: ["text"],
            contextWindow: 200_000,
            maxTokens: 8192,
            cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      },
    },
  });

  return {
    requests,
    modelsJson,
    close() {
      server.closeAllConnections();
      return server[Symbol.asyncDispose]();
    },
  };
}

async function createTestEnv(
  t: TestContext,
  options: {
    modelsJson: string;
    packages?: string[];
    modelId?: string;
    compactionSettings?: Record<string, unknown>;
  },
) {
  const root = await mkdtemp(join(tmpdir(), "pi-compaction-ext-"));
  const home = join(root, "home");
  const agentDir = join(root, "agent");
  const cwd = join(root, "work");
  await Promise.all([home, agentDir, cwd].map((dir) => mkdir(dir, { recursive: true })));
  t.after(() => rm(root, { recursive: true, force: true }));

  const previous = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.PI_OFFLINE = "1";
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.PI_SUBAGENTS_CHILD;
  delete process.env.PI_SWARM_WORKER;
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      packages: options.packages ?? [compactionRoot],
      retry: { enabled: false, provider: { maxRetries: 0 } },
      ...(options.compactionSettings ? { compaction: options.compactionSettings } : {}),
    }),
  );
  await writeFile(join(agentDir, "models.json"), options.modelsJson);

  let capturedPi: ExtensionAPI | undefined;
  let capturedCtx: ExtensionContext | undefined;
  const runtime = await createAgentSessionRuntime(
    async ({ cwd: targetCwd, agentDir: targetAgentDir, sessionManager }) => {
      const settingsManager = SettingsManager.create(targetCwd, targetAgentDir);
      const modelRuntime = await ModelRuntime.create({
        authPath: join(targetAgentDir, "auth.json"),
        modelsPath: join(targetAgentDir, "models.json"),
        modelsStorePath: join(targetAgentDir, "catalog.json"),
        refreshOnCreate: false,
        allowModelNetwork: false,
      });
      const model = modelRuntime.getModel("mock", options.modelId ?? "big-1m");
      assert.ok(model);
      const services = await createAgentSessionServices({
        cwd: targetCwd,
        agentDir: targetAgentDir,
        settingsManager,
        modelRuntime,
        resourceLoaderOptions: {
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          extensionFactories: [
            (pi) => {
              capturedPi = pi;
              pi.on("session_start", (_event, ctx) => {
                capturedCtx = ctx;
              });
            },
          ],
        },
      });
      const created = await createAgentSessionFromServices({ services, sessionManager, model });
      return { ...created, services, diagnostics: services.diagnostics };
    },
    { cwd, agentDir, sessionManager: SessionManager.inMemory(cwd) },
  );
  t.after(() => runtime.dispose());
  assert.deepEqual(runtime.diagnostics, []);
  assert.deepEqual(runtime.services.resourceLoader.getExtensions().errors, []);

  return {
    root,
    agentDir,
    cwd,
    runtime,
    getPi: () => {
      assert.ok(capturedPi);
      return capturedPi;
    },
    getCtx: () => {
      assert.ok(capturedCtx);
      return capturedCtx;
    },
  };
}

test("/autocompact command, final and continuing turn boundaries, model switches, and circuit breaker", async (t: TestContext) => {
  let failSummarization = false;
  let nextPromptTokens = 450_000;
  let toolStepPending = false;

  const mock = await startCompactionMockServer((req) => {
    if (req.isSummarization) {
      if (failSummarization) {
        return { kind: "error", status: 500, message: "Summarizer offline" };
      }
      return {
        kind: "text",
        text: "## Goal\nCompacted summary checkpoint.",
        promptTokens: 1_000,
        completionTokens: 100,
      };
    }
    if (toolStepPending) {
      if (req.results.length === 0) {
        return {
          kind: "tools",
          calls: [
            {
              name: "bash",
              args: { command: "node -e \"process.stdout.write('t'.repeat(600))\"" },
            },
          ],
          promptTokens: nextPromptTokens,
          completionTokens: 50,
        };
      }
      return {
        kind: "text",
        text: "Post-compaction tool continuation reply.",
        promptTokens: 30_000,
        completionTokens: 40,
      };
    }
    return {
      kind: "text",
      text: `Completed turn. ${"r".repeat(600)}`,
      promptTokens: nextPromptTokens,
      completionTokens: 50,
    };
  });
  t.after(() => mock.close());

  const env = await createTestEnv(t, {
    modelsJson: mock.modelsJson,
    compactionSettings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 100 },
  });

  const notifications: { message: string; type?: string }[] = [];
  const runtimeErrors: unknown[] = [];
  await env.runtime.session.bindExtensions({
    mode: "rpc",
    onError: (err) => runtimeErrors.push(err),
  });
  await env.runtime.session.bindExtensions({
    mode: "rpc",
    onError: (err) => runtimeErrors.push(err),
    uiContext: {
      ...env.getCtx().ui,
      notify: (message, type) => {
        notifications.push({ message, ...(type ? { type } : {}) });
      },
    },
  });

  const changedEvents: unknown[] = [];
  env.getPi().events.on(COMPACTION_CONFIG_CHANGED_EVENT, (payload) => {
    changedEvents.push(payload);
  });

  // 1. Unset by default: 450k usage on 1M model does NOT auto-compact.
  await env.runtime.session.prompt("First turn with unset threshold");
  assert.equal(
    env.runtime.session.sessionManager.getBranch().some((entry) => entry.type === "compaction"),
    false,
  );
  assert.equal(
    mock.requests.some((req) => req.isSummarization),
    false,
  );

  // 2. /autocompact status, set 400k, invalid args, and off persistence.
  await env.runtime.session.prompt("/autocompact");
  assert.match(notifications.at(-1)?.message ?? "", /Autocompact threshold: off/u);

  await env.runtime.session.prompt("/autocompact reset");
  assert.equal(notifications.at(-1)?.type, "error");

  await env.runtime.session.prompt("/autocompact 400k");
  assert.equal(notifications.at(-1)?.type, "info");
  assert.match(notifications.at(-1)?.message ?? "", /Autocompact threshold: 400k/u);
  assert.deepEqual(JSON.parse(await readFile(join(env.agentDir, "compaction.json"), "utf8")), {
    thresholdTokens: 400_000,
  });
  assert.deepEqual(changedEvents.at(-1), { thresholdTokens: 400_000 });

  // 3. A final reply is compacted within the cancellable turn, before settlement.
  await env.runtime.session.prompt("Second turn triggers compaction");
  const finalCompaction = env.runtime.session.sessionManager.getBranch().at(-1);
  assert.ok(finalCompaction?.type === "compaction");
  assert.match(finalCompaction.summary, /Compacted summary checkpoint/u);

  // 4. Mid-turn boundary compaction (`turn_end`):
  // During a multi-step tool loop, crossing 400k after Step 1 compacts BEFORE Step 2 hits the model.
  toolStepPending = true;
  const requestsBeforeMidTurn = mock.requests.length;
  await env.runtime.session.prompt("Run a tool step and compact mid-turn");
  toolStepPending = false;

  const midTurnRequests = mock.requests.slice(requestsBeforeMidTurn);
  assert.ok(
    midTurnRequests.length >= 3,
    "Expected tool call, mid-turn summarization(s), and post-tool reply",
  );
  assert.equal(midTurnRequests[0]?.isSummarization, false);
  assert.equal(midTurnRequests[1]?.isSummarization, true);
  assert.equal(midTurnRequests.at(-1)?.isSummarization, false);
  assert.match(
    midTurnRequests.at(-1)?.text ?? "",
    /Compacted summary checkpoint/u,
    "Step 2 must receive the mid-turn compaction summary",
  );

  // 5. Smaller model (`200k` window) with `400k` global threshold does NOT compact at 150k.
  const smallModel = env.getCtx().modelRegistry.find("mock", "small-200k");
  assert.ok(smallModel);
  await env.runtime.session.setModel(smallModel);
  nextPromptTokens = 150_000;
  const compactionsBeforeSmall = env.runtime.session.sessionManager
    .getBranch()
    .filter((entry) => entry.type === "compaction").length;
  await env.runtime.session.prompt("Small model turn below native 184k ceiling");
  assert.equal(
    env.runtime.session.sessionManager.getBranch().filter((entry) => entry.type === "compaction")
      .length,
    compactionsBeforeSmall,
  );

  // 6. Switch back to 1M model and verify 3-strike consecutive failure circuit breaker.
  const bigModel = env.getCtx().modelRegistry.find("mock", "big-1m");
  assert.ok(bigModel);
  await env.runtime.session.setModel(bigModel);
  nextPromptTokens = 450_000;
  failSummarization = true;

  const sumAttemptsBefore = mock.requests.filter((req) => req.isSummarization).length;
  for (let i = 1; i <= 4; i++) {
    await env.runtime.session.prompt(`Failing compaction turn ${i}`);
  }
  const sumAttemptsAfter = mock.requests.filter((req) => req.isSummarization).length;
  assert.equal(
    sumAttemptsAfter - sumAttemptsBefore,
    3,
    "Circuit breaker must stop automatic compaction after 3 consecutive failures",
  );

  // Updating `/autocompact off` persists null and clears the threshold.
  failSummarization = false;
  await env.runtime.session.prompt("/autocompact off");
  assert.deepEqual(JSON.parse(await readFile(join(env.agentDir, "compaction.json"), "utf8")), {
    thresholdTokens: null,
  });
  assert.deepEqual(runtimeErrors, []);
});

test("cancelling a boundary or native summary never retries it on settlement", {
  timeout: 15_000,
}, async (t) => {
  let promptTokens = 450_000;
  const mock = await startCompactionMockServer((req) =>
    req.isSummarization ? { kind: "stall" } : { kind: "text", text: "r".repeat(600), promptTokens },
  );
  t.after(() => mock.close());
  const env = await createTestEnv(t, {
    modelsJson: mock.modelsJson,
    compactionSettings: { keepRecentTokens: 100 },
  });
  const { session } = env.runtime;
  await session.bindExtensions({ mode: "rpc" });
  await session.prompt("/autocompact 400k");
  const attempts = () => mock.requests.filter((req) => req.isSummarization).length;
  const first = session.prompt("Cancel boundary summary");
  await waitFor(() => attempts() === 1, "boundary summary");
  assert.equal(session.isCompacting, false);
  await session.abort();
  await first;

  promptTokens = 990_000;
  const second = session.prompt("Cancel native summary");
  await waitFor(() => attempts() === 2, "native summary");
  assert.equal(session.isCompacting, true);
  session.abortCompaction();
  await second;
  assert.equal(attempts(), 2);
  assert.equal(
    session.sessionManager.getBranch().some((entry) => entry.type === "compaction"),
    false,
  );
});

test("global threshold compacts mid-turn in subagents and before waiting in persistent swarm workers", {
  skip: process.platform === "win32",
}, async (t: TestContext) => {
  const mock = await startCompactionMockServer((req) => {
    if (req.isSummarization) {
      return {
        kind: "text",
        text: "## Child Summary\nDelegated history compacted.",
        promptTokens: 500,
        completionTokens: 80,
      };
    }
    // Subagent child (has bash, no swarm_post, no subagent): run 1 tool call then finish.
    if (!req.tools.includes("swarm_post") && !req.tools.includes("subagent")) {
      if (req.results.length === 0) {
        return {
          kind: "tools",
          calls: [
            {
              name: "bash",
              args: { command: "node -e \"process.stdout.write('x'.repeat(600))\"" },
            },
          ],
          promptTokens: 450_000,
          completionTokens: 40,
        };
      }
      return {
        kind: "text",
        text: req.text.includes("Delegated history compacted.")
          ? "Subagent saw compacted context"
          : "Subagent MISSING compaction",
        promptTokens: 20_000,
        completionTokens: 30,
      };
    }
    // Swarm worker (has swarm_post): Wave 1 tool step stays at 350k (< 400k), then final reply
    // crosses 450k so `turn_end` compacts right before entering `waiting`.
    if (req.tools.includes("swarm_post")) {
      const isSecondWave = req.text.includes("Second wave check");
      if (req.results.length === 0) {
        const message = isSecondWave
          ? req.text.includes("Delegated history compacted.")
            ? "Worker wave 2 compacted"
            : "Worker wave 2 UNCOMPACTED"
          : "Worker wave 1 done";
        return {
          kind: "tools",
          calls: [{ name: "swarm_post", args: { to: ["coordinator"], message } }],
          promptTokens: isSecondWave ? 25_000 : 350_000,
          completionTokens: 40,
        };
      }
      return {
        kind: "text",
        text: `Cycle settled. ${"s".repeat(600)}`,
        promptTokens: isSecondWave ? 25_000 : 450_000,
        completionTokens: 20,
      };
    }
    return { kind: "text", text: "Coordinator ack.", promptTokens: 1_000, completionTokens: 20 };
  });
  t.after(() => mock.close());

  const env = await createTestEnv(t, {
    modelsJson: mock.modelsJson,
    packages: [compactionRoot, subagentsRoot, swarmRoot],
    compactionSettings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 80 },
  });
  await writeFile(
    join(env.agentDir, "compaction.json"),
    JSON.stringify({ thresholdTokens: 400_000 }),
  );

  const runtimeErrors: unknown[] = [];
  const { session } = env.runtime;
  await session.bindExtensions({ mode: "rpc", onError: (err) => runtimeErrors.push(err) });

  const executeTool = (name: string, args: Record<string, unknown>) => {
    const tool = session.getToolDefinition(name);
    assert.ok(tool, `Missing tool ${name}`);
    const signal = AbortSignal.timeout(25_000);
    return tool.execute(
      `test-${name}`,
      args,
      signal,
      undefined,
      session.extensionRunner.createToolContext(`test-${name}`, signal),
    );
  };

  // 1. Subagent mid-turn compaction + usage attribution to root session.
  const started = await executeTool("subagent", {
    task: "Seed context and run a multi-step bash check so mid-turn compaction triggers.",
  });
  const agentId = (started.structuredContent as { id: string }).id;
  assert.ok(agentId);
  await waitFor(
    () =>
      session.isIdle &&
      session.sessionManager
        .getEntries()
        .some(
          (entry) =>
            entry.type === "custom_message" &&
            entry.customType === "subagent:result" &&
            typeof entry.content === "string" &&
            entry.content.includes(agentId),
        ),
    "subagent completion delivery",
  );
  const subagentReport = session.sessionManager
    .getEntries()
    .find(
      (entry) =>
        entry.type === "custom_message" &&
        entry.customType === "subagent:result" &&
        typeof entry.content === "string" &&
        entry.content.includes(agentId),
    );
  assert.ok(
    subagentReport?.type === "custom_message" && typeof subagentReport.content === "string",
  );
  assert.match(subagentReport.content, /Subagent saw compacted context/u);
  const summaryUsage = (kind: string) =>
    session.sessionManager
      .getEntries()
      .filter(
        (entry) =>
          entry.type === "usage" &&
          entry.kind === kind &&
          entry.provider === "mock" &&
          entry.model === "big-1m" &&
          entry.usage.totalTokens === 580,
      );
  assert.equal(summaryUsage("subagent").length, 1);

  // 2. The first cycle must pay for its own summary, before any wake-up.
  session.setActiveToolsByName([...session.getActiveToolNames(), "swarm"]);
  await executeTool("swarm", {
    action: "add",
    name: "worker1",
    brief: "Complete wave 1 report.",
  });
  await waitFor(
    () =>
      session.isIdle &&
      session.sessionManager
        .getEntries()
        .some(
          (entry) =>
            entry.type === "custom_message" &&
            entry.customType === "swarm:board" &&
            typeof entry.content === "string" &&
            entry.content.includes("Worker wave 1 done"),
        ),
    "swarm wave 1 completion",
  );

  await waitFor(() => summaryUsage("swarm").length === 1, "swarm summary usage before wake-up");
  await executeTool("swarm", {
    action: "post",
    to: ["worker1"],
    message: "Second wave check",
  });
  await waitFor(
    () =>
      session.isIdle &&
      session.sessionManager
        .getEntries()
        .some(
          (entry) =>
            entry.type === "custom_message" &&
            entry.customType === "swarm:board" &&
            typeof entry.content === "string" &&
            entry.content.includes("Worker wave 2 compacted"),
        ),
    "swarm wave 2 compacted confirmation",
  );

  await executeTool("swarm", { action: "kill", name: "all" });
  assert.equal(summaryUsage("swarm").length, 1);
  assert.deepEqual(runtimeErrors, []);
});
