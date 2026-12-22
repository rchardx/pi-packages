import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
  type ContextUsage,
  createCodemodeExtension,
  createEditTool,
  createReadTool,
  createWriteToolDefinition,
  CustomMessageComponent,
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
  TuiAltScreen,
  TuiMainScreen,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { compactMessage, compactTool, sanitizeToolText } from "@rchardx/pi-ui/compact";
import { ansiTheme, assertCardLines, assertCompactRow } from "../../../scripts/card-assertions.ts";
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
    compactionCount: 0,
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
  assert.equal(
    sanitizeToolText(
      `a${ESC}[1Aerror: missing\r\n${ESC}_Gf=100;graphics${ESC}\\visible${CURSOR_MARKER}`,
    ),
    "aerror: missing\nvisible",
  );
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

test("renderStatuslineRows budgets whole location, status and usage fields on resize", () => {
  const statuses = "swarm: 1 working, 1 waiting · subagents: 2 running · background: 1 running";
  const state = baseState({
    sessionName: "ui polish",
    extensionStatuses: new Map([
      ["background", "background: 1 running"],
      ["subagents", "subagents: 2 running"],
      ["swarm", "swarm: 1 working, 1 waiting"],
    ]),
  });
  const rows = (width: number) =>
    renderStatuslineRows(state, width, plainTheme).map(stripVTControlCharacters);
  const wide = [
    `~/projects/pi-packages (main) • ui polish · ${statuses}`,
    "claude-opus-4-6 • high (anthropic) · 9.9%/1.0M (auto) · $0.809 · ↑208k ↓25k R1.4M CH97.4%",
  ];
  assert.deepEqual(rows(120), wide);
  assert.equal(rows(110)[0], `~/projects/pi-packages (main) · ${statuses}`);
  assert.equal(rows(100)[0], `~/projects/pi-packages · ${statuses}`);
  assert.equal(rows(92)[0], `~/…/pi-packages · ${statuses}`);
  assert.equal(rows(90)[0], `…/pi-packages · ${statuses}`);
  assert.deepEqual(rows(88), [
    `pi-packages · ${statuses}`,
    "claude-opus-4-6 • high (anthropic) · 9.9%/1.0M (auto) · $0.809",
  ]);
  assert.equal(rows(statuses.length)[0], statuses);
  const shortCwd = baseState({
    cwd: "/repo/packages/ui",
    extensionStatuses: new Map([["job", "active"]]),
  });
  for (const width of [11, 12]) {
    assert.equal(renderStatuslineRows(shortCwd, width, plainTheme)[0], "ui · active");
  }
  assert.equal(rows(54)[0], "swarm: 1 working, 1 waiting · subagents: 2 running");
  assert.deepEqual(rows(45), [
    "swarm: 1 working, 1 waiting · subagents: 2...",
    "claude-opus-4-6 • high · 9.9%/1.0M · $0.809",
  ]);
  assert.equal(rows(34)[1], "claude-opus-4-6 • high · 9.9%/1.0M");
  assert.equal(rows(22)[1], "claude-opus-4-6 · 9.9%");
  assert.deepEqual(rows(15), ["swarm: 1 wor...", "claude-… · 9.9%"]);
  assert.equal(rows(4)[1], "9.9%");
  assert.deepEqual(rows(120), wide);

  assert.equal(
    renderStatuslineRows(
      baseState({
        cwd: "/home/dev",
        branch: null,
        extensionStatuses: new Map([["subagents", "subagents: 2 running"]]),
      }),
      24,
      plainTheme,
    )[0],
    "~ · subagents: 2 running",
  );
});

test("compaction counts fit whole without displacing any usage fields", () => {
  for (const autoCompactEnabled of [true, false]) {
    const state = baseState({ autoCompactEnabled });
    const counted = { ...state, compactionCount: 12 };
    const context = `9.9%/1.0M${autoCompactEnabled ? " (auto)" : ""} ×12`;
    for (const theme of [plainTheme, ansiTheme]) {
      const usage = (data: StatuslineState, width: number) =>
        stripVTControlCharacters(renderStatuslineRows(data, width, theme)[1]);
      const full = usage(counted, 120);
      assert.ok(full.includes(context));
      const threshold = visibleWidth(full);
      assert.equal(usage(counted, threshold), full);
      assert.equal(usage(counted, threshold - 1), full.replace(" ×12", ""));
      for (let width = 0; width <= threshold; width++) {
        const row = usage(counted, width);
        assert.ok(visibleWidth(row) <= width);
        assert.equal(row.replace(" ×12", ""), usage(state, width));
      }
    }
  }
});

test("renderStatuslineRows fits styled wide text and preserves unknown usage with or without a model", () => {
  for (const [cwd, shortened] of [
    ["/", "/"],
    ["/opt/a-long-project/data", "/…/data"],
    ["C:\\work\\packages\\swarm\\src", "swarm\\src"],
    [`/home/dev/文書/${CURSOR_MARKER}cafe\u0301資料`, "…/cafe\u0301資料"],
    ["/home/dev/長い名前の資料", "…資料"],
  ] as const) {
    const state = baseState({ cwd, branch: null });
    const width = visibleWidth(shortened);
    const [row] = renderStatuslineRows(state, width, ansiTheme);
    assert.equal(stripVTControlCharacters(row), shortened);
  }

  const id = `e\u0301模型-${"long-".repeat(16)}v1`;
  const state = baseState({
    extensionStatuses: new Map([
      ["subagents", `${ESC}[33m子代理: 2 运行中`],
      ["background", "后台任务: 1 运行中"],
    ]),
    model: { id, provider: "local", reasoning: true, contextWindow: 128_000 },
    contextUsage: { tokens: null, contextWindow: 128_000, percent: null },
    compactionCount: 2,
  });
  const wide = renderStatuslineRows(state, 200, ansiTheme);
  assert.ok(
    stripVTControlCharacters(wide[1]).startsWith(`${id} • high (local) · ?/128k (auto) ×2`),
  );
  for (let width = 100; width >= 0; width--) {
    const rows = renderStatuslineRows(state, width, ansiTheme);
    const plain = rows.map(stripVTControlCharacters);
    assert.equal(rows.length, 2);
    assertCardLines(plain, width);
    for (const text of plain) {
      assert.ok(!text.includes(ESC));
      assert.doesNotMatch(text, /[\r\n]|^\s*[·•]|[·•]\s*$|[·•]\s+[·•]/u);
    }
    if (width > 0) assert.ok(plain[1]?.includes("?"));
  }
  const [status, usage] = renderStatuslineRows(state, 10, ansiTheme);
  assert.equal(status, `${ESC}[33m子代理:${ESC}[0m${ansiTheme.fg("dim", "...")}${ESC}[0m`);
  assert.equal(stripVTControlCharacters(usage), "e\u0301模型… · ?");
  assert.deepEqual(renderStatuslineRows(state, 200, ansiTheme), wide);

  delete state.model;
  assert.equal(renderStatuslineRows(state, 17, plainTheme)[1], "no-model · ?/128k");
  delete state.contextUsage;
  assert.equal(renderStatuslineRows(state, 19, plainTheme)[1], "no-model · ? (auto)");
  assert.equal(renderStatuslineRows(state, 31, plainTheme)[1], "no-model · ? (auto) ×2 · $0.809");
});

test("renderStatuslineRows sanitizes untrusted fields and colors context usage", () => {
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
  let branchReads = 0;
  const assertStatsReads = (expected: number) => {
    assert.equal(scans, expected);
    assert.equal(branchReads, expected);
  };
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
        getBranch: () => {
          branchReads++;
          return entries;
        },
        getCwd: () => "/home/dev/repo",
        getSessionName: () => sessionName,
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
  assertStatsReads(1);

  // Repeated renders, visual invalidate(), and cloned Model instances retain CachedStats in O(1),
  // while session renames and clears read Pi's incremental session-name cache directly.
  model = model ? { ...model } : undefined;
  currentEntries = [...entries, { ...warmEntry, id: "u3", parentId: "u1" }];
  sessionName = "audit";
  footer.invalidate();
  assert.match(footer.render(120)[0] ?? "", /• audit/u);
  sessionName = "";
  assert.doesNotMatch(footer.render(80)[0] ?? "", /• audit/u);
  sessionName = "audit";
  assertStatsReads(1);

  // Advancing treeVersion (session_tree), modelKey, leafId, or sessionId each rescan once.
  treeVersion++;
  const refreshed = footer.render(120);
  assert.match(refreshed[0] ?? "", /• audit/u);
  assert.match(refreshed[1] ?? "", /\$0\.110/u);
  assertStatsReads(2);

  if (model) model = { ...model, contextWindow: 1_000_000 };
  contextUsage = { tokens: 20_000, contextWindow: 1_000_000, percent: 2 };
  assert.match(footer.render(120)[1] ?? "", /2\.0%\/1\.0M \(auto\)/u);
  assertStatsReads(3);

  leafId = "u3";
  footer.render(120);
  assertStatsReads(4);
  sessionId = "s2";
  footer.render(120);
  assertStatsReads(5);

  onBranch?.();
  assert.equal(renders, 1);
  footer.dispose();
  assert.equal(unsubscribed, true);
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

  function card(
    name: string,
    args: unknown = {},
    base?: ToolRenderers,
    outputPad = 0,
    screen: TUI = ui,
  ) {
    return new ToolExecutionComponent(
      name,
      `call-${name}`,
      args,
      { outputPad, showImages: false },
      resolveCompactToolRenderer(name, () => base),
      screen,
      "/home/dev/repo",
    );
  }

  const unsafe = [`${ESC}[1A`, `${ESC}[2J`, `${ESC}]52;`, CURSOR_MARKER, "\u0000", "\u0007"];
  const controls = `${ESC}[1A${ESC}[2J${ESC}]52;c;YQ==\u0007${CURSOR_MARKER}\u0000\u0007`;
  const text = (text: string) => ({ type: "text" as const, text });

  function pendingCall(name: string, args: unknown, theme: Theme) {
    const renderer = resolveCompactToolRenderer(name, () => undefined);
    assert.ok(renderer?.renderCall);
    return renderer.renderCall(args, theme, {
      expanded: false,
      outputPad: 0,
      state: {},
    } as Parameters<typeof renderer.renderCall>[2]);
  }

  function render(tool: ToolExecutionComponent, expanded: boolean, width = 120) {
    tool.setExpanded(expanded);
    const lines = tool.render(width);
    assert.equal(tool.render(width), lines);
    assert.equal(lines[0], "");
    const content = lines.slice(1);
    if (expanded) assertCardLines(content, width);
    const raw = lines.join("");
    for (const sequence of unsafe) assert.ok(!raw.includes(sequence), JSON.stringify(sequence));
    return content;
  }

  function compact(tool: ToolExecutionComponent, width = 120) {
    return assertCompactRow(render(tool, false, width), width);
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

  test("replaces partial arguments, streaming output and final content in the same clickable row", () => {
    const tool = card("bash");
    const line = () => assertCompactRow(tool.render(80).slice(1), 80);
    assert.equal(line(), "• $ ...");
    tool.updateArgs({ command: "ec" });
    assert.equal(line(), "• $ ec");
    tool.updateArgs({ command: "echo hi" });
    tool.setArgsComplete();
    tool.markExecutionStarted();
    tool.updateResult({ content: [text("hi")], isError: false }, true);
    assert.equal(line(), "… $ echo hi · Running (1 line)");
    tool.updateResult({ content: [text("hi")], isError: false, durationMs: 250 });
    assert.equal(line(), "✓ $ echo hi · 1 line · 0.3s");
    const click = () =>
      tool.handleMouse({
        type: "click",
        button: "left",
        x: 2,
        y: 1,
        screenX: 2,
        screenY: 1,
        width: 80,
        height: tool.render(80).length,
        shift: false,
        alt: false,
        ctrl: false,
      });
    assert.ok(click()?.handled);
    assert.match(
      stripVTControlCharacters(tool.render(80).join("\n")),
      /ctrl\+g to collapse[\s\S]*hi/u,
    );
    assert.ok(click()?.handled);
    assert.equal(line(), "✓ $ echo hi · 1 line · 0.3s");
  });

  test("standalone notifications share tool layout and expand without a second call", () => {
    const message = new CustomMessageComponent(
      {
        role: "custom",
        customType: "notice",
        display: true,
        timestamp: 1,
        content: `first${controls}\nsecond`,
      },
      ({ content }, options, theme) => {
        const clean = sanitizeToolText(String(content));
        return compactMessage(
          {
            status: "message",
            label: "notice",
            target: theme.fg("accent", "送信者"),
            summary: options.expanded ? "received" : clean,
            ...(options.expanded ? { body: new Text(clean, 0, 0) } : {}),
          },
          options,
          theme,
        );
      },
    );
    for (const pad of [0, 1]) {
      message.setOutputPad(pad);
      const full = `${" ".repeat(pad)}→ notice 送信者 · first ⏎ second`;
      for (const width of [80, 16, 120]) {
        const [gap, ...content] = message.render(width);
        assert.equal(gap, "");
        const line = assertCompactRow(content, width);
        if (width >= 80) assert.equal(line, full);
        for (const sequence of unsafe) assert.ok(!content.join("").includes(sequence));
      }
      message.setExpanded(true);
      const lines = message.render(80).slice(1);
      assertCardLines(lines, 80);
      assert.match(
        stripVTControlCharacters(lines.join("\n")),
        /received · ctrl\+g to collapse[\s\S]*first\s+second/u,
      );
      message.setExpanded(false);
    }
  });

  test("the public tool renderer composes styled and plain data, resizes, and handles orphan results", () => {
    const renderer = compactTool<{ id: string }, { status: "cancelled" | "warning" }>({
      call: ({ id }) => ({ label: "job", target: id, preview: "e\u0301大".repeat(40) }),
      result: ({ details }, context) => ({
        status: details.status,
        summary: context.isError ? "denied" : details.status,
      }),
    });
    const args = { id: "abc" };
    for (const theme of [ansiTheme, { ...plainTheme, bold: (value: string) => value } as Theme]) {
      const context = {
        args,
        state: {},
        expanded: false,
        isPartial: false,
        isError: false,
        outputPad: 0,
        durationMs: 1250,
        keyHint: (_id: string, label: string) => `alt+z ${label}`,
      } as Parameters<typeof renderer.renderCall>[2];
      const result = { content: [], details: { status: "cancelled" as const } };
      const orphan = renderer.renderResult(result, context, theme, context);
      assert.equal(assertCompactRow(orphan.render(80), 80), "- cancelled · 1.3s");
      const call = renderer.renderCall(args, theme, context);
      const output = renderer.renderResult(result, context, theme, context);
      const wide = assertCompactRow(call.render(200), 200);
      assert.match(wide, /^- job abc .* · cancelled · 1\.3s$/u);
      for (let width = 1; width <= 80; width++) {
        const lines = [...call.render(width), ...output.render(width)];
        const row = assertCompactRow(lines, width);
        assert.doesNotMatch(row, /(?:^|大| )e…/u);
        if (theme !== ansiTheme) assert.equal(lines[0]?.includes(ESC), false);
        if (width >= 24) assert.match(row, /^- job abc.* · cancelled/u);
      }
      assert.equal(assertCompactRow(call.render(200), 200), wide);
      const open = { ...context, expanded: true };
      const full = renderer.renderResult(result, open, theme, open);
      assert.match(
        stripVTControlCharacters(full.render(200).join("\n")),
        /^job abc[^✓]*- cancelled · 1\.3s · alt\+z to collapse/u,
      );
      const failed = { ...context, isError: true };
      const errorCall = renderer.renderCall(args, theme, failed);
      const errorResult = renderer.renderResult(result, failed, theme, failed);
      assert.match(
        assertCompactRow([...errorCall.render(80), ...errorResult.render(80)], 80),
        /^✗ job abc.* · denied · 1\.3s · alt\+z to expand$/u,
      );
    }
  });

  test("keeps repeated basenames distinct as read rows stream, settle, resize and expand", (ctx) => {
    const fullscreen = new TuiAltScreen(ui.terminal);
    ctx.after(() => fullscreen.stop());
    for (const screen of [ui, fullscreen]) {
      for (const pad of [0, 1]) {
        for (const pkg of ["subagents", "swarm"]) {
          const path = `packages/${pkg}/src/render.ts`;
          const args = { path, offset: 4, limit: 5 };
          const tool = card("read", args, undefined, pad, screen);
          const expect = (row: string) => {
            assert.equal(compact(tool, visibleWidth(row) + 2 * pad), " ".repeat(pad) + row);
          };
          expect(`• read ${pkg}/…/render.ts:4-8`);
          tool.updateResult({ content: [text("partial")], isError: false }, true);
          expect(`… read ${pkg}/…/render.ts:4-8 · Running (1 line)`);
          tool.updateResult({ content: [text("ok")], isError: false, durationMs: 200 });
          for (const visible of [
            path,
            `${pkg}/src/render.ts`,
            `${pkg}/…/render.ts`,
            "…/render.ts",
            "render.ts",
          ]) {
            expect(`✓ read ${visible}:4-8 · Read`);
          }
          expect("✓ read …der.ts · Read");
          for (const width of [18, 48, 100]) {
            const full = expanded(tool, width).replace(/\s/gu, "");
            assert.ok(full.includes(`${path}:4-8`));
            assert.ok(full.includes("ctrl+gtocollapse"));
          }
          expect(`✓ read ${path}:4-8 · Read`);
          assert.equal(args.path, path);
        }
      }
    }
  });

  test("retains nested parents as more workspace context fits", () => {
    for (const app of ["frontend", "backend"]) {
      const file = `${app}/src/components/index.ts`;
      const tool = card("read", { path: `apps/${file}` });
      tool.updateResult({ content: [text("ok")], isError: false, durationMs: 200 });
      assert.equal(compact(tool, 49), `✓ read ${file} · 1 line`);
    }
    for (const parent of ["foo", "bar"]) {
      const file = `${parent}/index.ts`;
      const path = `packages/ui/src/${file}`;
      const tool = card("read", { path });
      for (let budget = file.length; budget <= path.length; budget++) {
        const row = compact(tool, visibleWidth("• read ") + budget);
        assert.ok(row.endsWith(file), row);
        if (budget >= `ui/…/${file}`.length) assert.ok(row.includes("ui/"), row);
      }
    }
  });

  test("budgets typed paths separately from patterns, options, counts and outcomes", () => {
    const path = "C:\\work\\packages\\swarm\\src\\render.ts";
    for (const [name, args, title, suffix] of [
      ["read", { file_path: path, offset: 2 }, "read", ":2"],
      ["edit", { path, edits: [{}, {}] }, "edit", " (2 edits)"],
      ["write", { path, content: "ok" }, "write", " (1 line)"],
      ["ls", { path, limit: 10 }, "ls", ""],
      ["find", { path, pattern: "a/b" }, "find a/b in", ""],
      ["grep", { path, pattern: "a/b", glob: "*.ts" }, "grep /a/b/ in", ""],
    ] as const) {
      const tool = card(name, args);
      const row = `• ${title} swarm\\…\\render.ts${suffix}`;
      assert.equal(compact(tool, visibleWidth(row)), row);
      assert.ok(compact(tool).includes(path));
      assert.ok(expanded(tool, 25).replaceAll("\n", "").includes(path));
    }

    const edit = card("edit", { path, edits: [{}, {}] });
    edit.updateResult({
      content: [],
      isError: false,
      durationMs: 200,
      details: { diff: "-1 a\n+1 b" },
    });
    const row = "✓ edit render.ts (2 edits) · +1 / -1";
    assert.equal(compact(edit, visibleWidth(row)), row);
    assert.equal(compact(edit, 120), `✓ edit ${path} (2 edits) · +1 / -1 · 0.2s`);

    const url = "https://example.org/packages/swarm/src/render.ts";
    for (const [name, args, expected] of [
      ["read", { path: url }, "• read https://example…"],
      ["bash", { command: `cat ${path}` }, "• $ cat C:\\work\\packages…"],
      ["mcp__docs__get", { path }, '• docs/get  path="C:\\\\work…'],
    ] as const) {
      assert.equal(compact(card(name, args), visibleWidth(expected)), expected);
    }
  });

  test("fits sanitized wide filenames without splitting graphemes on plain or styled rows", () => {
    const path = `文書/${controls}名前の長いcafe\u0301資料.ts`;
    for (const theme of [ansiTheme, { ...plainTheme, bold: (value: string) => value } as Theme]) {
      const header = pendingCall("read", { path }, theme);
      for (let width = 1; width <= 60; width++) {
        const lines = header.render(width);
        const row = assertCompactRow(lines, width);
        for (const sequence of unsafe) assert.ok(!lines.join("").includes(sequence));
        if (theme !== ansiTheme) assert.equal(lines[0]?.includes(ESC), false);
        if (width >= 16) assert.ok(row.endsWith("e\u0301資料.ts"));
      }
      assert.equal(assertCompactRow(header.render(16), 16), "• read …e\u0301資料.ts");
      assert.equal(
        assertCompactRow(header.render(60), 60),
        "• read 文書/名前の長いcafe\u0301資料.ts",
      );
    }
  });

  test("applies outputPad horizontally and clips long or wide arguments without dropping outcomes", () => {
    const padded = card("read", { path: "first\nsecond" }, undefined, 1);
    assert.equal(compact(padded), " • read first ⏎ second");
    padded.updateResult({ content: [text("ok\n")], isError: false });
    assert.equal(compact(padded), " ✓ read first ⏎ second · 1 line");
    assert.match(expanded(padded), /^ ✓ read first\n/u);

    const write = card("write", { path: "config.json", content: "{}" }, undefined, 1);
    write.updateResult({ content: [text("ok")], isError: false, durationMs: 200 });
    assert.equal(compact(write, 38), " ✓ write config.json · Written · 0.2s");
    write.updateResult({ content: [text("Access denied")], isError: true });
    assert.equal(compact(write, 44), " ✗ write config.json · Error: Access denied");

    // Search options yield to outcome summaries.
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

    const grep = card("grep", {
      pattern: "requestHandler",
      path: "packages/client/authentication",
    });
    grep.updateResult({ content: [text("ENOENT: no such file or directory")], isError: true });
    for (const [width, name] of [
      [59, "…thentication"],
      [60, "authentication"],
    ] as const) {
      assert.equal(compact(grep, width), `✗ grep /requestHandler/ in ${name} · Error: ENOENT: …`);
    }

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
        /^ ✗ read …大+ · Error: query fai?…$/u,
        `width=${width}`,
      );
    }
    assert.match(compact(wideError, 240), /Error: query failed · 2\.3s · ctrl\+g to expand$/u);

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
      const header = pendingCall(name, args, ansiTheme);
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
      outputPad: 0,
      expanded: false,
      isPartial: true,
      isError: false,
      keyHint: (_id: string, label: string) => `ctrl+g ${label}`,
    } as unknown as Parameters<typeof renderer.renderCall>[2];
    const previewText = stripVTControlCharacters(
      renderer.renderCall(args, ansiTheme, row).render(80).join(""),
    );
    assert.match(previewText, /^• docs\/search /u);
    assert.doesNotMatch(previewText, /Running|end-of-query/u);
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
    assert.doesNotMatch(fullText, /Running/u);
  });

  test("search warnings distinguish result limits from clipped lines and preserve host notices", () => {
    for (const [name, details, expected] of [
      ["grep", { matchLimitReached: 2 }, "match limit 2"],
      ["grep", { linesTruncated: true }, "long lines clipped"],
      ["grep", { matchLimitReached: 2, linesTruncated: true }, "match limit 2, long lines clipped"],
      ["find", { resultLimitReached: 3 }, "result limit 3"],
      ["ls", { entryLimitReached: 4 }, "entry limit 4"],
      ["ls", { truncation: { truncated: true } }, "truncated"],
    ] as const) {
      const tool = card(name, { limit: 10 });
      const notice = "[Use a larger limit for more]";
      tool.updateResult({ content: [text(`item\n\n${notice}`)], details, isError: false });
      assert.ok(compact(tool).endsWith(` · ${expected} · 3 lines`));
      assert.equal(expanded(tool).split(notice).length, 2);
    }
  });

  test("unsaved shell output takes priority over counts, paths and command errors", () => {
    for (const name of ["bash", "powershell"]) {
      for (const isError of [false, true]) {
        const tool = card(name, { command: `echo ${"x".repeat(50)}` });
        const notice = "[Could not save the full output: disk full]";
        const status = isError ? "\nCommand exited with code 1" : "";
        tool.updateResult({
          content: [text(`tail\n\n${notice}${status}`)],
          details: {
            truncation: { truncated: true },
            fullOutputError: "disk full",
            ...(isError ? { fullOutputPath: "/tmp/stale" } : {}),
          },
          isError,
        });
        assert.match(
          compact(tool, 160),
          isError
            ? /unsaved · truncated · Error: Command exited with code 1/u
            : /unsaved · truncated · 3 lines/u,
        );
        assert.match(compact(tool, 60), /unsaved/u);
        assert.equal(expanded(tool).split(notice).length, 2);
      }
    }
  });

  test("output prose and a missing saved path never imply a save failure", () => {
    const shell = card("bash", { command: "echo" });
    shell.updateResult({
      content: [text("Could not save the full output")],
      details: { truncation: { truncated: true } },
      isError: false,
    });
    assert.equal(compact(shell), "✓ $ echo · truncated · 1 line");
    const script = card("codemode");
    script.updateResult({
      content: [text("[Could not save the full output: disk full]")],
      details: { calls: [] },
      isError: false,
    });
    assert.doesNotMatch(compact(script), /saved|truncated/u);
    assert.match(expanded(script), /disk full/u);

    script.updateResult({
      content: [text("partial\n\n[Full output: /tmp/error.txt]")],
      details: { calls: [], fullOutputPath: "/tmp/error.txt" },
      isError: true,
    });
    assert.match(compact(script), /^✗ codemode · truncated · saved · /u);
    assert.equal(expanded(script).split("/tmp/error.txt").length, 2);
  });

  test("merges shell progress and settled output onto one line without success expand clutter", () => {
    const tool = card("bash", { command: "echo one\necho two", timeout: 10 });
    assert.equal(compact(tool), "• $ echo one ⏎ echo two (timeout 10s)");
    tool.updateResult({ content: [text("pending")], isError: false }, true);
    const running = compact(tool);
    assert.match(running, /^… \$ echo one ⏎ echo two \(timeout 10s\) · Running \(1 line\)$/u);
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
        assert.match(compact(tool, 64), /Error: Command.* · 0\.4s · ctrl\+g to expand$/u);
      }
      assert.ok(expanded(tool).includes(output.replaceAll("\r\n", "\n")));
      compact(tool, 20);
      expanded(tool, 20);
    }

    // Extra columns must not trade a recognizable filename and error for an expand hint.
    const read = card(
      "read",
      { path: "packages/subagents/src/render.ts", offset: 12, limit: 21 },
      undefined,
      1,
    );
    read.updateResult({
      content: [text("ENOENT: no such file or directory")],
      isError: true,
      durationMs: 200,
    });
    const full = " ✗ read packages/subagents/src/render.ts:12-32 · ";
    for (let width = 46; width <= 120; width++) {
      const row = compact(read, width);
      assert.match(row, /^ ✗ read .*render\.ts:12-32 · Error: ENOENT/u);
      if (width >= visibleWidth(full) + 16 + 1) assert.ok(row.startsWith(full), row);
    }
    assert.match(compact(read, 120), /no such file or directory · 0\.2s · ctrl\+g to expand$/u);

    // Preserve the path and short diagnostic before adding optional metadata.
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
      assert.equal(rendered.includes("+1 line"), width >= 100);
      assert.match(
        rendered,
        /^ ✗ edit packages\/ui\/src\/tools\.ts · Error: Could not .* · 1\.2s · ctrl\+g to expand$/u,
        `width=${width}`,
      );
    }

    const search = card("mcp__github__search_issues", {}, undefined, 1);
    search.updateResult({ content: [text("Permission denied")], isError: true });
    for (const width of [47, 48, 49, 50, 51]) {
      assert.match(compact(search, width), /^ ✗ github\/search.* · Error: Permission denied$/u);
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

    // Small panes lose secondary information before the diagnostic.
    const paddedShellError = card("bash", { command: `echo ${"x".repeat(80)}` }, undefined, 1);
    paddedShellError.updateResult({
      content: [text("Oops\n\nCommand exited with code 1")],
      isError: true,
      durationMs: 1000,
    });
    assert.match(
      compact(paddedShellError, 48),
      /^ ✗ \$ echo .* · Error: Comm.* · ctrl\+g to expand$/u,
    );
    assert.match(compact(paddedShellError, 32), /^ ✗ \$ echo .* · Error: Command/u);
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
      tool.setArgsComplete();
      tools.push(tool);
    }
    for (const theme of ["dark", "light"] as const) {
      initTheme(theme);
      const [keyword] = highlightCode("const", "javascript");
      assert.ok(keyword);
      for (const tool of tools) {
        tool.invalidate();
        assert.equal(render(tool, true).join("").includes(keyword), true);
        for (const open of [false, true, false, true]) {
          const lines = render(tool, open);
          assert.equal(lines.join("").includes(keyword), open);
          render(tool, open, 20);
        }
      }
    }
  });

  test("edit merges diff counts onto the single collapsed line and reveals the host note and diff on expansion", async () => {
    const editTool = createEditTool(".", {
      operations: {
        access: async (candidate) => {
          if (!candidate.endsWith("a b.ts")) {
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          }
        },
        readFile: async () => Buffer.from("const x = 1;\n"),
        writeFile: async () => {},
      },
    });
    const args = {
      path: "a\u3000b.ts",
      edits: [{ oldText: "const x = 1;", newText: "const x = 2;\nconst y = 3;" }],
    };
    const executed = await editTool.execute("edit-1", args);
    const tool = card("edit", { path: args.path, edits: [{}, {}] });
    tool.updateResult({ ...executed, isError: false });
    assert.equal(compact(tool), "✓ edit a\u3000b.ts (2 edits) · +2 / -1");
    const full = expanded(tool);
    assert.match(full, /Successfully replaced 1 block\(s\) in a b\.ts\./u);
    assert.match(full, /-1 const x = 1;[\s\S]*\+2 const y = 3;/u);
    expanded(tool, 20);
  });

  describe("codemode calls", () => {
    const call = (name: string, status = "ok") => ({ name, status });

    test("replaces the preview with first-seen names, not script or output guesses", () => {
      const tool = card("codemode", { code: "return tools.write({});" });
      const content = [text("Script failed\nedit ok")];
      tool.updateResult({ content, details: { calls: [] }, isError: false });
      assert.match(compact(tool), /return tools\.write\(\{\}\); \(1 line\) · 2 output lines/u);
      const calls = "read mcp__docs__grep read bash mcp__docs__grep read read read ls find ls"
        .split(" ")
        .map((name) => call(name));
      tool.updateResult({ content, details: { calls }, isError: false, durationMs: 1200 });
      const row = "✓ codemode · read ×5 · docs/grep ×2 · bash · +2 tools";
      assert.equal(compact(tool), `${row} · 2 output lines · 1.2s`);
      assert.equal(compact(tool, visibleWidth(row)), row);
      assert.match(
        expanded(tool),
        /return tools\.write\(\{\}\);[\s\S]*11 calls[\s\S]*Script failed/u,
      );
    });

    test("counts settled calls against those seen so far as the script streams", () => {
      const tool = card("codemode", { code: "return 1;" });
      const calls = [call("bash"), call("edit", "running")];
      const update = () =>
        tool.updateResult({ content: [], details: { calls }, isError: false }, true);
      update();
      assert.equal(compact(tool), "… codemode · bash · edit · 1/2 done/seen");
      calls.splice(1, 1, call("edit"), call("bash", "cancelled"), call("read", "running"));
      update();
      assert.equal(
        compact(tool),
        "… codemode · bash ×2 (1 cancelled) · ✓ edit · read · 3/4 done/seen",
      );
    });

    test("distinguishes a failed script from call failures and retains confirmed changes", () => {
      const tool = card("codemode", { code: "throw Error();" });
      const calls = [
        call("bash"),
        call("write"),
        call("edit"),
        call("read", "error"),
        call("grep", "error"),
        call("find", "cancelled"),
      ];
      tool.updateResult({
        content: [text("boom")],
        details: { calls },
        isError: true,
        durationMs: 500,
      });
      const primary = "✗ codemode · Script failed · ✗ read · ✓ write · ✓ edit";
      assert.equal(compact(tool, visibleWidth(primary) + 1), `${primary}…`);
      assert.equal(
        compact(tool, 160),
        `${primary} · +3 tools (1 failed, 1 cancelled) · 0.5s · ctrl+g to expand`,
      );
      assert.match(expanded(tool), /throw Error\(\);[\s\S]*✓ bash[\s\S]*✗ grep[\s\S]*boom/u);

      tool.updateResult({
        content: [],
        details: {
          calls: [call("write", "error"), call("write"), call("edit", "cancelled"), call("bash")],
        },
        isError: true,
      });
      assert.equal(
        compact(tool),
        "✗ codemode · Script failed · write ×2 (1 failed, 1 ok) · cancelled edit · bash · ctrl+g to expand",
      );
    });

    test("keeps a single sanitized row across widths without splitting graphemes", () => {
      const tool = card("codemode", { code: "return 1;" }, undefined, 1);
      const calls = [call(`大${controls}\n\te\u0301查`), call("grep"), call("read")];
      tool.updateResult({ content: [], details: { calls }, isError: false, durationMs: 400 });
      const row = " ✓ codemode · 大 e\u0301查 · grep · read";
      for (let width = 1; width < 60; width++) {
        assert.doesNotMatch(compact(tool, width), /大 e…/u);
      }
      assert.equal(compact(tool, visibleWidth(row) + 1), row);
      assert.equal(compact(tool), `${row} · 0.4s`);
    });

    test("separates nested calls and their costs from script output", () => {
      const tool = card("codemode", { code: "return 1;" });
      const calls = [
        { name: "lookup", status: "error", error: `not available${controls}` },
        { name: "fetch", status: "cancelled" },
        { name: "models.classify", status: "ok", cost: 0.0025 },
        { name: "models.generate", status: "ok", cost: 0.0175 },
      ];
      tool.updateResult({
        content: [text("Script completed\nWall time 0.2 seconds\nOutput:\n"), text("first\nlast")],
        details: { calls },
        isError: false,
      });
      assert.equal(
        compact(tool),
        "✓ codemode · ✗ lookup · cancelled fetch · models.classify · +1 tool · 2 output lines",
      );
      const full = expanded(tool);
      assert.doesNotMatch(full, /Wall time/u);
      assert.match(full, /✗ lookup[\s\S]*not available[\s\S]*- cancelled fetch/u);
      assert.match(full, /models\.classify.*\$0\.0025[\s\S]*\$0\.02[\s\S]*first\nlast/u);
    });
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
    for (const name of ["bash", "powershell", "codemode", "mcp__docs__search"]) {
      const tool = card(name);
      const fullOutputPath = "/tmp/full.txt";
      tool.updateResult({
        content: [text(`partial\n\n[Full output: ${fullOutputPath} (read with offset/limit)]`)],
        details: { fullOutputPath },
        isError: false,
      });
      assert.match(
        compact(tool),
        name.startsWith("mcp__")
          ? /· truncated · 3 lines$/u
          : /· truncated · saved · 3 (?:output )?lines$/u,
      );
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
      const tool = card(name, name === "read" ? { path: "shots/a.png" } : undefined);
      tool.updateResult({
        content: [
          ...(name === "read" ? [text("Read image file shots/a.png [image/png]")] : []),
          { type: "image", data: "AA==", mimeType: "image/png" },
        ],
        details: name === "read" ? { imageUnsupportedByModel: "text-only" } : undefined,
        isError: false,
      });
      const summary = compact(tool);
      const full = expanded(tool);
      assert.match(full, /image\/png/u);
      if (name === "read") {
        assert.match(summary, /model saw placeholder/u);
        assert.match(full, /Read image file shots\/a\.png \[image\/png\]/u);
        assert.match(full, /text-only does not support images/u);
      }
    }
  });
});
