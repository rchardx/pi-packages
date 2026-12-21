import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateTokens, SessionManager } from "@earendil-works/pi-coding-agent";
import { estimateComposition } from "../src/context.ts";

test("context estimates replay system changes once and count only retained contributions", () => {
  const sm = SessionManager.inMemory();
  const totals = () => estimateComposition(sm.buildSessionProjection().messages);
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
  const assistant = {
    role: "assistant",
    api: "openai-completions",
    provider: "mock",
    model: "offline",
    timestamp: 3,
    content: [
      { type: "thinking", thinking: "plan" },
      { type: "toolCall", id: "call", name: "read", arguments: { path: "file" } },
    ],
    stopReason: "toolUse",
    usage,
  } satisfies Parameters<typeof estimateTokens>[0];
  sm.appendMessage(assistant);
  const result = sm.appendMessage({
    role: "toolResult",
    toolCallId: "call",
    toolName: "read",
    isError: false,
    timestamp: 4,
    content: [{ type: "text", text: obsolete }],
  });
  sm.appendContextEdit(result, { content: "done" });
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
  sm.appendMessage({ ...bash, output: obsolete, excludeFromContext: true });
  sm.appendCustomEntry("private", obsolete);
  sm.appendUsage("subagent", "mock", "offline", usage);
  const hidden = sm.appendCustomMessageEntry("obsolete", obsolete, true);
  sm.appendContextEdit(hidden, null);
  const leaf = sm.appendCustomMessageEntry("subagent:result", "report", false, { extra: obsolete });
  const active = {
    "Tool results": 1 + estimateTokens(bash),
    Conversation: estimateTokens(assistant) + estimateTokens(edited),
    "System & tools": system,
    Other: 2,
  };
  assert.deepEqual(totals(), active);
  sm.appendCompaction("summary", null, 40000);
  assert.deepEqual(totals(), {
    "Tool results": 0,
    Conversation: 0,
    "System & tools": system,
    Other: 2,
  });
  sm.branchWithSummary(leaf, "back");
  assert.deepEqual(totals(), { ...active, Other: 3 });
});
