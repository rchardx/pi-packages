import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { ansiTheme, assertPanel, cardKeybindings } from "../../../scripts/card-assertions.ts";
import { panelItem, panelList, renderPanel } from "../panel.ts";

test("multiline lists scroll at the edges and leave exactly one gap between whole items", () => {
  const picker = panelList(cardKeybindings(), 3, "wrap");
  function body(index: number, rows = 33) {
    const lines = renderPanel(ansiTheme, 40, rows, (width, height) => ({
      title: "Jobs",
      lines: picker.render(["A", "B", "C", "D", "E"], index, height, (name, selected) => [
        panelItem(ansiTheme, width, selected, name, ""),
        "Task",
        "Running",
      ]).lines,
      hints: ["escape close"],
    }));
    const text = assertPanel(lines, 40, rows).split("\n");
    if (rows === 1) return text;
    if (index === 0) {
      assert.ok(lines[1]?.includes(ansiTheme.bold("A")));
      assert.ok(lines[5]?.includes(ansiTheme.bold("B")));
    }
    return text.slice(1, -1);
  }
  const item = (title: string) => [title, "    Task", "    Running"];
  assert.deepEqual(body(0), [...item("› A"), "", ...item("  B"), "", ...item("  C")]);
  assert.deepEqual(body(2), [...item("  A"), "", ...item("  B"), "", ...item("› C")]);
  assert.deepEqual(body(3), [...item("  B"), "", ...item("  C"), "", ...item("› D")]);
  assert.deepEqual(body(1), [...item("› B"), "", ...item("  C"), "", ...item("  D")]);
  assert.deepEqual(body(0), [...item("› A"), "", ...item("  B"), "", ...item("  C")]);
  assert.deepEqual(body(2, 30), [...item("  B"), "", ...item("› C")]);
  assert.deepEqual(body(2, 20), item("› C"));
  assert.deepEqual(body(3, 10), ["› D", "    Task"]);
  assert.deepEqual(body(4, 1), ["› E"]);
});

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
