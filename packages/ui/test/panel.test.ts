import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { ansiTheme, assertPanel } from "../../../scripts/card-assertions.ts";
import { panelItem, renderPanel } from "../src/panel.ts";

test("inline panels use full width and bound their height across blank, styled and wide rows", () => {
  const theme = ansiTheme;
  for (const rows of [1, 2, 3, 6, 7, 24]) {
    for (let width = 1; width <= 120; width++) {
      const lines = renderPanel(theme, width, rows, (inner, height) => {
        assert.equal(inner, width);
        assert.ok(height >= 1);
        return {
          title: "Background · bg_6a34d185",
          status: "running · 1m26s",
          lines: [
            panelItem(theme, inner, true, "npm test", "1m26s"),
            "",
            theme.fg("muted", "行".repeat(80)),
            "é".repeat(inner),
            panelItem(theme, inner, false, "文".repeat(70), "2s"),
          ],
          hints: ["escape close", "enter view", "up/down select"],
        };
      });
      const content = assertPanel(lines, width, rows);
      if (rows === 24 && width >= 26) {
        assert.match(stripVTControlCharacters(lines[0] ?? ""), /^── .*──$/u);
        assert.match(stripVTControlCharacters(lines.at(-1) ?? ""), /^── .*──$/u);
        assert.ok(content.includes("escape close"));
      }
      if (rows === 24 && width >= 50) {
        assert.match(
          content,
          /^Background · bg_6a34d185 ─+ running · 1m26s ──\n› npm test +1m26s\n\n行+…\n/u,
        );
        assert.match(content, /文+… +2s\n/u);
      }
    }
  }
});
