import assert from "node:assert/strict";
import { before, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
  type ContextUsage,
  createCodemodeExtension,
  createReadTool,
  createWriteToolDefinition,
  type ExtensionAPI,
  type ExtensionContext,
  highlightCode,
  initTheme,
  type ReadonlyFooterDataProvider,
  type SessionEntry,
  type Theme,
  ToolExecutionComponent,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  KeybindingsManager,
  setKeybindings,
  type Terminal,
  Text,
  type TUI,
  TUI_KEYBINDINGS,
  TuiMainScreen,
} from "@earendil-works/pi-tui";
import {
  ansiTheme,
  assertCardLines,
  assertClippedTitle,
} from "../../../scripts/card-assertions.ts";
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
import {
  countDiffLines,
  createCompactToolRenderers,
  resolveCompactToolRenderer,
  sanitizeToolText,
  singleLine,
} from "../src/tools.ts";

const ESC = "\u001b";
const plainTheme = { fg: (_token: string, text: string) => text };
const taggedTheme = { fg: (token: string, text: string) => `<${token}>${text}</${token}>` };

const defaultBindings = new KeybindingsManager({
  ...TUI_KEYBINDINGS,
  "app.tools.expand": { defaultKeys: "ctrl+o" },
});

function createStubTui(): TuiMainScreen {
  const terminal: Terminal = {
    columns: 100,
    rows: 24,
    kittyProtocolActive: false,
    start() {},
    stop() {},
    write() {},
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus() {},
    async drainInput() {},
  };
  return new TuiMainScreen(terminal);
}

before(() => {
  initTheme("dark");
  setKeybindings(defaultBindings);
});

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
        ["swarm", "swarm: 1 working, 1 waiting"],
      ]),
    ),
    [
      "swarm: 1 working, 1 waiting",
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
        cwd: "/home/dev/My  Project",
        branch: "team  branch",
        model: {
          id: "custom  model",
          provider: "local  proxy",
          reasoning: false,
          contextWindow: 128_000,
        },
        usageTotals: idleUsage,
      }),
      120,
      plainTheme,
    ),
    ["~/My  Project (team  branch)", "custom  model (local  proxy) · 9.9%/1.0M (auto)"],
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
  assert.match(warningLine2, /<dim>claude-4 • off \(anthro pic\)<\/dim>/u);
  assert.match(warningLine2, /<warning>75\.0%\/1\.0M \(auto\)<\/warning>.*<dim>\$0\.809<\/dim>/u);
  assert.match(
    renderStatuslineRows(
      baseState({ contextUsage: { tokens: 950_000, contextWindow: 1_000_000, percent: 95 } }),
      220,
      taggedTheme,
    )[1],
    /<error>95\.0%\/1\.0M \(auto\)<\/error>/u,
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
    cwd: "/home/dev/projects/pi-packages/packages/ui",
    branch: "feat/narrow-ui",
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
  let sessionName: string | undefined;
  let scans = 0;
  let nameReads = 0;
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
        getSessionName: () => {
          nameReads++;
          return sessionName;
        },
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
  assert.equal(nameReads, 1);

  // Repeated renders, visual invalidate(), and cloned Model instances retain CachedStats in O(1).
  model = model ? { ...model } : undefined;
  currentEntries = [...entries, { ...warmEntry, id: "u3", parentId: "u1" }];
  sessionName = "audit";
  footer.invalidate();
  footer.render(120);
  footer.render(80);
  assert.equal(scans, 1);
  assert.equal(nameReads, 1);

  // Advancing treeVersion (session_tree), modelKey, leafId, or sessionId each rescan once.
  treeVersion++;
  const refreshed = footer.render(120);
  assert.match(refreshed[0] ?? "", /• audit/u);
  assert.match(refreshed[1] ?? "", /\$0\.110/u);
  assert.equal(scans, 2);
  assert.equal(nameReads, 2);

  if (model) model = { ...model, contextWindow: 1_000_000 };
  contextUsage = { tokens: 20_000, contextWindow: 1_000_000, percent: 2 };
  assert.match(footer.render(120)[1] ?? "", /2\.0%\/1\.0M \(auto\)/u);
  assert.equal(scans, 3);
  assert.equal(nameReads, 3);

  leafId = "u3";
  footer.render(120);
  assert.equal(scans, 4);
  assert.equal(nameReads, 4);
  sessionId = "s2";
  footer.render(120);
  assert.equal(scans, 5);
  assert.equal(nameReads, 5);

  onBranch?.();
  assert.equal(renders, 1);
  footer.dispose();
  assert.equal(unsubscribed, true);
});

test("resolveCompactToolRenderer preserves compact suite tools and collapses built-in, codemode, and MCP tool calls by default", async (t) => {
  const customExpand = new KeybindingsManager(
    { ...TUI_KEYBINDINGS, "app.tools.expand": { defaultKeys: "ctrl+o" } },
    { "app.tools.expand": "ctrl+g" },
  );
  setKeybindings(customExpand);
  t.after(() => setKeybindings(defaultBindings));

  assert.equal(sanitizeToolText(`ok${ESC}[2J${CURSOR_MARKER}\u0000\u0007\r\nnext`), "ok\nnext");
  assert.equal(
    sanitizeToolText(`${ESC}[1Afirst line\nsecond message`),
    "first line\nsecond message",
  );
  assert.equal(singleLine("hello\n  world\t!", 10), "hello wor…");
  assert.deepEqual(countDiffLines("--- a\n+++ b\n-1 old\n+1 new\n+2 added"), {
    added: 2,
    removed: 1,
  });

  // Suite tools and custom extension tools with own renderers pass through untouched.
  const customRenderer = {
    renderCall: () => new Text("custom-call", 0, 0),
    renderResult: () => new Text("custom-result", 0, 0),
  } satisfies ToolRenderers;
  for (const name of ["ask", "subagent", "swarm", "web_search", "bash_cancel", "my_custom_tool"]) {
    assert.equal(
      resolveCompactToolRenderer(name, () => customRenderer),
      customRenderer,
    );
  }
  for (const renderer of [
    { renderCall: customRenderer.renderCall },
    { renderResult: customRenderer.renderResult },
  ]) {
    assert.equal(
      resolveCompactToolRenderer("custom", () => renderer),
      renderer,
    );
  }
  assert.equal(
    resolveCompactToolRenderer("unregistered", () => undefined),
    undefined,
  );
  for (const name of ["edit", "write", "bash", "codemode", "mcp__docs__search"]) {
    const resolved = resolveCompactToolRenderer(name, () => customRenderer);
    assert.ok(resolved && resolved !== customRenderer);
    assert.equal(resolved.renderShell, "default");
  }

  const ui = createStubTui();
  t.after(() => ui.stop());
  const host = new Map<string, ToolRenderers>([
    ["write", createWriteToolDefinition(".") as ToolRenderers],
  ]);
  await createCodemodeExtension()({
    registerTool(tool: ToolRenderers & { name: string }) {
      host.set(tool.name, tool);
    },
    on() {},
  } as unknown as ExtensionAPI);
  assert.ok(host.get("codemode")?.renderCall);
  const makeCard = (toolName: string, args: unknown) =>
    new ToolExecutionComponent(
      toolName,
      `call-${toolName}`,
      args,
      { outputPad: 0, showImages: false },
      resolveCompactToolRenderer(toolName, () => host.get(toolName)),
      ui,
      "/home/dev/repo",
    );
  const cardLines = (card: ToolExecutionComponent, expanded = false, width = 120) => {
    card.setExpanded(expanded);
    return card
      .render(width)
      .map((line) => stripVTControlCharacters(line).trimEnd())
      .slice(2, -1);
  };

  for (const toolName of ["edit", "write", "read", "bash", "codemode", "grep", "find", "ls"]) {
    const renderers = createCompactToolRenderers(toolName);
    assert.ok(renderers.renderCall);
    assertClippedTitle(
      renderers.renderCall(
        { path: "src/app.ts", command: "npm test", code: "return 1;", pattern: "foo" },
        ansiTheme,
        { state: {}, cwd: "/home/dev/repo", expanded: false } as Parameters<
          typeof renderers.renderCall
        >[2],
      ),
    );
  }

  for (const name of ["read", "write", "edit", "grep", "find", "ls"]) {
    const path = `~/${"p".repeat(100)}/file.ts`;
    const pattern = `${"x".repeat(90)}END`;
    const glob = `${"g".repeat(50)}.ts`;
    const card = makeCard(name, { path, pattern, glob });
    assert.equal(cardLines(card, false, 36).length, 1);
    const expanded = cardLines(card, true, 36).join("");
    assert.ok(expanded.includes(path), name);
    if (name === "grep" || name === "find") assert.ok(expanded.includes(pattern));
    if (name === "grep") assert.ok(expanded.includes(glob));
  }

  // HTML export shares row state but never re-renders the call when expanding results.
  const exported = createCompactToolRenderers("mcp__docs__search");
  assert.ok(exported.renderCall && exported.renderResult);
  const exportArgs = { query: `${"q".repeat(100)} end-of-query` };
  const row = {
    args: exportArgs,
    state: {},
    expanded: false,
    keyHint: () => "",
  } as unknown as Parameters<typeof exported.renderCall>[2];
  const preview = exported.renderCall(exportArgs, ansiTheme, row);
  assert.ok(!preview.render(80).join("").includes("end-of-query"));
  const full = exported.renderResult(
    { content: [], details: undefined },
    { expanded: true, isPartial: false },
    ansiTheme,
    { ...row, expanded: true },
  );
  assert.ok(full.render(80).join("").includes("end-of-query"));

  // 1. edit: collapsed single-row header + diff stats; expanded renders full diff via renderDiff.
  const editCard = makeCard("edit", {
    path: "src/index.ts",
    edits: [
      { oldText: "const a = 1;", newText: "const a = 2;" },
      { oldText: "let b = 3;", newText: "const b = 3;\nconst c = 4;" },
    ],
  });
  assert.deepEqual(cardLines(editCard, false), ["edit src/index.ts (2 edits)"]);
  editCard.updateResult({
    content: [{ type: "text", text: "Successfully replaced 2 block(s) in src/index.ts." }],
    details: {
      diff: " 1 import x from 'x';\n-2 const a = 1;\n+2 const a = 2;\n-3 let b = 3;\n+3 const b = 3;\n+4 const c = 4;",
      firstChangedLine: 2,
    },
    isError: false,
    durationMs: 420,
  });
  assert.deepEqual(cardLines(editCard, false), [
    "edit src/index.ts (2 edits)",
    "+3 / -2 · 0.4s · ctrl+g to expand",
  ]);
  const expandedEdit = cardLines(editCard, true);
  assert.equal(expandedEdit[0], "edit src/index.ts (2 edits)");
  assert.equal(expandedEdit[1], "+3 / -2 · 0.4s · ctrl+g to collapse");
  assert.ok(expandedEdit.some((line) => line.includes("-2 const a = 1;")));
  assert.ok(expandedEdit.some((line) => line.includes("+4 const c = 4;")));

  // 2. write: collapsed hides file content; expanded shows highlighted source.
  const writeCard = makeCard("write", {
    path: "src/hello.ts",
    content: "export const x = 1;\nexport const y = 2;\n",
  });
  assert.deepEqual(cardLines(writeCard, false), ["write src/hello.ts (2 lines)"]);
  writeCard.updateResult({
    content: [{ type: "text", text: "Successfully wrote to src/hello.ts" }],
    isError: false,
    durationMs: 110,
  });
  assert.deepEqual(cardLines(writeCard, false), [
    "write src/hello.ts (2 lines)",
    "Written · 0.1s · ctrl+g to expand",
  ]);
  const expandedWrite = cardLines(writeCard, true);
  assert.ok(expandedWrite.some((line) => line.includes("export const x = 1;")));
  assert.ok(expandedWrite.includes("Written · 0.1s · ctrl+g to collapse"));

  // 3. bash: collapsed hides stdout preview, handles background job start, and expands full output.
  const bashCard = makeCard("bash", { command: "echo one\necho two", timeout: 10 });
  assert.deepEqual(cardLines(bashCard, false), ["$ echo one ⏎ echo two (timeout 10s)"]);
  bashCard.updateResult({ content: [{ type: "text", text: "one\n" }], isError: false }, true);
  assert.deepEqual(cardLines(bashCard, false), [
    "$ echo one ⏎ echo two (timeout 10s)",
    "Running (1 line) · ctrl+g to expand",
  ]);
  bashCard.updateResult({
    content: [{ type: "text", text: "one\ntwo\nthree\n" }],
    isError: false,
    durationMs: 1500,
  });
  assert.deepEqual(cardLines(bashCard, false), [
    "$ echo one ⏎ echo two (timeout 10s)",
    "3 lines · 1.5s · ctrl+g to expand",
  ]);
  assert.deepEqual(cardLines(bashCard, true), [
    "$ echo one",
    "echo two (timeout 10s)",
    "3 lines · 1.5s · ctrl+g to collapse",
    "",
    "one",
    "two",
    "three",
  ]);

  for (const shell of ["bash", "powershell"]) {
    const command = `echo 'a   b' ${"x".repeat(80)} END`;
    const card = makeCard(shell, { command });
    assert.equal(cardLines(card, false, 32).length, 1);
    const expanded = cardLines(card, true, 32);
    assert.ok(expanded[0]?.includes("'a   b'"));
    assert.ok(expanded.join("").endsWith("END"));
  }

  bashCard.updateResult({
    content: [{ type: "text", text: "hi\n\nCommand exited with code 1" }],
    isError: true,
  });
  assert.match(cardLines(bashCard)[1] ?? "", /^Error: Command exited with code 1/u);
  assert.ok(cardLines(bashCard, true).includes("hi"));

  for (const name of ["bash", "codemode", "mcp__docs__search"]) {
    const card = makeCard(name, {});
    const fullOutputPath = "/tmp/full.txt";
    card.updateResult({
      content: [
        {
          type: "text",
          text: `partial\n\n[Full output: ${fullOutputPath} (read with offset/limit)]`,
        },
      ],
      details: { fullOutputPath },
      isError: false,
    });
    assert.match(cardLines(card)[1] ?? "", /truncated/u);
    assert.equal(cardLines(card, true).join("").split(fullOutputPath).length, 2);
  }

  const bgBashCard = makeCard("bash", { command: "npm run dev", background: true });
  bgBashCard.updateResult({
    content: [{ type: "text", text: "Background job bg_1234abcd started." }],
    details: { jobId: "bg_1234abcd" },
    isError: false,
    durationMs: 50,
  });
  assert.deepEqual(cardLines(bgBashCard, false), [
    "$ npm run dev",
    "Started background job bg_1234abcd · 0.1s",
  ]);

  assert.ok(cardLines(bgBashCard, true, 30).join("").includes("bg_1234abcd"));

  const read = createReadTool(".", {
    operations: {
      access: async () => {},
      readFile: async () => Buffer.from("abc\n".repeat(3000)),
    },
  });
  for (const args of [{ path: "example.txt", limit: 1 }, { path: "example.txt" }]) {
    const card = makeCard("read", args);
    const result = await read.execute("read", args);
    card.updateResult({ ...result, isError: false });
    const summary = cardLines(card)[1] ?? "";
    assert.match(summary, args.limit ? /^Read ·/u : /^truncated \(2000\/3000\)/u);
    assert.ok(cardLines(card, true).some((line) => line.includes("to continue.")));
  }

  // Report output lines, not inferred search hits or directory entries.
  for (const [name, text] of [
    ["grep", "No matches found"],
    ["find", "No files found matching pattern"],
    ["ls", "(empty directory)"],
  ] as const) {
    const card = makeCard(name, {});
    card.updateResult({ content: [{ type: "text", text }], isError: false });
    assert.match(cardLines(card)[1] ?? "", /^1 line ·/u);
    assert.ok(cardLines(card, true).includes(text));
  }

  for (const name of ["read", "codemode", "mcp__docs__image"]) {
    const card = makeCard(name, {});
    card.updateResult({
      content: [{ type: "image", data: "AA==", mimeType: "image/png" }],
      details: name === "read" ? { imageUnsupportedByModel: "text-only" } : undefined,
      isError: false,
    });
    const collapsed = cardLines(card);
    assert.equal(collapsed.length, 2);
    const expanded = cardLines(card, true).join("\n");
    assert.match(expanded, /image\/png/u);
    if (name === "read") {
      assert.match(collapsed[1] ?? "", /model saw placeholder/u);
      assert.match(expanded, /text-only does not support images/u);
    }
  }

  // 4. codemode: collapsed hides script and nested calls; expanded shows script, calls, and output.
  const codeCard = makeCard("codemode", {
    code: "// @options: {\"timeout_ms\": 5000}\nconst out = await tools.read({ path: 'a.ts' });\nreturn out;",
  });
  assert.deepEqual(cardLines(codeCard, false), [
    "codemode  const out = await tools.read({ path: 'a.ts' }); (3 lines)",
  ]);
  codeCard.updateResult({
    content: [
      { type: "text", text: "Script completed\nWall time 0.2 seconds\nOutput:\n" },
      { type: "text", text: "line 1\nline 2" },
    ],
    details: {
      calls: [
        { name: "read", args: '{"path":"a.ts"}', status: "ok", durationMs: 18 },
        { name: "models.classify", status: "ok", cost: 0.0025 },
        { name: "models.generate", status: "ok", cost: 0.0175 },
      ],
    },
    isError: false,
    durationMs: 210,
  });
  assert.deepEqual(cardLines(codeCard, false), [
    "codemode  const out = await tools.read({ path: 'a.ts' }); (3 lines)",
    "3 calls · 2 output lines · 0.2s · ctrl+g to expand",
  ]);
  const expandedCode = cardLines(codeCard, true);
  assert.ok(expandedCode.some((line) => line.includes("await tools.read")));
  assert.ok(expandedCode.some((line) => line.includes('✓ read {"path":"a.ts"} 18ms')));
  assert.ok(expandedCode.includes("✓ models.classify $0.0025"));
  assert.ok(expandedCode.includes("Model calls: $0.02"));
  assert.ok(expandedCode.includes("line 2"));

  const failedScript = makeCard("codemode", { code: "throw new Error('boom')" });
  failedScript.updateResult({
    content: [
      { type: "text", text: "Script failed\nWall time 0.2 seconds\nOutput:\n" },
      { type: "text", text: "success\n\nScript error:\nboom\nScript error:\nmisleading" },
    ],
    isError: true,
  });
  assert.equal(cardLines(failedScript)[1], "Script failed · ctrl+g to expand");
  assert.ok(cardLines(failedScript, true).includes("boom"));

  // 5. MCP / generic tool & multi-line errors: collapsed keeps single-line error preview; sanitizes controls.
  const mcpCard = makeCard("mcp__docs__search", {
    query: `pi${ESC}[2J\u0007 extensions`,
    limit: 5,
  });
  assert.deepEqual(cardLines(mcpCard, false), ['docs/search  query="pi extensions" limit=5']);
  mcpCard.updateResult({
    content: [{ type: "text", text: `Connection refused${ESC}]52;c;YQ==\u0007\nRetry in 5s` }],
    isError: true,
    durationMs: 800,
  });
  assert.deepEqual(cardLines(mcpCard, false), [
    'docs/search  query="pi extensions" limit=5',
    "Error: Connection refused · +1 lines · 0.8s · ctrl+g to expand",
  ]);
  assert.deepEqual(cardLines(mcpCard, true), [
    "docs/search",
    "  query: pi extensions",
    "  limit: 5",
    "Error · 0.8s · ctrl+g to collapse",
    "",
    "Connection refused",
    "Retry in 5s",
  ]);

  const readCard = makeCard("read", { path: "src/hello.ts" });
  readCard.updateResult({
    content: [{ type: "text", text: "const answer = 42;" }],
    isError: false,
  });
  assert.ok(cardLines(readCard, true).includes("const answer = 42;"));

  // Verify width bounds, background SGR preservation, and control stripping across dark/light themes and narrow widths.
  for (const themeName of ["dark", "light"] as const) {
    initTheme(themeName);
    const [keyword] = highlightCode("const", "javascript");
    assert.ok(keyword && keyword !== "const");
    for (const card of [writeCard, codeCard, readCard]) {
      card.invalidate();
      for (const expanded of [false, true, false, true]) {
        card.setExpanded(expanded);
        const rendered = card.render(120);
        assertCardLines(rendered, 120);
        assert.equal(rendered.join("").includes(keyword), expanded);
      }
    }
    for (const expanded of [false, true]) {
      for (const width of [20, 40, 80]) {
        for (const card of [
          editCard,
          writeCard,
          readCard,
          bashCard,
          bgBashCard,
          codeCard,
          mcpCard,
        ]) {
          card.invalidate();
          card.setExpanded(expanded);
          const rendered = card.render(width);
          assertCardLines(rendered, width);
          const joined = rendered.join("\n");
          for (const forbidden of [`${ESC}[2J`, `${ESC}]52;`, CURSOR_MARKER, "\u0000", "\u0007"]) {
            assert.ok(!joined.includes(forbidden));
          }
        }
      }
    }
  }
  initTheme("dark");
});
