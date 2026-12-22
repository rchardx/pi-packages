import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { fauxAssistantMessage, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { ansiTheme } from "../../../scripts/card-assertions.ts";
import { Conversation } from "../src/conversation.ts";

function calls(history: SessionManager, ...ids: string[]) {
  return history.appendMessage(
    fauxAssistantMessage(
      [fauxThinking("private"), ...ids.map((id) => fauxToolCall("read", {}, { id }))],
      { stopReason: "toolUse" },
    ),
  );
}

function render(...views: Component[]) {
  return views.flatMap((v) => v.render(80)).map(stripVTControlCharacters);
}

test("one line repaints in call order as parallel results arrive, change or expand", (t) => {
  const history = SessionManager.inMemory();
  const scan = t.mock.method(history, "buildContextEntries");
  calls(history, "a", "b");
  const view = new Conversation(history);
  const a = view.tool("a");
  const b = view.tool("b");
  assert.ok(a && b);
  const rows = [a.view(ansiTheme, 1), b.view(ansiTheme, 1)];
  b.update([{ name: "read", status: "running" }]);
  assert.deepEqual(render(...rows), [" └ read"]);
  a.update([{ name: "edit", status: "ok" }]);
  b.update([{ name: "read", status: "error" }]);
  assert.deepEqual(render(...rows), [" └ edit · read failed"]);
  a.update([]);
  assert.deepEqual(render(...rows), [" └ read failed"]);
  a.update([{ name: "edit", status: "ok" }]);
  history.appendCustomEntry("hidden", {});
  calls(history, "c");
  const c = view.tool("c");
  assert.ok(c);
  c.update([{ name: "read", status: "ok" }]);
  rows.push(c.view(ansiTheme, 1));
  assert.deepEqual(render(...rows), [" └ edit · read ×2 (1 failed)"]);
  for (const row of rows) row.invalidate();
  assert.deepEqual(render(...rows), [" └ edit · read ×2 (1 failed)"]);
  assert.equal(scan.mock.callCount(), 1);
});

test("branch changes discard abandoned slots and compaction separates retained activity", () => {
  const history = SessionManager.inMemory();
  const view = new Conversation(history);
  const first = calls(history, "a");
  const kept = calls(history, "b");
  calls(history, "lost");
  assert.ok(view.tool("lost"));
  history.branch(kept);
  assert.equal(view.tool("lost"), undefined);
  assert.ok(view.tool("a"));
  history.appendCompaction("summary", kept, 2000);
  calls(history, "c");
  assert.equal(view.tool("a"), undefined);
  const read = (id: string) => {
    const s = view.tool(id);
    assert.ok(s);
    s.update([{ name: "read", status: "ok" }]);
    return s.view(ansiTheme, 0);
  };
  const before = read("b");
  const after = read("c");
  assert.deepEqual(render(before, after), ["└ read", "└ read"]);
  history.branch(first);
  assert.equal(view.tool("c"), undefined);
  assert.deepEqual(render(read("a")), ["└ read"]);
});
