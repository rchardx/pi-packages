import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { CustomMessageComponent, initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, getKeybindings, setKeybindings, Text } from "@earendil-works/pi-tui";
import {
  ansiTheme,
  assertCardLines,
  assertCompactRow,
  assertNoInjectedControls,
  cardKeybindings,
  controlSample as controls,
} from "../../../scripts/card-assertions.ts";
import { compactMessage, compactTool } from "../compact.ts";
import { sanitizeToolText } from "../inline.ts";

const ESC = "\u001b";

test("sanitizeToolText strips terminal controls and preserves normalized line breaks", () => {
  assert.equal(
    sanitizeToolText(
      `a${ESC}[1Aerror: missing\r\n${ESC}_Gf=100;graphics${ESC}\\visible${CURSOR_MARKER}`,
    ),
    "aerror: missing\nvisible",
  );
});

test("standalone notifications share tool layout and expand without a second call", (ctx) => {
  initTheme("dark");
  const original = getKeybindings();
  ctx.after(() => setKeybindings(original));
  setKeybindings(cardKeybindings("ctrl+g"));

  const message = new CustomMessageComponent(
    {
      role: "custom",
      customType: "notice",
      display: true,
      timestamp: 1,
      content: `first${controls}\nsecond`,
    },
    ({ content }, options, theme) => {
      const clean = sanitizeToolText(String(content));
      return compactMessage(
        {
          status: "message",
          label: "notice",
          target: theme.fg("accent", "送信者"),
          summary: options.expanded ? "received" : clean,
          ...(options.expanded ? { body: new Text(clean, 0, 0) } : {}),
        },
        options,
        theme,
      );
    },
  );
  for (const pad of [0, 1]) {
    message.setOutputPad(pad);
    const full = `${" ".repeat(pad)}→ notice 送信者 · first ⏎ second`;
    for (const width of [80, 16, 120]) {
      const [gap, ...content] = message.render(width);
      assert.equal(gap, "");
      const line = assertCompactRow(content, width);
      if (width >= 80) assert.equal(line, full);
      assertNoInjectedControls(content);
    }
    message.setExpanded(true);
    const lines = message.render(80).slice(1);
    assertCardLines(lines, 80);
    assert.match(
      stripVTControlCharacters(lines.join("\n")),
      /received · ctrl\+g to collapse[\s\S]*first\s+second/u,
    );
    message.setExpanded(false);
  }
});

test("the public tool renderer composes styled and plain data, resizes, and handles orphan results", () => {
  const renderer = compactTool<{ id: string }, { status: "cancelled" | "warning" }>({
    call: ({ id }) => ({ label: "job", target: id, preview: "e\u0301大".repeat(40) }),
    result: ({ details }, context) => ({
      status: details.status,
      summary: context.isError ? "denied" : details.status,
    }),
  });
  const args = { id: "abc" };
  const plainTheme = {
    fg: (_token: string, text: string) => text,
    bold: (text: string) => text,
  } as Theme;
  for (const theme of [ansiTheme, plainTheme]) {
    const context = {
      args,
      state: {},
      expanded: false,
      isPartial: false,
      isError: false,
      outputPad: 0,
      durationMs: 1250,
      keyHint: (_id: string, label: string) => `alt+z ${label}`,
    } as Parameters<typeof renderer.renderCall>[2];
    const result = { content: [], details: { status: "cancelled" as const } };
    const orphan = renderer.renderResult(result, context, theme, context);
    assert.equal(assertCompactRow(orphan.render(80), 80), "- cancelled · 1.3s");
    const call = renderer.renderCall(args, theme, context);
    const output = renderer.renderResult(result, context, theme, context);
    const wide = assertCompactRow(call.render(200), 200);
    assert.match(wide, /^- job abc .* · cancelled · 1\.3s$/u);
    for (let width = 1; width <= 80; width++) {
      const lines = [...call.render(width), ...output.render(width)];
      const row = assertCompactRow(lines, width);
      assert.doesNotMatch(row, /(?:^|大| )e…/u);
      if (theme !== ansiTheme) assert.equal(lines[0]?.includes(ESC), false);
      if (width >= 24) assert.match(row, /^- job abc.* · cancelled/u);
    }
    assert.equal(assertCompactRow(call.render(200), 200), wide);
    const open = { ...context, expanded: true };
    const full = renderer.renderResult(result, open, theme, open);
    assert.match(
      stripVTControlCharacters(full.render(200).join("\n")),
      /^job abc[^✓]*- cancelled · 1\.3s · alt\+z to collapse/u,
    );
    const failed = { ...context, isError: true };
    const errorCall = renderer.renderCall(args, theme, failed);
    const errorResult = renderer.renderResult(result, failed, theme, failed);
    assert.match(
      assertCompactRow([...errorCall.render(80), ...errorResult.render(80)], 80),
      /^✗ job abc.* · denied · 1\.3s · alt\+z to expand$/u,
    );
  }
});
