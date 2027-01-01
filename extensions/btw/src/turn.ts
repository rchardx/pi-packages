import {
  type AssistantMessage,
  contentText,
  createInitialSystemMessage,
  getCurrentTools,
  type ImageContent,
  isContextOverflow,
  type Message,
  normalizeContext,
  type TextContent,
  type Tool,
  type ToolCall,
  type ToolResultMessage,
  validateToolArguments,
} from "@earendil-works/pi-ai";
import {
  createReadOnlyTools,
  type ExtensionAPI,
  type ExtensionCommandContext,
  estimateTokens,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { projectSessionPrefix, requestStreamOptions } from "../../../shared/agents/request.ts";
import {
  type BtwPhase,
  type BtwStore,
  type BtwTopic,
  type BtwTurn,
  fallbackHistoryMessages,
  modelKeyOf,
} from "./store.ts";

const ALLOWED_READ_TOOLS = new Set(["read", "grep", "find", "ls"]);

export function renderBtwPrompt(
  question: string,
  options: {
    working: boolean;
    inFlightText?: string | undefined;
    allowedTools: readonly string[];
  },
): string {
  const lines = [
    "<btw>",
    "Ephemeral side question about the current session. This turn is not saved to the main conversation.",
    options.working
      ? 'The user asked while you are working on the conversation task. Reply briefly in first person ("I\'m checking...") without mentioning a separate side agent, and never claim unfinished work is already done.'
      : "Answer briefly and directly from the conversation context already provided.",
    options.allowedTools.length
      ? `Only these read-only tools may be called if facts are missing from context: ${options.allowedTools.join(", ")}. Do not call any other tool or attempt modifications.`
      : "Do not call any tools; answer from the existing context only.",
    "Never ask follow-up questions.",
  ];
  const inFlight = options.inFlightText?.trim();
  if (options.working && inFlight) {
    lines.push("", "<in_flight_response>", inFlight, "</in_flight_response>");
  }
  lines.push("", "Question:", question, "</btw>");
  return lines.join("\n");
}

function sanitizeToolContent(
  content: readonly (TextContent | ImageContent)[],
  blockImages: boolean,
  supportsImages: boolean,
): (TextContent | ImageContent)[] {
  if (!blockImages && supportsImages) return [...content];
  const replacement = blockImages
    ? "Image reading is disabled."
    : "Current model does not support image input.";
  const filtered: TextContent[] = [];
  for (const block of content) {
    const text = block.type === "image" ? replacement : block.text;
    if (text === replacement && filtered.at(-1)?.text === replacement) continue;
    filtered.push({ type: "text", text });
  }
  return filtered;
}

function estimateTranscriptTokens(messages: readonly Message[]): number {
  let total = 0;
  for (const message of messages) total += estimateTokens(message);
  return total;
}

function buildPrefix(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  settings: SettingsManager,
): Message[] {
  const promptOptions = ctx.getSystemPromptOptions();
  const hidden = promptOptions.hiddenTools ?? [];
  const prefix = projectSessionPrefix(ctx, hidden, settings);
  if (prefix.length > 0) return prefix;

  const hiddenSet = new Set(hidden);
  const activeSet = new Set(pi.getActiveTools());
  const tools: Tool[] = pi
    .getAllTools()
    .filter((tool) => activeSet.has(tool.name) && !hiddenSet.has(tool.name))
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));
  const initial = createInitialSystemMessage(ctx.getSystemPrompt(), tools);
  return initial ? [initial] : [];
}

export interface BtwRunner {
  start(
    ctx: ExtensionCommandContext,
    question: string,
    existingTopic?: BtwTopic,
  ): { topic: BtwTopic; done: Promise<void> };
}

export function createBtwRunner(
  pi: ExtensionAPI,
  store: BtwStore,
  getInFlightText: () => string,
  isSessionClosed: () => boolean,
): BtwRunner {
  function recordUsage(
    response: AssistantMessage,
    fallbackProvider: string,
    fallbackModel: string,
  ) {
    if (isSessionClosed()) return;
    const { usage } = response;
    if (
      usage.totalTokens <= 0 &&
      usage.input <= 0 &&
      usage.output <= 0 &&
      usage.cacheRead <= 0 &&
      usage.cacheWrite <= 0 &&
      usage.cost.total <= 0
    ) {
      return;
    }
    try {
      pi.appendUsage({
        kind: "btw",
        provider: response.provider || fallbackProvider,
        model: response.model || fallbackModel,
        usage,
      });
    } catch {
      // Session closed while an ephemeral turn was finishing.
    }
  }

  return {
    start(ctx, question, existingTopic) {
      const model = ctx.model;
      if (!model) throw new Error("Select a model before running /btw.");

      const settings = SettingsManager.inMemory(pi.getSettings());
      const prefix = buildPrefix(pi, ctx, settings);
      const declaredMap = new Map<string, Tool>();
      for (const tool of getCurrentTools(prefix)) {
        if (ALLOWED_READ_TOOLS.has(tool.name)) declaredMap.set(tool.name, tool);
      }
      const allowedTools = new Map(
        createReadOnlyTools(ctx.cwd)
          .filter((tool) => declaredMap.has(tool.name))
          .map((tool) => [tool.name, tool]),
      );
      const allowedNames = [...allowedTools.keys()];

      const working = !ctx.isIdle();
      const promptText = renderBtwPrompt(question, {
        working,
        inFlightText: working ? getInFlightText() : undefined,
        allowedTools: allowedNames,
      });

      const priorTurns = existingTopic ? [...existingTopic.turns] : [];
      const topic = existingTopic ?? store.createTopic(question, promptText);
      const turn: BtwTurn = existingTopic
        ? store.appendFollowUp(topic, question, promptText)
        : (topic.turns[0] as BtwTurn);

      const currentModelKey = modelKeyOf(model);
      const history: Message[] =
        existingTopic?.replay && existingTopic.replayModelKey === currentModelKey
          ? [...existingTopic.replay]
          : fallbackHistoryMessages(priorTurns, model);

      const promptMessage: Message = {
        role: "user",
        content: [{ type: "text", text: promptText }],
        timestamp: turn.startedAt,
      };
      const turnMessages: Message[] = [promptMessage];
      const messages: Message[] = [...prefix, ...history, promptMessage];

      const controller = store.beginRequest();
      const { signal } = controller;
      const blockImages = settings.getBlockImages();
      const supportsImages = model.input.includes("image");

      function setPhase(phase: BtwPhase | undefined) {
        if (turn.phase === phase) return;
        if (phase === undefined) delete turn.phase;
        else turn.phase = phase;
        store.notify();
      }

      function settle(
        status: "complete" | "cancelled" | "error",
        error?: string,
        keepReplay = false,
      ) {
        turn.status = status;
        delete turn.phase;
        if (error !== undefined) turn.error = error;
        turn.finishedAt = Date.now();
        if (keepReplay) {
          topic.replay = [...history, ...turnMessages];
          topic.replayModelKey = currentModelKey;
        } else {
          delete topic.replay;
          delete topic.replayModelKey;
        }
        store.finishRequest(controller);
        store.notify();
      }

      const done = (async () => {
        const completedTextParts: string[] = [];
        try {
          while (true) {
            if (signal.aborted) {
              settle("cancelled");
              return;
            }
            setPhase("thinking");
            const stream = ctx.modelRegistry.streamSimple(
              model,
              normalizeContext({ messages }),
              requestStreamOptions(ctx, settings, signal),
            );
            let roundText = "";
            for await (const event of stream) {
              if (signal.aborted) break;
              if (event.type === "thinking_start" || event.type === "thinking_delta") {
                setPhase("thinking");
              } else if (event.type === "text_start") {
                setPhase("responding");
              } else if (event.type === "text_delta") {
                roundText += event.delta;
                turn.phase = "responding";
                turn.answer = completedTextParts.length
                  ? `${completedTextParts.join("\n\n")}\n\n${roundText}`
                  : roundText;
                store.notify();
              } else if (event.type === "toolcall_start") {
                setPhase("reading");
              }
            }

            const response = await stream.result();
            recordUsage(response, model.provider, model.id);

            if (signal.aborted || response.stopReason === "aborted") {
              settle("cancelled");
              return;
            }
            if (response.stopReason === "error") {
              if (isContextOverflow(response, model.contextWindow)) {
                settle("error", response.errorMessage || "Context window exceeded.");
              } else {
                settle("error", response.errorMessage || "Request failed.");
              }
              return;
            }

            const finalRoundText = contentText(response.content).trim();
            if (finalRoundText) {
              completedTextParts.push(finalRoundText);
              turn.answer = completedTextParts.join("\n\n");
            }

            const toolCalls = response.content.filter(
              (block): block is ToolCall => block.type === "toolCall",
            );
            if (toolCalls.length === 0) {
              turnMessages.push(response);
              settle("complete", undefined, true);
              return;
            }
            if (response.stopReason === "length") {
              // Never execute truncated tool calls or replay dangling toolCall blocks.
              settle("complete", undefined, false);
              return;
            }
            if (isContextOverflow(response, model.contextWindow)) {
              settle("error", "Context window exceeded.");
              return;
            }

            messages.push(response);
            turnMessages.push(response);
            setPhase("reading");

            for (const call of toolCalls) {
              if (signal.aborted) {
                settle("cancelled");
                return;
              }
              const tool = allowedTools.get(call.name);
              const decl = declaredMap.get(call.name);
              let resultMessage: ToolResultMessage;
              if (!tool || !decl) {
                const permitted = allowedNames.length ? allowedNames.join(", ") : "none";
                resultMessage = {
                  role: "toolResult",
                  toolCallId: call.id,
                  toolName: call.name,
                  content: [
                    {
                      type: "text",
                      text: `Tool "${call.name}" is unavailable in /btw. Only read-only lookup tools (${permitted}) are permitted in side questions.`,
                    },
                  ],
                  isError: true,
                  timestamp: Date.now(),
                };
              } else {
                try {
                  const args = validateToolArguments(decl, call);
                  const result = await tool.execute(call.id, args, signal);
                  if (signal.aborted) {
                    settle("cancelled");
                    return;
                  }
                  resultMessage = {
                    role: "toolResult",
                    toolCallId: call.id,
                    toolName: call.name,
                    content: sanitizeToolContent(result.content, blockImages, supportsImages),
                    isError: false,
                    timestamp: Date.now(),
                  };
                } catch (error) {
                  if (signal.aborted) {
                    settle("cancelled");
                    return;
                  }
                  resultMessage = {
                    role: "toolResult",
                    toolCallId: call.id,
                    toolName: call.name,
                    content: [
                      {
                        type: "text",
                        text: error instanceof Error ? error.message : String(error),
                      },
                    ],
                    isError: true,
                    timestamp: Date.now(),
                  };
                }
              }
              messages.push(resultMessage);
              turnMessages.push(resultMessage);
            }

            if (signal.aborted) {
              settle("cancelled");
              return;
            }
            if (
              model.contextWindow > 0 &&
              estimateTranscriptTokens(messages) >= model.contextWindow
            ) {
              settle("error", "Side-question tool output exceeded the model context window.");
              return;
            }
          }
        } catch (error) {
          if (signal.aborted) {
            settle("cancelled");
            return;
          }
          settle("error", error instanceof Error ? error.message : String(error));
        }
      })();

      store.notify();
      return { topic, done };
    },
  };
}
