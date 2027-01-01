import { basename } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText, getCurrentSystemMessage } from "@earendil-works/pi-ai";
import {
  type ContextEditEntryDraft,
  estimateTokens,
  type ExtensionContext,
  type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { isRecoveryPath, recoveryPath, saveLog } from "./artifacts.ts";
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
  ctx: Pick<ExtensionContext, "getContextUsage" | "sessionManager">,
  reserveTokens: number,
) {
  // Only the latest batch is guaranteed to be outside a cached request.
  const usage = event.message.role === "assistant" ? event.message.usage : undefined;
  const fresh =
    usage?.cacheRead || usage?.cacheWrite ? new Set(event.toolResultEntryIds) : undefined;
  if (fresh?.size === 0) return;

  // Pi reports the window of the physical model that answered this turn.
  const context = ctx.getContextUsage();
  if (context?.tokens == null) return;
  const threshold = context.contextWindow - reserveTokens;
  if (threshold <= 0 || context.tokens <= threshold) return;

  const { contextEntries, contextMessages } = event.context;
  const before = projectedTokens(contextMessages);
  // Require 20% savings and 20% headroom, with a minimum gain for small windows.
  const target = Math.min(before - 4_000, Math.floor(0.8 * Math.min(before, threshold)));
  if (target <= 0) return;

  const edited = new Set<string>();
  const protectedCalls = new Set<string>();
  for (const { sourceEntry, messages } of contextEntries) {
    if (sourceEntry.type === "context_edit") edited.add(sourceEntry.targetId);
    const message = messages[0];
    if (message?.role !== "assistant") continue;
    for (const call of message.content) {
      if (call.type === "toolCall" && protectedRead(call.name, call.arguments.path)) {
        protectedCalls.add(call.id);
      }
    }
  }

  const path = recoveryPath(ctx.sessionManager.getSessionFile());
  const regions: string[] = [];
  const drafts: ContextEditEntryDraft[] = [];
  let after = before;
  for (const { sourceEntry, messages } of contextEntries) {
    const message = messages[0];
    if (
      message?.role !== "toolResult" ||
      (fresh && !fresh.has(sourceEntry.id)) ||
      edited.has(sourceEntry.id) ||
      message.toolName === "ask" ||
      message.toolName === "skill" ||
      protectedCalls.has(message.toolCallId) ||
      message.nestedCalls?.calls.some((call) => protectedRead(call.name, call.arguments?.path)) ||
      message.content.some((block) => block.type === "image")
    )
      continue;

    const tokens = estimateTokens(message);
    if (tokens < 400) continue;
    const text = contentText(message.content);
    const region = regions.length + 1;
    const result = digest(text, `[Compacted — recover: ${path} (region ${region})]`);
    if (!result) continue;

    regions.push(`### region ${region} (${message.toolName})\n\n${text}\n`);
    const content = [{ type: "text" as const, text: result }];
    drafts.push({ type: "context_edit", targetId: sourceEntry.id, replacement: { content } });
    after += estimateTokens({ ...message, content }) - tokens;
    if (after <= target) {
      if (await saveLog(path, regions)) return { entries: [...event.entries, ...drafts] };
      return;
    }
  }
}
