import { basename } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText, getCurrentSystemMessage, getPromptCacheTtlMs } from "@earendil-works/pi-ai";
import {
  type ContextEditEntryDraft,
  estimateTokens,
  type ExtensionContext,
  type ProjectedSessionEntry,
  type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { isRecoveryPath, type Region, spill } from "./artifacts.ts";
import { digest } from "./shake-text.ts";

function protectedRead(name: string, file: unknown) {
  return (
    name === "read" &&
    typeof file === "string" &&
    (file.startsWith("skill://") ||
      basename(file).toLowerCase() === "skill.md" ||
      isRecoveryPath(file))
  );
}

/** Apply the same eligibility and recovery rules to boundary edits and overflow input. */
export function createReducer(entries: ProjectedSessionEntry[], path: string, regions: Region[]) {
  const edited = new Set<string>();
  const protectedCalls = new Set<string>();
  // Walk backwards so an edit is seen before its target, regardless of its rendered text.
  for (const { sourceEntry, messages } of entries.toReversed()) {
    if (sourceEntry.type === "context_edit") edited.add(sourceEntry.targetId);
    for (const message of messages) {
      if (message.role === "toolResult" && edited.has(sourceEntry.id))
        protectedCalls.add(message.toolCallId);
      if (message.role !== "assistant") continue;
      for (const call of message.content) {
        if (call.type === "toolCall" && protectedRead(call.name, call.arguments.path)) {
          protectedCalls.add(call.id);
        }
      }
    }
  }

  return (message: AgentMessage): AgentMessage => {
    if (
      message.role !== "toolResult" ||
      message.toolName === "ask" ||
      message.toolName === "skill" ||
      protectedCalls.has(message.toolCallId) ||
      message.nestedCalls?.calls.some((call) => protectedRead(call.name, call.arguments?.path)) ||
      message.content.some((block) => block.type === "image") ||
      estimateTokens(message) < 400
    )
      return message;

    const text = contentText(message.content);
    // Pi truncates long tool results for standalone summaries. Put the link first.
    const result = digest(text, `[Compacted — recover: ${path} (region ${regions.length + 1})]`);
    if (!result) return message;
    regions.push({ tool: message.toolName, text });
    return { ...message, content: [{ type: "text", text: result }] };
  };
}

/** Post-edit Pi discards prior usage and counts the current system plus the projected conversation. */
function projectedTokens(messages: AgentMessage[]) {
  const system = getCurrentSystemMessage(messages);
  let tokens = system ? estimateTokens(system) : 0;
  for (const message of messages) {
    if (message.role !== "system") tokens += estimateTokens(message);
  }
  return tokens;
}

export async function shake(
  event: TurnEndEvent,
  ctx: Pick<ExtensionContext, "model" | "getContextUsage" | "sessionManager">,
  threshold: number,
) {
  const { model } = ctx;
  if (!model || threshold <= 0) return;

  // Only the latest batch is guaranteed to be outside a cached request. Some providers
  // report hits without publishing a TTL.
  const usage = event.message.role === "assistant" ? event.message.usage : undefined;
  const cached = getPromptCacheTtlMs(model, undefined) || usage?.cacheRead || usage?.cacheWrite;
  const fresh = cached ? new Set(event.toolResultEntryIds) : undefined;
  if (fresh?.size === 0 || (ctx.getContextUsage()?.tokens ?? 0) <= threshold) return;

  const { contextEntries, contextMessages } = event.context;
  const before = projectedTokens(contextMessages);
  // Require 20% savings and 20% headroom, with a minimum gain for small windows.
  const target = Math.min(before - 4_000, Math.floor(0.8 * Math.min(before, threshold)));
  if (target <= 0) return;

  const saved = await spill(ctx.sessionManager, (path, regions) => {
    const reduce = createReducer(contextEntries, path, regions);
    const drafts: ContextEditEntryDraft[] = [];
    let after = before;
    for (const { sourceEntry, messages } of contextEntries) {
      if (sourceEntry.type !== "message" || (fresh && !fresh.has(sourceEntry.id))) continue;
      const message = messages[0];
      if (message?.role !== "toolResult") continue;
      const reduced = reduce(message);
      if (reduced === message || reduced.role !== "toolResult") continue;
      drafts.push({
        type: "context_edit",
        targetId: sourceEntry.id,
        replacement: { content: reduced.content },
      });
      after += estimateTokens(reduced) - estimateTokens(message);
      if (after <= target) return drafts;
    }
    return undefined;
  });
  if (saved) return { entries: [...event.entries, ...saved.value] };
}
