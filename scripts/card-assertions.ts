import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";

export const ansiTheme = {
  bg: (_token: string, text: string) => `\u001b[48;5;236m${text}\u001b[49m`,
  fg: (token: string, text: string) =>
    `\u001b[38;5;${token === "dim" ? 244 : 250}m${text}\u001b[39m`,
  bold: (text: string) => `\u001b[1m${text}\u001b[22m`,
} as unknown as Theme;

export function ansiKeyHint(_action: string, label: string): string {
  return ansiTheme.fg("dim", "ctrl+o") + ansiTheme.fg("muted", ` ${label}`);
}

/** Verify the painted rectangle before extracting content for inspector assertions. */
export function assertPanel(lines: readonly string[], width: number, rows: number) {
  assert.ok(lines.length > 0 && lines.length <= rows);
  const text = lines.map((line) => {
    assert.equal(visibleWidth(line), width, JSON.stringify(line));
    assert.ok(!line.includes("\u001b]") && !line.includes("\u001b[48;"));
    return stripVTControlCharacters(line);
  });
  if (width < 26 || rows < 3) return text.map((line) => line.trimEnd()).join("\n");
  assert.match(text[0] ?? "", /^╭─ .*─╮$/u);
  assert.match(text.at(-1) ?? "", /^╰─ .*─╯$/u);
  return text
    .map((line, index) => {
      if (index === 0 || index === text.length - 1) return line.slice(3, -1).trimEnd();
      assert.match(line, /^│ .* │$/u);
      return line.slice(2, -2).trimEnd();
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
