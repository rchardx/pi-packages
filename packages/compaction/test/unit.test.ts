import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  type BoundaryState,
  buildSessionProjection,
  estimateTokens,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { completeAutocompactArgs, formatAutocompactStatus } from "../index.ts";
import {
  formatTokenCount,
  isCompactionConfig,
  loadConfig,
  parseConfig,
  parseThresholdInput,
  resolveCappedThresholdTokens,
  resolveEffectiveThresholdTokens,
  resolveModelCompactionSettings,
  saveConfig,
} from "../src/config.ts";
import { estimateProjectedTokens, prepareBranchCompaction } from "../src/prepare.ts";

function makeUsage(input: number, output = 10, totalCost = 0.01) {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: totalCost, output: 0, cacheRead: 0, cacheWrite: 0, total: totalCost },
  };
}

test("config parsing, atomic persistence, and threshold input shorthands enforce invariants", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-compaction-unit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, "nested", "compaction.json");

  // Missing file defaults to null (native model context window).
  assert.deepEqual(await loadConfig(configPath), { thresholdTokens: null });

  assert.deepEqual(parseConfig({}), { thresholdTokens: null });
  assert.deepEqual(parseConfig({ thresholdTokens: null }), { thresholdTokens: null });
  assert.deepEqual(parseConfig({ thresholdTokens: 400_000 }), { thresholdTokens: 400_000 });

  for (const invalid of [
    null,
    "400k",
    [],
    { thresholdTokens: 0 },
    { thresholdTokens: -100 },
    { thresholdTokens: 1.5 },
    { thresholdTokens: Number.POSITIVE_INFINITY },
    { thresholdTokens: "400000" },
    { thresholdTokens: 400_000, extra: true },
    JSON.parse('{"__proto__": {"thresholdTokens": 1}}'),
  ]) {
    assert.throws(() => parseConfig(invalid));
  }

  assert.equal(isCompactionConfig({ thresholdTokens: 400_000 }), true);
  assert.equal(isCompactionConfig({ thresholdTokens: null }), true);
  assert.equal(isCompactionConfig({ thresholdTokens: 0 }), false);
  assert.equal(isCompactionConfig(null), false);

  await saveConfig({ thresholdTokens: 400_000 }, configPath);
  assert.deepEqual(await loadConfig(configPath), { thresholdTokens: 400_000 });
  await saveConfig({ thresholdTokens: null }, configPath);
  assert.deepEqual(await loadConfig(configPath), { thresholdTokens: null });

  await writeFile(configPath, "{not-json", "utf8");
  await assert.rejects(loadConfig(configPath), /Invalid compaction configuration/u);

  for (const [input, expected] of [
    ["off", null],
    ["OFF", null],
    ["  400k  ", 400_000],
    ["400K", 400_000],
    ["400000", 400_000],
    ["1m", 1_000_000],
    ["1.5M", 1_500_000],
    ["250.5k", 250_500],
  ] as const) {
    assert.deepEqual(parseThresholdInput(input), { thresholdTokens: expected });
  }

  for (const badInput of [
    "",
    "   ",
    "reset",
    "auto",
    "0",
    "-5k",
    "12.5",
    "400k extra",
    "0.0001k",
  ]) {
    assert.throws(() => parseThresholdInput(badInput));
  }

  assert.equal(formatTokenCount(850), "850");
  assert.equal(formatTokenCount(2_500), "2.5k");
  assert.equal(formatTokenCount(400_000), "400k");
  assert.equal(formatTokenCount(1_000_000), "1.0M");
});

test("threshold resolution, completions, and status formatting compose with model windows and overrides", () => {
  const settings = resolveModelCompactionSettings(
    {
      compaction: {
        enabled: true,
        reserveTokens: 20_000,
        keepRecentTokens: 25_000,
        modelOverrides: {
          "anthropic/claude-opus-4-6": { reserveTokens: 32_000 },
        },
      },
    },
    { provider: "anthropic", id: "claude-opus-4-6" },
  );
  assert.deepEqual(settings, {
    enabled: true,
    reserveTokens: 32_000,
    keepRecentTokens: 25_000,
  });

  // 1M window with 16,384 reserve -> native 983,616; 400k caps it.
  assert.equal(resolveCappedThresholdTokens(1_000_000, 16_384, 400_000), 400_000);
  assert.equal(resolveEffectiveThresholdTokens(1_000_000, 16_384, 400_000), 400_000);

  // Physical 400k window with 16,384 reserve -> native 383,616 is tighter than 400k.
  assert.equal(resolveCappedThresholdTokens(400_000, 16_384, 400_000), null);
  assert.equal(resolveEffectiveThresholdTokens(400_000, 16_384, 400_000), 383_616);

  // 200k window -> native 183,616 is tighter than 400k.
  assert.equal(resolveCappedThresholdTokens(200_000, 16_384, 400_000), null);
  assert.equal(resolveEffectiveThresholdTokens(200_000, 16_384, 400_000), 183_616);

  // Unset threshold -> native.
  assert.equal(resolveCappedThresholdTokens(1_000_000, 16_384, null), null);
  assert.equal(resolveEffectiveThresholdTokens(1_000_000, 16_384, null), 983_616);

  assert.deepEqual(
    completeAutocompactArgs("4")?.map((item) => item.value),
    ["400k"],
  );
  assert.equal(completeAutocompactArgs("400k extra"), null);

  assert.match(
    formatAutocompactStatus({
      thresholdTokens: null,
      autoCompactEnabled: true,
      reserveTokens: 16_384,
      contextWindow: 1_000_000,
      currentTokens: 120_000,
    }),
    /Autocompact threshold: off \(native trigger 984k on 1\.0M window; current 120k\)/u,
  );
  assert.match(
    formatAutocompactStatus({
      thresholdTokens: 400_000,
      autoCompactEnabled: true,
      reserveTokens: 16_384,
      contextWindow: 1_000_000,
      currentTokens: 203_000,
    }),
    /Autocompact threshold: 400k \(400,000 tokens\) \(effective trigger 400k on 1\.0M window; current 203k\)/u,
  );
  assert.match(
    formatAutocompactStatus({
      thresholdTokens: 400_000,
      autoCompactEnabled: false,
      reserveTokens: 16_384,
      contextWindow: 200_000,
    }),
    /capped by 200k model window\).*disabled in Pi settings/u,
  );
});

function boundary(sm: SessionManager, entries: BoundaryState["entries"] = []): BoundaryState {
  const projection = buildSessionProjection(sm.getBranch());
  return {
    entries,
    continue: false,
    outcome: "completed",
    context: {
      contextEntries: projection.entries,
      contextMessages: projection.messages,
      llmMessages: [],
      pendingMessages: [],
      canContinue: true,
    },
  };
}

test("draft edits invalidate provider usage and summaries use only edited messages and durable cut points", () => {
  const sm = SessionManager.inMemory();
  const system = { role: "system" as const, content: "a".repeat(800), timestamp: 0 };
  sm.appendMessage(system);
  const targetId = sm.appendMessage({ role: "user", content: "private", timestamp: 1 });
  sm.appendMessage({ role: "system", content: "", sections: { extra: "more" }, timestamp: 2 });
  const keptId = sm.appendMessage({ role: "user", content: "keep", timestamp: 3 });
  const replacement = { content: "safe" };
  sm.appendContextEdit(targetId, replacement);
  sm.appendCustomMessageEntry("update", "pending".repeat(200), true);
  const event = boundary(sm, [
    { type: "context_edit", targetId, replacement },
    { type: "custom_message", customType: "update", content: "pending".repeat(200), display: true },
  ]);
  const tokens = estimateProjectedTokens(event, 900_000);
  assert.equal(tokens, estimateTokens(system) + 1 + 1 + 1 + 350);
  const prep = prepareBranchCompaction(
    event,
    { enabled: true, reserveTokens: 100, keepRecentTokens: 1 },
    tokens,
  );
  assert.equal(prep?.firstKeptEntryId, keptId);
  assert.deepEqual(prep?.messagesToSummarize, [{ role: "user", content: "safe", timestamp: 1 }]);
});

test("compaction preserves cut points, split turns, and file operations across checkpoints", () => {
  const sm = SessionManager.inMemory("/tmp/compaction-prep");

  // Single short turn within keepRecentTokens has no summarizable prefix.
  sm.appendMessage({ role: "user", content: "Hello", timestamp: 1 });
  sm.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "Hi there" }],
    api: "openai-completions",
    provider: "mock",
    model: "test-1m",
    usage: makeUsage(50_000),
    stopReason: "stop",
    timestamp: 2,
  });
  assert.equal(
    prepareBranchCompaction(
      boundary(sm),
      {
        enabled: true,
        reserveTokens: 16_384,
        keepRecentTokens: 20_000,
      },
      50_010,
    ),
    undefined,
  );

  // Append tool calls (read/edit) and another user turn exceeding keepRecentTokens.
  sm.appendMessage({ role: "user", content: "Inspect and update src/a.ts", timestamp: 3 });
  sm.appendMessage({
    role: "assistant",
    content: [
      { type: "toolCall", id: "tc1", name: "read", arguments: { path: "src/read-only.ts" } },
      { type: "toolCall", id: "tc2", name: "edit", arguments: { path: "src/edited.ts" } },
    ],
    api: "openai-completions",
    provider: "mock",
    model: "test-1m",
    usage: makeUsage(120_000),
    stopReason: "toolUse",
    timestamp: 4,
  });
  sm.appendMessage({
    role: "toolResult",
    toolCallId: "tc1",
    toolName: "read",
    content: [{ type: "text", text: "x".repeat(2_000) }],
    isError: false,
    timestamp: 5,
  });
  sm.appendMessage({
    role: "toolResult",
    toolCallId: "tc2",
    toolName: "edit",
    content: [{ type: "text", text: "updated" }],
    isError: false,
    timestamp: 6,
  });
  const keptUserId = sm.appendMessage({
    role: "user",
    content: "y".repeat(2_000),
    timestamp: 7,
  });
  sm.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "z".repeat(2_000) }],
    api: "openai-completions",
    provider: "mock",
    model: "test-1m",
    usage: makeUsage(410_000, 500),
    stopReason: "stop",
    timestamp: 8,
  });

  const settings = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 800 };
  const event = boundary(sm);
  const prep = prepareBranchCompaction(event, settings, estimateProjectedTokens(event, 410_500));
  assert.ok(prep);
  assert.equal(prep.firstKeptEntryId, keptUserId);
  assert.equal(prep.isSplitTurn, false);
  assert.equal(prep.tokensBefore, 410_500);
  assert.deepEqual([...prep.fileOps.read], ["src/read-only.ts"]);
  assert.deepEqual([...prep.fileOps.edited], ["src/edited.ts"]);

  sm.appendCompaction("Summary checkpoint", prep.firstKeptEntryId, prep.tokensBefore, {
    readFiles: ["src/read-only.ts"],
    modifiedFiles: ["src/edited.ts"],
  });

  // Split-turn preparation when one multi-step user turn exceeds keepRecentTokens, preserving prior file details.
  sm.appendMessage({ role: "user", content: "Start long tool chain", timestamp: 9 });
  sm.appendMessage({
    role: "assistant",
    content: [{ type: "toolCall", id: "tc3", name: "write", arguments: { path: "src/new.ts" } }],
    api: "openai-completions",
    provider: "mock",
    model: "test-1m",
    usage: makeUsage(420_000),
    stopReason: "toolUse",
    timestamp: 10,
  });
  sm.appendMessage({
    role: "toolResult",
    toolCallId: "tc3",
    toolName: "write",
    content: [{ type: "text", text: "a".repeat(2_400) }],
    isError: false,
    timestamp: 11,
  });
  const splitKeptId = sm.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "b".repeat(2_400) }],
    api: "openai-completions",
    provider: "mock",
    model: "test-1m",
    usage: makeUsage(440_000),
    stopReason: "stop",
    timestamp: 12,
  });

  const splitPrep = prepareBranchCompaction(
    boundary(sm),
    { ...settings, keepRecentTokens: 500 },
    440_010,
  );
  assert.ok(splitPrep);
  assert.equal(splitPrep.firstKeptEntryId, splitKeptId);
  assert.equal(splitPrep.isSplitTurn, true);
  assert.equal(splitPrep.previousSummary, "Summary checkpoint");
  assert.ok(splitPrep.turnPrefixMessages.length > 0);
  assert.deepEqual([...splitPrep.fileOps.read], ["src/read-only.ts"]);
  assert.deepEqual([...splitPrep.fileOps.edited], ["src/edited.ts"]);
  assert.deepEqual([...splitPrep.fileOps.written], ["src/new.ts"]);
});
