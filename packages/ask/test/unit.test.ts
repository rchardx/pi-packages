import assert from "node:assert/strict";
import { before, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
  initTheme,
  keyHint,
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
  TUI_KEYBINDINGS,
  TuiMainScreen,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { Value } from "typebox/value";
import {
  ansiTheme,
  assertCardLines,
  assertClippedTitle,
} from "../../../scripts/card-assertions.ts";
import { renderAskCall, renderAskResult } from "../src/render.ts";
import { runRpcAsk } from "../src/rpc.ts";
import {
  type AskDetails,
  type AskInput,
  AskParameters,
  type AskQuestion,
  formatAnswerChoice,
  formatAskOutput,
  normalizeQuestions,
  OTHER_OPTION_LABEL,
  type RawAskQuestion,
  sanitizeDisplayText,
  singleLine,
} from "../src/schema.ts";
import { createAskComponent } from "../src/tui.ts";

const ESC = "\u001b";
const KEY = {
  down: "\u001b[B",
  right: "\u001b[C",
  shiftTab: "\u001b[Z",
  enter: "\r",
  escape: "\u001b",
  space: " ",
} as const;

let activeTheme: Theme;
const defaultBindings = new KeybindingsManager({
  ...TUI_KEYBINDINGS,
  "app.tools.expand": { defaultKeys: "ctrl+o" },
});

function createStubTui(): TuiMainScreen {
  const terminal: Terminal = {
    columns: 80,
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

function plainText(lines: readonly string[]): string {
  return lines
    .map((line) => stripVTControlCharacters(line.replaceAll(CURSOR_MARKER, "")).trimEnd())
    .join("\n");
}

before(() => {
  initTheme("dark");
  setKeybindings(defaultBindings);
  const probeUi = createStubTui();
  let captured: Theme | undefined;
  new ToolExecutionComponent(
    "probe",
    "probe-call",
    {},
    {},
    {
      renderCall(_args, theme) {
        captured = theme;
        return new Text("", 0, 0);
      },
    },
    probeUi,
    process.cwd(),
  );
  probeUi.stop();
  assert.ok(captured);
  activeTheme = captured;
});

test("AskParameters, normalizeQuestions, and formatAskOutput enforce schema and text invariants", () => {
  const validQuestion = {
    id: "auth",
    header: "Auth",
    question: "Which auth flow?",
    options: [
      { label: "Device code", description: "SSH friendly" },
      { label: "Localhost callback" },
    ],
    multiSelect: false,
  };

  for (const [candidate, expected] of [
    [{ questions: [validQuestion] }, true],
    [{ questions: [1, 2, 3, 4].map((i) => ({ ...validQuestion, id: `q${i}` })) }, true],
    [{ questions: [] }, false],
    [{ questions: [1, 2, 3, 4, 5].map((i) => ({ ...validQuestion, id: `q${i}` })) }, false],
    [{ questions: [{ ...validQuestion, options: [{ label: "Only one" }] }] }, false],
    [
      {
        questions: [
          { ...validQuestion, options: [1, 2, 3, 4, 5, 6].map((i) => ({ label: `Opt ${i}` })) },
        ],
      },
      false,
    ],
    [{ questions: [validQuestion], extra: true }, false],
    [{ questions: [{ ...validQuestion, allowOther: true }] }, false],
    [
      { questions: [{ ...validQuestion, options: [{ label: "A", value: "a" }, { label: "B" }] }] },
      false,
    ],
  ] as const) {
    assert.equal(Value.Check(AskParameters, candidate), expected);
  }

  const emojiId = `${"a".repeat(23)}🚀extra`;
  assert.deepEqual(
    normalizeQuestions([
      {
        id: ` ${ESC}[31mauth${ESC}[0m `,
        question: ` Which ${ESC}[2Jflow?\r\nChoose carefully. `,
        options: [
          { label: "  Device code  ", description: "  Works\nover SSH  " },
          { label: "Localhost", description: "   " },
        ],
      },
      {
        id: emojiId,
        question: "Emoji header boundary?",
        options: [{ label: "Yes" }, { label: "No" }],
      },
    ]),
    [
      {
        id: "auth",
        header: "auth",
        question: "Which flow?\nChoose carefully.",
        options: [{ label: "Device code", description: "Works over SSH" }, { label: "Localhost" }],
        multiSelect: false,
      },
      {
        id: emojiId,
        header: `${"a".repeat(23)}🚀`,
        question: "Emoji header boundary?",
        options: [{ label: "Yes" }, { label: "No" }],
        multiSelect: false,
      },
    ],
  );

  const invalidCases: Array<[RawAskQuestion[], RegExp]> = [
    [
      [
        { id: "dup", question: "Q1?", options: [{ label: "A" }, { label: "B" }] },
        { id: "dup", question: "Q2?", options: [{ label: "C" }, { label: "D" }] },
      ],
      /Duplicate question id "dup"/u,
    ],
    [
      [{ id: "q1", question: "Q1?", options: [{ label: "Same" }, { label: "Same" }] }],
      /duplicate option label "Same"/u,
    ],
    ...["Other", "other", "Other...", "other…", OTHER_OPTION_LABEL].map(
      (bad): [RawAskQuestion[], RegExp] => [
        [{ id: "q1", question: "Q1?", options: [{ label: "A" }, { label: bad }] }],
        /duplicates the built-in "Other…"/u,
      ],
    ),
    [
      [{ id: "   ", question: "Q1?", options: [{ label: "A" }, { label: "B" }] }],
      /id must not be blank/u,
    ],
    [
      [{ id: "q1", header: "   ", question: "Q1?", options: [{ label: "A" }, { label: "B" }] }],
      /header must not be blank/u,
    ],
    [
      [{ id: "q1", question: "   ", options: [{ label: "A" }, { label: "B" }] }],
      /text must not be blank/u,
    ],
  ];
  for (const [invalid, pattern] of invalidCases) {
    assert.throws(() => normalizeQuestions(invalid), pattern);
  }

  assert.equal(sanitizeDisplayText(`a${ESC}[2Jb\u0000\u0007c`), "abc");
  assert.equal(singleLine("hello\n  world\t!"), "hello world !");
  assert.equal(formatAnswerChoice({ selected: ["A", "B"], customText: "C" }), "A, B, Other: C");
  assert.equal(
    formatAnswerChoice({ selected: [], customText: "Custom only" }),
    "Other: Custom only",
  );
  assert.equal(
    formatAskOutput({ cancelled: true, answers: [] }),
    "User cancelled the clarification prompt; no answers were submitted. Do not assume a choice.",
  );
  assert.equal(
    formatAskOutput({
      cancelled: false,
      answers: [{ id: "auth", header: "Auth", question: "Which auth?", selected: ["Device code"] }],
    }),
    "Answer (auth): Device code",
  );
  assert.equal(
    formatAskOutput({
      cancelled: false,
      answers: [
        { id: "auth", header: "Auth", question: "Which auth?", selected: ["Device code"] },
        {
          id: "scopes",
          header: "Scopes",
          question: "Which scopes?",
          selected: ["read:org", "repo"],
          customText: "workflow",
        },
      ],
    }),
    "Answers:\n- auth: Device code\n- scopes: read:org, repo, Other: workflow",
  );
});

test("runRpcAsk resolves numbered options by index, retries blank Other, and propagates cancel/abort", async () => {
  const questions: AskQuestion[] = [
    {
      id: "collision",
      header: "Collision",
      question: "Pick a flow:",
      options: [{ label: "A", description: "B" }, { label: "A — B" }],
      multiSelect: false,
    },
    {
      id: "custom",
      header: "Custom",
      question: "Custom flow:",
      options: [{ label: "Preset 1" }, { label: "Preset 2" }],
      multiSelect: false,
    },
    {
      id: "scopes",
      header: "Scopes",
      question: "Select scopes:",
      options: [
        { label: "A", description: "B" },
        { label: "A — B" },
        { label: "✓ Confirm selection" },
      ],
      multiSelect: true,
    },
  ];

  const selectCalls: Array<{ title: string; options: string[] }> = [];
  const selectQueue: Array<string | undefined> = [
    "1. A — B", // Q1: picks option 0 ("A"), never confused with option 1 ("A — B")
    OTHER_OPTION_LABEL, // Q2: blank custom input retries
    OTHER_OPTION_LABEL, // Q2: accepted custom input
    "[ ] 2. A — B", // Q3: toggles index 1 ("A — B")
    "[ ] 3. ✓ Confirm selection", // Q3: toggles literal option 2 rather than submitting early
    `[ ] ${OTHER_OPTION_LABEL}`, // Q3: sets custom text
    "✓ Confirm selection", // Q3: confirms multi-select
  ];
  const inputQueue: Array<string | undefined> = ["   ", "Custom token", "admin:org"];

  const result = await runRpcAsk(questions, {
    async select(title, options) {
      selectCalls.push({ title, options });
      return selectQueue.shift();
    },
    async input() {
      return inputQueue.shift();
    },
  });

  assert.deepEqual(result, {
    cancelled: false,
    answers: [
      { id: "collision", header: "Collision", question: "Pick a flow:", selected: ["A"] },
      {
        id: "custom",
        header: "Custom",
        question: "Custom flow:",
        selected: [],
        customText: "Custom token",
      },
      {
        id: "scopes",
        header: "Scopes",
        question: "Select scopes:",
        selected: ["A — B", "✓ Confirm selection"],
        customText: "admin:org",
      },
    ],
  });
  assert.deepEqual(selectCalls[0]?.options, ["1. A — B", "2. A — B", OTHER_OPTION_LABEL]);
  assert.equal(selectCalls[0]?.title, "[1/3 · Collision] Pick a flow:");
  assert.ok(!selectCalls[3]?.options.includes("✓ Confirm selection"));

  // Cancellation on a later question discards earlier answers
  const cancelQueue: Array<string | undefined> = ["2. A — B", undefined];
  assert.deepEqual(
    await runRpcAsk(questions.slice(0, 2), {
      async select() {
        return cancelQueue.shift();
      },
      async input() {
        return undefined;
      },
    }),
    { cancelled: true, answers: [] },
  );

  // AbortSignal propagates immediately
  const controller = new AbortController();
  await assert.rejects(
    runRpcAsk(
      questions.slice(0, 1),
      {
        async select(_title, _options, opts) {
          assert.equal(opts?.signal, controller.signal);
          controller.abort(new Error("turn aborted"));
          return "1. A — B";
        },
        async input() {
          return undefined;
        },
      },
      controller.signal,
    ),
    /turn aborted/u,
  );
});

test("TUI component handles single/multi flows, focus-tracked IME cursor, and single settlement", () => {
  const singleQuestion: AskQuestion[] = [
    {
      id: "auth",
      header: "Auth",
      question: "Which auth flow?",
      options: [
        { label: "Device code", description: "Works over SSH" },
        { label: "Localhost callback" },
      ],
      multiSelect: false,
    },
  ];

  // 1. Custom Other… input tracks focus changes without stale CURSOR_MARKER, backs out on Escape, then submits
  const tui1 = createStubTui();
  let outcome1: AskDetails | undefined;
  const comp1 = createAskComponent(singleQuestion, tui1, activeTheme, defaultBindings, (res) => {
    outcome1 = res;
  });
  comp1.focused = true;
  assert.ok(!comp1.render(80).join("\n").includes(CURSOR_MARKER));
  comp1.handleInput(KEY.down);
  comp1.handleInput(KEY.down); // Other…
  comp1.handleInput(KEY.enter);
  assert.ok(comp1.render(80).join("\n").includes(CURSOR_MARKER));

  // Losing focus removes CURSOR_MARKER on the very next render; regaining focus restores it
  comp1.focused = false;
  assert.ok(!comp1.render(80).join("\n").includes(CURSOR_MARKER));
  comp1.focused = true;
  assert.ok(comp1.render(80).join("\n").includes(CURSOR_MARKER));

  // Escape exits Other… editor back to list without cancelling
  comp1.handleInput(KEY.escape);
  assert.equal(outcome1, undefined);
  assert.ok(!comp1.render(80).join("\n").includes(CURSOR_MARKER));

  // Re-open Other… and submit custom text
  comp1.handleInput(KEY.enter);
  for (const ch of "Signed JWT") comp1.handleInput(ch);
  comp1.handleInput(KEY.enter);
  assert.deepEqual(outcome1, {
    cancelled: false,
    answers: [
      {
        id: "auth",
        header: "Auth",
        question: "Which auth flow?",
        selected: [],
        customText: "Signed JWT",
      },
    ],
  });
  tui1.stop();

  // 2. Multi-question + multi-select navigation, review jump, and final submit
  const multiQuestions: AskQuestion[] = [
    {
      id: "runtime",
      header: "Runtime",
      question: "Target runtime?",
      options: [{ label: "Node 22" }, { label: "Node 26" }],
      multiSelect: false,
    },
    {
      id: "scopes",
      header: "Scopes",
      question: "Select scopes:",
      options: [{ label: "read" }, { label: "write" }, { label: "admin" }],
      multiSelect: true,
    },
  ];
  const tui2 = createStubTui();
  let outcome2: AskDetails | undefined;
  const comp2 = createAskComponent(multiQuestions, tui2, activeTheme, defaultBindings, (res) => {
    outcome2 = res;
  });
  comp2.focused = true;
  comp2.handleInput(KEY.shiftTab); // Review tab while unanswered
  assert.match(plainText(comp2.render(80)), /Review answers[\s\S]*Runtime: \(unanswered\)/u);
  comp2.handleInput(KEY.enter); // Jumps to first unanswered question
  comp2.handleInput(KEY.enter); // Selects "Node 22" -> advances to Q2
  comp2.handleInput(KEY.space); // Toggles "read"
  comp2.handleInput(KEY.down);
  comp2.handleInput(KEY.down);
  comp2.handleInput(KEY.enter); // Toggles "admin" without submitting early
  comp2.handleInput(KEY.down); // Other…
  comp2.handleInput(KEY.enter);
  for (const ch of "audit:read") comp2.handleInput(ch);
  comp2.handleInput(KEY.enter); // Saves custom text and moves cursor to Confirm row
  comp2.handleInput(KEY.enter); // Confirms Q2 -> advances to Review tab
  comp2.handleInput(KEY.enter); // Submits all answers
  assert.deepEqual(outcome2, {
    cancelled: false,
    answers: [
      { id: "runtime", header: "Runtime", question: "Target runtime?", selected: ["Node 22"] },
      {
        id: "scopes",
        header: "Scopes",
        question: "Select scopes:",
        selected: ["read", "admin"],
        customText: "audit:read",
      },
    ],
  });
  tui2.stop();

  // 3. Single settlement across concurrent input and AbortSignal
  const tui3 = createStubTui();
  const controller = new AbortController();
  const outcomes: AskDetails[] = [];
  const comp3 = createAskComponent(
    singleQuestion,
    tui3,
    activeTheme,
    defaultBindings,
    (res) => outcomes.push(res),
    controller.signal,
  );
  comp3.handleInput(KEY.enter);
  controller.abort();
  comp3.handleInput(KEY.escape);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0]?.cancelled, false);
  comp3.dispose();
  tui3.stop();
});

test("TUI component honors width bounds and remapped, conflicting, or disabled keybindings", (t) => {
  t.after(() => {
    initTheme("dark");
    setKeybindings(defaultBindings);
  });

  const questions: AskQuestion[] = [
    {
      id: "q1",
      header: "中文标签👩‍💻",
      question: "请选择配置方案（支持宽字符与 Emoji 👩‍💻）？",
      options: [
        { label: "方案一：增量同步", description: "低延迟，适合交互式编辑场景" },
        { label: "方案二：全量校验" },
      ],
      multiSelect: false,
    },
    {
      id: "q2",
      header: "Q2",
      question: "Second question?",
      options: [{ label: "X" }, { label: "Y" }],
      multiSelect: false,
    },
  ];

  const customBindings = new KeybindingsManager(TUI_KEYBINDINGS, {
    "tui.select.up": "k",
    "tui.select.down": "j",
    "tui.select.confirm": "right",
    "tui.editor.deleteCharBackward": "enter",
    "tui.input.submit": "ctrl+s",
    "tui.select.cancel": "ctrl+q",
  });
  setKeybindings(customBindings);
  const tui = createStubTui();
  let outcome: AskDetails | undefined;
  const comp = createAskComponent(questions, tui, activeTheme, customBindings, (res) => {
    outcome = res;
  });
  comp.focused = true;

  for (const width of [20, 30, 40, 80]) {
    assert.ok(
      comp.render(width).every((line) => visibleWidth(line.replaceAll(CURSOR_MARKER, "")) <= width),
    );
  }
  assert.ok(plainText(comp.render(30)).includes("✓ Submit"));
  assert.match(
    plainText(comp.render(100)),
    /Tab\/Shift\+Tab\/← switch · k\/j move · right select · ctrl\+q cancel/u,
  );

  comp.handleInput("j");
  comp.handleInput("j");
  comp.handleInput(KEY.right); // Opens Other… editor
  assert.match(plainText(comp.render(100)), /ctrl\+s save · ctrl\+q back/u);
  for (const ch of "custom-ab") comp.handleInput(ch);
  comp.handleInput(KEY.enter); // Remapped deleteCharBackward
  comp.handleInput("\u0013"); // ctrl+s saves custom answer -> advances to Q2
  comp.handleInput("j");
  comp.handleInput(KEY.right); // Selects Y -> advances to Review
  comp.handleInput(KEY.right); // Submits on Review
  assert.deepEqual(
    outcome?.answers.map((a) => ({ selected: a.selected, custom: a.customText })),
    [
      { selected: [], custom: "custom-a" },
      { selected: ["Y"], custom: undefined },
    ],
  );
  comp.dispose();
  tui.stop();

  const disabledBindings = new KeybindingsManager(TUI_KEYBINDINGS, {
    "tui.select.confirm": [],
    "tui.select.cancel": [],
    "tui.input.submit": [],
  });
  setKeybindings(disabledBindings);
  const tuiDisabled = createStubTui();
  const compDisabled = createAskComponent(
    questions.slice(0, 1),
    tuiDisabled,
    activeTheme,
    disabledBindings,
    () => {},
  );
  const disabledHint = plainText(compDisabled.render(100));
  assert.match(disabledHint, /↑↓ move/u);
  assert.doesNotMatch(disabledHint, /select|cancel/u);
  compDisabled.dispose();
  tuiDisabled.stop();
});

test("renderAskCall and renderAskResult format headers, summaries, expand hints, and sanitized errors", (t) => {
  const customExpand = new KeybindingsManager(
    { ...TUI_KEYBINDINGS, "app.tools.expand": { defaultKeys: "ctrl+o" } },
    { "app.tools.expand": "ctrl+g" },
  );
  setKeybindings(customExpand);
  t.after(() => setKeybindings(defaultBindings));

  const ui = createStubTui();
  t.after(() => ui.stop());
  const renderers: ToolRenderers = {
    renderCall: (args, theme) => renderAskCall(args as Partial<AskInput> | undefined, theme),
    renderResult: (result, options, theme, context) =>
      renderAskResult(result as Parameters<typeof renderAskResult>[0], options, theme, context),
  };
  const makeCard = (args: unknown = {}) =>
    new ToolExecutionComponent(
      "ask",
      "render-fixture",
      args,
      { outputPad: 0 },
      renderers,
      ui,
      process.cwd(),
    );
  const cardLines = (component: ToolExecutionComponent, expanded = false, width = 120) => {
    component.setExpanded(expanded);
    return component
      .render(width)
      .map((line) => stripVTControlCharacters(line).trimEnd())
      .slice(2, -1);
  };

  assertClippedTitle(renderAskCall({}, ansiTheme));
  const single = makeCard({});
  assert.deepEqual(cardLines(single), ["ask"]);
  single.updateArgs({ questions: [{ id: "auth", question: "Which\nauth flow?" }] });
  single.setArgsComplete();
  single.markExecutionStarted();
  assert.deepEqual(cardLines(single), ["ask  Which auth flow?"]);
  single.updateResult({
    content: [{ type: "text", text: "Answer (auth): Device code" }],
    details: {
      cancelled: false,
      answers: [
        { id: "auth", header: "Auth", question: "Which auth flow?", selected: ["Device code"] },
      ],
    },
    isError: false,
    durationMs: 1800,
  });
  assert.deepEqual(cardLines(single), [
    "ask  Which auth flow?",
    "Answered: Device code · 1.8s · ctrl+g to expand",
  ]);
  assert.deepEqual(cardLines(single, true), [
    "ask  Which auth flow?",
    "Answered 1 question · 1.8s · ctrl+g to collapse",
    "",
    "Auth — Which auth flow?",
    "  → Device code",
  ]);

  const customAnswer = "你的按需生成 modelOverride 方案很好，按这个方向继续推进";
  single.updateResult({
    content: [{ type: "text", text: `Answer (auth): Other: ${customAnswer}` }],
    details: {
      cancelled: false,
      answers: [
        {
          id: "auth",
          header: "Auth",
          question: "Which auth flow?",
          selected: [],
          customText: customAnswer,
        },
      ],
    },
    isError: false,
    durationMs: 33400,
  });
  assert.deepEqual(cardLines(single, false, 120), [
    "ask  Which auth flow?",
    `Answered: ${customAnswer} · 33.4s · ctrl+g to expand`,
  ]);
  const clippedLine = cardLines(single, false, 60)[1] ?? "";
  assert.match(clippedLine, /^Answered: 你的按需生成.*… · 33\.4s · ctrl\+g to expand$/u);
  const hint = keyHint("app.tools.expand", "to expand");
  const styled = single.render(60).join("");
  assert.ok(styled.includes(activeTheme.fg("dim", " · ") + hint));
  // Keep metadata only if the first wide character fits.
  const shortest = "Answered: 你… · 33.4s · ctrl+g to expand";
  const width = visibleWidth(shortest);
  assert.match(cardLines(single, false, width - 1)[1] ?? "", /^Answered: 你的.*…$/u);
  assert.equal(cardLines(single, false, width)[1], shortest);

  const multi = makeCard({
    questions: [
      { id: "auth", header: "Auth", question: "Which auth?" },
      { id: "scopes", question: "Which scopes?" },
    ],
  });
  multi.updateResult({
    content: [{ type: "text", text: "Answers" }],
    details: {
      cancelled: false,
      answers: [
        { id: "auth", header: "Auth", question: "Which auth?", selected: ["Device code"] },
        {
          id: "scopes",
          header: "scopes",
          question: "Which scopes?",
          selected: ["read"],
          customText: "admin",
        },
      ],
    },
    isError: false,
    durationMs: 3200,
  });
  assert.deepEqual(cardLines(multi), [
    "ask (2 questions)  Auth · scopes",
    "Answered 2 questions · 3.2s · ctrl+g to expand",
  ]);

  const payload = "check\x1b[2J\x1b]52;c;YQ==\x07\x00\x07中文问题";
  const dirty = makeCard({ questions: [{ id: "q1", header: payload, question: payload }] });
  dirty.updateResult({
    content: [{ type: "text", text: "Answer" }],
    details: {
      cancelled: false,
      answers: [{ id: "q1", header: payload, question: `${payload}\n第二行`, selected: [payload] }],
    },
    isError: false,
  });
  for (const expanded of [false, true]) {
    for (const width of [20, 40, 80]) {
      for (const card of [single, multi, dirty]) {
        card.setExpanded(expanded);
        assertCardLines(card.render(width), width);
      }
      const joined = dirty.render(width).join("\n");
      for (const control of ["\x1b[2J", "\x1b]52;", "\x00", "\x07"]) {
        assert.ok(!joined.includes(control));
      }
    }
  }

  dirty.updateResult({
    content: [{ type: "text", text: 'Duplicate question id "q1".' }],
    isError: true,
  });
  assert.deepEqual(cardLines(dirty), ["ask  check中文问题", 'Duplicate question id "q1".']);
});
