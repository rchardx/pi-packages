import type { ExtensionToolContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type Focusable,
  Input,
  Key,
  type KeybindingsManager,
  matchesKey,
  type TUI,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
  type AskDetails,
  type AskQuestion,
  formatAnswerChoice,
  OTHER_OPTION_LABEL,
  type QuestionAnswer,
  singleLine,
} from "./schema.ts";

interface QuestionState {
  question: AskQuestion;
  selectedIndices: Set<number>;
  customText: string;
  useCustom: boolean;
}

export type AskComponent = Component &
  Focusable & {
    handleInput(data: string): void;
    invalidate(): void;
    dispose(): void;
  };

function isAnswered(entry: QuestionState): boolean {
  return entry.selectedIndices.size > 0 || (entry.useCustom && entry.customText.length > 0);
}

function materializeAnswer(entry: QuestionState): QuestionAnswer {
  const { question, selectedIndices } = entry;
  const selected = question.options
    .filter((_, index) => selectedIndices.has(index))
    .map((option) => option.label);
  const customText = entry.useCustom && entry.customText ? entry.customText : undefined;
  return {
    id: question.id,
    header: question.header,
    question: question.question,
    selected,
    ...(customText ? { customText } : {}),
  };
}

const SELECT_ACTIONS = [
  "tui.select.cancel",
  "tui.select.up",
  "tui.select.down",
  "tui.select.confirm",
] as const;

function isClaimedBySelect(keybindings: KeybindingsManager, data: string): boolean {
  return SELECT_ACTIONS.some((action) => keybindings.matches(data, action));
}

function formatKeyPart(part: string): string {
  return process.platform === "darwin" && part.toLowerCase() === "alt" ? "option" : part;
}

function bindingLabel(
  keybindings: KeybindingsManager,
  action:
    | "tui.input.submit"
    | "tui.select.confirm"
    | "tui.select.cancel"
    | "tui.select.up"
    | "tui.select.down",
): string | undefined {
  const keys = keybindings.getKeys(action);
  if (keys.length === 0) return undefined;
  return keys.map((key) => key.split("+").map(formatKeyPart).join("+")).join("/");
}

function moveKeysLabel(keybindings: KeybindingsManager): string | undefined {
  const up = keybindings.getKeys("tui.select.up");
  const down = keybindings.getKeys("tui.select.down");
  if (up.length === 1 && up[0] === "up" && down.length === 1 && down[0] === "down") {
    return "↑↓ move";
  }
  const upLabel = bindingLabel(keybindings, "tui.select.up");
  const downLabel = bindingLabel(keybindings, "tui.select.down");
  if (upLabel && downLabel) return `${upLabel}/${downLabel} move`;
  if (upLabel) return `${upLabel} up`;
  if (downLabel) return `${downLabel} down`;
  return undefined;
}

function tabSwitchLabel(keybindings: KeybindingsManager): string | undefined {
  const tab = !isClaimedBySelect(keybindings, "\t");
  const shiftTab = !isClaimedBySelect(keybindings, "\u001b[Z");
  const left = !isClaimedBySelect(keybindings, "\u001b[D");
  const right = !isClaimedBySelect(keybindings, "\u001b[C");
  if (tab && shiftTab && left && right) return "Tab/←→";
  const parts: string[] = [];
  if (tab) parts.push("Tab");
  if (shiftTab) parts.push("Shift+Tab");
  if (left && right) parts.push("←→");
  else if (left) parts.push("←");
  else if (right) parts.push("→");
  return parts.length > 0 ? parts.join("/") : undefined;
}

function pushPrefixedWrapped(
  lines: string[],
  prefix: string,
  content: string,
  width: number,
): void {
  const safeWidth = Math.max(1, width);
  const prefixWidth = visibleWidth(prefix);
  if (prefixWidth >= safeWidth) {
    lines.push(truncateToWidth(`${prefix}${content}`, safeWidth));
    return;
  }
  const available = safeWidth - prefixWidth;
  const wrapped = wrapTextWithAnsi(content, available);
  const indent = " ".repeat(prefixWidth);
  for (const [index, part] of wrapped.entries()) {
    lines.push(truncateToWidth(`${index === 0 ? prefix : indent}${part}`, safeWidth));
  }
}

function pushChipRows(
  lines: string[],
  prefix: string,
  chips: readonly string[],
  width: number,
): void {
  const safeWidth = Math.max(1, width);
  const prefixWidth = visibleWidth(prefix);
  if (prefixWidth >= safeWidth) {
    lines.push(truncateToWidth(`${prefix}${chips.join(" ")}`, safeWidth));
    return;
  }
  const available = safeWidth - prefixWidth;
  const indent = " ".repeat(prefixWidth);
  let row = "";
  let rowWidth = 0;
  let rowIndex = 0;
  for (const chip of chips) {
    const chipWidth = visibleWidth(chip);
    if (rowWidth > 0 && rowWidth + 1 + chipWidth > available) {
      lines.push(`${rowIndex === 0 ? prefix : indent}${row}`);
      rowIndex++;
      row = "";
      rowWidth = 0;
    }
    if (rowWidth === 0 && chipWidth > available) {
      lines.push(truncateToWidth(`${rowIndex === 0 ? prefix : indent}${chip}`, safeWidth));
      rowIndex++;
      continue;
    }
    row = rowWidth === 0 ? chip : `${row} ${chip}`;
    rowWidth = rowWidth === 0 ? chipWidth : rowWidth + 1 + chipWidth;
  }
  if (rowWidth > 0) {
    lines.push(`${rowIndex === 0 ? prefix : indent}${row}`);
  }
}

export function createAskComponent(
  questions: readonly AskQuestion[],
  tui: TUI,
  theme: Theme,
  keybindings: KeybindingsManager,
  done: (result: AskDetails) => void,
  signal?: AbortSignal,
): AskComponent {
  const isMultiQuestion = questions.length > 1;
  const totalTabs = isMultiQuestion ? questions.length + 1 : 1;
  const states: QuestionState[] = questions.map((question) => ({
    question,
    selectedIndices: new Set<number>(),
    customText: "",
    useCustom: false,
  }));

  let currentTab = 0;
  let cursorIndex = 0;
  let editingCustom = false;
  let componentFocused = false;
  let finished = false;

  const input = new Input({
    prompt: "> ",
    placeholder: "Type your answer…",
    placeholderStyle: (text) => theme.fg("dim", text),
  });

  function syncInputFocus(): void {
    input.focused = componentFocused && editingCustom;
  }

  function invalidate(): void {
    input.invalidate();
  }

  function refresh(): void {
    invalidate();
    tui.requestRender();
  }

  function onSignalAbort(): void {
    finish(true);
  }

  function finish(cancelled: boolean): void {
    if (finished) return;
    finished = true;
    signal?.removeEventListener("abort", onSignalAbort);
    if (cancelled) {
      done({ cancelled: true, answers: [] });
      return;
    }
    done({ cancelled: false, answers: states.map(materializeAnswer) });
  }

  signal?.addEventListener("abort", onSignalAbort, { once: true });

  function allQuestionsAnswered(): boolean {
    return states.every(isAnswered);
  }

  function firstUnansweredIndex(startAfter = -1): number | undefined {
    for (let offset = 1; offset <= states.length; offset++) {
      const index = (startAfter + offset + states.length) % states.length;
      const entry = states[index];
      if (entry && !isAnswered(entry)) return index;
    }
    return undefined;
  }

  function advanceAfterAnswer(): void {
    if (!isMultiQuestion) {
      finish(false);
      return;
    }
    const nextUnanswered = firstUnansweredIndex(currentTab);
    currentTab = nextUnanswered ?? states.length;
    cursorIndex = 0;
    refresh();
  }

  function rowCountForQuestion(question: AskQuestion): number {
    return question.options.length + (question.multiSelect ? 2 : 1);
  }

  function togglePresetOption(state: QuestionState, index: number): void {
    if (state.selectedIndices.has(index)) {
      state.selectedIndices.delete(index);
    } else {
      state.selectedIndices.add(index);
    }
    refresh();
  }

  input.onSubmit = (rawValue) => {
    const state = states[currentTab];
    if (!state) return;
    const { question } = state;
    const trimmed = singleLine(rawValue);
    editingCustom = false;
    syncInputFocus();
    if (!question.multiSelect) {
      if (!trimmed) {
        refresh();
        return;
      }
      state.selectedIndices.clear();
      state.customText = trimmed;
      state.useCustom = true;
      advanceAfterAnswer();
      return;
    }
    if (trimmed) {
      state.customText = trimmed;
      state.useCustom = true;
      cursorIndex = question.options.length + 1;
    } else {
      state.customText = "";
      state.useCustom = false;
    }
    refresh();
  };

  input.onEscape = () => {
    editingCustom = false;
    syncInputFocus();
    refresh();
  };

  function enterCustomEditor(state: QuestionState): void {
    editingCustom = true;
    input.setValue(state.customText);
    syncInputFocus();
    refresh();
  }

  function switchTabByInput(data: string): boolean {
    if (!isMultiQuestion || isClaimedBySelect(keybindings, data)) return false;
    if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
      currentTab = (currentTab + 1) % totalTabs;
      cursorIndex = 0;
      refresh();
      return true;
    }
    if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left)) {
      currentTab = (currentTab - 1 + totalTabs) % totalTabs;
      cursorIndex = 0;
      refresh();
      return true;
    }
    return false;
  }

  function handleInput(data: string): void {
    if (finished) return;
    if (editingCustom) {
      input.handleInput(data);
      if (!finished) refresh();
      return;
    }

    if (keybindings.matches(data, "tui.select.cancel")) {
      finish(true);
      return;
    }

    if (isMultiQuestion && currentTab === states.length) {
      if (keybindings.matches(data, "tui.select.confirm")) {
        if (allQuestionsAnswered()) {
          finish(false);
        } else {
          const missingIndex = firstUnansweredIndex(-1);
          if (missingIndex !== undefined) {
            currentTab = missingIndex;
            cursorIndex = 0;
            refresh();
          }
        }
        return;
      }
      switchTabByInput(data);
      return;
    }

    const state = states[currentTab];
    if (!state) return;
    const { question } = state;
    const itemCount = rowCountForQuestion(question);
    const otherIndex = question.options.length;
    const confirmIndex = question.options.length + 1;

    if (keybindings.matches(data, "tui.select.up")) {
      cursorIndex = (cursorIndex - 1 + itemCount) % itemCount;
      refresh();
      return;
    }
    if (keybindings.matches(data, "tui.select.down")) {
      cursorIndex = (cursorIndex + 1) % itemCount;
      refresh();
      return;
    }

    if (keybindings.matches(data, "tui.select.confirm")) {
      if (!question.multiSelect) {
        if (cursorIndex === otherIndex) {
          enterCustomEditor(state);
          return;
        }
        state.selectedIndices.clear();
        state.selectedIndices.add(cursorIndex);
        state.useCustom = false;
        advanceAfterAnswer();
        return;
      }

      if (cursorIndex < otherIndex) {
        togglePresetOption(state, cursorIndex);
        return;
      }
      if (cursorIndex === otherIndex) {
        enterCustomEditor(state);
        return;
      }
      if (cursorIndex === confirmIndex && isAnswered(state)) {
        advanceAfterAnswer();
      }
      return;
    }

    if (question.multiSelect && matchesKey(data, Key.space)) {
      if (cursorIndex < otherIndex) {
        togglePresetOption(state, cursorIndex);
      } else if (cursorIndex === otherIndex) {
        if (state.customText) {
          state.useCustom = !state.useCustom;
          refresh();
        } else {
          enterCustomEditor(state);
        }
      } else if (cursorIndex === confirmIndex && isAnswered(state)) {
        advanceAfterAnswer();
      }
      return;
    }

    switchTabByInput(data);
  }

  function render(width: number): string[] {
    const safeWidth = Math.max(1, width);

    const confirmKey = bindingLabel(keybindings, "tui.select.confirm");
    const cancelKey = bindingLabel(keybindings, "tui.select.cancel");
    const tabKey = isMultiQuestion ? tabSwitchLabel(keybindings) : undefined;
    const lines: string[] = [];
    lines.push(theme.fg("border", "─".repeat(safeWidth)));

    if (isMultiQuestion) {
      const chips: string[] = [];
      for (const [index, entry] of states.entries()) {
        const active = index === currentTab;
        const answered = isAnswered(entry);
        const marker = answered ? "■" : "□";
        const label = ` ${marker} ${entry.question.header} `;
        chips.push(
          active
            ? theme.bg("selectedBg", theme.fg("text", label))
            : theme.fg(answered ? "success" : "muted", label),
        );
      }
      const ready = allQuestionsAnswered();
      const submitLabel = " ✓ Submit ";
      chips.push(
        currentTab === states.length
          ? theme.bg("selectedBg", theme.fg("text", submitLabel))
          : theme.fg(ready ? "success" : "dim", submitLabel),
      );
      pushChipRows(lines, " ", chips, safeWidth);
      lines.push("");
    }

    const activeState = states[currentTab];
    if (!activeState) {
      pushPrefixedWrapped(lines, " ", theme.fg("accent", theme.bold("Review answers")), safeWidth);
      lines.push("");
      for (const entry of states) {
        const value = isAnswered(entry)
          ? theme.fg("text", formatAnswerChoice(materializeAnswer(entry)))
          : theme.fg("warning", "(unanswered)");
        pushPrefixedWrapped(
          lines,
          " ",
          `${theme.fg("muted", `${entry.question.header}:`)} ${value}`,
          safeWidth,
        );
      }
      const reviewPrimary = confirmKey
        ? allQuestionsAnswered()
          ? theme.fg("success", `${confirmKey} submit`)
          : theme.fg("warning", `${confirmKey} jump to unanswered`)
        : undefined;
      const reviewTail = [
        ...(tabKey ? [`${tabKey} ${allQuestionsAnswered() ? "review" : "navigate"}`] : []),
        ...(cancelKey ? [`${cancelKey} cancel`] : []),
      ];
      if (reviewPrimary || reviewTail.length > 0) {
        lines.push("");
        const tailText = reviewTail.join(" · ");
        const hint =
          reviewPrimary && tailText
            ? `${reviewPrimary}${theme.fg("dim", ` · ${tailText}`)}`
            : (reviewPrimary ?? theme.fg("dim", tailText));
        pushPrefixedWrapped(lines, " ", hint, safeWidth);
      }
      lines.push(theme.fg("border", "─".repeat(safeWidth)));
      return lines;
    }

    const { question } = activeState;
    const otherIndex = question.options.length;
    const confirmIndex = question.options.length + 1;

    pushPrefixedWrapped(lines, " ", theme.fg("text", theme.bold(question.question)), safeWidth);
    lines.push("");

    for (const [index, option] of question.options.entries()) {
      const focusedRow = index === cursorIndex;
      const pointer = focusedRow ? ` ${theme.fg("accent", "❯")} ` : "   ";
      const checked = activeState.selectedIndices.has(index);
      const marker = question.multiSelect ? (checked ? "[✓] " : "[ ] ") : "";
      const rowColor = focusedRow ? "accent" : checked ? "success" : "text";
      pushPrefixedWrapped(
        lines,
        pointer,
        theme.fg(rowColor, `${marker}${option.label}`),
        safeWidth,
      );
      if (option.description) {
        const descIndent = question.multiSelect ? "       " : "     ";
        pushPrefixedWrapped(lines, descIndent, theme.fg("muted", option.description), safeWidth);
      }
    }

    const otherFocused = cursorIndex === otherIndex;
    const otherPointer = otherFocused ? ` ${theme.fg("accent", "❯")} ` : "   ";
    const otherChecked = activeState.useCustom && activeState.customText.length > 0;
    const otherMarker = question.multiSelect ? (otherChecked ? "[✓] " : "[ ] ") : "";
    const otherDisplay = activeState.customText
      ? `Other: ${activeState.customText}`
      : OTHER_OPTION_LABEL;
    const otherColor = otherFocused || editingCustom ? "accent" : otherChecked ? "success" : "text";
    pushPrefixedWrapped(
      lines,
      otherPointer,
      theme.fg(otherColor, `${otherMarker}${otherDisplay}`),
      safeWidth,
    );

    if (question.multiSelect) {
      const confirmFocused = cursorIndex === confirmIndex;
      const confirmPointer = confirmFocused ? ` ${theme.fg("accent", "❯")} ` : "   ";
      const ready = isAnswered(activeState);
      const confirmLabel = ready
        ? "✓ Confirm selection"
        : "Confirm selection (choose at least one)";
      const confirmColor = !ready ? "dim" : confirmFocused ? "accent" : "success";
      pushPrefixedWrapped(lines, confirmPointer, theme.fg(confirmColor, confirmLabel), safeWidth);
    }

    if (editingCustom) {
      const submitKey = bindingLabel(keybindings, "tui.input.submit");
      const editParts = [
        ...(submitKey ? [`${submitKey} save`] : []),
        ...(cancelKey ? [`${cancelKey} back`] : []),
      ];
      lines.push("");
      if (safeWidth > 1) {
        for (const inputLine of input.render(safeWidth - 1)) {
          lines.push(` ${inputLine}`);
        }
      } else {
        lines.push(...input.render(safeWidth));
      }
      if (editParts.length > 0) {
        lines.push("");
        pushPrefixedWrapped(lines, " ", theme.fg("dim", editParts.join(" · ")), safeWidth);
      }
    } else {
      const moveLabel = moveKeysLabel(keybindings);
      const spaceFree = !isClaimedBySelect(keybindings, " ");
      const selectLabel = question.multiSelect
        ? spaceFree && confirmKey
          ? `Space/${confirmKey} toggle`
          : spaceFree
            ? "Space toggle"
            : confirmKey
              ? `${confirmKey} toggle`
              : undefined
        : confirmKey
          ? `${confirmKey} select`
          : undefined;
      const navParts = [
        ...(tabKey ? [`${tabKey} switch`] : []),
        ...(moveLabel ? [moveLabel] : []),
        ...(selectLabel ? [selectLabel] : []),
        ...(cancelKey ? [`${cancelKey} cancel`] : []),
      ];
      if (navParts.length > 0) {
        lines.push("");
        pushPrefixedWrapped(lines, " ", theme.fg("dim", navParts.join(" · ")), safeWidth);
      }
    }

    lines.push(theme.fg("border", "─".repeat(safeWidth)));
    return lines;
  }

  return {
    get focused() {
      return componentFocused;
    },
    set focused(value: boolean) {
      componentFocused = value;
      syncInputFocus();
    },
    render,
    handleInput,
    invalidate,
    dispose: () => {
      signal?.removeEventListener("abort", onSignalAbort);
    },
  };
}

export async function runTuiAsk(
  questions: readonly AskQuestion[],
  ctx: ExtensionToolContext,
  signal?: AbortSignal,
): Promise<AskDetails> {
  const [onlyQuestion] = questions;
  const blockedMessage =
    questions.length === 1 && onlyQuestion
      ? singleLine(onlyQuestion.question.split("\n", 1)[0] ?? "")
      : `${questions.length} clarification questions`;
  const details = await ctx.ui.custom<AskDetails>(
    (tui, theme, keybindings, done) =>
      createAskComponent(questions, tui, theme, keybindings, done, signal),
    {
      blocked: {
        kind: "question",
        message: blockedMessage,
      },
    },
  );
  signal?.throwIfAborted();
  return details;
}
