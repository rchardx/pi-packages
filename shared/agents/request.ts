import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  type Message,
  PI_ATTRIBUTION,
  type SimpleStreamOptions,
  type TextContent,
} from "@earendil-works/pi-ai";
import {
  type CompactionEntry,
  convertToLlm,
  type ExtensionContext,
  getLatestCompactionEntry,
  type SettingsManager,
  VERSION,
} from "@earendil-works/pi-coding-agent";
import { record } from "./payload.ts";

const REQUEST_IDENTITY = {
  userAgent: "detailed",
  version: VERSION,
  client: "pi-coding-agent",
  attribution: PI_ATTRIBUTION,
} as const;

export function renderHandoffSummaryContext(summary: string): string {
  return `The following handoff records your prior work. Check it against the latest user
instructions and the retained messages before continuing. Resume the task from there.

<handoff>
${summary}
</handoff>`;
}

export function replayHandoff(
  messages: AgentMessage[],
  previous: CompactionEntry | null,
): AgentMessage[] {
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

/**
 * Convert projected session messages into LLM messages matching Pi's active request prefix:
 * hidden tools are stripped from transcript system deltas and blocked images are replaced.
 */
export function requestMessages(
  messages: AgentMessage[],
  hidden: readonly string[],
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

export function projectSessionPrefix(
  ctx: ExtensionContext,
  hiddenTools: readonly string[],
  settings: SettingsManager,
  extra: readonly AgentMessage[] = [],
): Message[] {
  const previous = getLatestCompactionEntry(ctx.sessionManager.getBranch());
  const transcript = replayHandoff(ctx.sessionManager.buildSessionProjection().messages, previous);
  return requestMessages(
    extra.length ? [...transcript, ...extra] : transcript,
    hiddenTools,
    settings.getBlockImages(),
  );
}

export function requestStreamOptions(
  ctx: ExtensionContext,
  settings: SettingsManager,
  signal?: AbortSignal,
): SimpleStreamOptions {
  const { model, thinkingLevel, sessionManager } = ctx;
  const thinkingBudgets = settings.getThinkingBudgets();
  const provider = settings.getProviderRetrySettings();
  // Pi's SDK maps a disabled HTTP idle timeout to the largest Node timer delay.
  const timeoutMs = provider.timeoutMs ?? (settings.getHttpIdleTimeoutMs() || 2_147_483_647);
  return {
    ...provider,
    timeoutMs,
    sessionId: sessionManager.getSessionId(),
    transport: "sse",
    disableContinuation: true,
    identity: REQUEST_IDENTITY,
    ...(signal ? { signal } : {}),
    ...(model?.reasoning && thinkingLevel && thinkingLevel !== "off"
      ? { reasoning: thinkingLevel }
      : {}),
    ...(thinkingBudgets ? { thinkingBudgets } : {}),
  };
}
