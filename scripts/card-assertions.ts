import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  CURSOR_MARKER,
  getKeybindings,
  isFocusable,
  type KeyId,
  KeybindingsManager,
  setKeybindings,
  type TUI,
  TUI_KEYBINDINGS,
  visibleWidth,
} from "@earendil-works/pi-tui";

export function cardKeybindings(expand?: KeyId) {
  return new KeybindingsManager(
    { ...TUI_KEYBINDINGS, "app.tools.expand": { defaultKeys: "ctrl+o" } },
    expand ? { "app.tools.expand": expand } : undefined,
  );
}

const ESC = "\u001b";
export const controlSample = `${ESC}[1A${ESC}[2J${ESC}]52;c;YQ==\u0007${CURSOR_MARKER}\u0000\u0007`;

export function assertNoInjectedControls(lines: readonly string[]) {
  const raw = lines.join("");
  for (const control of [
    `${ESC}[1A`,
    `${ESC}[2J`,
    `${ESC}]52;`,
    CURSOR_MARKER,
    "\u0000",
    "\u0007",
  ]) {
    assert.ok(!raw.includes(control), JSON.stringify(control));
  }
}

export const ansiTheme = {
  bg: (_token: string, text: string) => `\u001b[48;5;236m${text}\u001b[49m`,
  fg: (token: string, text: string) =>
    `\u001b[38;5;${token === "dim" ? 244 : 250}m${text}\u001b[39m`,
  bold: (text: string) => `\u001b[1m${text}\u001b[22m`,
} as unknown as Theme;

export function ansiKeyHint(_action: string, label: string): string {
  return ansiTheme.fg("dim", "ctrl+o") + ansiTheme.fg("muted", ` ${label}`);
}

/** Inspect actual above-editor components without stealing the separate job notification slot. */
export function mockInspector(bindings: KeybindingsManager = getKeybindings(), rows = 30) {
  const terminal = { rows };
  const editor: Component = { render: () => [], invalidate() {} };
  let focus: Component | null = editor;
  let widget: (Component & { dispose?(): void }) | undefined;
  let renders = 0;
  let closed = 0;
  const tui = {
    terminal,
    requestRender: () => renders++,
    addInputListener: () => () => {},
    getFocusedComponent: () => focus,
    setFocus: (target: Component | null) => {
      if (isFocusable(focus)) focus.focused = false;
      focus = target;
      if (isFocusable(target)) target.focused = true;
    },
  } as unknown as TUI;
  // Pi's Input reads the current keybindings on every keystroke.
  function withBindings<T>(action: () => T): T {
    const original = getKeybindings();
    setKeybindings(bindings);
    try {
      return action();
    } finally {
      setKeybindings(original);
    }
  }
  const setWidget: ExtensionUIContext["setWidget"] = (key, content, options) => {
    assert.equal(key, "pi-ui:inspector");
    assert.equal(options?.placement ?? "aboveEditor", "aboveEditor");
    if (widget) {
      widget.dispose?.();
      widget = undefined;
      closed++;
      assert.equal(focus, editor);
    }
    if (!content) return;
    assert.ok(!Array.isArray(content));
    widget = withBindings(() => content(tui, ansiTheme));
    assert.equal(focus, widget);
    assert.equal(widget.capturesViewportInput, true);
  };
  return {
    setWidget,
    terminal,
    panel: () => widget,
    counts: () => ({ renders, closed }),
    renders: () => renders,
    key: (data: string) => withBindings(() => focus?.handleInput?.(data)),
    render(width = 80) {
      assert.ok(widget);
      return assertPanel(widget.render(width), width, terminal.rows);
    },
  };
}

export function assertPanel(lines: readonly string[], width: number, rows: number) {
  assert.ok(lines.length > 0 && lines.length <= Math.max(1, Math.floor(rows * 0.4)));
  for (const line of lines) {
    assert.ok(visibleWidth(line) <= width, JSON.stringify(line));
    for (const seq of ["\u001b]", "\u001b[48;", "\u001b[31m"]) assert.ok(!line.includes(seq));
  }
  return lines
    .map((line, index) => {
      const text = stripVTControlCharacters(line).trimEnd();
      return index === 0 || index === lines.length - 1 ? text.replace(/^── /u, "") : text;
    })
    .join("\n");
}

/** Check the whole composed content, excluding Pi's leading spacer. */
export function assertCompactRow(lines: readonly string[], width: number): string {
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assertCardLines(lines, width);
  const row = lines.join("");
  assert.doesNotMatch(row, /[\r\n\t]/u);
  for (const sequence of row.split("\u001b[").slice(1)) {
    assert.doesNotMatch(sequence, /^(?:4[0-9]|10[0-7])(?:;|m)/u, "No background");
  }
  return stripVTControlCharacters(row).trimEnd();
}

export function assertCardLines(lines: readonly string[], width: number): void {
  assert.ok(lines.length > 0);
  for (const line of lines) {
    assert.ok(visibleWidth(line) <= width, JSON.stringify(line));
    // Only the enclosing Box may close its background, after the right padding.
    const bgReset = "\u001b[49m";
    const content = line.endsWith(bgReset) ? line.slice(0, -bgReset.length) : line;
    for (const reset of ["\u001b[m", "\u001b[0m", bgReset]) {
      assert.ok(!content.includes(reset), JSON.stringify(line));
    }
  }
}
