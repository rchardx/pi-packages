import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
  type KeybindingsManager as AppKeybindingsManager,
  type ContextUsage,
  createCodemodeExtension,
  createReadTool,
  createWriteToolDefinition,
  type ExtensionAPI,
  type ExtensionContext,
  getSelectListTheme,
  highlightCode,
  initTheme,
  type ReadonlyFooterDataProvider,
  type SessionEntry,
  ToolExecutionComponent,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  type EditorTheme,
  KeybindingsManager,
  setKeybindings,
  type Terminal,
  Text,
  type TUI,
  TUI_KEYBINDINGS,
  TuiMainScreen,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { ansiTheme, assertCardLines } from "../../../scripts/card-assertions.ts";
import {
  accumulateSessionStats,
  type BorderIndicator,
  composeTopBorderContent,
  createStatuslineReaders,
  formatCwd,
  formatTokens,
  frameStatusBorder,
  orderExtensionStatuses,
  renderStatsRow,
  renderStatuslineRows,
  StatuslineEditor,
  type StatuslineState,
  sanitizeIdentifier,
  sanitizePlainText,
  sanitizeStatusText,
} from "../src/statusline.ts";
import { resolveCompactToolRenderer } from "../src/tools.ts";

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

test("frameStatusBorder and composeTopBorderContent fit exact border widths across indicators and scroll labels", () => {
  const state = baseState({
    extensionStatuses: new Map([["swarm", "swarm: 1 working"]]),
  });
  const working: BorderIndicator = {
    kind: "working",
    renderInBorder: (w) => "⠋ Working... (esc to interrupt)".slice(0, w),
    renderSpinnerInBorder: () => "⠋",
  };
  const compacting: BorderIndicator = {
    kind: "compaction",
    renderInBorder: (w) => "⠋ Auto-compacting... (esc to cancel)".slice(0, w),
    renderSpinnerInBorder: () => "⠋",
  };

  // Wide top border keeps the full working indicator alongside location and statuses.
  const wideTop = composeTopBorderContent(state, 120, plainTheme, working);
  assert.equal(
    wideTop,
    "⠋ Working... (esc to interrupt) · ~/projects/pi-packages (main) · swarm: 1 working",
  );

  // Constrained top border collapses working text to spinner-only so active statuses survive.
  const narrowWorking = composeTopBorderContent(state, 60, plainTheme, working);
  assert.match(narrowWorking, /^⠋ · ~\/projects\/.* · swarm: 1 working$/u);

  // When the spinner is hidden (`frames: []`), remaining border space still renders active statuses.
  const spinnerlessWorking: BorderIndicator = {
    kind: "working",
    renderInBorder: (w) => "Working...".slice(0, w),
    renderSpinnerInBorder: () => "",
  };
  for (const budget of [34, 54]) {
    const row = composeTopBorderContent(state, budget, plainTheme, spinnerlessWorking);
    assert.match(row, /^Working\.\.\. · .*swarm: 1 working$/u, `budget=${budget}`);
  }

  // High-priority compaction/retry indicators keep their full message ahead of location.
  const narrowCompacting = composeTopBorderContent(state, 60, plainTheme, compacting);
  assert.match(narrowCompacting, /^⠋ Auto-compacting\.\.\. \(esc to cancel\) · /u);

  for (const width of [1, 2, 5, 10, 18, 36, 76, 120]) {
    for (const scroll of [undefined, { direction: "↑" as const, count: 3 }]) {
      const top = frameStatusBorder(
        width,
        (budget) => composeTopBorderContent(state, budget, plainTheme, working),
        (s) => s,
        scroll,
      );
      const bottom = frameStatusBorder(
        width,
        (budget) => renderStatsRow(state, budget, plainTheme),
        (s) => s,
        scroll ? { direction: "↓", count: scroll.count } : undefined,
      );
      assert.equal(visibleWidth(top), width, `top width=${width}`);
      assert.equal(visibleWidth(bottom), width, `bottom width=${width}`);
      if (scroll && width >= 36) {
        assert.match(top, /↑ 3 more ──$/u);
        assert.match(bottom, /↓ 3 more ──$/u);
      }
    }
  }
});

test("StatuslineEditor embeds both rows in borders, preserves autocomplete, and caches stats in O(1)", async () => {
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
  let settingsReads = 0;
  let model = {
    id: "claude-opus-5-5",
    provider: "anthropic",
    reasoning: true,
    contextWindow: 200_000,
  } as ExtensionContext["model"];
  let contextUsage: ContextUsage = { tokens: 20_000, contextWindow: 200_000, percent: 10 };

  const provider: ReadonlyFooterDataProvider = {
    getGitBranch: () => "main",
    getExtensionStatuses: () => new Map([["swarm", "swarm: 1 working"]]),
    getAvailableProviderCount: () => 1,
    onBranchChange: () => () => {},
  };
  const tui = createStubTui();
  const mockTui = {
    ...tui,
    terminal: tui.terminal,
    requestRender: () => {},
  } as unknown as TUI;

  const readers = createStatuslineReaders(
    {
      getSettings: () => {
        settingsReads++;
        return { compaction: { enabled: true } };
      },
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
    () => provider,
    () => treeVersion,
  );

  const editorTheme: EditorTheme = {
    borderColor: (s) => s,
    selectList: getSelectListTheme(),
  };
  const editor = new StatuslineEditor(
    mockTui,
    editorTheme,
    defaultBindings as unknown as AppKeybindingsManager,
    readers,
    () => plainTheme,
  );
  assert.equal(editor.embedWorkingStatus, true);

  const initialFrame = editor.render(120);
  assert.equal(initialFrame.length, 3);
  assert.match(initialFrame[0] ?? "", /^── .*\/repo \(main\) · swarm: 1 working ──+$/u);
  assert.match(
    initialFrame[2] ?? "",
    /^── claude-opus-5-5 • high · 10\.0%\/200k \(auto\) · \$0\.090 .* ──+$/u,
  );
  // Top and bottom borders share one CachedStats scan and read settings only for the bottom border.
  assert.equal(scans, 1);
  assert.equal(nameReads, 1);
  assert.equal(settingsReads, 1);

  // Repeated renders, visual invalidate(), and cloned Model instances retain CachedStats in O(1).
  model = model ? { ...model } : undefined;
  currentEntries = [...entries, { ...warmEntry, id: "u3", parentId: "u1" }];
  sessionName = "audit";
  editor.invalidate();
  editor.render(120);
  editor.render(80);
  assert.equal(scans, 1);
  assert.equal(nameReads, 1);

  // Advancing treeVersion (session_tree), modelKey, leafId, or sessionId each rescan once.
  treeVersion++;
  const refreshed = editor.render(120);
  assert.match(refreshed[0] ?? "", /• audit/u);
  assert.match(refreshed[2] ?? "", /\$0\.110/u);
  assert.equal(scans, 2);
  assert.equal(nameReads, 2);

  if (model) model = { ...model, contextWindow: 1_000_000 };
  contextUsage = { tokens: 20_000, contextWindow: 1_000_000, percent: 2 };
  assert.match(editor.render(120)[2] ?? "", /2\.0%\/1\.0M \(auto\)/u);
  assert.equal(scans, 3);
  assert.equal(nameReads, 3);

  leafId = "u3";
  editor.render(120);
  assert.equal(scans, 4);
  assert.equal(nameReads, 4);
  sessionId = "s2";
  editor.render(120);
  assert.equal(scans, 5);
  assert.equal(nameReads, 5);

  // Public setWorkingStatusIndicator wires working, compaction, and cleared states into the top border.
  type SettledIndicator = Parameters<StatuslineEditor["setWorkingStatusIndicator"]>[0];
  const workingIndicator = {
    kind: "working",
    renderInBorder: (w: number) => "⠋ Working... (esc to interrupt)".slice(0, w),
    renderSpinnerInBorder: () => "⠋",
  } as unknown as SettledIndicator;
  const compactionIndicator = {
    kind: "compaction",
    renderInBorder: (w: number) => "⠋ Auto-compacting... (esc to cancel)".slice(0, w),
    renderSpinnerInBorder: () => "⠋",
  } as unknown as SettledIndicator;

  editor.setWorkingStatusIndicator(workingIndicator);
  assert.match(
    editor.render(120)[0] ?? "",
    /^── ⠋ Working\.\.\. \(esc to interrupt\) · .*\/repo \(main\) • audit · swarm: 1 working ──+$/u,
  );
  assert.match(editor.render(60)[0] ?? "", /^── ⠋ · .* · swarm: 1 working ──+$/u);

  editor.setWorkingStatusIndicator(compactionIndicator);
  assert.match(
    editor.render(80)[0] ?? "",
    /^── ⠋ Auto-compacting\.\.\. \(esc to cancel\) · .*swarm: 1 working ──+$/u,
  );

  editor.setWorkingStatusIndicator(undefined);
  assert.doesNotMatch(editor.render(120)[0] ?? "", /Working|Auto-compacting/u);
  assert.match(
    editor.render(120)[0] ?? "",
    /^── .*\/repo \(main\) • audit · swarm: 1 working ──+$/u,
  );

  // Autocomplete dropdown renders below the bottom status border without being overwritten.
  editor.setAutocompleteProvider({
    async getSuggestions() {
      return { prefix: "/m", items: [{ value: "/model", label: "/model", description: "Switch" }] };
    },
    applyCompletion(lines, cursorLine, cursorCol) {
      return { lines, cursorLine, cursorCol };
    },
  });
  editor.setText("/m");
  editor.handleInput("\t");
  await new Promise((resolve) => setTimeout(resolve, 30));
  const withAutocomplete = editor.render(120);
  assert.ok(withAutocomplete.length > 3);
  assert.match(withAutocomplete[2] ?? "", /^── claude-opus-5-5/u);
  assert.match(stripVTControlCharacters(withAutocomplete.slice(3).join("\n")), /\/model/u);
  tui.stop();
});

describe("compact tool rows", () => {
  let ui: TuiMainScreen;
  before(() => {
    ui = createStubTui();
    setKeybindings(
      new KeybindingsManager(
        { ...TUI_KEYBINDINGS, "app.tools.expand": { defaultKeys: "ctrl+o" } },
        { "app.tools.expand": "ctrl+g" },
      ),
    );
  });
  after(() => {
    setKeybindings(defaultBindings);
    ui.stop();
  });

  function card(name: string, args: unknown = {}, base?: ToolRenderers, outputPad = 0) {
    return new ToolExecutionComponent(
      name,
      `call-${name}`,
      args,
      { outputPad, showImages: false },
      resolveCompactToolRenderer(name, () => base),
      ui,
      "/home/dev/repo",
    );
  }

  const unsafe = [`${ESC}[1A`, `${ESC}[2J`, `${ESC}]52;`, CURSOR_MARKER, "\u0000", "\u0007"];
  const controls = `${ESC}[1A${ESC}[2J${ESC}]52;c;YQ==\u0007${CURSOR_MARKER}\u0000\u0007`;
  const text = (text: string) => ({ type: "text" as const, text });

  function render(tool: ToolExecutionComponent, expanded: boolean, width = 120) {
    tool.setExpanded(expanded);
    const lines = tool.render(width);
    assert.equal(lines[0], "");
    const content = lines.slice(1);
    assertCardLines(content, width);
    const raw = lines.join("");
    for (const sequence of unsafe) assert.ok(!raw.includes(sequence), JSON.stringify(sequence));
    if (!expanded) assert.equal(raw.includes(`${ESC}[48;`), false, "No box background fill");
    return content;
  }

  function compact(tool: ToolExecutionComponent, width = 120) {
    const lines = render(tool, false, width);
    assert.equal(lines.length, 1);
    return stripVTControlCharacters(lines[0] ?? "").trimEnd();
  }

  function expanded(tool: ToolExecutionComponent, width = 120) {
    return render(tool, true, width)
      .map((line) => stripVTControlCharacters(line).trimEnd())
      .join("\n");
  }

  test("leaves extension renderers intact and uses self-rendered shells on compact tools", () => {
    const custom = {
      renderCall: () => new Text("call", 0, 0),
      renderResult: () => new Text("result", 0, 0),
    };
    for (const base of [
      custom,
      { renderCall: custom.renderCall },
      { renderResult: custom.renderResult },
      undefined,
    ]) {
      for (const name of ["ask", "subagent", "swarm", "web_search", "bash_cancel", "custom"]) {
        assert.equal(
          resolveCompactToolRenderer(name, () => base),
          base,
        );
      }
    }
    for (const name of ["edit", "write", "bash", "codemode", "mcp__docs__search"]) {
      assert.equal(resolveCompactToolRenderer(name, () => custom)?.renderShell, "self");
    }
  });

  test("applies outputPad horizontally and clips long or wide arguments without dropping outcomes", () => {
    const padded = card("read", { path: "first\nsecond" }, undefined, 1);
    assert.equal(compact(padded), " • read first ⏎ second");
    padded.updateResult({ content: [text("ok\n")], isError: false });
    assert.equal(compact(padded), " ✓ read first ⏎ second · 1 line");
    assert.match(expanded(padded), /^ ✓ read first\n/u);

    // Unbounded grep options clip inside the argument body so outcome summaries remain visible.
    const verboseGrep = card("grep", {
      pattern: "hello",
      glob: "**/*.{ts,tsx,js,mjs,cjs}",
      ignoreCase: true,
      literal: true,
      context: 3,
      limit: 50,
    });
    verboseGrep.updateResult({ content: [text("match\n")], isError: false, durationMs: 200 });
    assert.match(compact(verboseGrep, 80), /· 1 line · 0\.2s$/u);

    // Leading wide CJK graphemes never drop trailing outcome/error summaries at odd column boundaries.
    const wideError = card("read", { path: "大".repeat(80) }, undefined, 1);
    wideError.updateResult({
      content: [text("query failed")],
      isError: true,
      durationMs: 2300,
    });
    for (let width = 52; width <= 64; width++) {
      assert.match(
        compact(wideError, width),
        /^ ✗ read .* · Error: .* · 2\.3s · ctrl\+g to expand$/u,
        `width=${width}`,
      );
    }
    assert.match(compact(wideError, 64), /Error: query failed · 2\.3s · ctrl\+g to expand$/u);

    const path = `~/${"p".repeat(100)}/file.ts`;
    const pattern = `${"x".repeat(90)}END`;
    const glob = `${"g".repeat(50)}.ts`;
    const command = `echo 'a   b' ${pattern}`;
    const ellipsis = ansiTheme.fg("dim", "…");
    for (const [name, args] of [
      ["read", { path }],
      ["edit", { path }],
      ["write", { path }],
      ["ls", { path }],
      ["find", { pattern, path }],
      ["grep", { pattern, path, glob, literal: true, ignoreCase: true, context: 2 }],
      ["bash", { command }],
      ["powershell", { command }],
      ["codemode", { code: pattern }],
    ] as const) {
      const renderer = resolveCompactToolRenderer(name, () => undefined);
      assert.ok(renderer?.renderCall);
      const header = renderer.renderCall(args, ansiTheme, {
        expanded: false,
        state: {},
      } as Parameters<typeof renderer.renderCall>[2]);
      const narrow = header.render(36);
      assert.equal(header.render(36), narrow);
      assert.deepEqual(header.render(1), [ellipsis]);
      const clippedAtFour = header.render(4);
      assertCardLines(clippedAtFour, 4);
      const lineAtFour = clippedAtFour.join("");
      assert.ok(lineAtFour.endsWith(ellipsis));
      assert.ok(lineAtFour.slice(0, -ellipsis.length).includes("\u001b[22;"), name);

      const tool = card(name, args);
      assert.match(compact(tool, 36), /…/u);
      const full = expanded(tool, 36).replaceAll("\n", "");
      const expected =
        "command" in args
          ? ["echo 'a   b'", pattern]
          : Object.entries(args).map(([key, value]) =>
              typeof value === "string" ? value : `${key}: ${value}`,
            );
      for (const value of expected) assert.ok(full.includes(value), name);
    }
  });

  test("HTML export renders neutral call bullets and recovers expanded arguments without false running glyphs", () => {
    const renderer = resolveCompactToolRenderer("mcp__docs__search", () => undefined);
    assert.ok(renderer?.renderCall && renderer.renderResult);
    const args = { query: `${"q".repeat(100)} end-of-query` };
    const row = {
      args,
      state: {},
      expanded: false,
      isPartial: true,
      isError: false,
      keyHint: (_id: string, label: string) => `ctrl+g ${label}`,
    } as unknown as Parameters<typeof renderer.renderCall>[2];
    const previewText = stripVTControlCharacters(
      renderer.renderCall(args, ansiTheme, row).render(80).join(""),
    );
    assert.match(previewText, /^• docs\/search /u);
    assert.doesNotMatch(previewText, /◌|end-of-query/u);
    const collapsedText = stripVTControlCharacters(
      renderer
        .renderResult(
          { content: [], details: undefined },
          { expanded: false, isPartial: false },
          ansiTheme,
          { ...row, isPartial: false },
        )
        .render(80)
        .join(""),
    );
    assert.equal(collapsedText, "✓ Done");
    const fullText = stripVTControlCharacters(
      renderer
        .renderResult(
          { content: [], details: undefined },
          { expanded: true, isPartial: false },
          ansiTheme,
          { ...row, expanded: true, isPartial: false },
        )
        .render(80)
        .join("\n"),
    );
    assert.match(
      fullText.trimEnd(),
      /^✓ docs\/search[\s\S]*end-of-query[\s\S]*Done · ctrl\+g to collapse$/u,
    );
    assert.doesNotMatch(fullText, /◌/u);
  });

  test("merges shell progress and settled output onto one line without success expand clutter", () => {
    const tool = card("bash", { command: "echo one\necho two", timeout: 10 });
    assert.equal(compact(tool), "• $ echo one ⏎ echo two (timeout 10s)");
    tool.updateResult({ content: [text("pending")], isError: false }, true);
    const running = compact(tool);
    assert.match(running, /^◌ \$ echo one ⏎ echo two \(timeout 10s\) · Running \(1 line\)$/u);
    assert.doesNotMatch(running, /ctrl\+g|to expand/u);
    assert.match(expanded(tool), /ctrl\+g to collapse[\s\S]*pending/u);

    tool.updateResult({ content: [text("one\ntwo\nthree\n")], isError: false, durationMs: 1500 });
    const summary = compact(tool);
    assert.equal(summary, "✓ $ echo one ⏎ echo two (timeout 10s) · 3 lines · 1.5s");
    assert.doesNotMatch(summary, /Running|pending|three|ctrl\+g|to expand/u);
    assert.match(expanded(tool), /✓ \$ echo one\necho two.*\n.*ctrl\+g[\s\S]*one\ntwo\nthree/u);
    assert.equal(compact(tool), summary);

    const background = card("bash", { command: "npm run dev", background: true });
    background.updateResult({ content: [], details: { jobId: "bg_1234abcd" }, isError: false });
    assert.equal(compact(background), "✓ $ npm run dev · Started background job bg_1234abcd");
    assert.match(expanded(background), /Started background job bg_1234abcd · ctrl\+g to collapse/u);
  });

  test("error rows retain expand hints, keep diagnostics visible past long commands, and avoid guessing script errors", () => {
    for (const [name, args, output, preview, hidden] of [
      [
        "bash",
        { command: `echo ${"x".repeat(90)}` },
        "stdout\n\nCommand exited with code 1",
        /✗ \$ echo .* · Error: Command exited with code 1 · \+2 lines · 0\.4s · ctrl\+g to expand/u,
        /stdout/u,
      ],
      [
        "mcp__docs__search",
        { query: `pi${ESC}[1A extensions${controls}` },
        "Connection refused\r\nRetry in 5s",
        /✗ docs\/search {2}query="pi extensions" · Error: Connection refused · \+1 line · 0\.4s · ctrl\+g to expand/u,
        /Retry/u,
      ],
      [
        "codemode",
        { code: "return 1;" },
        "success\nScript error:\nboom\nScript error:\nmisleading",
        /✗ codemode {2}return 1; \(1 line\) · Script failed · 0\.4s · ctrl\+g to expand/u,
        /success|boom|misleading/u,
      ],
    ] as const) {
      const tool = card(name, args);
      tool.updateResult({ content: [text(controls + output)], isError: true, durationMs: 400 });
      const summary = compact(tool);
      assert.match(summary, preview);
      assert.doesNotMatch(summary, hidden);
      if (name === "bash") {
        // Even at 64 columns with a 95-char command, diagnostic, duration, and expand hint survive.
        assert.match(
          compact(tool, 64),
          /Error: Comman.* · \+2 lines · 0\.4s · ctrl\+g to expand$/u,
        );
      }
      assert.ok(expanded(tool).includes(output.replaceAll("\r\n", "\n")));
      compact(tool, 20);
      expanded(tool, 20);
    }

    // Long single-line and multi-line diagnostics clip before trailing line badges, duration, and expand hint.
    const longDiagnostic = card(
      "edit",
      { path: "packages/ui/src/tools.ts", edits: [{ oldText: "a", newText: "b" }] },
      undefined,
      1,
    );
    longDiagnostic.updateResult({
      content: [
        text(
          `Could not find the exact text in packages/ui/src/tools.ts (${"detail ".repeat(24)}).\nThe old text must match uniquely.`,
        ),
      ],
      isError: true,
      durationMs: 1200,
    });
    for (const width of [80, 100, 120, 140]) {
      const rendered = compact(longDiagnostic, width);
      assert.ok(rendered.length <= width, `width=${width}`);
      assert.match(
        rendered,
        /^ ✗ edit packages.* · Error: Could not .* · \+1 line · 1\.2s · ctrl\+g to expand$/u,
        `width=${width}`,
      );
    }

    // Long MCP server/tool labels clip inside the call budget so diagnostics, duration, and hints survive.
    const verboseMcp = card(
      "mcp__github_enterprise__list_pull_request_review_comments",
      { owner: "company", repo: "myrepo" },
      undefined,
      1,
    );
    verboseMcp.updateResult({
      content: [text("Validation failed\nInvalid pull request number")],
      isError: true,
      durationMs: 400,
    });
    assert.match(
      compact(verboseMcp, 80),
      /^ ✗ github_enterp.* · Error: Validation .* · \+1 line · 0\.4s · ctrl\+g to expand$/u,
    );

    // Narrow split panes shed +N lines and duration progressively while preserving the error hint.
    const paddedShellError = card("bash", { command: `echo ${"x".repeat(80)}` }, undefined, 1);
    paddedShellError.updateResult({
      content: [text("Oops\n\nCommand exited with code 1")],
      isError: true,
      durationMs: 1000,
    });
    assert.match(
      compact(paddedShellError, 48),
      /^ ✗ \$ .* · Error: .* · 1\.0s · ctrl\+g to expand$/u,
    );
    for (let width = 32; width <= 56; width++) {
      const rendered = compact(paddedShellError, width);
      assert.ok(rendered.length <= width, `width=${width}`);
      assert.match(rendered, /ctrl\+g to expand$/u, `width=${width}`);
    }
  });

  test("expanded source delegates clean input to Pi with horizontal pad and survives theme/expansion changes", async (ctx) => {
    const host = new Map<string, ToolRenderers>([
      ["write", createWriteToolDefinition(".") as ToolRenderers],
    ]);
    await createCodemodeExtension()({
      registerTool(tool: ToolRenderers & { name: string }) {
        host.set(tool.name, tool);
      },
      on() {},
    } as unknown as ExtensionAPI);
    ctx.after(() => initTheme("dark"));
    const source = `const answer = 42;\n${controls}console.log(answer);`;
    const read = card("read", { path: "answer.ts" }, undefined, 1);
    read.updateResult({ content: [text(source)], isError: false });
    const tools = [read];
    for (const [name, args] of [
      ["write", { path: "answer.ts", content: source }],
      ["codemode", { code: `// @options: {}\n${source}` }],
    ] as const) {
      const base = host.get(name);
      assert.ok(base?.renderCall);
      const renderCall = ctx.mock.fn(base.renderCall);
      const tool = card(name, args, { renderCall }, 1);
      tool.updateResult({ content: [], isError: false });
      const summary = compact(tool);
      assert.match(
        summary,
        name === "write"
          ? /^ ✓ write answer\.ts \(2 lines\) · Written$/u
          : /^ ✓ codemode {2}const answer = 42; \(3 lines\) · Completed$/u,
      );
      assert.equal(renderCall.mock.callCount(), 0);
      assert.match(expanded(tool), /^ (?:write|codemode)[\s\S]*console\.log\(answer\)/u);
      assert.ok(renderCall.mock.callCount() > 0);
      tools.push(tool);
    }
    for (const theme of ["dark", "light"] as const) {
      initTheme(theme);
      const [keyword] = highlightCode("const", "javascript");
      assert.ok(keyword);
      for (const tool of tools) {
        tool.invalidate();
        for (const open of [false, true, false, true]) {
          const lines = render(tool, open);
          assert.equal(lines.join("").includes(keyword), open);
          render(tool, open, 20);
        }
      }
    }
  });

  test("edit merges diff counts onto the single collapsed line and reveals the diff only on expansion", () => {
    const tool = card("edit", { path: "index.ts", edits: [{}, {}] });
    tool.updateResult({
      content: [],
      isError: false,
      details: { diff: "--- a\n+++ b\n-1 const x = 1;\n+1 const x = 2;\n+2 const y = 3;" },
    });
    assert.equal(compact(tool), "✓ edit index.ts (2 edits) · +2 / -1");
    assert.match(expanded(tool), /-1 const x = 1;[\s\S]*\+2 const y = 3;/u);
    expanded(tool, 20);
  });

  test("codemode separates nested calls and their costs from script output", () => {
    const tool = card("codemode", { code: "return 1;" });
    const calls = [
      { name: "models.classify", status: "ok", cost: 0.0025 },
      { name: "models.generate", status: "ok", cost: 0.0175 },
    ];
    tool.updateResult({
      content: [text("Script completed\nWall time 0.2 seconds\nOutput:\n"), text("first\nlast")],
      details: { calls },
      isError: false,
    });
    assert.equal(compact(tool), "✓ codemode  return 1; (1 line) · 2 calls · 2 output lines");
    const full = expanded(tool);
    assert.doesNotMatch(full, /Wall time/u);
    assert.match(full, /models\.classify.*\$0\.0025[\s\S]*\$0\.02[\s\S]*first\nlast/u);
  });

  test("truncation badges preserve recovery instructions exactly once", async () => {
    const read = createReadTool(".", {
      operations: {
        access: async () => {},
        readFile: async () => Buffer.from("abc\n".repeat(3000)),
      },
    });
    for (const args of [{ path: "example.txt", limit: 1 }, { path: "example.txt" }]) {
      const tool = card("read", args);
      const result = await read.execute("read", args);
      tool.updateResult({ ...result, isError: false });
      assert.match(
        compact(tool),
        args.limit ? /^✓ read example\.txt:1-1 · Read$/u : /truncated \(2000\/3000\)/u,
      );
      assert.match(expanded(tool), /to continue\./u);
    }
    for (const name of ["bash", "codemode", "mcp__docs__search"]) {
      const tool = card(name);
      const fullOutputPath = "/tmp/full.txt";
      tool.updateResult({
        content: [text(`partial\n\n[Full output: ${fullOutputPath} (read with offset/limit)]`)],
        details: { fullOutputPath },
        isError: false,
      });
      assert.match(compact(tool), /· 3 (?:output )?lines · truncated$/u);
      assert.equal(expanded(tool).split(fullOutputPath).length, 2);
    }
  });

  test("search counts output lines rather than inferring hits from prose", () => {
    for (const [name, message] of [
      ["grep", "No matches found"],
      ["find", "No files found matching pattern"],
      ["ls", "(empty directory)"],
    ] as const) {
      const tool = card(name);
      tool.updateResult({ content: [text(message)], isError: false });
      assert.match(compact(tool), /· 1 line$/u);
      assert.ok(expanded(tool).includes(message));
    }
  });

  test("image fallbacks distinguish displayed content from a model placeholder", () => {
    for (const name of ["read", "codemode", "mcp__docs__image"]) {
      const tool = card(name);
      tool.updateResult({
        content: [{ type: "image", data: "AA==", mimeType: "image/png" }],
        details: name === "read" ? { imageUnsupportedByModel: "text-only" } : undefined,
        isError: false,
      });
      const summary = compact(tool);
      const full = expanded(tool);
      assert.match(full, /image\/png/u);
      if (name === "read") {
        assert.match(summary, /model saw placeholder/u);
        assert.match(full, /text-only does not support images/u);
      }
    }
  });
});
