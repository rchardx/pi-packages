import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { ansiTheme } from "../../../scripts/card-assertions.ts";
import { type Activity, activityLine } from "../src/activity.ts";

function line(items: Iterable<Activity>, width = 100): string {
  const text = activityLine(items, ansiTheme, width);
  assert.ok(visibleWidth(text) <= width, JSON.stringify(text));
  assert.doesNotMatch(text, /[\r\n\t]/u);
  return stripVTControlCharacters(text);
}

test("counts calls once in first appearance order", () => {
  assert.equal(line([]), "");
  const items: Activity[] = [
    { name: "read", status: "ok" },
    { name: "bash", status: "error" },
    { name: "edit", status: "ok" },
    { name: "read", status: "running" },
    { name: "subagent", status: "ok" },
    { name: "bash", status: "ok" },
  ];
  assert.equal(line(items.values()), "└ read ×2 · bash ×2 (1 failed) · edit · subagent");
});

test("includes failed and cancelled calls in totals", () => {
  assert.equal(
    line([
      { name: "bash", status: "error" },
      { name: "ask", status: "cancelled" },
      { name: "read", status: "ok" },
      { name: "read", status: "error" },
      { name: "read", status: "cancelled" },
    ]),
    "└ bash failed · ask cancelled · read ×3 (1 failed, 1 cancelled)",
  );
});

test("sanitizes MCP labels and accents only confirmed changes", () => {
  const theme = { fg: (token: string, text: string) => `<${token}>${text}</${token}>` } as Theme;
  const text = activityLine(
    [
      { name: "mcp__docs__\u001b[31msearch\u001b[0m\r\n\tall", status: "ok" },
      { name: "edit", status: "running" },
      { name: "write", status: "ok" },
      { name: "bash", status: "error" },
      { name: "agent", status: "cancelled" },
    ],
    theme,
    500,
  );
  assert.ok(text.includes("<muted>docs/search all</muted>"));
  assert.ok(text.includes("<muted>edit</muted>"));
  assert.ok(text.includes("<accent>write</accent>"));
  assert.ok(text.includes("<error>bash failed</error>"));
  assert.ok(text.includes("<warning>agent cancelled</warning>"));
});

test("prioritizes problems and changes without reordering or counting hidden calls", () => {
  const items: Activity[] = [
    { name: "read", status: "ok" },
    { name: "find", status: "ok" },
    { name: "read", status: "ok" },
    { name: "subagent", status: "ok" },
    { name: "write", status: "ok" },
    { name: "grep", status: "cancelled" },
    { name: "bash", status: "error" },
  ];
  for (const expected of [
    "└ read ×2 · write · grep cancelled · bash failed · +2",
    "└ write · grep cancelled · bash failed · +3",
    "└ grep cancelled · bash failed · +4",
    "└ grep cancelled · bash failed",
    "└ grep cancelled",
  ]) {
    assert.equal(line(items, visibleWidth(expected)), expected);
  }
});

test("bounds wide labels by columns and preserves failure text ahead of the label", () => {
  const name = "mcp__検索__very_long_tool_name";
  for (const status of ["error", "cancelled"] as const) {
    const issue = status === "error" ? "failed" : "cancelled";
    const items: Activity[] = [
      { name: "ls", status: "ok" },
      { name, status },
    ];
    for (let width = 0; width <= 60; width++) {
      const text = line(items, width);
      if (width >= visibleWidth(`└ ${issue}`)) assert.ok(text.includes(issue), text);
    }
    const expected = `└ 検索… ${issue}`;
    assert.equal(line(items, visibleWidth(expected)), expected);
  }
});
