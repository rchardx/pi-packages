import assert from "node:assert/strict";
import { access, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type AssistantMessage,
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type SimpleStreamOptions,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai";
import {
  type CompactionEntry,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { isHandoffCompactionDetails } from "../src/prompts.ts";

const compactionExtensionPath = fileURLToPath(new URL("../index.ts", import.meta.url));
const ENV_KEYS = ["HOME", "USERPROFILE", "PI_OFFLINE", "PI_CODING_AGENT_DIR"] as const;

const VALID_HANDOFF_DOC = `## Goal
Implement automatic compaction and verify edge cases.

## Constraints & Preferences
- Preserve prompt cache prefixes

## Progress
### Done
- [x] Audited upstream session projection

### In Progress
- [ ] Running integration suite

### Pending
- [ ] Update docs

## Key Decisions
- **Warm-prefix handoff**: Reuse live system prompt and tool declarations

## Critical Context
- Entrypoint: extensions/compaction/index.ts

## Next Steps
1. Complete verification tests`;

function makeUsage(inputTokens: number, outputTokens = 120, cacheRead = 0): Usage {
  return {
    input: inputTokens,
    output: outputTokens,
    cacheRead,
    cacheWrite: 0,
    totalTokens: inputTokens + outputTokens + cacheRead,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function withUsage(message: AssistantMessage, usage: Usage): AssistantMessage {
  return { ...message, usage };
}

async function createCompactionHarness(
  t: TestContext,
  options: {
    contextWindow?: number;
    maxTokens?: number;
    promptCacheTtlMs?: number;
    providerName?: string;
    settings?: Record<string, unknown>;
    persistedSession?: boolean;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "pi-compaction-ext-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const previous = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.HOME = directory;
  process.env.USERPROFILE = directory;
  process.env.PI_OFFLINE = "1";
  process.env.PI_CODING_AGENT_DIR = directory;
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const providerName = options.providerName ?? "faux-provider";
  const faux = fauxProvider({
    provider: providerName,
    models: [
      {
        id: "test-model",
        name: "Test Model",
        reasoning: true,
        input: ["text", "image"],
        contextWindow: options.contextWindow ?? 40_000,
        maxTokens: options.maxTokens ?? 8_192,
      },
    ],
  });

  if (options.promptCacheTtlMs !== undefined) {
    const ttlSeconds = Math.floor(options.promptCacheTtlMs / 1_000);
    for (const model of faux.models) {
      model.promptCache = {
        short: ttlSeconds,
        long: ttlSeconds,
      };
    }
  }

  const capturedCalls: Array<{
    context: TranscriptContext;
    options: SimpleStreamOptions | undefined;
  }> = [];

  const originalStreamSimple = faux.provider.streamSimple;
  if (originalStreamSimple) {
    faux.provider.streamSimple = (model, context, streamOptions) => {
      capturedCalls.push({ context: structuredClone(context), options: streamOptions });
      return originalStreamSimple(model, context, streamOptions);
    };
  }

  const sessionDir = join(directory, "sessions");
  const sessionManager = options.persistedSession
    ? SessionManager.create(directory, sessionDir)
    : SessionManager.inMemory(directory);

  const runtime = await createAgentSessionRuntime(
    async ({ cwd, agentDir, sessionManager: activeSessionManager, sessionStartEvent }) => {
      const settingsManager = SettingsManager.inMemory(
        (options.settings ?? {
          compaction: {
            enabled: true,
            reserveTokens: 6_000,
            keepRecentTokens: 800,
          },
        }) as Parameters<typeof SettingsManager.inMemory>[0],
      );
      const modelRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
        modelsStorePath: join(agentDir, "catalog.json"),
        refreshOnCreate: false,
        allowModelNetwork: false,
      });
      modelRuntime.registerNativeProvider(faux.provider);

      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        settingsManager,
        modelRuntime,
        resourceLoaderOptions: {
          additionalExtensionPaths: [compactionExtensionPath],
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
        },
      });
      const created = await createAgentSessionFromServices({
        services,
        sessionManager: activeSessionManager,
        model: faux.getModel(),
        ...(sessionStartEvent ? { sessionStartEvent } : {}),
      });
      return { ...created, services, diagnostics: services.diagnostics };
    },
    {
      cwd: directory,
      agentDir: directory,
      sessionManager,
    },
  );
  t.after(() => runtime.dispose());

  const { session } = runtime;
  await session.bindExtensions({ mode: "json" });

  return {
    directory,
    sessionDir,
    runtime,
    session,
    faux,
    capturedCalls,
    setResponses: (steps: FauxResponseStep[]) => faux.setResponses(steps),
  };
}

test("manual /compact runs Warm-Prefix Handoff with cache-safe SSE options and replays <handoff> on subsequent turns", async (t: TestContext) => {
  const harness = await createCompactionHarness(t, {
    contextWindow: 50_000,
    promptCacheTtlMs: 300_000,
  });
  const targetFile = join(harness.directory, "feature.ts");
  await writeFile(targetFile, "export const value = 1;\n", "utf8");

  harness.setResponses([
    // Turn 1: read a file so fileOps are recorded, then answer.
    () =>
      withUsage(
        fauxAssistantMessage([fauxToolCall("read", { path: "feature.ts" }, { id: "c1" })], {
          stopReason: "toolUse",
        }),
        makeUsage(2_000),
      ),
    () => withUsage(fauxAssistantMessage("Inspected feature.ts."), makeUsage(3_000)),
    // Turn 2: grow conversation so prepareCompaction has history before keepRecentTokens.
    () => withUsage(fauxAssistantMessage("Detailed plan ".repeat(500)), makeUsage(8_000)),
    // Turn 3: keepRecentTokens tail.
    () => withUsage(fauxAssistantMessage("Ready to implement."), makeUsage(9_000)),
    // Compaction #1: first attempt with tool_choice: "none" is rejected by provider, second attempt with "auto" succeeds (ignoring stray toolCall).
    () =>
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "400 invalid_request_error: only tool_choice auto is supported",
      }),
    () =>
      withUsage(
        fauxAssistantMessage([
          fauxText(VALID_HANDOFF_DOC),
          fauxToolCall("bash", { command: "echo ignored" }, { id: "ignored-call" }),
        ]),
        makeUsage(9_200, 350, 8_800),
      ),
    // Turn 4 (after compaction): verify `<handoff>` replay framing reaches the model.
    () => withUsage(fauxAssistantMessage("Resumed from handoff ".repeat(450)), makeUsage(7_000)),
    // Turn 5: add another tail turn before Compaction #2.
    () => withUsage(fauxAssistantMessage("Completed second milestone."), makeUsage(8_500)),
    // Compaction #2: verify prefix starts with `<handoff>` from Compaction #1!
    () => withUsage(fauxAssistantMessage(VALID_HANDOFF_DOC), makeUsage(8_700, 300, 8_400)),
  ]);

  await harness.session.prompt("Read feature.ts and plan the change.");
  await harness.session.prompt("Elaborate on the design constraints.");
  await harness.session.prompt("Confirm readiness.");

  const callsBeforeCompact = harness.capturedCalls.length;
  const compactResult = await harness.session.compact("emphasize feature.ts invariants");

  // Two side-calls happened: initial toolChoice="none" then compatibility retry toolChoice="auto".
  const handoffAttempt1 = harness.capturedCalls[callsBeforeCompact];
  const handoffAttempt2 = harness.capturedCalls[callsBeforeCompact + 1];
  assert.ok(handoffAttempt1 && handoffAttempt2);
  assert.equal(handoffAttempt1.options?.transport, "sse");
  assert.equal(handoffAttempt1.options?.disableContinuation, true);
  assert.equal(handoffAttempt1.options?.toolChoice, "none");
  assert.equal(handoffAttempt1.options?.sessionId, harness.session.sessionManager.getSessionId());
  assert.equal(handoffAttempt2.options?.toolChoice, "auto");

  // Leading system message with tool declarations was preserved on the side request.
  assert.equal(handoffAttempt1.context.messages[0]?.role, "system");
  const lastUserMsg = handoffAttempt1.context.messages.at(-1);
  assert.equal(lastUserMsg?.role, "user");
  assert.match(
    JSON.stringify(lastUserMsg?.content),
    /Additional focus: emphasize feature\.ts invariants/u,
  );

  // Saved CompactionEntry stores clean Markdown (without <handoff> wrapper) + file lists + handoff details.
  assert.equal(isHandoffCompactionDetails(compactResult.details), true);
  assert.doesNotMatch(compactResult.summary, /<handoff>/u);
  assert.match(compactResult.summary, /## Goal/u);
  assert.match(compactResult.summary, /<read-files>\nfeature\.ts\n<\/read-files>/u);

  // Subsequent live turn receives `<handoff>` working-memory framing via `context` hook!
  const beforeTurn4 = harness.capturedCalls.length;
  await harness.session.prompt("Continue with milestone 2.");
  const turn4Call = harness.capturedCalls[beforeTurn4];
  assert.ok(turn4Call);
  const turn4Text = JSON.stringify(turn4Call.context.messages);
  assert.match(turn4Text, /Context replaced\. The <handoff> below is a handoff document/u);
  assert.doesNotMatch(
    turn4Text,
    /The conversation history before this point was compacted into the following summary/u,
  );

  // Compaction #2 also carries `<handoff>` in its side-request prefix so prompt cache stays aligned!
  await harness.session.prompt("Wrap up milestone 2.");
  const beforeCompact2 = harness.capturedCalls.length;
  await harness.session.compact();
  const compact2Call = harness.capturedCalls[beforeCompact2];
  assert.ok(compact2Call);
  assert.match(
    JSON.stringify(compact2Call.context.messages),
    /Context replaced\. The <handoff> below is a handoff document/u,
  );
});

test("invalid handoff output falls back cleanly to Pi built-in compaction", async (t: TestContext) => {
  const harness = await createCompactionHarness(t, { contextWindow: 50_000 });

  harness.setResponses([
    () => withUsage(fauxAssistantMessage("Initial work ".repeat(500)), makeUsage(6_000)),
    () => withUsage(fauxAssistantMessage("Recent work."), makeUsage(7_000)),
    // Handoff returns malformed document missing `## Goal` -> extension returns undefined -> host runs default summary!
    () => withUsage(fauxAssistantMessage("Sure, everything looks fine!"), makeUsage(7_200)),
    // Host default `compact()` standalone summarization call (`cacheRetention: "none"`).
    () =>
      withUsage(
        fauxAssistantMessage("## Goal\nFallback host summary.\n\n## Next Steps\n1. Proceed"),
        makeUsage(5_000),
      ),
    // Next turn after host fallback compaction: keeps Pi's default `<summary>` wrapper!
    () => withUsage(fauxAssistantMessage("Continuing after fallback."), makeUsage(2_500)),
  ]);

  await harness.session.prompt("Start feature.");
  await harness.session.prompt("Next step.");

  const result = await harness.session.compact();
  assert.match(result.summary, /Fallback host summary/u);
  assert.equal(isHandoffCompactionDetails(result.details), false);

  const latest = harness.session.sessionManager
    .getBranch()
    .findLast((e): e is CompactionEntry => e.type === "compaction");
  assert.equal(latest?.fromHook, false);

  const beforeNextTurn = harness.capturedCalls.length;
  await harness.session.prompt("Check summary wrapper.");
  const nextTurnText = JSON.stringify(harness.capturedCalls[beforeNextTurn]?.context.messages);
  assert.match(
    nextTurnText,
    /The conversation history before this point was compacted into the following summary/u,
  );
});

test("turn_end automatic Shake trims cold/uncached heavy tool outputs into persisted .log artifact and skips LLM compaction", async (t: TestContext) => {
  // Uncached model (`promptCacheTtlMs` omitted), window 26k, reserve 6k -> threshold 20k, recovery target <= 16k.
  const harness = await createCompactionHarness(t, {
    contextWindow: 26_000,
    persistedSession: true,
  });

  const hugeLogFile = join(harness.directory, "huge.log");
  const hugeContent = Array.from(
    { length: 700 },
    (_, i) => `test output line ${i + 1}: ${"a".repeat(95)}`,
  ).join("\n");
  await writeFile(hugeLogFile, hugeContent, "utf8");

  harness.setResponses([
    // Turn 1 (mid-turn tool loop!): read huge.log twice (~38k tokens total > 32k threshold!).
    () =>
      withUsage(
        fauxAssistantMessage(
          [
            fauxToolCall("read", { path: "huge.log" }, { id: "r1" }),
            fauxToolCall("bash", { command: "cat huge.log" }, { id: "b1" }),
          ],
          { stopReason: "toolUse" },
        ),
        makeUsage(1_500),
      ),
    // Because `turn_end` shook the heavy outputs below 80% threshold, Turn 2 runs immediately WITHOUT a compaction call!
    () => withUsage(fauxAssistantMessage("Analyzed shaken outputs."), makeUsage(6_000)),
  ]);

  await harness.session.prompt("Inspect huge.log and run cat.");

  // Exactly 2 model calls ran (Turn 1 tool call + Turn 2 final reply) — zero LLM compaction calls!
  assert.equal(harness.capturedCalls.length, 2);

  const branch = harness.session.sessionManager.getBranch();
  assert.equal(
    branch.some((e) => e.type === "compaction"),
    false,
  );
  const contextEdits = branch.filter((e) => e.type === "context_edit");
  assert.ok(contextEdits.length >= 1);

  // Persisted `<sessionStem>-artifacts/1.log` was created alongside the session JSONL file.
  const sessionFile = harness.session.sessionManager.getSessionFile();
  assert.ok(sessionFile);
  const entriesInSessionDir = await readdir(harness.sessionDir);
  const artifactFolder = entriesInSessionDir.find((name) => name.endsWith("-artifacts"));
  assert.ok(artifactFolder);
  const spillContent = await readFile(join(harness.sessionDir, artifactFolder, "1.log"), "utf8");
  assert.match(spillContent, /### region 1/u);
  assert.match(spillContent, /test output line 1:/u);
});

test("overflow recovery spills heavy toolResults in messagesToSummarize before standalone summarization", async (t: TestContext) => {
  const harness = await createCompactionHarness(t, {
    contextWindow: 40_000,
  });

  const dumpFile = join(harness.directory, "dump.txt");
  const dumpContent = Array.from(
    { length: 400 },
    (_, i) => `dump record ${i + 1}: ${"d".repeat(80)}`,
  ).join("\n");
  await writeFile(dumpFile, dumpContent, "utf8");

  let summaryPromptReceived = "";

  harness.setResponses([
    // Turn 1: produce a large tool result (~9k tokens, below 32k threshold so Turn 1 doesn't shake).
    () =>
      withUsage(
        fauxAssistantMessage([fauxToolCall("read", { path: "dump.txt" }, { id: "d1" })], {
          stopReason: "toolUse",
        }),
        makeUsage(1_000),
      ),
    () => withUsage(fauxAssistantMessage("Read dump.txt."), makeUsage(10_500)),
    // Turn 2: keepRecentTokens tail (< 800 tokens so turn is not split).
    () => withUsage(fauxAssistantMessage("Tail context ".repeat(25)), makeUsage(11_000)),
    // Turn 3: simulate provider explicit context-overflow error -> triggers `session_before_compact` with `reason: "overflow"`!
    () =>
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "prompt is too long: 45000 tokens > 40000 maximum",
      }),
    // Overflow rescue standalone summary call: verify `dump.txt` heavy toolResult was compacted with a `.log` recovery link!
    (context) => {
      summaryPromptReceived = JSON.stringify(context.messages);
      return withUsage(
        fauxAssistantMessage("## Goal\nRecovered from overflow.\n\n## Next Steps\n1. Retry"),
        makeUsage(2_000),
      );
    },
    // Automatic retry of Turn 3 after overflow compaction!
    () =>
      withUsage(
        fauxAssistantMessage("Turn 3 succeeded after overflow recovery!"),
        makeUsage(5_500),
      ),
  ]);

  await harness.session.prompt("Load dump.txt.");
  await harness.session.prompt("Keep recent context.");
  await harness.session.prompt("Trigger overflow and recover.");

  assert.ok(summaryPromptReceived.length > 0);
  assert.match(summaryPromptReceived, /recover: .+1\.log \(region 1\)/u);
  assert.doesNotMatch(summaryPromptReceived, /dump record 200:/u);

  const lastAssistant = harness.session.messages.findLast((m) => m.role === "assistant");
  assert.ok(lastAssistant && lastAssistant.role === "assistant");
  assert.match(JSON.stringify(lastAssistant.content), /Turn 3 succeeded after overflow recovery!/u);

  // Shutting down an in-memory (`--no-session`) runtime cleans up the ephemeral spill directory.
  const match = /recover: ([^\s"]+\.log)/u.exec(summaryPromptReceived);
  assert.ok(match?.[1]);
  const spillFile = match[1];
  await access(spillFile);
  await harness.runtime.dispose();
  await assert.rejects(access(spillFile));
});

test("aborting manual compaction cancels immediately without falling back to default compaction", async (t: TestContext) => {
  const harness = await createCompactionHarness(t, { contextWindow: 50_000 });

  harness.setResponses([
    () => withUsage(fauxAssistantMessage("History block ".repeat(500)), makeUsage(5_000)),
    () => withUsage(fauxAssistantMessage("Recent block ".repeat(300)), makeUsage(6_000)),
    (_context, streamOptions) =>
      new Promise<AssistantMessage>((_resolve, reject) => {
        setImmediate(() => harness.session.abortCompaction());
        streamOptions?.signal?.addEventListener(
          "abort",
          () => reject(new Error("Request was aborted")),
          { once: true },
        );
      }),
  ]);

  await harness.session.prompt("First turn.");
  await harness.session.prompt("Second turn.");

  const callsBefore = harness.capturedCalls.length;
  await assert.rejects(harness.session.compact(), /cancelled|aborted/iu);
  // Only the single aborted handoff call was made — no second fallback call!
  assert.equal(harness.capturedCalls.length, callsBefore + 1);
  assert.equal(
    harness.session.sessionManager.getBranch().some((e) => e.type === "compaction"),
    false,
  );
});

test("warm prompt cache skips deep Shake in favor of Warm-Prefix Handoff when threshold is crossed organically", async (t: TestContext) => {
  // Warm prompt cache (300s TTL), window 32k, reserve 8k -> threshold 24k (leaving 8k headroom for warm-prefix handoff).
  const harness = await createCompactionHarness(t, {
    contextWindow: 32_000,
    promptCacheTtlMs: 300_000,
    settings: {
      compaction: {
        enabled: true,
        reserveTokens: 8_000,
        keepRecentTokens: 800,
      },
    },
  });

  const oldLogFile = join(harness.directory, "old.log");
  await writeFile(
    oldLogFile,
    Array.from({ length: 300 }, (_, i) => `old log ${i}: ${"b".repeat(80)}`).join("\n"),
    "utf8",
  );

  harness.setResponses([
    // Early heavy tool result (~6.9k tokens).
    () =>
      fauxAssistantMessage([fauxToolCall("read", { path: "old.log" }, { id: "old-r" })], {
        stopReason: "toolUse",
      }),
    () => fauxAssistantMessage("Processed old.log."),
    // Add ~18k of subsequent conversation so old.log sits behind >16k warm-cached suffix and total crosses 24k threshold while staying under 32k window.
    () => fauxAssistantMessage("Architecture section A ".repeat(1_050)),
    () => fauxAssistantMessage("Architecture section B ".repeat(1_050)),
    () => fauxAssistantMessage("Architecture section C ".repeat(1_050)),
    // Automatic threshold Warm-Prefix Handoff call!
    () => fauxAssistantMessage(VALID_HANDOFF_DOC),
  ]);

  await harness.session.prompt("Inspect old.log.");
  await harness.session.prompt("Write section A.");
  await harness.session.prompt("Write section B.");
  await harness.session.prompt("Write section C.");

  const branch = harness.session.sessionManager.getBranch();
  // Zero context_edit entries were written (warm cache was not broken before handoff!).
  assert.equal(
    branch.some((e) => e.type === "context_edit"),
    false,
  );
  // Warm-Prefix Handoff ran automatically and simulated prompt cache recorded a large cacheRead hit!
  const compaction = branch.findLast((e): e is CompactionEntry => e.type === "compaction");
  assert.ok(compaction);
  assert.equal(isHandoffCompactionDetails(compaction.details), true);
  assert.ok((compaction.usage?.cacheRead ?? 0) > 10_000);
});
