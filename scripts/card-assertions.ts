import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, visibleWidth } from "@earendil-works/pi-tui";

export const ansiTheme = {
  bg: (_token: string, text: string) => `\u001b[48;5;236m${text}\u001b[49m`,
  fg: (token: string, text: string) =>
    `\u001b[38;5;${token === "dim" ? 244 : 250}m${text}\u001b[39m`,
  bold: (text: string) => `\u001b[1m${text}\u001b[22m`,
} as unknown as Theme;

export function ansiKeyHint(_action: string, label: string): string {
  return ansiTheme.fg("dim", "ctrl+o") + ansiTheme.fg("muted", ` ${label}`);
}

/** All tool names start with a bold ASCII character. Clip inside that span. */
export function assertClippedTitle(call: Component): void {
  const ellipsis = ansiTheme.fg("dim", "…");
  assert.deepEqual(call.render(1), [ellipsis]);
  const lines = call.render(2);
  assertCardLines(lines, 2);
  assert.equal(lines.length, 1);
  const line = lines.join("");
  assert.ok(line.endsWith(ellipsis));
  const prefix = line.slice(0, -ellipsis.length);
  const bold = prefix.lastIndexOf("\u001b[1m");
  assert.notEqual(bold, -1);
  const codes = [...prefix.slice(bold).matchAll(/\[([\d;]+)m/gu)].flatMap((m) => m[1]?.split(";"));
  assert.ok(codes.includes("22"), "The ellipsis must not inherit bold");
  assert.ok(codes.includes("39"), "The clipped title must close its foreground");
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
