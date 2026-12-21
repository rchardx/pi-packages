import assert from "node:assert/strict";
import { test } from "node:test";
import { ansiTheme, assertPanel } from "../../../scripts/card-assertions.ts";
import { panelItem, renderPanel } from "../src/panel.ts";

test("inspector rails align across blank, styled, clipped and double-width rows", () => {
  const theme = ansiTheme;
  for (const rows of [1, 2, 3, 6, 7, 24]) {
    for (let width = 1; width <= 120; width++) {
      const lines = renderPanel(theme, width, rows, (inner, height) => {
        assert.ok(inner >= 1 && height >= 1);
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
      if (rows === 24 && width === 26) assert.match(content, /escape close ─+$/u);
      if (rows === 24 && width >= 50) {
        assert.match(
          content,
          /^Background · bg_6a34d185 ─+ running · 1m26s ─\n› npm test +1m26s\n\n行+…\n/u,
        );
        assert.match(content, /文+… +2s\n/u);
      }
    }
  }
});
