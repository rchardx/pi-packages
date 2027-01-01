import {
  type AssistantMessage,
  contentText,
  createInitialSystemMessage,
  getCurrentTools,
  isContextOverflow,
  type Message,
  type ToolCall,
  type ToolResultMessage,
  validateToolArguments,
} from "@earendil-works/pi-ai";
import {
  calculateContextTokens,
  createReadOnlyTools,
  type ExtensionAPI,
  type ExtensionCommandContext,
  estimateTokens,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  projectRequestMessage,
  projectSessionPrefix,
  streamRequest,
} from "../../../shared/agents/request.ts";
import {
  type BtwPhase,
  type BtwStatus,
  type BtwStore,
  type BtwTopic,
  topicHistory,
} from "./store.ts";

function renderBtwPrompt(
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

function loadout(pi: ExtensionAPI, ctx: ExtensionCommandContext) {
  const hidden = ctx.getSystemPromptOptions().hiddenTools ?? [];
  const active = new Set(pi.getActiveTools());
  const visible = pi.getAllTools().filter(({ name }) => active.has(name) && !hidden.includes(name));
  const builtins = new Set(
    visible.filter((tool) => tool.sourceInfo.source === "builtin").map((tool) => tool.name),
  );
  return { hidden, visible, builtins };
}

function prepareLookups(pi: ExtensionAPI, ctx: ExtensionCommandContext, settings: SettingsManager) {
  const { hidden, visible, builtins } = loadout(pi, ctx);
  const prefix = projectSessionPrefix(ctx, hidden);
  // Shell and extension messages can precede Pi's first system message.
  if (!prefix.some((message) => message.role === "system")) {
    const tools = visible.map(({ name, description, parameters }) => ({
      name,
      description,
      parameters,
    }));
    const initial = createInitialSystemMessage(ctx.getSystemPrompt(), tools);
    if (initial) prefix.push(initial);
  }

  // Transcript declarations preserve the prefix. Only current built-ins can run locally.
  const declared = new Set(getCurrentTools(prefix).map((tool) => tool.name));
  const lookups = createReadOnlyTools(ctx.cwd, {
    read: { autoResizeImages: settings.getImageAutoResize() },
  }).filter((tool) => declared.has(tool.name) && builtins.has(tool.name));

  async function lookup(call: ToolCall, signal: AbortSignal): Promise<ToolResultMessage> {
    const result = {
      role: "toolResult" as const,
      toolCallId: call.id,
      toolName: call.name,
    };
    try {
      const tool = lookups.find((candidate) => candidate.name === call.name);
      // The main turn may revoke access while the side request is streaming.
      if (!tool || !loadout(pi, ctx).builtins.has(call.name)) {
        throw new Error(
          `Tool "${call.name}" is unavailable in /btw. Only read-only lookups are allowed.`,
        );
      }
      const args = validateToolArguments(tool, call);
      const { content } = await tool.execute(call.id, args, signal);
      return { ...result, content, isError: false, timestamp: Date.now() };
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      return { ...result, content: [{ type: "text", text }], isError: true, timestamp: Date.now() };
    }
  }

  return { prefix, names: lookups.map((tool) => tool.name), lookup };
}

export type BtwRunner = (
  ctx: ExtensionCommandContext,
  question: string,
  existing?: BtwTopic,
) => BtwTopic;

export function createBtwRunner(
  pi: ExtensionAPI,
  store: BtwStore,
  getInFlightText: () => string | undefined,
  isSessionClosed: () => boolean,
): BtwRunner {
  function recordUsage({ provider, model, usage }: AssistantMessage) {
    if (isSessionClosed() || !(calculateContextTokens(usage) || usage.cost.total)) return;
    pi.appendUsage({ kind: "btw", provider, model, usage });
  }

  return (ctx, question, existing) => {
    const model = ctx.model;
    if (!model) throw new Error("Select a model before running /btw.");

    const settings = SettingsManager.inMemory(pi.getSettings());
    const { prefix, names, lookup } = prepareLookups(pi, ctx, settings);
    const working = !ctx.isIdle();
    const text = renderBtwPrompt(question, {
      working,
      inFlightText: working ? getInFlightText() : undefined,
      allowedTools: names,
    });
    const history = existing ? topicHistory(existing, model) : [];
    const { topic, turn, controller } = store.beginTurn(question, existing);
    const { signal } = controller;
    const messages: Message[] = [
      ...prefix,
      ...history,
      { role: "user", content: [{ type: "text", text }], timestamp: turn.startedAt },
    ];

    const estimate = (message: Message) => estimateTokens(projectRequestMessage(message, settings));

    function setPhase(phase: BtwPhase) {
      if (turn.phase === phase) return;
      turn.phase = phase;
      store.notify();
    }

    const run = async (): Promise<Exclude<BtwStatus, "running" | "error">> => {
      while (true) {
        signal.throwIfAborted();
        setPhase("thinking");
        const stream = streamRequest(ctx, model, messages, settings, signal);
        const prior = turn.answer;
        // Each event describes the whole round so far. An empty error can follow visible text.
        function updateAnswer(message: AssistantMessage) {
          const text = contentText(message.content).trim();
          if (text) turn.answer = prior ? `${prior}\n\n${text}` : text;
        }
        for await (const event of stream) {
          if (signal.aborted) break;
          if (event.type === "thinking_start") {
            setPhase("thinking");
          } else if (event.type === "text_start") {
            setPhase("responding");
          } else if (event.type === "text_delta") {
            updateAnswer(event.partial);
            store.notify();
          } else if (event.type === "toolcall_start") {
            setPhase("reading");
          }
        }
        const response = await stream.result();
        recordUsage(response);
        if (signal.aborted || response.stopReason === "aborted") return "cancelled";
        updateAnswer(response);

        const contextWindow =
          model.api === "pi-virtual"
            ? ctx.modelRegistry.find(response.provider, response.model)?.contextWindow
            : model.contextWindow;
        if (isContextOverflow(response, contextWindow)) {
          throw new Error(response.errorMessage || "Context window exceeded.");
        }
        if (response.stopReason === "error")
          throw new Error(response.errorMessage || "Request failed.");
        if (response.stopReason === "length") return "truncated";

        messages.push(response);
        const calls = response.content.filter((block) => block.type === "toolCall");
        if (!calls.length) {
          if (response.stopReason !== "stop")
            throw new Error(`Unexpected response: ${response.stopReason}`);
          return "complete";
        }
        setPhase("reading");
        // Usage covers the full request and response. Only fresh tool results are uncounted.
        let tokens =
          calculateContextTokens(response.usage) ||
          messages.reduce((total, message) => total + estimate(message), 0);
        for (const call of calls) {
          signal.throwIfAborted();
          const result = await lookup(call, signal);
          signal.throwIfAborted();
          messages.push(result);
          tokens += estimate(result);
          if (contextWindow && tokens >= contextWindow) {
            throw new Error("Side-question tool output exceeded the model context window.");
          }
        }
      }
    };

    void run()
      .then(
        (status) => {
          turn.status = status;
          if (status === "complete" && model.api !== "pi-virtual") {
            topic.replay = messages.slice(prefix.length);
          }
        },
        (error) => {
          turn.status = signal.aborted ? "cancelled" : "error";
          if (!signal.aborted) turn.error = error instanceof Error ? error.message : String(error);
        },
      )
      .finally(() => {
        delete turn.phase;
        turn.finishedAt = Date.now();
        store.finishRequest(controller);
        store.notify();
      });
    store.notify();
    return topic;
  };
}
