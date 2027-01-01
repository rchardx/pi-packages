import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  type AssistantMessage,
  contentText,
  type Model,
  type Tool,
  type Usage,
} from "@earendil-works/pi-ai";
import { SessionManager, type ToolInfo } from "@earendil-works/pi-coding-agent";
import {
  cleanupEphemeralArtifacts,
  isArtifactRecoveryPath,
  reserveArtifactFile,
  resolveArtifactDirectory,
} from "../src/artifacts.ts";
import {
  computeAnthropicLookbackFloor,
  computeWarmShakeFloor,
  isPromptCacheWarm,
} from "../src/cache.ts";
import {
  applyHandoffReplayFraming,
  convertMessagesForLlm,
  type ExtensionSettings,
  filterCodemodeOnlyDeclarations,
  shouldRetryHandoffWithAutoToolChoice,
} from "../src/handoff.ts";
import {
  computeFileLists,
  formatFileOperations,
  HANDOFF_METHOD,
  hasValidHandoffGoal,
  isHandoffCompactionDetails,
  renderHandoffPrompt,
  renderHandoffSummaryContext,
} from "../src/prompts.ts";
import { planShake } from "../src/shake.ts";
import {
  compactShakeText,
  isAlreadyShakenText,
  SUPERSEDED_READ_NOTICE,
  shakeCompactFooter,
  shakePlaceholder,
} from "../src/shake-text.ts";

function makeUsage(input: number, output = 100, cacheRead = 0, cacheWrite = 0): Usage {
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function makeModel(
  overrides: Partial<Model<"anthropic-messages">> = {},
): Model<"anthropic-messages"> {
  return {
    id: "claude-sonnet-test",
    name: "Claude Sonnet Test",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    contextWindow: 100_000,
    maxTokens: 16_384,
    promptCache: {
      short: 300,
      long: 3_600,
    },
    ...overrides,
  } as Model<"anthropic-messages">;
}

function makeAssistant(
  content: AssistantMessage["content"],
  options: {
    provider?: string;
    model?: string;
    usage?: Usage;
    stopReason?: AssistantMessage["stopReason"];
    errorMessage?: string;
    timestamp?: number;
  } = {},
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: options.provider ?? "anthropic",
    model: options.model ?? "claude-sonnet-test",
    usage: options.usage ?? makeUsage(1_000),
    stopReason: options.stopReason ?? "stop",
    ...(options.errorMessage !== undefined ? { errorMessage: options.errorMessage } : {}),
    timestamp: options.timestamp ?? Date.now(),
  };
}

test("compactShakeText preserves head, tail, and signal anchors while enforcing <60% size gate", () => {
  const lines: string[] = [];
  for (let i = 1; i <= 120; i++) {
    if (i === 42) {
      lines.push("export async function computeCriticalTokenBudget(windowSize: number) {");
    } else if (i === 85) {
      lines.push("Error: expected valid signature on assistant replay block");
    } else {
      lines.push(
        `verbose build log line ${i} - padding output payload for test suite verification`,
      );
    }
  }
  const raw = lines.join("\n");
  const compacted = compactShakeText(raw, {
    footer: (omitted) => shakeCompactFooter(omitted, 2_400, 1, "/tmp/artifacts/1.log"),
  });

  assert.ok(compacted !== undefined);
  assert.ok(compacted.length < raw.length * 0.6);
  assert.match(compacted, /verbose build log line 1 /u);
  assert.match(compacted, /export async function computeCriticalTokenBudget/u);
  assert.match(compacted, /Error: expected valid signature/u);
  assert.match(compacted, /verbose build log line 120 /u);
  assert.match(
    compacted,
    /\[… \d+ lines compacted \(~2400 tokens\) — recover: \/tmp\/artifacts\/1\.log \(region 1\)\]/u,
  );
  assert.equal(isAlreadyShakenText(compacted), true);
  assert.equal(isAlreadyShakenText(shakePlaceholder(1_200, 2, "/tmp/artifacts/1.log")), true);
  assert.equal(isAlreadyShakenText(SUPERSEDED_READ_NOTICE), true);

  // Short texts that do not shrink by at least 40% return undefined.
  assert.equal(
    compactShakeText("short line 1\nshort line 2\nshort line 3", { footer: "[footer]" }),
    undefined,
  );
});

test("artifact reservation writes numbered multi-region files atomically and cleans up ephemeral dirs", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-compaction-unit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sessionFile = join(dir, "session-abc.jsonl");
  const persistedDir = resolveArtifactDirectory({ sessionFile, sessionId: "abc" });
  assert.equal(persistedDir, join(dir, "session-abc-artifacts"));

  const first = await reserveArtifactFile(persistedDir);
  const second = await reserveArtifactFile(persistedDir);
  assert.equal(first.path, join(persistedDir, "1.log"));
  assert.equal(second.path, join(persistedDir, "2.log"));

  await first.commit([
    { label: "bash: npm test", tokens: 1_500, originalText: "first test output" },
    { label: "read: src/index.ts", tokens: 900, originalText: "second file body" },
  ]);
  await second.discard();

  const saved = await readFile(first.path, "utf8");
  assert.match(saved, /### region 1 \(bash: npm test, ~1500 tok\)\n\nfirst test output/u);
  assert.match(saved, /### region 2 \(read: src\/index\.ts, ~900 tok\)\n\nsecond file body/u);
  await assert.rejects(access(second.path));

  assert.equal(isArtifactRecoveryPath(first.path, dir, persistedDir), true);
  assert.equal(isArtifactRecoveryPath(`@${first.path}`, dir, undefined), true);
  assert.equal(isArtifactRecoveryPath("src/index.ts", dir, persistedDir), false);

  // Ephemeral (--no-session) directory lifecycle.
  const ephemeralSessionId = "ephemeral-subagent-1";
  const ephemeralDir = resolveArtifactDirectory({
    sessionFile: undefined,
    sessionId: ephemeralSessionId,
  });
  const ephemeralFile = await reserveArtifactFile(ephemeralDir);
  await ephemeralFile.commit([{ label: "bash", tokens: 500, originalText: "temp log" }]);
  await access(ephemeralFile.path);

  await cleanupEphemeralArtifacts(ephemeralSessionId);
  await assert.rejects(access(ephemeralDir));
});

test("isPromptCacheWarm tracks TTL, model switches, and cache_warm usage entries", () => {
  const now = 1_700_000_000_000;
  const model = makeModel();
  const manager = SessionManager.inMemory("/workspace");

  manager.appendMessage({
    role: "user",
    content: [{ type: "text", text: "hello" }],
    timestamp: now - 60_000,
  });
  manager.appendMessage(
    makeAssistant([{ type: "text", text: "reply" }], { timestamp: now - 60_000 }),
  );

  // Within 5-minute TTL -> warm.
  assert.equal(isPromptCacheWarm(model, manager.getBranch(), now), true);
  // Past 5-minute TTL -> cold.
  assert.equal(isPromptCacheWarm(model, manager.getBranch(), now + 301_000), false);
  // Different active model -> cold.
  const switched = makeModel({ id: "claude-opus-other" });
  assert.equal(isPromptCacheWarm(switched, manager.getBranch(), now), false);

  // Uncached model (no promptCache metadata) -> always cold.
  const uncached = makeModel();
  delete (uncached as { promptCache?: unknown }).promptCache;
  assert.equal(isPromptCacheWarm(uncached, manager.getBranch(), now), false);
});

test("planShake respects warm-cache deep protection, cold-cache full trim, protections, and hysteresis gates", () => {
  const now = 1_700_000_000_000;
  const cwd = "/workspace";
  const artifactDir = "/workspace/.sessions/s1-artifacts";
  const model = makeModel({ contextWindow: 80_000 });
  const thresholdTokens = 64_000; // target recovery <= 51,200; min savings >= 20%

  const buildHeavyText = (tag: string, linesCount = 450) =>
    Array.from(
      { length: linesCount },
      (_, idx) => `${tag} log line ${idx + 1}: ${"x".repeat(90)}`,
    ).join("\n");

  const manager = SessionManager.inMemory(cwd);
  manager.appendMessage({
    role: "user",
    content: [{ type: "text", text: "investigate test failures" }],
    timestamp: now - 500_000,
  });

  // Protected tool calls: ask, SKILL.md read, artifact recovery read, plus superseded read & heavy bash.
  manager.appendMessage(
    makeAssistant(
      [
        { type: "toolCall", id: "call-ask", name: "ask", arguments: {} },
        {
          type: "toolCall",
          id: "call-skill",
          name: "read",
          arguments: { path: "skills/review/SKILL.md" },
        },
        {
          type: "toolCall",
          id: "call-spill",
          name: "read",
          arguments: { path: `${artifactDir}/1.log` },
        },
        { type: "toolCall", id: "call-read-1", name: "read", arguments: { path: "src/app.ts" } },
        { type: "toolCall", id: "call-bash-1", name: "bash", arguments: { command: "npm test" } },
      ],
      { timestamp: now - 490_000, usage: makeUsage(4_000) },
    ),
  );

  const askId = manager.appendMessage({
    role: "toolResult",
    toolCallId: "call-ask",
    toolName: "ask",
    content: [{ type: "text", text: buildHeavyText("user-ask-answer", 80) }],
    isError: false,
    timestamp: now - 489_000,
  });
  const skillId = manager.appendMessage({
    role: "toolResult",
    toolCallId: "call-skill",
    toolName: "read",
    content: [{ type: "text", text: buildHeavyText("skill-instructions", 80) }],
    isError: false,
    timestamp: now - 488_000,
  });
  const spillReadId = manager.appendMessage({
    role: "toolResult",
    toolCallId: "call-spill",
    toolName: "read",
    content: [{ type: "text", text: buildHeavyText("recovered-spill", 80) }],
    isError: false,
    timestamp: now - 487_000,
  });
  const oldReadId = manager.appendMessage({
    role: "toolResult",
    toolCallId: "call-read-1",
    toolName: "read",
    content: [{ type: "text", text: buildHeavyText("old-app-ts", 200) }],
    isError: false,
    timestamp: now - 486_000,
  });
  const heavyBash1Id = manager.appendMessage({
    role: "toolResult",
    toolCallId: "call-bash-1",
    toolName: "bash",
    content: [{ type: "text", text: buildHeavyText("first-suite", 600) }],
    isError: false,
    timestamp: now - 485_000,
  });

  // Newer complete read of src/app.ts + another heavy bash + 20k protected recent tail.
  manager.appendMessage(
    makeAssistant(
      [
        { type: "toolCall", id: "call-read-2", name: "read", arguments: { path: "src/app.ts" } },
        {
          type: "toolCall",
          id: "call-bash-2",
          name: "bash",
          arguments: { command: "npm run bench" },
        },
      ],
      { timestamp: now - 450_000, usage: makeUsage(35_000) },
    ),
  );
  const newReadId = manager.appendMessage({
    role: "toolResult",
    toolCallId: "call-read-2",
    toolName: "read",
    content: [{ type: "text", text: buildHeavyText("new-app-ts", 120) }],
    isError: false,
    timestamp: now - 449_000,
  });
  const heavyBash2Id = manager.appendMessage({
    role: "toolResult",
    toolCallId: "call-bash-2",
    toolName: "bash",
    content: [{ type: "text", text: buildHeavyText("bench-suite", 600) }],
    isError: false,
    timestamp: now - 448_000,
  });

  // Add 18k recent assistant/user tail so older results sit deep in history.
  for (let turn = 0; turn < 12; turn++) {
    manager.appendMessage({
      role: "user",
      content: [{ type: "text", text: `followup ${turn}: ${"y".repeat(2_800)}` }],
      timestamp: now - 50_000 + turn * 1_000,
    });
    manager.appendMessage(
      makeAssistant([{ type: "text", text: `analysis ${turn}: ${"z".repeat(2_800)}` }], {
        timestamp: now - 49_500 + turn * 1_000,
        usage: makeUsage(68_000),
      }),
    );
  }

  const projection = manager.buildSessionProjection();
  const branch = manager.getBranch();

  // 1) When cache is WARM (`now`), deep bloat sits behind 18k+ tail and >14 positions -> Shake refuses to break warm cache!
  const warmPlan = planShake({
    projectedEntries: projection.entries,
    branchEntries: branch,
    model,
    thresholdTokens,
    cwd,
    artifactDir,
    now,
  });
  assert.equal(warmPlan, undefined);
  assert.ok(computeWarmShakeFloor(projection.entries, 0, model) > 6);
  assert.ok(computeAnthropicLookbackFloor(projection.entries, 0) > 6);

  // 2) When cache is COLD (`now + 600_000`, past 5-min TTL), full-branch Shake reclaims >=20% and drops <=80% threshold!
  const coldPlan = planShake({
    projectedEntries: projection.entries,
    branchEntries: branch,
    model,
    thresholdTokens,
    cwd,
    artifactDir,
    now: now + 600_000,
  });
  assert.ok(coldPlan !== undefined);
  assert.equal(coldPlan.cacheWarm, false);
  assert.ok(coldPlan.tokensAfter <= Math.floor(0.8 * thresholdTokens));
  assert.ok(coldPlan.tokensFreed >= Math.ceil(coldPlan.tokensBefore * 0.2));

  const drafts = coldPlan.materialize(`${artifactDir}/2.log`);
  const editedIds = new Set(drafts.map((d) => d.targetId));

  // Protected items were never touched.
  assert.equal(editedIds.has(askId), false);
  assert.equal(editedIds.has(skillId), false);
  assert.equal(editedIds.has(spillReadId), false);
  assert.equal(editedIds.has(newReadId), false);

  // Superseded read was replaced without consuming an artifact region.
  const supersededDraft = drafts.find((d) => d.targetId === oldReadId);
  assert.ok(supersededDraft?.replacement !== null);
  assert.deepEqual(supersededDraft?.replacement.content, [
    { type: "text", text: SUPERSEDED_READ_NOTICE },
  ]);

  // Heavy bash1 + superseded oldRead already drop context below the 80% recovery band,
  // so progressive trimming stops without touching newer heavyBash2!
  assert.equal(editedIds.has(heavyBash1Id), true);
  assert.equal(editedIds.has(heavyBash2Id), false);
  assert.equal(coldPlan.artifactRegions.length, 1);
});

test("handoff prompt helpers, replay framing, codemode-only filter, and auto-tool_choice retry matcher", () => {
  const promptWithFocus = renderHandoffPrompt("preserve database migration rollback steps");
  assert.match(promptWithFocus, /## Goal/u);
  assert.match(promptWithFocus, /Additional focus: preserve database migration rollback steps/u);
  assert.equal(hasValidHandoffGoal("## Goal\nShip compaction\n\n## Next Steps\n1. Test"), true);
  assert.equal(hasValidHandoffGoal("### Goal\nWrong heading level"), false);

  const lists = computeFileLists({
    read: new Set(["src/a.ts", "src/b.ts"]),
    edited: new Set(["src/b.ts"]),
    written: new Set(["src/c.ts"]),
  });
  assert.deepEqual(lists, { readFiles: ["src/a.ts"], modifiedFiles: ["src/b.ts", "src/c.ts"] });
  assert.match(
    formatFileOperations(lists.readFiles, lists.modifiedFiles),
    /<read-files>\nsrc\/a\.ts\n<\/read-files>\n\n<modified-files>\nsrc\/b\.ts\nsrc\/c\.ts\n<\/modified-files>/u,
  );

  // Replay framing only rewrites compaction entries authored with details.method === "handoff".
  const summaryMessages: AgentMessage[] = [
    {
      role: "compactionSummary",
      summary: "## Goal\nContinue refactor",
      tokensBefore: 90_000,
      timestamp: 123,
    },
  ];
  assert.equal(
    isHandoffCompactionDetails({ method: HANDOFF_METHOD, readFiles: [], modifiedFiles: [] }),
    true,
  );
  assert.equal(isHandoffCompactionDetails({ readFiles: [], modifiedFiles: [] }), false);

  const handoffFramed = applyHandoffReplayFraming(summaryMessages, {
    type: "compaction",
    id: "c1",
    parentId: null,
    timestamp: new Date().toISOString(),
    summary: "## Goal\nContinue refactor",
    firstKeptEntryId: "e1",
    tokensBefore: 90_000,
    details: { method: HANDOFF_METHOD, readFiles: [], modifiedFiles: [] },
  });
  assert.equal(handoffFramed.changed, true);
  const firstFramed = handoffFramed.messages[0];
  assert.ok(firstFramed && firstFramed.role === "user");
  assert.equal(
    typeof firstFramed.content === "string"
      ? firstFramed.content
      : contentText(firstFramed.content),
    renderHandoffSummaryContext("## Goal\nContinue refactor"),
  );

  const defaultCompactionUntouched = applyHandoffReplayFraming(summaryMessages, {
    type: "compaction",
    id: "c2",
    parentId: null,
    timestamp: new Date().toISOString(),
    summary: "plain host summary",
    firstKeptEntryId: "e1",
    tokensBefore: 90_000,
    details: { readFiles: [], modifiedFiles: [] },
  });
  assert.equal(defaultCompactionUntouched.changed, false);

  // Codemode-only declaration filter strips active `direct` tools while keeping `codemode` and `model-only` tools.
  const declaredTools: Tool[] = [
    { name: "codemode", description: "run code", parameters: {} as Tool["parameters"] },
    { name: "read", description: "read file", parameters: {} as Tool["parameters"] },
    { name: "ask", description: "ask user", parameters: {} as Tool["parameters"] },
  ];
  const systemTranscript: AgentMessage[] = [
    { role: "system", content: "base", toolsAdded: declaredTools, timestamp: 1 },
  ];
  const toolInfos = [
    { name: "codemode", exposure: "model-only" },
    { name: "read", exposure: "direct" },
    { name: "ask", exposure: "model-only" },
  ] as unknown as ToolInfo[];
  const filtered = filterCodemodeOnlyDeclarations(
    systemTranscript,
    { codemode: { mode: "only" } } as ExtensionSettings,
    ["codemode", "read", "ask"],
    toolInfos,
  );
  const keptToolNames = (filtered[0] as { toolsAdded?: Tool[] }).toolsAdded?.map((t) => t.name);
  assert.deepEqual(keptToolNames, ["codemode", "ask"]);

  // Block-images conversion parity.
  const convertedNoImages = convertMessagesForLlm(
    [
      {
        role: "user",
        content: [
          { type: "image", data: "AAAA", mimeType: "image/png" },
          { type: "image", data: "BBBB", mimeType: "image/png" },
          { type: "text", text: "inspect screenshot" },
        ],
        timestamp: 1,
      },
    ],
    true,
  );
  assert.deepEqual(convertedNoImages[0]?.content, [
    { type: "text", text: "Image reading is disabled." },
    { type: "text", text: "inspect screenshot" },
  ]);

  // Auto tool_choice fallback detector.
  assert.equal(
    shouldRetryHandoffWithAutoToolChoice(
      makeAssistant([], {
        stopReason: "error",
        errorMessage: "400 Bad Request: only tool_choice 'auto' is supported by this model",
      }),
    ),
    true,
  );
  assert.equal(
    shouldRetryHandoffWithAutoToolChoice(
      makeAssistant([], { stopReason: "error", errorMessage: "rate limit exceeded" }),
    ),
    false,
  );
});
