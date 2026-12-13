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

const plainTheme = {
  fg: (_token: string, text: string) => text,
};

const taggedTheme = {
  fg: (token: string, text: string) => `<${token}>${text}</${token}>`,
};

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
    contextUsage: {
      tokens: 99_000,
      contextWindow: 1_000_000,
      percent: 9.9,
    },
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
  assert.equal(formatTokens(950), "950");
  assert.equal(formatTokens(1500), "1.5k");
  assert.equal(formatTokens(208_400), "208k");
  assert.equal(formatTokens(1_400_000), "1.4M");
  assert.equal(formatTokens(12_400_000), "12M");

  assert.equal(formatCwd("/home/dev", "/home/dev"), "~");
  assert.equal(formatCwd("/home/dev/projects/pi-packages", "/home/dev"), "~/projects/pi-packages");
  assert.equal(formatCwd("/opt/work", "/home/dev"), "/opt/work");
  assert.equal(formatCwd("/home/devkit", "/home/dev"), "/home/devkit");

  // Plain fields strip all VT500 sequences (CSI, OSC, APC with BEL/ST, DCS with ST only, C1) and collapse whitespace.
  assert.equal(
    sanitizePlainText(
      `  feat/${ESC}[31mred${ESC}[0m${ESC}]52;c;YQ==\u0007${ESC}Pqfoo\u0007bar${ESC}\\${CURSOR_MARKER}\u009d0;title\u009c\r\nnext\tpart\u0000  `,
    ),
    "feat/red next part",
  );
  assert.equal(sanitizePlainText(`${ESC}[1Aerror: missing`), "error: missing");
  assert.equal(sanitizeIdentifier(`/tmp/Project  A${CURSOR_MARKER}`), "/tmp/Project  A");

  // Extension status text preserves valid 7-bit SGR, terminates APC CURSOR_MARKER on BEL, and omits blank SGR runs.
  assert.equal(sanitizeStatusText(`build: ${CURSOR_MARKER}passed`), "build: passed");
  assert.equal(
    sanitizeStatusText(
      `${ESC}]52;c;YQ==\u0007${ESC}[2J${ESC}[33malert\nnow${ESC}[0m\u0007${ESC}_Gf=100;ok${ESC}\\`,
    ),
    `${ESC}[33malert now${ESC}[0m`,
  );
  assert.equal(sanitizeStatusText(`${ESC}[33m   \n\t  ${ESC}[0m`), "");

  const statuses = new Map<string, string>([
    ["zeta", "zeta: active"],
    ["background", "  background: 1\nrunning  "],
    ["alpha", "alpha: ready"],
    ["empty", "   \n\t  "],
    ["sgr-blank", `${ESC}[33m   ${ESC}[0m`],
    ["subagents", "subagents: 2 running"],
    ["swarm", "swarm: 1 working · 1 waiting"],
  ]);
  assert.deepEqual(orderExtensionStatuses(statuses), [
    "swarm: 1 working · 1 waiting",
    "subagents: 2 running",
    "background: 1 running",
    "alpha: ready",
    "zeta: active",
  ]);
});

test("renderStatuslineRows sanitizes untrusted location/model fields, preserves narrow statuses, and formats stats", () => {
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

  // Distinct identifiers (paths, branches such as \u3000main, and model IDs such as Acme  XL) preserve literal spaces.
  const [doubleSpaceLine1, doubleSpaceLine2] = renderStatuslineRows(
    baseState({
      cwd: "/tmp/Project  A",
      branch: "\u3000main",
      model: {
        id: "Acme  XL",
        provider: "acme",
        reasoning: false,
        contextWindow: 128_000,
      },
      availableProviderCount: 1,
      usageTotals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    }),
    120,
    plainTheme,
  );
  const [singleSpacePwd] = renderStatuslineRows(
    baseState({ cwd: "/tmp/Project A", branch: "main" }),
    120,
    plainTheme,
  );
  assert.equal(doubleSpaceLine1, "/tmp/Project  A (\u3000main)");
  assert.equal(singleSpacePwd, "/tmp/Project A (main)");
  assert.equal(doubleSpaceLine2, "Acme  XL · 9.9%/1.0M (auto)");
  const [, singleProviderIdleLine2] = renderStatuslineRows(
    baseState({
      availableProviderCount: 1,
      usageTotals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    }),
    120,
    plainTheme,
  );
  assert.equal(singleProviderIdleLine2, "claude-opus-4-6 • high · 9.9%/1.0M (auto)");

  // Escape sequences and newlines in cwd, branch, sessionName, model, and unclosed SGR statuses stay contained.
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
  assert.match(warningLine2, /<warning>75\.0%\/1\.0M \(auto\)<\/warning>/u);
  assert.match(warningLine2, /<dim>\$0\.809<\/dim>/u);

  const [, errorLine2] = renderStatuslineRows(
    baseState({
      contextUsage: { tokens: 950_000, contextWindow: 1_000_000, percent: 95 },
    }),
    220,
    taggedTheme,
  );
  assert.match(errorLine2, /<error>95\.0%\/1\.0M \(auto\)<\/error>/u);

  // Narrow-width truncation rules: preserve active statuses and model/context first.
  const [idleNarrowLine1] = renderStatuslineRows(baseState(), 24, plainTheme);
  assert.equal(stripVTControlCharacters(idleNarrowLine1), "~/projects/pi-package...");

  const [shortLocationLine1] = renderStatuslineRows(
    baseState({
      cwd: "/home/dev",
      branch: null,
      extensionStatuses: new Map([["subagents", "subagents: 2 running"]]),
    }),
    25,
    plainTheme,
  );
  assert.equal(shortLocationLine1, "~ · subagents: 2 running");

  const deepState = baseState({
    cwd: "/home/dev/projects/pi-packages/packages/statusline",
    branch: "feat/narrow-statusline",
    sessionName: "ui polish",
    extensionStatuses: new Map([
      ["subagents", "subagents: 2 running"],
      ["background", "background: 1 running"],
    ]),
  });
  const [splitLine1, splitLine2] = renderStatuslineRows(deepState, 72, plainTheme);
  assert.equal(
    stripVTControlCharacters(splitLine1),
    "~/projects/pi-packages... · subagents: 2 running · background: 1 running",
  );
  assert.equal(
    stripVTControlCharacters(splitLine2),
    "claude-opus-4-6 • high (anthropic) · 9.9%/1.0M (auto) · $0.809 · ↑208...",
  );

  const [tightLine1, tightLine2] = renderStatuslineRows(deepState, 46, plainTheme);
  assert.equal(
    stripVTControlCharacters(tightLine1),
    "subagents: 2 running · background: 1 running",
  );
  assert.equal(
    stripVTControlCharacters(tightLine2),
    "claude-opus-4-6 • high (anthropic) · 9.9%/1...",
  );

  const [cjkLine1At16] = renderStatuslineRows(
    baseState({
      extensionStatuses: new Map([
        ["subagents", `${ESC}[33m子代理: 2 运行中${ESC}[0m`],
        ["background", "后台任务: 1 运行中"],
      ]),
    }),
    16,
    plainTheme,
  );
  assert.equal(cjkLine1At16, `${ESC}[33m子代理: 2 运${ESC}[0m...${ESC}[0m`);
});

test("accumulateSessionStats and createStatuslineFooter cache stats in O(1) per frame and invalidate cleanly", () => {
  const firstUsageEntry = {
    type: "usage",
    id: "u1",
    parentId: null,
    timestamp: "2026-01-01T00:00:00Z",
    kind: "cache_warm",
    provider: "anthropic",
    model: "claude",
    usage: {
      input: 100,
      output: 0,
      cacheRead: 900,
      cacheWrite: 0,
      totalTokens: 1000,
      cost: { input: 0.01, output: 0, cacheRead: 0.01, cacheWrite: 0, total: 0.02 },
    },
  } satisfies SessionEntry;
  const entries: SessionEntry[] = [
    firstUsageEntry,
    {
      type: "message",
      id: "m1",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:01Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude",
        responseModel: "claude-20261201",
        usage: {
          input: 200,
          output: 50,
          cacheRead: 800,
          cacheWrite: 0,
          totalTokens: 1050,
          cost: { input: 0.02, output: 0.01, cacheRead: 0.01, cacheWrite: 0, total: 0.04 },
        },
        stopReason: "stop",
        timestamp: 1,
      },
    },
    {
      type: "usage",
      id: "u2",
      parentId: "m1",
      timestamp: "2026-01-01T00:00:02Z",
      kind: "subagent",
      provider: "openai-codex",
      model: "gpt-6.3-astra",
      note: "reviewer",
      usage: {
        input: 500,
        output: 150,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 650,
        cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
      },
    },
  ];

  const stats = accumulateSessionStats(entries);
  assert.deepEqual(stats.usageTotals, {
    input: 800,
    output: 200,
    cacheRead: 1700,
    cacheWrite: 0,
    cost: 0.09,
  });
  assert.equal(stats.latestCacheHitRate, 80);

  let sessionId = "s1";
  let leafId: string | null = null;
  let treeVersion = 0;
  let currentEntries = entries;
  let scans = 0;
  let renderRequests = 0;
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
    {
      requestRender: () => {
        renderRequests++;
      },
    } as unknown as TUI,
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

  // Repeated frames, visual TUI invalidate(), and cloned Model objects keep O(1) CachedStats.
  model = model ? { ...model } : undefined;
  footer.invalidate();
  footer.render(120);
  footer.render(80);
  assert.equal(scans, 1);

  // Visual invalidate() preserves CachedStats even if side-branch entries exist at the same leafId,
  // while advancing treeVersion (session_tree) refreshes totals immediately.
  currentEntries = [...entries, { ...firstUsageEntry, id: "u3", parentId: "u1" }];
  footer.invalidate();
  footer.render(120);
  assert.equal(scans, 1);
  treeVersion++;
  assert.match(footer.render(120)[1] ?? "", /\$0\.110/u);
  assert.equal(scans, 2);

  // Changing modelKey, leafId, or sessionId each trigger exactly one rescan.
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
  assert.equal(renderRequests, 1);
  footer.dispose();
  assert.equal(unsubscribed, true);
});
