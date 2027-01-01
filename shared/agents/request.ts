import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  type Message,
  type Model,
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

function renderHandoffSummaryContext(summary: string): string {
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

/** Apply the current visibility rules to every tool delta, including pre-handoff declarations. */
export function projectSessionPrefix(
  ctx: ExtensionContext,
  hidden: readonly string[],
  previous = getLatestCompactionEntry(ctx.sessionManager.getBranch()),
): Message[] {
  const transcript = ctx.sessionManager.buildSessionProjection().messages;
  const messages = convertToLlm(replayHandoff(transcript, previous));
  if (!hidden.length) return messages;
  return messages.map((message): Message => {
    if (message.role !== "system") return message;
    const { toolsAdded, toolsRemoved, ...rest } = message;
    const added = toolsAdded?.filter((tool) => !hidden.includes(tool.name));
    const removed = toolsRemoved?.filter((tool) => !hidden.includes(tool.name));
    return {
      ...rest,
      ...(added?.length ? { toolsAdded: added } : {}),
      ...(removed?.length ? { toolsRemoved: removed } : {}),
    };
  });
}

/** Apply the same image policy when counting and sending messages. Keep replay data intact. */
export function projectRequestMessage(message: Message, settings: SettingsManager): Message {
  if (
    !settings.getBlockImages() ||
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
}

/** Apply image policy to the entire request, including replay and fresh tool results.
 * Pi handles the image capabilities of the physical model after routing. */
export function streamRequest(
  ctx: ExtensionContext,
  model: Model<string>,
  messages: Message[],
  settings: SettingsManager,
  signal: AbortSignal,
) {
  const { thinkingLevel, sessionManager } = ctx;
  const thinkingBudgets = settings.getThinkingBudgets();
  const provider = settings.getProviderRetrySettings();
  // Pi's SDK maps a disabled HTTP idle timeout to the largest Node timer delay.
  const timeoutMs = provider.timeoutMs ?? (settings.getHttpIdleTimeoutMs() || 2_147_483_647);
  const options: SimpleStreamOptions = {
    ...provider,
    timeoutMs,
    sessionId: sessionManager.getSessionId(),
    transport: "sse",
    disableContinuation: true,
    identity: REQUEST_IDENTITY,
    signal,
    ...(model.reasoning && thinkingLevel && thinkingLevel !== "off"
      ? { reasoning: thinkingLevel }
      : {}),
    ...(thinkingBudgets ? { thinkingBudgets } : {}),
  };
  return ctx.modelRegistry.streamSimple(
    model,
    { messages: messages.map((message) => projectRequestMessage(message, settings)) },
    options,
  );
}
