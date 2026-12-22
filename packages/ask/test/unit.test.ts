import assert from "node:assert/strict";
import { before, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
  initTheme,
  type Theme,
  ToolExecutionComponent,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  KeybindingsManager,
  setKeybindings,
  type Terminal,
  TUI_KEYBINDINGS,
  TuiMainScreen,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { Value } from "typebox/value";
import { ansiTheme, assertCardLines, assertCompactRow } from "../../../scripts/card-assertions.ts";
import { askRenderer } from "../src/render.ts";
import { runRpcAsk } from "../src/rpc.ts";
import {
  type AskDetails,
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
  assert.equal(
    sanitizeDisplayText(
      `${ESC}[1Aerror: missing\r\n${ESC}_Gf=100;graphics${ESC}\\visible${CURSOR_MARKER}`,
    ),
    "error: missing\nvisible",
  );
  assert.equal(singleLine(`${ESC}[1Ateam`), "team");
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
  let outcome1: AskDetails | undefined;
  const comp1 = createAskComponent(singleQuestion, ansiTheme, defaultBindings, (res) => {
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
  let outcome2: AskDetails | undefined;
  const comp2 = createAskComponent(multiQuestions, ansiTheme, defaultBindings, (res) => {
    outcome2 = res;
  });
  comp2.focused = true;
  comp2.handleInput(KEY.shiftTab); // Review tab while unanswered
  assert.match(plainText(comp2.render(80)), /Review answers[\s\S]*Runtime: \(unanswered\)/u);
  comp2.handleInput(KEY.enter); // Jumps to first unanswered question
  comp2.handleInput(KEY.down);
  comp2.handleInput(KEY.enter); // Selects "Node 26" -> advances to Q2
  comp2.handleInput(KEY.shiftTab);
  assert.match(plainText(comp2.render(80)), /> ✓ Node 26/u);
  comp2.handleInput(KEY.down);
  assert.match(plainText(comp2.render(80)), /\n +✓ Node 26\n +> Other…/u);
  comp2.handleInput(KEY.right);
  comp2.handleInput(KEY.shiftTab);
  comp2.handleInput(KEY.enter); // Confirms the saved choice, not the last cursor position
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
      { id: "runtime", header: "Runtime", question: "Target runtime?", selected: ["Node 26"] },
      {
        id: "scopes",
        header: "Scopes",
        question: "Select scopes:",
        selected: ["read", "admin"],
        customText: "audit:read",
      },
    ],
  });

  // 3. Single settlement across concurrent input and AbortSignal
  const controller = new AbortController();
  const outcomes: AskDetails[] = [];
  const comp3 = createAskComponent(
    singleQuestion,
    ansiTheme,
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
  let outcome: AskDetails | undefined;
  const comp = createAskComponent(questions, ansiTheme, customBindings, (res) => {
    outcome = res;
  });
  comp.focused = true;

  const checkWidths = () => {
    for (const width of [1, 5, 12, 20, 40, 80]) {
      for (const line of comp.render(width)) {
        assert.ok(visibleWidth(line.replaceAll(CURSOR_MARKER, "")) <= width, line);
      }
    }
  };
  checkWidths();
  assert.match(plainText(comp.render(80)), /> 方案一/u);
  assert.ok(plainText(comp.render(30)).includes("✓ Submit"));
  assert.match(
    plainText(comp.render(100)),
    /Tab\/Shift\+Tab\/← switch · k\/j move · right select · ctrl\+q cancel/u,
  );

  comp.handleInput("j");
  comp.handleInput("j");
  comp.handleInput(KEY.right); // Opens Other… editor
  assert.match(plainText(comp.render(100)), /ctrl\+s save · ctrl\+q back/u);
  for (const ch of "custom-中文e\u0301ab") comp.handleInput(ch);
  checkWidths();
  comp.handleInput(KEY.enter); // Remapped deleteCharBackward
  comp.handleInput("\u0013"); // ctrl+s saves custom answer -> advances to Q2
  comp.handleInput(KEY.shiftTab);
  assert.match(plainText(comp.render(80)), /> ✓ Other: custom-中文e\u0301a/u);
  checkWidths();
  comp.handleInput(KEY.right); // Reopens Other… with the saved text
  assert.ok(comp.render(80).join("\n").includes(CURSOR_MARKER));
  comp.handleInput("\u0013"); // Save without edits
  comp.handleInput("j");
  comp.handleInput(KEY.right); // Selects Y -> advances to Review
  checkWidths();
  comp.handleInput(KEY.right); // Submits on Review
  assert.deepEqual(
    outcome?.answers.map((a) => ({ selected: a.selected, custom: a.customText })),
    [
      { selected: [], custom: "custom-中文e\u0301a" },
      { selected: ["Y"], custom: undefined },
    ],
  );
  comp.dispose();

  const cancel = createAskComponent(questions, ansiTheme, customBindings, (res) => {
    outcome = res;
  });
  cancel.handleInput(KEY.right); // Answer Q1, then discard the batch from Q2
  cancel.handleInput("\u0011"); // ctrl+q
  assert.deepEqual(outcome, { cancelled: true, answers: [] });
  cancel.dispose();

  const disabledBindings = new KeybindingsManager(TUI_KEYBINDINGS, {
    "tui.select.confirm": [],
    "tui.select.cancel": [],
    "tui.input.submit": [],
  });
  setKeybindings(disabledBindings);
  const compDisabled = createAskComponent(
    questions.slice(0, 1),
    ansiTheme,
    disabledBindings,
    () => {},
  );
  const disabledHint = plainText(compDisabled.render(100));
  assert.match(disabledHint, /↑↓ move/u);
  assert.doesNotMatch(disabledHint, /select|cancel/u);
  compDisabled.dispose();
});

function assertSanitized(lines: readonly string[]) {
  const text = lines.join("");
  for (const sequence of ["\x1b[2J", "\x1b]52;", "\x00", "\x07", "graphics", CURSOR_MARKER]) {
    assert.ok(!text.includes(sequence));
  }
}

const auth = { id: "auth", header: "Auth", question: "Which flow?", selected: ["Device code"] };
const scopes = {
  id: "scopes",
  header: "Scopes",
  question: "Which scopes?",
  selected: ["read", "write"],
  customText: "admin",
};

test("ask keeps one row through partial calls, streaming, submission, cancellation and errors", (t) => {
  setKeybindings(
    new KeybindingsManager(
      { ...TUI_KEYBINDINGS, "app.tools.expand": { defaultKeys: "ctrl+o" } },
      { "app.tools.expand": "ctrl+g" },
    ),
  );
  t.after(() => setKeybindings(defaultBindings));
  const ui = createStubTui();
  t.after(() => ui.stop());

  for (const outputPad of [0, 1]) {
    const card = new ToolExecutionComponent(
      "ask",
      "render-fixture",
      {},
      { outputPad },
      askRenderer as ToolRenderers,
      ui,
      process.cwd(),
    );
    const render = (width: number, expanded = false) => {
      card.setExpanded(expanded);
      const [gap, ...lines] = card.render(width);
      assert.equal(gap, "");
      assertSanitized(lines);
      if (!expanded) return assertCompactRow(lines, width);
      assertCardLines(lines, width);
      return plainText(lines);
    };
    const pad = " ".repeat(outputPad);
    assert.equal(render(80), `${pad}• ask`);
    card.updateArgs({ questions: [{ header: "Auth" }] });
    assert.equal(render(80), `${pad}• ask Auth`);
    card.updateArgs({ questions: [auth] });
    card.setArgsComplete();
    card.markExecutionStarted();
    card.updateResult({ content: [], isError: false }, true);
    assert.equal(render(80), `${pad}… ask Which flow? · Waiting for answers`);
    card.updateResult(
      { content: [{ type: "text", text: "Awaiting reply" }], isError: false },
      true,
    );
    assert.equal(render(80), `${pad}… ask Which flow? · Awaiting reply`);
    card.updateResult({
      content: [],
      details: { cancelled: false, answers: [auth] },
      isError: false,
      durationMs: 1800,
    });
    assert.equal(render(80), `${pad}✓ ask Which flow? · Device code · 1.8s`);
    assert.match(
      render(80, true),
      /ctrl\+g to collapse\n\n *Auth — Which flow\?\n +→ Device code/u,
    );
    const wide = { ...auth, question: "中文?", selected: ["中文"] };
    card.updateArgs({ questions: [wide] });
    card.updateResult({
      content: [],
      details: { cancelled: false, answers: [wide] },
      isError: false,
    });
    for (const width of [1, 2, 3]) {
      const text = render(width, true);
      if (width >= 2) assert.match(text.replace(/\s/gu, ""), /中文\?.*→中文/u);
    }
    card.updateArgs({ questions: [auth, scopes] });
    card.updateResult({
      content: [],
      details: { cancelled: false, answers: [auth, scopes] },
      isError: false,
    });
    assert.equal(render(80), `${pad}✓ ask 2 questions  Auth · Scopes · 2 answered`);
    assert.match(
      render(100, true),
      /Auth — Which flow\?\n +→ Device code\n *Scopes — Which scopes\?\n +→ read, write, Other: admin/u,
    );
    card.updateResult({
      content: [],
      details: { cancelled: true, answers: [] },
      isError: false,
    });
    assert.equal(render(80), `${pad}- ask 2 questions  Auth · Scopes · cancelled`);
    assert.match(render(80, true), /cancelled[\s\S]*Which flow\?\n *Which scopes\?/u);

    card.updateResult({
      content: [{ type: "text", text: "Duplicate id\n\x1b[2J\x1b]52;c;YQ==\x07\x00Check auth" }],
      isError: true,
    });
    assert.match(render(100), /^ ?✗ ask 2 questions .* · Duplicate id · ctrl\+g to expand$/u);
    assert.match(render(30), /· Duplicate id/u);
    assert.match(render(100, true), /Duplicate id\n *Check auth/u);
    card.updateResult({
      content: [{ type: "text", text: "History without details" }],
      isError: false,
    });
    assert.match(render(100), /· History without details$/u);
    card.updateResult({ content: [], isError: false });
    assert.match(render(100), /· No answers$/u);
  }
});

test("long answers clip on resize and result-only rows, then expand in HTML paint order", () => {
  const controls = `\x1b[2J\x1b]52;c;YQ==\x07\x1b_Gf=100;graphics\x1b\\${CURSOR_MARKER}\x00\x07`;
  const custom = `${"中文e\u0301".repeat(30)} end`;
  const answer = {
    ...auth,
    header: `${controls}Auth`,
    question: `Choose\n${controls}a flow?`,
    selected: [],
    customText: controls + custom,
  };
  const args = { questions: [answer] };
  const result = { content: [], details: { cancelled: false, answers: [answer] } };
  const plain = {
    fg: (_token: string, text: string) => text,
    bold: (text: string) => text,
  } as Theme;
  for (const theme of [plain, ansiTheme]) {
    const ctx = {
      args,
      state: {},
      expanded: false,
      isPartial: false,
      isError: false,
      outputPad: 1,
      durationMs: undefined,
      toolCallId: "ask-fixture",
      cwd: process.cwd(),
      executionStarted: true,
      argsComplete: true,
      showImages: false,
      lastComponent: undefined,
      invalidate() {},
      keyText: () => "alt+z",
      keyHint: (_id: string, label: string) => `alt+z ${label}`,
    };
    const check = (lines: readonly string[], width: number) => {
      assertCardLines(lines, width);
      assertSanitized(lines);
      if (theme === plain) assert.ok(!lines.join("").includes(ESC));
    };
    const output = () => askRenderer.renderResult(result, ctx, theme, ctx);
    const orphan = output();
    const call = askRenderer.renderCall(args, theme, ctx);
    const merged = output();
    for (const width of [80, 1, 12, 32, 200, 80]) {
      const lines = [...call.render(width), ...merged.render(width)];
      check(lines, width);
      const row = assertCompactRow(lines, width);
      assert.doesNotMatch(row, /e…/u);
      if (width === 80) assert.match(row, /^ ✓ ask Choose ⏎ a flow\? · 中文.*…$/u);
      if (width === 200) assert.ok(row.endsWith(custom));
      assertCompactRow(orphan.render(width), width);
    }
    // HTML paints the call before the result and toggles only the result.
    assert.match(assertCompactRow(output().render(80), 80), /^ ✓ .*中文.*…$/u);
    const expanded = { ...ctx, expanded: true };
    const full = askRenderer.renderResult(result, expanded, theme, expanded);
    for (const width of [20, 80, 200]) {
      const lines = full.render(width);
      check(lines, width);
      const text = plainText(lines).replace(/\s+/gu, "");
      assert.ok(text.includes("askChooseaflow?"));
      assert.ok(text.includes(`Auth—Chooseaflow?→Other:${custom.replaceAll(" ", "")}`));
    }
  }
});
