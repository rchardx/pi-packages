import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { ansiTheme } from "../../../scripts/card-assertions.ts";
import { type Activity, activityLines } from "../src/activity.ts";

function lines(items: Iterable<Activity>, width = 100): string[] {
  const rows = activityLines(items, ansiTheme, width);
  assert.ok(rows.length <= 2);
  return rows.map((text) => {
    assert.ok(visibleWidth(text) <= width, JSON.stringify(text));
    assert.doesNotMatch(text, /[\r\n\t]/u);
    return stripVTControlCharacters(text);
  });
}

function repeat(count: number, item: Activity): Activity[] {
  return Array<Activity>(count).fill(item);
}

test("counts calls and notifications in first appearance order within each row", () => {
  assert.deepEqual(lines([]), []);
  const items: Activity[] = [
    { name: "background", notice: "background", status: "error" },
    ...repeat(19, { name: "bash", status: "ok" }),
    ...repeat(32, { name: "read", status: "ok" }),
    ...repeat(3, { name: "subagent", status: "ok" }),
    ...repeat(9, { name: "edit", status: "ok" }),
    ...repeat(4, { name: "swarm", status: "ok" }),
    { name: "write", status: "ok" },
    { name: "bash", status: "error" },
    ...repeat(6, { name: "background", notice: "background", status: "ok" }),
    ...repeat(2, { name: "subagent", notice: "result", status: "ok" }),
    ...repeat(2, { name: "subagent", notice: "message", status: "ok" }),
    ...repeat(6, { name: "swarm", notice: "post", status: "ok" }),
    { name: "write", status: "running" },
  ];
  assert.deepEqual(lines(items.values()), [
    "├ bash ×20 (1 failed) · read ×32 · edit ×9 · write ×2",
    "└ background ×7 (1 failed) · subagent ×3 (2 results · 2 messages) · swarm ×4 (6 posts)",
  ]);
});

test("keeps a lone operation's name and groups distinct operations in first appearance order", () => {
  const items = [
    ...repeat(2, { name: "web_fetch", status: "ok" }),
    ...repeat(3, { name: "mcp__docs__search", status: "ok" }),
    ...repeat(2, { name: "bash_cancel", status: "ok" }),
  ];
  assert.deepEqual(lines(items), ["├ web_fetch ×2 · docs/search ×3", "└ bash_cancel ×2"]);
  assert.deepEqual(
    lines([
      ...items,
      { name: "bash", status: "ok" },
      { name: "mcp__other__search", status: "ok" },
      { name: "mcp__docs__get_page", status: "running" },
      { name: "web_search", status: "ok" },
      { name: "background", notice: "background", status: "ok" },
    ]),
    [
      "├ web (fetch ×2 · search) · docs (search ×3 · get_page) · bash · other/search",
      "└ background ×1 (cancel ×2)",
    ],
  );
});

test("keeps MCP servers distinct from tools, families and ambiguous names", () => {
  const method = `${"x".repeat(44)}_1234abcd`;
  assert.deepEqual(
    lines(
      [
        "web_search",
        "mcp__web__search",
        "web_fetch",
        "mcp__web__post",
        "mcp__docs__get",
        "mcp__docs__team__get",
        "mcp__docs___list",
        `mcp__docs__${method}`,
      ].map((name) => ({ name, status: "ok" })),
      200,
    ),
    [
      `└ web (search · fetch) · mcp:web (search · post) · docs/get · docs/team__get · docs/_list · docs/${method}`,
    ],
  );
});

test("does not infer launches from notices or management calls", () => {
  const updates = [
    ...repeat(2, { name: "subagent", notice: "result", status: "ok" }),
    ...repeat(2, { name: "subagent", notice: "message", status: "ok" }),
  ];
  assert.deepEqual(
    lines([
      ...updates,
      { name: "swarm", notice: "post", status: "ok" },
      { name: "swarm", notice: "notice", status: "ok" },
    ]),
    ["└ subagent (2 results · 2 messages) · swarm (1 post · 1 notice)"],
  );
  assert.deepEqual(
    lines([
      ...updates,
      { name: "subagent", status: "ok" },
      { name: "swarm", status: "ok" },
      { name: "swarm", notice: "post", status: "ok" },
    ]),
    ["└ subagent ×1 (2 results · 2 messages) · swarm ×1 (1 post)"],
  );
  const starts = repeat(3, { name: "subagent", status: "ok" });
  const actions = [
    ...repeat(4, { name: "subagent_list", status: "ok" }),
    ...repeat(3, { name: "subagent_wait", status: "ok" }),
  ];
  assert.deepEqual(lines([{ name: "subagent_list", status: "ok" }]), ["└ subagent (list)"]);
  assert.deepEqual(lines(actions), ["└ subagent (list ×4 · wait ×3)"]);
  assert.deepEqual(lines([...starts, ...actions, ...updates]), [
    "└ subagent ×3 (list ×4 · wait ×3 · 2 results · 2 messages)",
  ]);
  assert.deepEqual(lines(updates, 16), ["└ subagent…"]);
  assert.deepEqual(lines([...starts, ...updates], 16), ["└ subagent ×3"]);
  assert.deepEqual(
    lines([
      { name: "subagent_list", status: "ok" },
      { name: "subagent_wait", status: "ok" },
      { name: "subagent_send", status: "ok" },
      { name: "subagent_wait", status: "running" },
      { name: "subagent_cancel", status: "ok" },
      { name: "bash_cancel", status: "error" },
    ]),
    ["└ subagent (list · wait ×2 · send · cancel) · bash_cancel failed"],
  );
});

test("attributes failures and cancellations to their calls or results", () => {
  assert.deepEqual(
    lines([
      { name: "web_search", status: "cancelled" },
      { name: "web_fetch", status: "ok" },
      { name: "web_fetch", status: "error" },
      { name: "background", notice: "background", status: "ok" },
      { name: "background", notice: "background", status: "error" },
      { name: "bash_cancel", status: "error" },
    ]),
    [
      "├ web (search cancelled · fetch ×2 (1 failed))",
      "└ background ×2 (1 failed · cancel failed)",
    ],
  );
  assert.deepEqual(
    lines([
      { name: "codemode", status: "error" },
      { name: "ask", status: "error" },
      { name: "read", status: "ok" },
      { name: "read", status: "error" },
      { name: "read", status: "cancelled" },
      { name: "response", status: "error" },
    ]),
    ["└ codemode failed · ask failed · read ×3 (1 failed, 1 cancelled) · response failed"],
  );
  assert.deepEqual(
    lines([
      { name: "subagent", status: "ok" },
      { name: "subagent", notice: "result", status: "error" },
      { name: "subagent", notice: "result", status: "cancelled" },
      { name: "subagent", notice: "message", status: "ok" },
      { name: "swarm", status: "error" },
      { name: "swarm", notice: "post", status: "ok" },
    ]),
    ["└ subagent ×1 (2 results · 1 failed, 1 cancelled · 1 message) · swarm failed (1 post)"],
  );
});

test("sanitizes MCP labels and accents only confirmed changes", () => {
  const theme = { fg: (token: string, text: string) => `<${token}>${text}</${token}>` } as Theme;
  const rows = activityLines(
    [
      { name: "mcp__docs__\u001b[31msearch\u001b[0m\r\n\tall", status: "ok" },
      { name: "edit", status: "running" },
      { name: "write", status: "ok" },
      { name: "bash", status: "error" },
      { name: "subagent", notice: "result", status: "cancelled" },
    ],
    theme,
    500,
  );
  assert.ok(rows[0]?.includes("<muted>docs/search all</muted>"));
  assert.ok(rows[0]?.includes("<muted>edit</muted>"));
  assert.ok(rows[0]?.includes("<accent>write</accent>"));
  assert.ok(rows[0]?.includes("<error>bash failed</error>"));
  assert.ok(rows[1]?.includes("<warning>1 cancelled</warning>"));
});

test("prioritizes problems and changes without reordering or counting hidden calls", () => {
  const items: Activity[] = [
    { name: "read", status: "ok" },
    { name: "find", status: "ok" },
    { name: "read", status: "ok" },
    { name: "web_search", status: "ok" },
    { name: "write", status: "ok" },
    { name: "grep", status: "cancelled" },
    { name: "bash", status: "error" },
  ];
  for (const expected of [
    "└ read ×2 · write · grep cancelled · bash failed · +2",
    "└ write · grep cancelled · bash failed · +3",
    "└ grep cancelled · bash failed · +4",
    "└ grep cancelled · bash failed",
    "└ bash failed",
  ]) {
    assert.deepEqual(lines(items, visibleWidth(expected)), [expected]);
  }
  assert.deepEqual(
    lines(
      [
        { name: "background", notice: "background", status: "cancelled" },
        { name: "background", notice: "background", status: "ok" },
        { name: "subagent", notice: "result", status: "error" },
      ],
      44,
    ),
    ["└ background cancelled · subagent failed"],
  );
  const secondary: Activity[] = [
    { name: "background", notice: "background", status: "error" },
    { name: "swarm", status: "ok" },
    { name: "subagent", notice: "result", status: "cancelled" },
    { name: "subagent", notice: "message", status: "ok" },
  ];
  const expected = "└ background failed · subagent cancelled · +1";
  assert.deepEqual(lines(secondary, visibleWidth(expected)), [expected]);
});

test("reserves failing operations within and across families before counts and notices", () => {
  const web: Activity[] = [
    { name: "web_search", status: "error" },
    { name: "web_fetch", status: "error" },
    { name: "web_search", status: "ok" },
  ];
  const failures = "└ web (search failed · fetch failed)";
  assert.deepEqual(lines(web, visibleWidth(failures)), [failures]);
  const mixed = "└ web (search failed · fetch cancelled)";
  assert.deepEqual(
    lines(
      [
        { name: "edit", status: "ok" },
        { name: "web_search", status: "error" },
        { name: "web_search", status: "ok" },
        { name: "web_fetch", status: "cancelled" },
      ],
      visibleWidth(mixed),
    ),
    [mixed],
  );
  const child: Activity[] = [
    { name: "subagent", status: "ok" },
    { name: "subagent_wait", status: "ok" },
    { name: "subagent", notice: "result", status: "error" },
  ];
  assert.deepEqual(lines(child, 40), ["└ subagent (result failed)"]);
  const items: Activity[] = [
    { name: "background", notice: "background", status: "ok" },
    { name: "bash_cancel", status: "error" },
    { name: "subagent", status: "ok" },
    { name: "subagent_wait", status: "error" },
    { name: "subagent", notice: "result", status: "cancelled" },
  ];
  const focused = "└ bash_cancel failed · subagent (wait failed)";
  const expanded = "└ background ×1 (cancel failed) · subagent (wait failed)";
  for (let width = visibleWidth(focused); width < visibleWidth(expanded); width++) {
    assert.deepEqual(lines(items, width), [focused]);
  }
  assert.deepEqual(lines(items, visibleWidth(expanded)), [expanded]);
  const cancelled: Activity[] = [
    { name: "background", notice: "background", status: "cancelled" },
    { name: "bash_cancel", status: "error" },
    { name: "subagent_wait", status: "error" },
  ];
  const all = "└ background cancelled (cancel failed) · subagent (wait failed)";
  for (let width = visibleWidth(focused); width < visibleWidth(all); width++) {
    assert.deepEqual(lines(cancelled, width), [focused]);
  }
  assert.deepEqual(lines(cancelled, visibleWidth(all)), [all]);
});

test("keeps failures visible before wide labels and notice counts on either row", () => {
  for (const status of ["error", "cancelled"] as const) {
    const issue = status === "error" ? "failed" : "cancelled";
    const items: Activity[] = [
      { name: "ls", status: "ok" },
      { name: "mcp__検索__very_long_tool_name", status },
      ...repeat(3, { name: "swarm", status: "ok" }),
      { name: "subagent_wait", status },
      { name: "subagent", notice: "message", status: "ok" },
    ];
    for (let width = 0; width <= 60; width++) {
      const rows = lines(items, width);
      assert.equal(rows.length, width <= 2 ? 0 : 2);
      if (width >= visibleWidth(`└ ${issue}`)) {
        for (const text of rows) assert.ok(text.includes(issue), text);
      }
    }
    const expected = `├ 検索… ${issue}`;
    assert.deepEqual(lines(items, visibleWidth(expected)), [expected, `└ suba… ${issue}`]);
    const focused = `└ subagent (wait ${issue})`;
    assert.equal(lines(items, visibleWidth(focused))[1], focused);
    const summary = `└ subagent (wait ${issue} · 1 message) · +1`;
    assert.equal(lines(items, visibleWidth(summary))[1], summary);
    const mixed: Activity[] = [
      { name: "mcp__docs__search", status: "ok" },
      { name: "mcp__docs__get", status },
      { name: "background", notice: "background", status: "ok" },
      { name: "bash_cancel", status },
    ];
    const compact = `└ bash_cancel ${issue}`;
    assert.deepEqual(lines(mixed, visibleWidth(compact)), [`├ docs/get ${issue}`, compact]);
  }
});
