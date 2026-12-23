import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import { estimateTokens, SessionManager } from "@earendil-works/pi-coding-agent";
import { estimateComposition, renderCapacity } from "../src/context.ts";

test("capacity partitions the window at the auto-compaction threshold without negative space", () => {
  const theme = { fg: (_color: string, value: string) => value };
  const chart = (tokens: number, reserve?: number) =>
    renderCapacity(theme, 10, { tokens, contextWindow: 100, percent: tokens }, reserve);

  assert.deepEqual(chart(30), ["███░░░░░░░", "~70 free"]);
  assert.deepEqual(chart(30, 0), [
    "███░░░░░░░",
    "~70 available before auto-compaction · 0 reserved",
  ]);
  assert.deepEqual(chart(0, 20), [
    "░░░░░░░░▒▒",
    "~80 available before auto-compaction · 20 reserved",
  ]);
  assert.deepEqual(chart(80, 20), [
    "████████▒▒",
    "~0 available before auto-compaction · 20 reserved",
  ]);
  assert.deepEqual(chart(90, 20), [
    "█████████▒",
    "~0 available before auto-compaction · 20 reserved",
  ]);
  assert.deepEqual(chart(120, 20), [
    "██████████",
    "~0 available before auto-compaction · 20 reserved",
  ]);
  assert.deepEqual(renderCapacity(theme, 10, undefined, 20), []);
});

function result(toolName: string, toolCallId: string, text: string): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    isError: false,
    timestamp: 4,
    content: [{ type: "text", text }],
  };
}

test("composition and largest results share the edited, compacted branch projection", () => {
  const sm = SessionManager.inMemory();
  const snapshot = () => estimateComposition(sm.buildSessionProjection().messages);
  const tool = { name: "read", description: "Read a file", parameters: { type: "object" } };
  const obsolete = "obsolete".repeat(500);
  sm.appendMessage({
    role: "system",
    timestamp: 0,
    content: "base",
    sections: { rules: obsolete, old: obsolete },
    toolsAdded: [{ ...tool, name: "gone", description: obsolete }],
  });
  sm.appendMessage({
    role: "system",
    timestamp: 1,
    content: "",
    sections: { rules: "short", old: null },
    toolsRemoved: [{ name: "gone" }],
    toolsAdded: [tool],
  });
  const system = estimateTokens({
    role: "system",
    timestamp: 0,
    content: "base",
    sections: { rules: "short" },
    toolsAdded: [tool],
  });
  const usage = {
    input: 30000,
    output: 5000,
    cacheRead: 5000,
    cacheWrite: 0,
    totalTokens: 40000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const user = sm.appendMessage({ role: "user", content: obsolete, timestamp: 2 });
  const edited = {
    role: "user",
    timestamp: 2,
    content: [
      { type: "text", text: "中文测试" },
      { type: "image", data: "AA==", mimeType: "image/png" },
    ],
  } satisfies Parameters<typeof estimateTokens>[0];
  sm.appendContextEdit(user, { content: edited.content });
  const assistant = fauxAssistantMessage([
    { type: "thinking", thinking: "plan" },
    fauxToolCall("read", { path: "C:\\私人 文件\\README.md" }, { id: "call" }),
  ]);
  const original = sm.appendMessage(fauxAssistantMessage(obsolete));
  sm.appendContextEdit(original, { content: assistant.content });
  const read = sm.appendMessage(result("read", "call", obsolete));
  sm.appendContextEdit(read, { content: "done" });
  const dropped = sm.appendMessage(result("grep", "hidden", obsolete));
  sm.appendContextEdit(dropped, null);
  const bash = {
    role: "bashExecution" as const,
    timestamp: 5,
    command: "echo",
    output: "text",
    exitCode: 0,
    cancelled: false,
    truncated: false,
  };
  sm.appendMessage(bash);
  const silent = { ...bash, command: "git diff", output: "" };
  sm.appendMessage(silent);
  sm.appendMessage({ ...bash, output: obsolete, excludeFromContext: true });
  sm.appendCustomEntry("private", obsolete);
  sm.appendUsage("subagent", "mock", "offline", usage);
  const hidden = sm.appendCustomMessageEntry("obsolete", obsolete, true);
  sm.appendContextEdit(hidden, null);
  const leaf = sm.appendCustomMessageEntry("subagent:result", "report", false, { extra: obsolete });
  const shell = estimateTokens(bash) + estimateTokens(silent);
  const categories = [
    { label: "Conversation", tokens: estimateTokens(assistant) + estimateTokens(edited) },
    { label: "System & tools", tokens: system },
    { label: "Tool results", tokens: shell + 1 },
  ];
  const tools = [
    { label: "! shell", count: 2, tokens: shell },
    { label: "read", count: 1, tokens: 1 },
  ];
  const largest = [
    { tokens: estimateTokens(bash), label: "shell" },
    { tokens: 1, label: "read …/README.md" },
  ];
  assert.deepEqual(snapshot(), {
    categories: [...categories, { label: "Other", tokens: 2 }],
    tools,
    largest,
  });
  sm.appendCompaction("summary", null, 40000);
  assert.deepEqual(snapshot(), {
    categories: [
      { label: "System & tools", tokens: system },
      { label: "Other", tokens: 2 },
    ],
    tools: [],
    largest: [],
  });
  sm.branchWithSummary(leaf, "back");
  assert.deepEqual(snapshot(), {
    categories: [...categories, { label: "Other", tokens: 3 }],
    tools,
    largest,
  });
});

test("rank results and tool types separately with stable ties, counting Codemode only once", () => {
  const assistant = fauxAssistantMessage([
    fauxToolCall("read", { path: "package.json" }, { id: "file" }),
    fauxToolCall("bash", { command: "npm test" }, { id: "test" }),
    fauxToolCall("codemode", { code: "private" }, { id: "script" }),
  ]);
  const script = result("codemode", "script", "secret output");
  script.nestedCalls = {
    complete: true,
    calls: [
      { id: "script/1", name: "read", arguments: { path: "private".repeat(500) }, status: "ok" },
      { id: "script/2", name: "bash", status: "error", error: "secret" },
    ],
  };
  const testRun = { ...result("bash", "test", "diagnostic"), isError: true };
  const image = result("read", "file", "image");
  image.content.push({ type: "image", data: "AA==", mimeType: "image/png" });
  const results = [
    result("missing", "unknown", "same"),
    script,
    result("grep", "a", "same"),
    testRun,
    result("third", "b", "same"),
    image,
    result("third", "c", "same"),
    result("empty", "d", ""),
  ];
  const { categories, tools, largest } = estimateComposition([assistant, ...results]);
  assert.deepEqual(categories, [
    { label: "Tool results", tokens: results.reduce((n, item) => n + estimateTokens(item), 0) },
    { label: "Conversation", tokens: estimateTokens(assistant) },
  ]);
  assert.deepEqual(tools, [
    { label: "read", count: 1, tokens: estimateTokens(image) },
    { label: "codemode", count: 1, tokens: estimateTokens(script) },
    { label: "bash", count: 1, tokens: estimateTokens(testRun) },
    { label: "third", count: 2, tokens: 2 },
    { label: "Other tools", count: 2, tokens: 2 },
  ]);
  assert.deepEqual(largest, [
    { tokens: estimateTokens(image), label: "read package.json" },
    { tokens: estimateTokens(script), label: "codemode 2 nested calls" },
    { tokens: estimateTokens(testRun), label: "bash npm test (error)" },
    { tokens: 1, label: "missing" },
    { tokens: 1, label: "grep" },
  ]);
});

test("targets require unambiguous retained calls with matching IDs and tool names", () => {
  const previous = fauxAssistantMessage(fauxToolCall("read", { path: "README.md" }, { id: "old" }));
  const current = fauxAssistantMessage([
    fauxToolCall("bash", { command: "npm test" }, { id: "other" }),
    fauxToolCall("read", { path: "README.md" }, { id: "duplicate" }),
    fauxToolCall("read", { path: "package.json" }, { id: "duplicate" }),
    fauxToolCall("read", { path: "https://secret/README.md" }, { id: "url" }),
  ]);
  const { largest } = estimateComposition([
    previous,
    current,
    result("read", "old", "README.md"),
    result("read", "other", "npm test"),
    result("read", "duplicate", "package.json"),
    result("bash", "missing", "npm test"),
    result("read", "url", "https://secret/README.md"),
  ]);
  assert.deepEqual(
    largest.map((item) => item.label),
    ["read", "read", "read", "read", "bash"],
  );
});

test("omit unsafe targets, raw arguments, controls, and incomplete nested counts", () => {
  const assistant = fauxAssistantMessage([
    fauxToolCall("read", { path: "secret-token.ts" }, { id: "path" }),
    fauxToolCall("read", { path: "bad\n\u001b[2J/README.md" }, { id: "control" }),
    fauxToolCall("bash", { command: "npm test --token=secret" }, { id: "command" }),
    fauxToolCall("codemode", { code: "private" }, { id: "script" }),
  ]);
  const script = result("codemode", "script", "private");
  script.nestedCalls = {
    complete: false,
    calls: [{ id: "script/1", name: "read", status: "unfinished" }],
  };
  const { largest, tools } = estimateComposition([
    assistant,
    result("read", "path", "private"),
    result("read", "control", "private"),
    result("bash", "command", "private"),
    script,
    result("bad\n\u001b[2J", "other", "private"),
  ]);
  assert.deepEqual(
    largest.map((item) => item.label),
    ["read", "read", "bash", "codemode", "tool"],
  );
  assert.deepEqual(
    tools.map(({ label }) => label),
    ["read", "bash", "codemode", "tool"],
  );
});
