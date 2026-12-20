import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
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

describe("compact tool cards", () => {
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

  function card(name: string, args: unknown = {}, base?: ToolRenderers) {
    return new ToolExecutionComponent(
      name,
      `call-${name}`,
      args,
      { outputPad: 0, showImages: false },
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
    assertCardLines(lines, width);
    const raw = lines.join("");
    for (const sequence of unsafe) assert.ok(!raw.includes(sequence), JSON.stringify(sequence));
    return lines.slice(2, -1);
  }

  function compact(tool: ToolExecutionComponent, rows = 2, width = 120) {
    const lines = render(tool, false, width);
    assert.equal(lines.length, rows);
    return lines.map((line) => stripVTControlCharacters(line).trimEnd()).join("\n");
  }

  function expanded(tool: ToolExecutionComponent, width = 120) {
    return render(tool, true, width)
      .map((line) => stripVTControlCharacters(line).trimEnd())
      .join("\n");
  }

  test("leaves extension renderers intact, including partial and missing renderers", () => {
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
      assert.equal(resolveCompactToolRenderer(name, () => custom)?.renderShell, "default");
    }
  });

  test("clips titles without leaking styles and restores full arguments at narrow widths", () => {
    assert.match(compact(card("read", { path: "first\nsecond" }), 1), /first ⏎ second/u);
    const path = `~/${"p".repeat(100)}/file.ts`;
    const pattern = `${"x".repeat(90)}END`;
    const glob = `${"g".repeat(50)}.ts`;
    const command = `echo 'a   b' ${pattern}`;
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
      assertClippedTitle(header);
      assert.deepEqual(header.render(36), narrow);
      const tool = card(name, args);
      assert.match(compact(tool, 1, 36), /…/u);
      const full = expanded(tool, 36).replaceAll("\n", "");
      // Wrapping may drop the separator before a long word, not spaces inside quotes.
      const expected =
        "command" in args
          ? ["echo 'a   b'", pattern]
          : Object.entries(args).map(([key, value]) =>
              typeof value === "string" ? value : `${key}: ${value}`,
            );
      for (const value of expected) assert.ok(full.includes(value), name);
    }
  });

  test("HTML result expansion recovers arguments without rendering the call again", () => {
    const renderer = resolveCompactToolRenderer("mcp__docs__search", () => undefined);
    assert.ok(renderer?.renderCall && renderer.renderResult);
    const args = { query: `${"q".repeat(100)} end-of-query` };
    const row = { args, state: {}, expanded: false, keyHint: () => "" } as unknown as Parameters<
      typeof renderer.renderCall
    >[2];
    const preview = renderer.renderCall(args, ansiTheme, row);
    assert.doesNotMatch(preview.render(80).join(""), /end-of-query/u);
    const full = renderer.renderResult(
      { content: [], details: undefined },
      { expanded: true, isPartial: false },
      ansiTheme,
      { ...row, expanded: true },
    );
    assert.match(full.render(80).join(""), /end-of-query/u);
  });

  test("shell progress gives way to final output and uses the configured toggle", () => {
    const tool = card("bash", { command: "echo one\necho two", timeout: 10 });
    assert.match(compact(tool, 1), /echo one ⏎ echo two.*10s/u);
    tool.updateResult({ content: [text("pending")], isError: false }, true);
    assert.match(compact(tool), /Running.*ctrl\+g/u);
    assert.match(expanded(tool), /pending/u);
    tool.updateResult({ content: [text("one\ntwo\nthree\n")], isError: false, durationMs: 1500 });
    const summary = compact(tool);
    assert.match(summary, /3 lines.*1\.5s.*ctrl\+g/u);
    assert.doesNotMatch(summary, /Running|pending|three/u);
    assert.match(expanded(tool), /echo one\necho two.*\n.*ctrl\+g[\s\S]*one\ntwo\nthree/u);
    assert.equal(compact(tool), summary);

    const background = card("bash", { command: "npm run dev", background: true });
    background.updateResult({ content: [], details: { jobId: "bg_1234abcd" }, isError: false });
    assert.match(compact(background), /background job bg_1234abcd/u);
    assert.ok(expanded(background, 30).replaceAll("\n", "").includes("bg_1234abcd"));
  });

  test("error previews use shell diagnostics, generic first lines and no guessed script error", () => {
    for (const [name, output, preview, hidden] of [
      ["bash", "stdout\n\nCommand exited with code 1", /Command exited with code 1/u, /stdout/u],
      ["mcp__docs__search", "Connection refused\r\nRetry in 5s", /Connection refused/u, /Retry/u],
      [
        "codemode",
        "success\nScript error:\nboom\nScript error:\nmisleading",
        /Script failed/u,
        /success|boom|misleading/u,
      ],
    ] as const) {
      const tool = card(name, { query: `pi${ESC}[1A extensions${controls}` });
      tool.updateResult({ content: [text(controls + output)], isError: true });
      const summary = compact(tool);
      assert.match(summary, preview);
      assert.doesNotMatch(summary, hidden);
      if (name.startsWith("mcp__")) assert.match(summary, /docs\/search.*pi extensions/u);
      assert.ok(expanded(tool).includes(output.replaceAll("\r\n", "\n")));
      compact(tool, 2, 20);
      expanded(tool, 20);
    }
  });

  test("expanded source delegates clean input to Pi and survives theme and expansion changes", async (t) => {
    const host = new Map<string, ToolRenderers>([
      ["write", createWriteToolDefinition(".") as ToolRenderers],
    ]);
    await createCodemodeExtension()({
      registerTool(tool: ToolRenderers & { name: string }) {
        host.set(tool.name, tool);
      },
      on() {},
    } as unknown as ExtensionAPI);
    t.after(() => initTheme("dark"));
    const source = `const answer = 42;\n${controls}console.log(answer);`;
    const read = card("read", { path: "answer.ts" });
    read.updateResult({ content: [text(source)], isError: false });
    const tools = [read];
    for (const [name, args] of [
      ["write", { path: "answer.ts", content: source }],
      ["codemode", { code: `// @options: {}\n${source}` }],
    ] as const) {
      const base = host.get(name);
      assert.ok(base?.renderCall);
      const renderCall = t.mock.fn(base.renderCall);
      const tool = card(name, args, { renderCall });
      tool.updateResult({ content: [], isError: false });
      const summary = compact(tool);
      assert.match(summary, name === "write" ? /answer\.ts.*2 lines/u : /const answer.*3 lines/u);
      assert.equal(renderCall.mock.callCount(), 0);
      assert.match(expanded(tool), /console\.log\(answer\)/u);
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

  test("edit counts changes rather than diff headers and reveals the diff only on expansion", () => {
    const tool = card("edit", { path: "index.ts", edits: [{}, {}] });
    tool.updateResult({
      content: [],
      isError: false,
      details: { diff: "--- a\n+++ b\n-1 const x = 1;\n+1 const x = 2;\n+2 const y = 3;" },
    });
    assert.match(compact(tool), /2 edits.*\n\+2.*-1/u);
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
    assert.match(compact(tool), /2 calls.*2 output lines/u);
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
      assert.match(compact(tool), args.limit ? /\nRead/u : /truncated.*2000\/3000/u);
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
      assert.match(compact(tool), /truncated/u);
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
      assert.match(compact(tool), /\n1 line\b/u);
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
