import { rm } from "node:fs/promises";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  contentText,
  type Message,
  normalizeContext,
  PI_ATTRIBUTION,
  type TextContent,
} from "@earendil-works/pi-ai";
import {
  compact,
  type CompactionEntry,
  type CompactionResult,
  convertToLlm,
  estimateTokens,
  type ExtensionAPI,
  type ExtensionContext,
  type FileOperations,
  type NormalizedBuildSystemPromptOptions,
  type SessionBeforeCompactEvent,
  SettingsManager,
  VERSION,
} from "@earendil-works/pi-coding-agent";
import { record } from "../../../shared/agents/payload.ts";
import { spill } from "./artifacts.ts";
import { renderHandoffPrompt, renderHandoffSummaryContext } from "./prompts.ts";
import { createReducer } from "./shake.ts";

type Settings = ReturnType<ExtensionAPI["getSettings"]>;
const identity = {
  userAgent: "detailed",
  version: VERSION,
  client: "pi-coding-agent",
  attribution: PI_ATTRIBUTION,
} as const;

/** Pi carries its own file lists. Extend the same sets for hook-authored checkpoints,
 * including when the next summary falls back to Pi. */
export function carryFiles(files: FileOperations, previous: CompactionEntry | null) {
  const details = previous?.details;
  if (
    !previous?.fromHook ||
    !record(details) ||
    (details.method !== "handoff" && details.method !== "overflow")
  )
    return;
  if (Array.isArray(details.readFiles)) for (const file of details.readFiles) files.read.add(file);
  if (Array.isArray(details.modifiedFiles))
    for (const file of details.modifiedFiles) files.edited.add(file);
}

export function replay(messages: AgentMessage[], previous: CompactionEntry | null) {
  if (!record(previous?.details) || previous.details.method !== "handoff") return messages;
  return messages.map(
    (message): AgentMessage =>
      message.role === "compactionSummary"
        ? {
            role: "user",
            content: [{ type: "text", text: renderHandoffSummaryContext(message.summary) }],
            timestamp: message.timestamp,
          }
        : message,
  );
}

// The transcript keeps active tools, including hidden ones. Pi resolves visibility
// via prepareLoadout and publishes the result in the run's system prompt options.
function requestMessages(
  messages: AgentMessage[],
  hidden: string[],
  blockImages: boolean,
): Message[] {
  return convertToLlm(messages).map((message): Message => {
    if (message.role === "system" && hidden.length) {
      const { toolsAdded, toolsRemoved, ...rest } = message;
      const added = toolsAdded?.filter((tool) => !hidden.includes(tool.name));
      const removed = toolsRemoved?.filter((tool) => !hidden.includes(tool.name));
      return {
        ...rest,
        ...(added?.length ? { toolsAdded: added } : {}),
        ...(removed?.length ? { toolsRemoved: removed } : {}),
      };
    }
    if (
      !blockImages ||
      (message.role !== "user" && message.role !== "toolResult") ||
      typeof message.content === "string" ||
      !message.content.some((block) => block.type === "image")
    )
      return message;
    const content: TextContent[] = [];
    const disabled = "Image reading is disabled.";
    for (const block of message.content) {
      const text = block.type === "image" ? disabled : block.text;
      if (text === disabled && content.at(-1)?.text === disabled) continue;
      content.push({ type: "text", text });
    }
    return { ...message, content };
  });
}

export async function handoff(
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  previous: CompactionEntry | null,
  prompt: NormalizedBuildSystemPromptOptions,
  settings: Settings,
): Promise<CompactionResult | undefined> {
  const { model, thinkingLevel, sessionManager } = ctx;
  const { signal, preparation } = event;
  if (!model || prompt.forceSystemPrompt !== undefined) return;
  const instruction: AgentMessage = {
    role: "user",
    content: [{ type: "text", text: renderHandoffPrompt(event.customInstructions) }],
    timestamp: Date.now(),
  };
  if (preparation.tokensBefore + estimateTokens(instruction) + 2048 > model.contextWindow) return;

  const transcript = replay(sessionManager.buildSessionProjection().messages, previous);
  const messages = requestMessages(
    [...transcript, instruction],
    prompt.hiddenTools,
    settings.images?.blockImages === true,
  );
  const response = await ctx.modelRegistry
    .streamSimple(model, normalizeContext({ messages }), {
      sessionId: sessionManager.getSessionId(),
      transport: "sse",
      disableContinuation: true,
      identity,
      signal,
      ...(model.reasoning && thinkingLevel && thinkingLevel !== "off"
        ? { reasoning: thinkingLevel }
        : {}),
      ...(settings.thinkingBudgets ? { thinkingBudgets: settings.thinkingBudgets } : {}),
    })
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

/** Let Pi handle split turns, prompts, retries, file lists and usage accounting. */
export async function overflow(
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  settings: Settings,
) {
  const { model, sessionManager } = ctx;
  if (!model) return;
  const { preparation, signal, customInstructions } = event;
  const saved = await spill(sessionManager, (path, regions) => {
    const reduce = createReducer(sessionManager.buildSessionProjection().entries, path, regions);
    return {
      ...preparation,
      messagesToSummarize: preparation.messagesToSummarize.map(reduce),
      turnPrefixMessages: preparation.turnPrefixMessages.map(reduce),
    };
  });
  if (!saved) return;
  try {
    signal.throwIfAborted();
    const result = await compact(
      saved.value,
      model,
      undefined,
      undefined,
      customInstructions,
      signal,
      ctx.thinkingLevel,
      (target, context, options) =>
        ctx.modelRegistry.streamSimple(target, context, {
          ...options,
          identity,
          disableContinuation: true,
        }),
      undefined,
      SettingsManager.inMemory(settings).getRetrySettings(),
    );
    signal.throwIfAborted();
    return {
      ...result,
      details: { ...(record(result.details) ? result.details : {}), method: "overflow" },
      summary: `${result.summary}\n\nFull tool outputs: ${saved.path}`,
    };
  } catch (error) {
    await rm(saved.path, { force: true });
    throw error;
  }
}
