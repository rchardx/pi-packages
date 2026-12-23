import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { fauxAssistantMessage, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import { ansiTheme } from "../../../scripts/card-assertions.ts";
import { codemodeActivity } from "../src/codemode-activity.ts";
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

test("the summary repaints in call order as parallel results arrive, change or expand", (t) => {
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
  a.update(undefined);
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

test("the summary groups direct and nested web calls as Codemode reports them", () => {
  const history = SessionManager.inMemory();
  history.appendMessage(
    fauxAssistantMessage(
      [
        fauxToolCall("web_search", {}, { id: "direct" }),
        fauxToolCall("codemode", {}, { id: "script" }),
      ],
      { stopReason: "toolUse" },
    ),
  );
  const view = new Conversation(history);
  const direct = view.tool("direct");
  const script = view.tool("script");
  assert.ok(direct && script);
  const rows = [direct.view(ansiTheme, 0), script.view(ansiTheme, 0)];
  direct.update([{ name: "web_search", status: "ok" }]);
  assert.deepEqual(render(...rows), ["└ web_search"]);

  const search = { id: "script/0", name: "web_search", args: "{}", status: "ok" };
  const fetch = { id: "script/1", name: "web_fetch", args: "{}", status: "ok" };
  script.update(codemodeActivity({ calls: [search] }, "running"));
  assert.deepEqual(render(...rows), ["└ web_search ×2"]);
  script.update(codemodeActivity({ calls: [search, fetch] }, "ok"));
  assert.deepEqual(render(...rows), ["└ web (search ×2 · fetch)"]);
  direct.update(undefined);
  assert.deepEqual(render(...rows), ["└ web (search · fetch)"]);
});

test("branch changes discard abandoned slots and compaction separates retained activity", () => {
  const history = SessionManager.inMemory();
  const view = new Conversation(
    history,
    new Map([
      [
        "update",
        {
          activity: () => [{ name: "subagent", notice: "message", status: "ok" }],
          render: (message) => new Text(String(message.content), 0, 0),
        },
      ],
    ]),
  );
  const first = calls(history, "a");
  const kept = history.appendCustomMessageEntry("update", "before", false, {});
  const last = calls(history, "b");
  calls(history, "lost");
  assert.ok(view.tool("lost"));
  history.branch(last);
  assert.equal(view.tool("lost"), undefined);
  assert.ok(view.tool("a"));
  history.appendCompaction("summary", kept, 2000);
  assert.equal(view.tool("a"), undefined);
  calls(history, "c");
  const read = (id: string) => {
    const s = view.tool(id);
    assert.ok(s);
    s.update([{ name: "read", status: "ok" }]);
    return s.view(ansiTheme, 0);
  };
  const before = read("b");
  const after = read("c");
  assert.deepEqual(render(before, after), ["├ read", "└ subagent (1 message)", "└ read"]);
  history.appendCustomMessageEntry("update", "while folded", false, {});
  assert.deepEqual(render(after), ["├ read", "└ subagent (1 message)"]);
  const current = view.tool("c");
  assert.ok(current);
  const expanded = current.expanded(
    { expanded: true, outputPad: 0, keyText: () => "", keyHint: () => "" },
    ansiTheme,
  );
  assert.deepEqual(
    render(expanded).map((line) => line.trim()),
    ["while folded"],
  );
  history.appendCustomMessageEntry("update", "while expanded", false, {});
  assert.deepEqual(
    render(expanded).map((line) => line.trim()),
    ["while folded", "", "while expanded"],
  );
  history.branch(first);
  assert.equal(view.tool("c"), undefined);
  assert.deepEqual(render(read("a")), ["└ read"]);
});
