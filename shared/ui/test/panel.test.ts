import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { KeybindingsManager, Text, type TUI, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { ansiTheme, assertPanel, cardKeybindings } from "../../../scripts/card-assertions.ts";
import {
  panelItem,
  panelList,
  panelNavigation,
  panelScroll,
  panelSelection,
  renderPanel,
} from "../panel.ts";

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
      hints: [],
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

test("panelSelection and panelScroll share remapped navigation, preserve resize anchors, and reuse children", () => {
  const keys = new KeybindingsManager(TUI_KEYBINDINGS, {
    "tui.select.up": "k",
    "tui.select.down": "j",
    "tui.select.pageUp": "u",
    "tui.select.pageDown": "d",
  });

  const nav = panelNavigation(keys);
  assert.deepEqual(nav.list(0, undefined, { tab: "Board" }), ["esc close", "tab Board"]);
  assert.deepEqual(nav.list(1), ["esc close", "enter view"]);
  assert.deepEqual(nav.list(1, undefined, { canView: false }), ["esc close"]);
  assert.deepEqual(nav.list(1, undefined, { hasSelection: false }), ["esc close", "k/j select"]);
  assert.deepEqual(nav.list(2, "2/2", { canView: false }), ["esc close", "k/j select", "2/2"]);
  assert.deepEqual(nav.scrollHints("1–3/8"), ["k/j scroll", "1–3/8"]);
  const stripped = panelNavigation(
    new KeybindingsManager(TUI_KEYBINDINGS, {
      "tui.input.tab": [],
      "tui.select.cancel": [],
      "tui.select.confirm": [],
      "tui.select.up": [],
      "tui.select.down": [],
    }),
  );
  assert.equal(stripped.isCancel("\u001b"), true);
  assert.deepEqual(stripped.list(3, "1/3", { tab: "Board" }), ["esc close", "1/3"]);
  assert.deepEqual(stripped.scrollHints("1–3/8"), ["1–3/8"]);

  // Empty lists never yield a selection; wrap and clamp only diverge at arrow boundaries.
  assert.equal(panelSelection(keys, "j", 0, 0, 2, "wrap"), undefined);
  assert.equal(panelSelection(keys, "\u001b[H", 0, 0, 2, "clamp"), undefined);
  assert.equal(panelSelection(keys, "k", 0, 4, 2, "wrap"), 3);
  assert.equal(panelSelection(keys, "k", 0, 4, 2, "clamp"), 0);
  assert.equal(panelSelection(keys, "j", 3, 4, 2, "wrap"), 0);
  assert.equal(panelSelection(keys, "j", 3, 4, 2, "clamp"), 3);
  assert.equal(panelSelection(keys, "k", -1, 4, 2, "wrap"), 3);
  assert.equal(panelSelection(keys, "j", -1, 4, 2, "wrap"), 0);
  assert.equal(panelSelection(keys, "d", 0, 5, 2, "clamp"), 2);
  assert.equal(panelSelection(keys, "u", 1, 5, 2, "clamp"), 0);
  assert.equal(panelSelection(keys, "\u001b[F", 0, 5, 2, "clamp"), 4);
  assert.equal(panelSelection(keys, "\u001b[H", 4, 5, 2, "clamp"), 0);
  assert.equal(panelSelection(keys, "x", 2, 5, 2, "clamp"), undefined);

  let renders = 0;
  const tui = { requestRender: () => void renders++ } as unknown as TUI;
  const scroll = panelScroll(tui, keys);

  // Fitting content omits the range hint; overflowing content tracks batched keys and resize anchors.
  const short = scroll.render(40, 4, "one\ntwo");
  assert.equal(short.position, undefined);
  assert.deepEqual(
    short.lines.map((line) => line.trimEnd()),
    ["one", "two"],
  );

  const long = Array.from({ length: 8 }, (_, i) => `Section ${i} ${"word ".repeat(6)}`).join("\n");
  const initial = scroll.render(60, 3, long);
  assert.equal(initial.position, "1–3/8");
  scroll.handleInput("\u001b[F");
  scroll.handleInput("k");
  const backedOff = scroll.render(60, 3, long);
  assert.equal(backedOff.position, "5–7/8");
  assert.match(backedOff.lines[0] ?? "", /^Section 4\b/u);

  // Narrowing and widening keep Section 4 anchored at the top through ScrollView's Container child.
  const narrowed = scroll.render(24, 3, long);
  assert.match(narrowed.lines[0] ?? "", /^Section 4\b/u);
  const restored = scroll.render(60, 3, long);
  assert.equal(restored.position, "5–7/8");
  assert.match(restored.lines[0] ?? "", /^Section 4\b/u);

  // Widening until content fits still records a resize anchor at row 0; reset() must drop it before the next detail.
  const wrapped = `First\n${"word ".repeat(30)}Tail`;
  scroll.reset();
  assert.match(scroll.render(24, 3, wrapped).lines[0] ?? "", /^First\b/u);
  scroll.handleInput("\u001b[F");
  assert.doesNotMatch(scroll.render(24, 3, wrapped).lines[0] ?? "", /^First\b/u);
  const fitted = scroll.render(80, 3, wrapped);
  assert.equal(fitted.position, undefined);
  assert.match(fitted.lines.join("\n"), /^First[\s\S]*Tail\b/u);
  scroll.reset();
  const reopened = scroll.render(24, 3, `Second\n${"word ".repeat(30)}Tail`);
  assert.match(reopened.lines[0] ?? "", /^Second\b/u);
  assert.match(reopened.position ?? "", /^1–3\//u);

  // Component arrays keep the same mounted children across scroll and resize, and forward invalidation.
  let invalidations = 0;
  const heading = new Text("Heading", 0, 0);
  const body = new Text(long, 0, 0);
  const tracked = {
    invalidate() {
      invalidations++;
      body.invalidate();
    },
    render: (width: number) => body.render(width),
  };
  scroll.reset();
  assert.equal(scroll.render(60, 3, [heading, tracked]).position, "1–3/9");
  scroll.handleInput("\u001b[F");
  scroll.handleInput("k");
  assert.match(scroll.render(60, 3, [heading, tracked]).lines[0] ?? "", /^Section 4\b/u);
  assert.match(scroll.render(24, 3, [heading, tracked]).lines[0] ?? "", /^Section 4\b/u);
  assert.equal(invalidations, 0);
  scroll.invalidate();
  assert.equal(invalidations, 1);
  assert.ok(renders > 0);
});

test("inline panels use full width and bound their height across blank, styled and wide rows", () => {
  const theme = ansiTheme;
  const nav = panelNavigation(cardKeybindings());
  for (const rows of [1, 2, 3, 6, 7, 24]) {
    for (let width = 1; width <= 120; width++) {
      const lines = renderPanel(theme, width, rows, (inner, height) => {
        assert.equal(inner, width);
        assert.ok(height >= 1);
        return {
          title: "Background · bg_6a34d185",
          shortTitle: "bg_6a34d185",
          status: "running",
          elapsed: "1m26s",
          lines: [
            panelItem(theme, inner, true, "npm test", "1m26s"),
            "",
            theme.fg("muted", "行".repeat(80)),
            "é".repeat(inner),
            panelItem(theme, inner, false, "文".repeat(70), "2s"),
          ],
          hints: nav.list(2),
        };
      });
      const content = assertPanel(lines, width, rows);
      if (rows !== 24) continue;
      const header = stripVTControlCharacters(lines[0] ?? "");
      const footer = stripVTControlCharacters(lines.at(-1) ?? "");
      if (width >= 11) assert.ok(header.includes("bg_6a34d185"));
      if (width >= 20) assert.ok(header.includes("running"));
      if (width >= 28) assert.ok(header.includes("running · 1m26s"));
      if (width >= 22) assert.ok(footer.includes("esc close · enter view"));
      if (width >= 34) assert.ok(footer.includes("↑↓ select"));
      if (width >= 50) {
        assert.match(
          content,
          /^Background · bg_6a34d185 ─+ running · 1m26s ──\n› npm test +1m26s\n\n行+…\n/u,
        );
        assert.match(content, /文+… +2s\n/u);
      }
    }
  }
});
