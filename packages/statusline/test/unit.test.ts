import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type {
  ContextUsage,
  ExtensionAPI,
  ExtensionContext,
  ReadonlyFooterDataProvider,
  SessionEntry,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, type TUI } from "@earendil-works/pi-tui";
import {
  accumulateSessionStats,
  createStatuslineFooter,
  formatCwd,
  formatTokens,
  orderExtensionStatuses,
  renderStatuslineRows,
  type StatuslineState,
  sanitizeIdentifier,
  sanitizePlainText,
  sanitizeStatusText,
} from "../src/footer.ts";

const ESC = "\u001b";
const plainTheme = { fg: (_token: string, text: string) => text };
const taggedTheme = { fg: (token: string, text: string) => `<${token}>${text}</${token}>` };

function baseState(overrides: Partial<StatuslineState> = {}): StatuslineState {
  return {
    cwd: "/home/dev/projects/pi-packages",
    home: "/home/dev",
    branch: "main",
    extensionStatuses: new Map(),
    usageTotals: {
      input: 208_000,
      output: 25_000,
      cacheRead: 1_400_000,
      cacheWrite: 0,
      cost: 0.809,
    },
    latestCacheHitRate: 97.4,
    contextUsage: { tokens: 99_000, contextWindow: 1_000_000, percent: 9.9 },
    autoCompactEnabled: true,
    model: {
      id: "claude-opus-4-6",
      provider: "anthropic",
      reasoning: true,
      contextWindow: 1_000_000,
    },
    thinkingLevel: "high",
    availableProviderCount: 2,
    ...overrides,
  };
}

test("formatTokens, formatCwd, sanitizers, and orderExtensionStatuses enforce display invariants", () => {
  for (const [count, expected] of [
    [950, "950"],
    [1500, "1.5k"],
    [208_400, "208k"],
    [1_400_000, "1.4M"],
    [12_400_000, "12M"],
  ] as const) {
    assert.equal(formatTokens(count), expected);
  }

  assert.equal(formatCwd("/home/dev", "/home/dev"), "~");
  assert.equal(formatCwd("/home/dev/projects/pi-packages", "/home/dev"), "~/projects/pi-packages");
  assert.equal(formatCwd("/opt/work", "/home/dev"), "/opt/work");
  assert.equal(formatCwd("/home/devkit", "/home/dev"), "/home/devkit");

  assert.equal(
    sanitizePlainText(
      `  feat/${ESC}[31mred${ESC}[0m${ESC}]52;c;YQ==\u0007${ESC}Pqfoo\u0007bar${ESC}\\${CURSOR_MARKER}\u009d0;title\u009c\r\nnext\tpart\u0000  `,
    ),
    "feat/red next part",
  );
  assert.equal(sanitizePlainText(`${ESC}[1Aerror: missing`), "error: missing");
  assert.equal(sanitizeIdentifier(`/tmp/Project  A${CURSOR_MARKER}`), "/tmp/Project  A");

  assert.equal(sanitizeStatusText(`build: ${CURSOR_MARKER}passed`), "build: passed");
  assert.equal(
    sanitizeStatusText(
      `${ESC}]52;c;YQ==\u0007${ESC}[2J${ESC}[33malert\nnow${ESC}[0m\u0007${ESC}_Gf=100;ok${ESC}\\`,
    ),
    `${ESC}[33malert now${ESC}[0m`,
  );
  assert.equal(sanitizeStatusText(`${ESC}[33m   \n\t  ${ESC}[0m`), "");

  assert.deepEqual(
    orderExtensionStatuses(
      new Map([
        ["zeta", "zeta: active"],
        ["background", "  background: 1\nrunning  "],
        ["alpha", "alpha: ready"],
        ["empty", "   \n\t  "],
        ["sgr-blank", `${ESC}[33m   ${ESC}[0m`],
        ["subagents", "subagents: 2 running"],
        ["swarm", "swarm: 1 working · 1 waiting"],
      ]),
    ),
    [
      "swarm: 1 working · 1 waiting",
      "subagents: 2 running",
      "background: 1 running",
      "alpha: ready",
      "zeta: active",
    ],
  );
});

test("renderStatuslineRows sanitizes untrusted fields, preserves narrow statuses, and formats stats", () => {
  const [line1, line2] = renderStatuslineRows(
    baseState({
      extensionStatuses: new Map([
        ["background", "background: 1 running"],
        ["subagents", "subagents: 2 running"],
      ]),
    }),
    120,
    plainTheme,
  );
  assert.equal(
    line1,
    "~/projects/pi-packages (main) · subagents: 2 running · background: 1 running",
  );
  assert.equal(
    line2,
    "claude-opus-4-6 • high (anthropic) · 9.9%/1.0M (auto) · $0.809 · ↑208k ↓25k R1.4M CH97.4%",
  );

  // Identifiers preserve literal spaces; single-provider zero-usage sessions omit provider suffix and zero counters.
  const idleUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  assert.deepEqual(
    renderStatuslineRows(
      baseState({
        cwd: "/tmp/Project  A",
        branch: "\u3000main",
        model: { id: "Acme  XL", provider: "acme", reasoning: false, contextWindow: 128_000 },
        availableProviderCount: 1,
        usageTotals: idleUsage,
      }),
      120,
      plainTheme,
    ),
    ["/tmp/Project  A (\u3000main)", "Acme  XL · 9.9%/1.0M (auto)"],
  );
  assert.equal(
    renderStatuslineRows(
      baseState({ availableProviderCount: 1, usageTotals: idleUsage }),
      120,
      plainTheme,
    )[1],
    "claude-opus-4-6 • high · 9.9%/1.0M (auto)",
  );

  const [sanitizedLine1, warningLine2] = renderStatuslineRows(
    baseState({
      cwd: `/home/dev/work\n${ESC}]52;c;YQ==\u0007repo`,
      branch: `feat/${ESC}[2Jbranch\r\n2`,
      sessionName: `refactor\n${ESC}[31mauth${ESC}[0m`,
      extensionStatuses: new Map([
        ["alpha", `${ESC}[33munclosed`],
        ["zeta", "plain"],
      ]),
      contextUsage: { tokens: 750_000, contextWindow: 1_000_000, percent: 75 },
      model: {
        id: `claude${ESC}[2J-4`,
        provider: `anthro\npic`,
        reasoning: true,
        contextWindow: 1_000_000,
      },
      thinkingLevel: "off",
    }),
    220,
    taggedTheme,
  );
  assert.equal(
    sanitizedLine1,
    `<dim>~/work repo (feat/branch 2) • refactor auth</dim><dim> · </dim>${ESC}[33munclosed${ESC}[0m<dim> · </dim><dim>plain</dim>`,
  );
  assert.match(warningLine2, /<dim>claude-4 • thinking off \(anthro pic\)<\/dim>/u);
  assert.match(warningLine2, /<warning>75\.0%\/1\.0M \(auto\)<\/warning>.*<dim>\$0\.809<\/dim>/u);
  assert.match(
    renderStatuslineRows(
      baseState({ contextUsage: { tokens: 950_000, contextWindow: 1_000_000, percent: 95 } }),
      220,
      taggedTheme,
    )[1],
    /<error>95\.0%\/1\.0M \(auto\)<\/error>/u,
  );

  // Global compaction threshold annotates `(auto <threshold>)` and scales warning/error colors
  // only when the configured threshold lowers the active model's native trigger.
  assert.match(
    renderStatuslineRows(
      baseState({
        contextUsage: { tokens: 203_000, contextWindow: 1_000_000, percent: 20.3 },
        compactionThresholdTokens: 400_000,
      }),
      220,
      taggedTheme,
    )[1],
    /<dim>20\.3%\/1\.0M \(auto 400k\)<\/dim>/u,
  );
  assert.match(
    renderStatuslineRows(
      baseState({
        contextUsage: { tokens: 300_000, contextWindow: 1_000_000, percent: 30 },
        compactionThresholdTokens: 400_000,
      }),
      220,
      taggedTheme,
    )[1],
    /<warning>30\.0%\/1\.0M \(auto 400k\)<\/warning>/u,
  );
  assert.match(
    renderStatuslineRows(
      baseState({
        contextUsage: { tokens: 370_000, contextWindow: 1_000_000, percent: 37 },
        compactionThresholdTokens: 400_000,
      }),
      220,
      taggedTheme,
    )[1],
    /<error>37\.0%\/1\.0M \(auto 400k\)<\/error>/u,
  );
  assert.match(
    renderStatuslineRows(
      baseState({
        contextUsage: { tokens: 40_000, contextWindow: 200_000, percent: 20 },
        model: {
          id: "claude-sonnet-4-6",
          provider: "anthropic",
          reasoning: true,
          contextWindow: 200_000,
        },
        compactionThresholdTokens: 400_000,
      }),
      220,
      taggedTheme,
    )[1],
    /<dim>20\.0%\/200k \(auto\)<\/dim>/u,
  );
  assert.match(
    renderStatuslineRows(
      baseState({
        contextUsage: { tokens: 370_000, contextWindow: 1_000_000, percent: 37 },
        autoCompactEnabled: false,
        compactionThresholdTokens: 400_000,
      }),
      220,
      taggedTheme,
    )[1],
    /<dim>37\.0%\/1\.0M<\/dim>/u,
  );

  assert.equal(
    stripVTControlCharacters(renderStatuslineRows(baseState(), 24, plainTheme)[0]),
    "~/projects/pi-package...",
  );
  assert.equal(
    renderStatuslineRows(
      baseState({
        cwd: "/home/dev",
        branch: null,
        extensionStatuses: new Map([["subagents", "subagents: 2 running"]]),
      }),
      25,
      plainTheme,
    )[0],
    "~ · subagents: 2 running",
  );

  const deepState = baseState({
    cwd: "/home/dev/projects/pi-packages/packages/statusline",
    branch: "feat/narrow-statusline",
    sessionName: "ui polish",
    extensionStatuses: new Map([
      ["subagents", "subagents: 2 running"],
      ["background", "background: 1 running"],
    ]),
  });
  assert.deepEqual(renderStatuslineRows(deepState, 72, plainTheme).map(stripVTControlCharacters), [
    "~/projects/pi-packages... · subagents: 2 running · background: 1 running",
    "claude-opus-4-6 • high (anthropic) · 9.9%/1.0M (auto) · $0.809 · ↑208...",
  ]);
  assert.deepEqual(renderStatuslineRows(deepState, 46, plainTheme).map(stripVTControlCharacters), [
    "subagents: 2 running · background: 1 running",
    "claude-opus-4-6 • high (anthropic) · 9.9%/1...",
  ]);
  assert.equal(
    renderStatuslineRows(
      baseState({
        extensionStatuses: new Map([
          ["subagents", `${ESC}[33m子代理: 2 运行中${ESC}[0m`],
          ["background", "后台任务: 1 运行中"],
        ]),
      }),
      16,
      plainTheme,
    )[0],
    `${ESC}[33m子代理: 2 运${ESC}[0m...${ESC}[0m`,
  );
});

test("accumulateSessionStats and createStatuslineFooter cache stats in O(1) per frame and invalidate cleanly", () => {
  const ts = "2026-01-01T00:00:00Z";
  const usage = (input: number, output: number, cacheRead: number, total: number) => ({
    input,
    output,
    cacheRead,
    cacheWrite: 0,
    totalTokens: input + output + cacheRead,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
  });
  const warmEntry: SessionEntry = {
    type: "usage",
    id: "u1",
    parentId: null,
    timestamp: ts,
    kind: "cache_warm",
    provider: "anthropic",
    model: "claude",
    usage: usage(100, 0, 900, 0.02),
  };
  const entries: SessionEntry[] = [
    warmEntry,
    {
      type: "message",
      id: "m1",
      parentId: "u1",
      timestamp: ts,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude",
        responseModel: "claude-20261201",
        usage: usage(200, 50, 800, 0.04),
        stopReason: "stop",
        timestamp: 1,
      },
    },
    {
      ...warmEntry,
      id: "u2",
      parentId: "m1",
      kind: "subagent",
      provider: "openai-codex",
      model: "gpt-6.3-astra",
      note: "reviewer",
      usage: usage(500, 150, 0, 0.03),
    },
  ];

  assert.deepEqual(accumulateSessionStats(entries), {
    usageTotals: { input: 800, output: 200, cacheRead: 1700, cacheWrite: 0, cost: 0.09 },
    latestCacheHitRate: 80,
  });

  let sessionId = "s1";
  let leafId: string | null = null;
  let treeVersion = 0;
  let currentEntries = entries;
  let scans = 0;
  let renders = 0;
  let onBranch: (() => void) | undefined;
  let unsubscribed = false;
  let model = {
    id: "claude-opus-5-5",
    provider: "anthropic",
    reasoning: true,
    contextWindow: 200_000,
  } as ExtensionContext["model"];
  let contextUsage: ContextUsage = { tokens: 20_000, contextWindow: 200_000, percent: 10 };

  const footer = createStatuslineFooter(
    {
      getSettings: () => ({ compaction: { enabled: true } }),
      getThinkingLevel: () => "high",
    } as unknown as ExtensionAPI,
    {
      get model() {
        return model;
      },
      thinkingLevel: "high",
      getContextUsage: () => contextUsage,
      sessionManager: {
        getSessionId: () => sessionId,
        getLeafId: () => leafId,
        getEntries: () => {
          scans++;
          return currentEntries;
        },
        getCwd: () => "/home/dev/repo",
        getSessionName: () => undefined,
      },
    } as unknown as ExtensionContext,
    { requestRender: () => void renders++ } as unknown as TUI,
    plainTheme as unknown as Theme,
    {
      getGitBranch: () => "main",
      getExtensionStatuses: () => new Map(),
      getAvailableProviderCount: () => 1,
      onBranchChange: (cb) => {
        onBranch = cb;
        return () => {
          unsubscribed = true;
        };
      },
    } satisfies ReadonlyFooterDataProvider,
    () => treeVersion,
  );

  assert.match(
    footer.render(120)[1] ?? "",
    /claude-opus-5-5 • high · 10\.0%\/200k \(auto\) · \$0\.090/u,
  );
  assert.equal(scans, 1);

  // Repeated renders, visual invalidate(), and cloned Model instances retain CachedStats in O(1).
  model = model ? { ...model } : undefined;
  currentEntries = [...entries, { ...warmEntry, id: "u3", parentId: "u1" }];
  footer.invalidate();
  footer.render(120);
  footer.render(80);
  assert.equal(scans, 1);

  // Advancing treeVersion (session_tree), modelKey, leafId, or sessionId each rescan once.
  treeVersion++;
  assert.match(footer.render(120)[1] ?? "", /\$0\.110/u);
  assert.equal(scans, 2);

  if (model) model = { ...model, contextWindow: 1_000_000 };
  contextUsage = { tokens: 20_000, contextWindow: 1_000_000, percent: 2 };
  assert.match(footer.render(120)[1] ?? "", /2\.0%\/1\.0M \(auto\)/u);
  assert.equal(scans, 3);

  leafId = "u3";
  footer.render(120);
  assert.equal(scans, 4);
  sessionId = "s2";
  footer.render(120);
  assert.equal(scans, 5);

  onBranch?.();
  assert.equal(renders, 1);
  footer.dispose();
  assert.equal(unsubscribed, true);
});
