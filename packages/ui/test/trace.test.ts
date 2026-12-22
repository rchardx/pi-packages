import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { mockInspector } from "../../../scripts/card-assertions.ts";
import { inspectTrace, type StreamTiming } from "../src/trace.ts";

function open(sessionManager: SessionManager, timings = new Map<string, StreamTiming>()) {
  const panel = mockInspector(
    new KeybindingsManager(TUI_KEYBINDINGS, {
      "tui.select.up": "k",
      "tui.select.down": "j",
      "tui.select.confirm": "v",
      "tui.select.cancel": "q",
    }),
    48,
  );
  const closed = inspectTrace(
    { sessionManager, ui: panel } as unknown as ExtensionContext,
    timings,
  );
  return { ...panel, closed };
}

function response() {
  const message = fauxAssistantMessage(
    [
      { type: "thinking", thinking: "secret reasoning" },
      fauxToolCall("read", { path: "/secret" }),
      fauxToolCall("read", { path: "/another" }),
      fauxToolCall("bash", { command: "secret" }),
    ],
    { stopReason: "toolUse" },
  );
  message.usage = {
    ...message.usage,
    input: 2000,
    cacheRead: 7000,
    cacheWrite: 1000,
    output: 420,
    reasoning: 120,
  };
  return { ...message, durationMs: 2100, thinkingLevel: "high" as const, model: "model-a" };
}

test("trace uses recorded responses on the current branch, not the retained window or delegated usage", async () => {
  const sm = SessionManager.inMemory();
  const first = sm.appendMessage(response());
  sm.appendMessage({ ...response(), model: "discarded" });
  sm.branch(first);
  sm.appendUsage("subagent", "remote", "delegated", response().usage);
  sm.appendCompaction("secret summary", null, 10000);
  sm.appendMessage({
    ...response(),
    responseModel: "model-b\u001b]0;secret\u0007",
    durationMs: 4200,
  });
  const leaf = sm.getLeafId();
  const view = open(sm);
  const snapshot = view.render();
  assert.match(snapshot, /2\/2 recent/u);
  assert.match(snapshot, /2\.1s +— +10k +70\.0% +420 +200\.0/u);
  assert.match(snapshot, /Compaction · 10k before[\s\S]*model-b\n›.*4\.2s .*100\.0/u);
  assert.doesNotMatch(snapshot, /secret|discarded|delegated/u);
  view.key("k");
  view.key("v");
  const details = view.render();
  assert.match(details, /model-a[\s\S]+Thinking +high[\s\S]+Stop reason +toolUse/u);
  assert.match(details, /Prompt +10000[\s\S]+Cache write +1000/u);
  assert.match(details, /Output +420[\s\S]+Reasoning +120[\s\S]+Tool calls +read ×2 · bash/u);
  assert.doesNotMatch(details, /secret|another/u);
  view.terminal.rows = 13;
  view.render(41);
  view.key("\u001b[F");
  assert.match(view.render(41), /read ×2 · bash/u);
  view.key("q");
  view.key("j");
  for (const rows of [2, 8, 24, 40]) {
    view.terminal.rows = rows;
    for (let width = 1; width <= 104; width++) view.render(width);
  }
  view.key("v");
  assert.match(view.render(), /model-b/u);
  view.key("q");
  view.key("q");
  await view.closed;
  assert.equal(sm.getLeafId(), leaf);
});

test("generation estimates require multiple observable chunks and consistent output counts", async () => {
  const sm = SessionManager.inMemory();
  const timings = new Map<string, StreamTiming>();
  const base = response();
  const calls = base.content.filter((block) => block.type === "toolCall");
  for (const [content, reasoning, output, streamed] of [
    [base.content, 0, 420, true],
    [calls, 45, 420, true],
    [calls, 0, 1, true],
    [calls, 0, 420, false],
    [calls, 0, 420, true],
  ] as const) {
    const id = sm.appendMessage({ ...base, content, usage: { ...base.usage, reasoning, output } });
    timings.set(id, { firstMs: 500, streamed });
  }
  const view = open(sm, timings);
  assert.match(view.render(), /› +\d+:\d+:\d+ +▒+█+ +2\.1s +~500ms/u);
  view.key("v");
  assert.match(
    view.render(),
    /TPOT +~3\.82 ms\/token\nGeneration +~261\.9 tok\/s\nEnd-to-end +200\.0 tok\/s/u,
  );
  for (let i = 0; i < timings.size - 1; i++) {
    view.key("q");
    view.key("k");
    view.key("v");
    assert.match(view.render(), /TTFT +~500ms\nTPOT +—\nGeneration +—/u);
  }
  view.key("q");
  view.key("q");
  await view.closed;
});

test("trace keeps a bounded snapshot and never invents speed for failed or untimed responses", async () => {
  const sm = SessionManager.inMemory();
  const empty = open(sm);
  assert.match(empty.render(), /No requests/u);
  for (let n = 0; n < 12; n++)
    sm.appendMessage({ ...response(), durationMs: n === 0 ? 12345 : 500 });
  assert.match(empty.render(), /No requests/u);
  empty.key("q");
  await empty.closed;
  sm.appendMessage({ ...fauxAssistantMessage("content"), model: "model-a" });
  sm.appendMessage({ ...response(), stopReason: "error", errorMessage: "private" });
  sm.appendMessage({ ...response(), stopReason: "aborted" });
  const view = open(sm);
  const text = view.render(100);
  assert.match(text, /12\/12 recent/u);
  assert.doesNotMatch(text, /12\.3s|private|content/u);
  assert.match(text, /500ms .*840\.0/u);
  assert.match(text, /— .*—\n +✗ .*420 +—\n› +- .*420 +—/u);
  view.key("\u001b[H");
  assert.match(view.render(), /1\/12 recent/u);
  view.key("\u001b[F");
  assert.match(view.render(), /12\/12 recent/u);
  view.key("q");
  await view.closed;
});
