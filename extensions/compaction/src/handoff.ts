import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText, normalizeContext } from "@earendil-works/pi-ai";
import {
  type CompactionEntry,
  type CompactionResult,
  estimateTokens,
  type ExtensionContext,
  type FileOperations,
  type NormalizedBuildSystemPromptOptions,
  type SessionBeforeCompactEvent,
  type SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { record } from "../../../shared/agents/payload.ts";
import {
  replayHandoff,
  requestMessages,
  requestStreamOptions,
} from "../../../shared/agents/request.ts";
import { renderHandoffPrompt } from "./prompts.ts";

export { replayHandoff as replay };

/** Pi carries its own file lists. Extend the same sets for hook-authored checkpoints,
 * including when the next summary falls back to Pi. */
export function carryFiles(files: FileOperations, previous: CompactionEntry | null) {
  const details = previous?.details;
  if (!previous?.fromHook || !record(details) || details.method !== "handoff") return;
  if (Array.isArray(details.readFiles)) for (const file of details.readFiles) files.read.add(file);
  if (Array.isArray(details.modifiedFiles))
    for (const file of details.modifiedFiles) files.edited.add(file);
}

export async function handoff(
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  previous: CompactionEntry | null,
  prompt: NormalizedBuildSystemPromptOptions,
  settings: SettingsManager,
): Promise<CompactionResult | undefined> {
  const { model, sessionManager } = ctx;
  const { signal, preparation } = event;
  // Only Pi can route a virtual selection before sizing the summary request.
  if (!model || model.api === "pi-virtual" || prompt.forceSystemPrompt !== undefined) return;
  const instruction: AgentMessage = {
    role: "user",
    content: [{ type: "text", text: renderHandoffPrompt(event.customInstructions) }],
    timestamp: Date.now(),
  };
  if (preparation.tokensBefore + estimateTokens(instruction) + 2048 > model.contextWindow) return;

  const transcript = replayHandoff(sessionManager.buildSessionProjection().messages, previous);
  const messages = requestMessages(
    [...transcript, instruction],
    prompt.hiddenTools,
    settings.getBlockImages(),
  );
  const response = await ctx.modelRegistry
    .streamSimple(
      model,
      normalizeContext({ messages }),
      requestStreamOptions(ctx, settings, signal),
    )
    .result();
  signal.throwIfAborted();
  if (response.stopReason !== "stop" || response.content.some((block) => block.type === "toolCall"))
    return;
  const text = contentText(response.content).trim();
  if (!/^## Goal[ \t]*\r?\n\s*[^#\s]/u.test(text)) return;

  const { read, edited, written } = preparation.fileOps;
  const modified = new Set([...edited, ...written]);
  const readFiles = [...read].filter((name) => !modified.has(name)).sort();
  const modifiedFiles = [...modified].sort();
  let summary = text;
  if (readFiles.length) summary += `\n\n<read-files>\n${readFiles.join("\n")}\n</read-files>`;
  if (modifiedFiles.length)
    summary += `\n\n<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`;
  return {
    summary,
    firstKeptEntryId: preparation.firstKeptEntryId,
    tokensBefore: preparation.tokensBefore,
    usage: response.usage,
    details: { method: "handoff", readFiles, modifiedFiles },
  };
}
