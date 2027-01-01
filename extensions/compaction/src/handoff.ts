import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
  type Api,
  type AssistantMessage,
  type ClientIdentity,
  contentText,
  type Message,
  type Model,
  type ModelsSimpleStreamOptions,
  normalizeContext,
  PI_ATTRIBUTION,
  retryAssistantCall,
  type TextContent,
  type ToolResultMessage,
  type Usage,
  uuidv7,
} from "@earendil-works/pi-ai";
import {
  type CompactionEntry,
  type CompactionResult,
  convertToLlm,
  type ExtensionAPI,
  type ExtensionContext,
  serializeConversation,
  type SessionBeforeCompactEvent,
  type ToolInfo,
  VERSION,
} from "@earendil-works/pi-coding-agent";

export type ExtensionSettings = ReturnType<ExtensionAPI["getSettings"]>;
import { type ArtifactRegion, reserveArtifactFile, resolveArtifactDirectory } from "./artifacts.ts";
import {
  computeFileLists,
  formatFileOperations,
  HANDOFF_METHOD,
  type HandoffCompactionDetails,
  hasValidHandoffGoal,
  isHandoffCompactionDetails,
  OVERFLOW_SUMMARIZATION_PROMPT,
  OVERFLOW_SUMMARIZATION_SYSTEM_PROMPT,
  OVERFLOW_UPDATE_SUMMARIZATION_PROMPT,
  renderHandoffPrompt,
  renderHandoffSummaryContext,
  TURN_PREFIX_SUMMARIZATION_PROMPT,
} from "./prompts.ts";
import { estimateCurrentProjectedTokens, HEAVY_TOOL_RESULT_MIN_TOKENS } from "./shake.ts";
import {
  compactShakeText,
  isAlreadyShakenText,
  shakeCompactFooter,
  shakePlaceholder,
} from "./shake-text.ts";

/** Hard ceiling on summary output tokens for non-Anthropic adapters (`DEFAULT_RESERVE_TOKENS`). */
export const MAX_SUMMARY_TOKENS = 16_384;

/** Minimum output headroom required to send a warm-prefix handoff request safely. */
export const MIN_HANDOFF_OUTPUT_HEADROOM_TOKENS = 2_048;

const CLIENT_IDENTITY: ClientIdentity = {
  userAgent: "detailed",
  version: VERSION,
  client: "pi-coding-agent",
  attribution: PI_ATTRIBUTION,
};

/**
 * Rewrite active handoff compaction summaries into oh-my-pi's `<handoff>`
 * working-memory framing. Shared by `pi.on("context")` and Warm-Prefix Handoff
 * request construction so Compaction #2+ matches the exact cached prefix.
 */
export function applyHandoffReplayFraming(
  messages: readonly AgentMessage[],
  latestCompaction: CompactionEntry | null,
): { changed: boolean; messages: AgentMessage[] } {
  if (!latestCompaction || !isHandoffCompactionDetails(latestCompaction.details)) {
    return { changed: false, messages: [...messages] };
  }

  let changed = false;
  const next = messages.map((message): AgentMessage => {
    if (message.role !== "compactionSummary") return message;
    changed = true;
    return {
      role: "user",
      content: [{ type: "text", text: renderHandoffSummaryContext(message.summary) }],
      timestamp: message.timestamp,
    };
  });

  return { changed, messages: next };
}

/**
 * Replicate `AgentSession._installHiddenDeclarationsProjection` when
 * `codemode.mode === "only"` so the side request's `SystemMessage` tool delta
 * sequence matches live turns byte-for-byte.
 */
export function filterCodemodeOnlyDeclarations(
  messages: readonly AgentMessage[],
  settings: ExtensionSettings,
  activeToolNames: readonly string[],
  allTools: readonly ToolInfo[],
): AgentMessage[] {
  if (settings.codemode?.mode !== "only" || !activeToolNames.includes("codemode")) {
    return [...messages];
  }

  const activeSet = new Set(activeToolNames);
  const hidden = new Set<string>();
  for (const tool of allTools) {
    if (tool.name === "codemode") continue;
    const exposure = tool.exposure ?? "direct";
    if (exposure === "direct" && activeSet.has(tool.name)) {
      hidden.add(tool.name);
    }
  }
  if (hidden.size === 0) return [...messages];

  return messages.map((message): AgentMessage => {
    if (message.role !== "system" || (!message.toolsAdded && !message.toolsRemoved)) {
      return message;
    }
    const { toolsAdded, toolsRemoved, ...rest } = message;
    const added = toolsAdded?.filter((tool) => !hidden.has(tool.name)) ?? [];
    const removed = toolsRemoved?.filter((tool) => !hidden.has(tool.name)) ?? [];
    return {
      ...rest,
      ...(added.length > 0 ? { toolsAdded: added } : {}),
      ...(removed.length > 0 ? { toolsRemoved: removed } : {}),
    };
  });
}

const IMAGE_DISABLED_NOTICE = "Image reading is disabled.";

/**
 * Convert `AgentMessage[]` to `Message[]` while matching Pi's `blockImages`
 * setting (`convertToLlmWithBlockImages` in `sdk.ts`).
 */
export function convertMessagesForLlm(
  messages: readonly AgentMessage[],
  blockImages: boolean,
): Message[] {
  const converted = convertToLlm([...messages]);
  if (!blockImages) return converted;

  return converted.map((msg): Message => {
    if (msg.role !== "user" && msg.role !== "toolResult") return msg;
    if (typeof msg.content === "string") return msg;
    if (!msg.content.some((block) => block.type === "image")) return msg;

    const filtered = msg.content
      .map((block) =>
        block.type === "image"
          ? ({ type: "text", text: IMAGE_DISABLED_NOTICE } satisfies TextContent)
          : block,
      )
      .filter(
        (block, index, array) =>
          !(
            block.type === "text" &&
            block.text === IMAGE_DISABLED_NOTICE &&
            index > 0 &&
            array[index - 1]?.type === "text" &&
            (array[index - 1] as TextContent).text === IMAGE_DISABLED_NOTICE
          ),
      );
    return { ...msg, content: filtered };
  });
}

export function shouldRetryHandoffWithAutoToolChoice(response: AssistantMessage): boolean {
  if (response.stopReason !== "error") return false;
  const message = response.errorMessage ?? "";
  return (
    /\btool_choice\b/i.test(message) && /\bauto\b/i.test(message) && /\bsupported\b/i.test(message)
  );
}

function extractTextOnly(response: AssistantMessage): string {
  return response.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

function preservesAnthropicThinkingCacheKey(model: Model<Api>): boolean {
  return (
    model.api === "anthropic-messages" ||
    model.api === "bedrock-converse-stream" ||
    model.provider === "anthropic"
  );
}

function combineUsage(left: Usage, right: Usage): Usage {
  return {
    input: left.input + right.input,
    output: left.output + right.output,
    cacheRead: left.cacheRead + right.cacheRead,
    cacheWrite: left.cacheWrite + right.cacheWrite,
    totalTokens: left.totalTokens + right.totalTokens,
    cost: {
      input: left.cost.input + right.cost.input,
      output: left.cost.output + right.cost.output,
      cacheRead: left.cost.cacheRead + right.cost.cacheRead,
      cacheWrite: left.cost.cacheWrite + right.cost.cacheWrite,
      total: left.cost.total + right.cost.total,
    },
  };
}

export interface HandoffRunDependencies {
  readonly settings: ExtensionSettings;
  readonly activeTools: readonly string[];
  readonly allTools: readonly ToolInfo[];
}

/**
 * Execute oh-my-pi's Warm-Prefix Handoff generation over the live session
 * projection. Returns `undefined` when the input cannot fit or the response fails
 * validation (allowing seamless fallback to Pi's default compaction). Throws on
 * explicit `signal` cancellation so user `Esc` aborts immediately.
 */
export async function runWarmPrefixHandoff(
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  deps: HandoffRunDependencies,
): Promise<CompactionResult<HandoffCompactionDetails> | undefined> {
  const { signal, preparation, branchEntries, customInstructions } = event;
  signal.throwIfAborted();

  const model = ctx.model;
  if (!model) return undefined;

  const projection = ctx.sessionManager.buildSessionProjection();
  const handoffPromptText = renderHandoffPrompt(customInstructions);
  const promptTokens = Math.ceil(handoffPromptText.length / 4);
  const currentTokens = estimateCurrentProjectedTokens(projection.entries, branchEntries);

  if (
    model.contextWindow > 0 &&
    currentTokens + promptTokens + MIN_HANDOFF_OUTPUT_HEADROOM_TOKENS > model.contextWindow
  ) {
    return undefined;
  }

  const latestCompaction = getLatestBranchCompaction(branchEntries);
  const withHandoffReplay = applyHandoffReplayFraming(
    projection.messages,
    latestCompaction,
  ).messages;
  const withLoadout = filterCodemodeOnlyDeclarations(
    withHandoffReplay,
    deps.settings,
    deps.activeTools,
    deps.allTools,
  );

  const trailingPrompt: AgentMessage = {
    role: "user",
    content: [{ type: "text", text: handoffPromptText }],
    timestamp: Date.now(),
  };

  const blockImages = deps.settings.images?.blockImages === true;
  const llmMessages = convertMessagesForLlm([...withLoadout, trailingPrompt], blockImages);
  const llmContext = normalizeContext({ messages: llmMessages });

  const thinkingLevel: ThinkingLevel | undefined =
    model.reasoning && ctx.thinkingLevel && ctx.thinkingLevel !== "off"
      ? ctx.thinkingLevel
      : undefined;

  const cappedMaxTokens =
    !preservesAnthropicThinkingCacheKey(model) && model.maxTokens > MAX_SUMMARY_TOKENS
      ? MAX_SUMMARY_TOKENS
      : undefined;

  const baseOptions: ModelsSimpleStreamOptions = {
    sessionId: ctx.sessionManager.getSessionId(),
    transport: "sse",
    disableContinuation: true,
    toolChoice: "none",
    identity: CLIENT_IDENTITY,
    signal,
    ...(thinkingLevel !== undefined ? { reasoning: thinkingLevel } : {}),
    ...(cappedMaxTokens !== undefined ? { maxTokens: cappedMaxTokens } : {}),
    ...(deps.settings.thinkingBudgets ? { thinkingBudgets: deps.settings.thinkingBudgets } : {}),
  };

  let response: AssistantMessage;
  try {
    response = await ctx.modelRegistry.streamSimple(model, llmContext, baseOptions).result();
    if (shouldRetryHandoffWithAutoToolChoice(response) && !signal.aborted) {
      response = await ctx.modelRegistry
        .streamSimple(model, llmContext, { ...baseOptions, toolChoice: "auto" })
        .result();
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && /aborted|cancelled/i.test(error.message) && signal.aborted) {
      throw error;
    }
    return undefined;
  }

  signal.throwIfAborted();
  if (response.stopReason === "aborted") {
    throw new Error("Compaction cancelled");
  }
  if (response.stopReason === "error" || response.stopReason === "length") {
    return undefined;
  }

  const documentText = extractTextOnly(response);
  if (!documentText || !hasValidHandoffGoal(documentText)) {
    return undefined;
  }

  const { readFiles, modifiedFiles } = computeFileLists(preparation.fileOps);
  const summary = documentText + formatFileOperations(readFiles, modifiedFiles);

  return {
    summary,
    firstKeptEntryId: preparation.firstKeptEntryId,
    tokensBefore: preparation.tokensBefore,
    usage: response.usage,
    details: {
      method: HANDOFF_METHOD,
      readFiles,
      modifiedFiles,
    },
  };
}

function getLatestBranchCompaction(
  branchEntries: readonly { type: string }[],
): CompactionEntry | null {
  for (let i = branchEntries.length - 1; i >= 0; i--) {
    const entry = branchEntries[i];
    if (entry && entry.type === "compaction") {
      return entry as CompactionEntry;
    }
  }
  return null;
}

interface TrimmedMessagesResult {
  readonly messages: AgentMessage[];
  readonly regions: ArtifactRegion[];
  readonly builders: Array<(artifactPath: string | undefined) => void>;
}

function prepareTrimmedMessagesForOverflow(
  messages: readonly AgentMessage[],
  aggressiveElide: boolean,
): TrimmedMessagesResult {
  const cloned = structuredClone(messages) as AgentMessage[];
  const regions: ArtifactRegion[] = [];
  const builders: Array<(artifactPath: string | undefined) => void> = [];

  for (const msg of cloned) {
    if (msg.role !== "toolResult") continue;
    const toolMsg = msg as ToolResultMessage;
    const texts: string[] = [];
    for (const block of toolMsg.content) {
      if (block.type === "text" && block.text.length > 0) texts.push(block.text);
    }
    const fullText = texts.join("\n");
    const tokens = Math.ceil(fullText.length / 4);
    if (tokens < HEAVY_TOOL_RESULT_MIN_TOKENS || isAlreadyShakenText(fullText)) continue;

    regions.push({
      label: toolMsg.toolName,
      tokens,
      originalText: fullText,
    });
    const regionNumber = regions.length;
    const images = toolMsg.content.filter((b) => b.type === "image");

    builders.push((artifactPath) => {
      let replacementText: string | undefined;
      if (!aggressiveElide) {
        replacementText = compactShakeText(fullText, {
          footer: (omitted) => shakeCompactFooter(omitted, tokens, regionNumber, artifactPath),
        });
      }
      replacementText ??= shakePlaceholder(tokens, regionNumber, artifactPath);
      toolMsg.content = [...images, { type: "text", text: replacementText }];
    });
  }

  return { messages: cloned, regions, builders };
}

async function runStandaloneSummaryCall(
  promptText: string,
  model: Model<Api>,
  ctx: ExtensionContext,
  settings: ExtensionSettings,
  signal: AbortSignal,
): Promise<{ text: string; usage: Usage }> {
  const context = normalizeContext({
    systemPrompt: OVERFLOW_SUMMARIZATION_SYSTEM_PROMPT,
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: promptText }],
        timestamp: Date.now(),
      },
    ],
  });

  const thinkingLevel: ThinkingLevel | undefined =
    model.reasoning && ctx.thinkingLevel && ctx.thinkingLevel !== "off"
      ? ctx.thinkingLevel
      : undefined;
  const maxTokens =
    model.maxTokens > 0 ? Math.min(MAX_SUMMARY_TOKENS, model.maxTokens) : MAX_SUMMARY_TOKENS;

  const options: ModelsSimpleStreamOptions = {
    sessionId: uuidv7(),
    cacheRetention: "none",
    disableContinuation: true,
    maxTokens,
    identity: CLIENT_IDENTITY,
    signal,
    ...(thinkingLevel !== undefined ? { reasoning: thinkingLevel } : {}),
  };

  const rawRetry = settings.retry;
  const retryPolicy = rawRetry
    ? {
        enabled: rawRetry.enabled ?? true,
        maxRetries: rawRetry.maxRetries ?? 3,
        baseDelayMs: rawRetry.baseDelayMs ?? 2_000,
        ...(rawRetry.maxAgentDelayMs !== undefined
          ? { maxAgentDelayMs: rawRetry.maxAgentDelayMs }
          : {}),
      }
    : undefined;
  const response = await retryAssistantCall(
    () => ctx.modelRegistry.streamSimple(model, context, options).result(),
    retryPolicy,
    signal,
  );

  signal.throwIfAborted();
  if (response.stopReason === "aborted") {
    throw new Error("Compaction cancelled");
  }
  if (response.stopReason === "error") {
    throw new Error(response.errorMessage || "Overflow summarization failed");
  }
  if (response.stopReason === "length") {
    throw new Error("Overflow summarization hit token cap");
  }
  if (response.content.some((block) => block.type === "toolCall")) {
    throw new Error("Overflow summarization attempted to call a tool");
  }

  const text = contentText(response.content).trim();
  if (!text) {
    throw new Error("Overflow summarization returned empty output");
  }
  return { text, usage: response.usage };
}

/**
 * Overflow rescue (`reason === "overflow"`): trim heavy `toolResult`s (`>= 400`
 * tokens) inside `messagesToSummarize` (and `turnPrefixMessages` on split turns)
 * in memory, persist their originals to a session recovery `.log` artifact, and
 * generate a structured checkpoint summary so oversized tool outputs cannot make
 * the recovery summarization call itself overflow.
 *
 * Returns `undefined` when there are no heavy tool results to trim (delegating
 * directly to Pi's default summarizer) or on non-abort failure.
 */
export async function runOverflowTrimmedSummary(
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  settings: ExtensionSettings,
): Promise<CompactionResult | undefined> {
  const { signal, preparation, customInstructions } = event;
  signal.throwIfAborted();

  const model = ctx.model;
  if (!model) return undefined;

  const historyPrep = prepareTrimmedMessagesForOverflow(preparation.messagesToSummarize, false);
  const prefixPrep = preparation.isSplitTurn
    ? prepareTrimmedMessagesForOverflow(preparation.turnPrefixMessages, false)
    : { messages: [], regions: [], builders: [] };

  const totalRegions = [...historyPrep.regions, ...prefixPrep.regions];
  if (totalRegions.length === 0) {
    // Nothing oversized to trim; let Pi's native summarizer handle it directly.
    return undefined;
  }

  // Re-number prefix regions so one shared `<N>.log` artifact holds all trimmed blocks.
  let artifactPath: string | undefined;
  const artifactDir = resolveArtifactDirectory({
    sessionFile: ctx.sessionManager.getSessionFile(),
    sessionId: ctx.sessionManager.getSessionId(),
  });
  let reserved: Awaited<ReturnType<typeof reserveArtifactFile>> | undefined;
  try {
    reserved = await reserveArtifactFile(artifactDir);
    await reserved.commit(totalRegions);
    artifactPath = reserved.path;
  } catch {
    await reserved?.discard();
    artifactPath = undefined;
  }

  for (const build of historyPrep.builders) build(artifactPath);

  if (prefixPrep.regions.length > 0) {
    const offset = historyPrep.regions.length;
    let localIdx = 0;
    for (const msg of prefixPrep.messages) {
      if (msg.role !== "toolResult") continue;
      const region = prefixPrep.regions[localIdx];
      if (!region) continue;
      const toolMsg = msg as ToolResultMessage;
      const texts = toolMsg.content
        .filter((b): b is TextContent => b.type === "text" && b.text.length > 0)
        .map((b) => b.text)
        .join("\n");
      const tokens = Math.ceil(texts.length / 4);
      if (tokens < HEAVY_TOOL_RESULT_MIN_TOKENS || isAlreadyShakenText(texts)) continue;
      const globalRegion = offset + localIdx + 1;
      localIdx++;
      const images = toolMsg.content.filter((b) => b.type === "image");
      const compacted =
        compactShakeText(texts, {
          footer: (omitted) => shakeCompactFooter(omitted, tokens, globalRegion, artifactPath),
        }) ?? shakePlaceholder(tokens, globalRegion, artifactPath);
      toolMsg.content = [...images, { type: "text", text: compacted }];
    }
  }

  // If serialized input is still near/over 75% of model window, escalate to 1-line placeholders.
  const blockImages = settings.images?.blockImages === true;
  let serializedHistory =
    historyPrep.messages.length > 0
      ? serializeConversation(convertMessagesForLlm(historyPrep.messages, blockImages))
      : "";

  if (
    model.contextWindow > 0 &&
    Math.ceil(serializedHistory.length / 4) > Math.floor(model.contextWindow * 0.7)
  ) {
    const aggressive = prepareTrimmedMessagesForOverflow(preparation.messagesToSummarize, true);
    for (const build of aggressive.builders) build(artifactPath);
    serializedHistory =
      aggressive.messages.length > 0
        ? serializeConversation(convertMessagesForLlm(aggressive.messages, blockImages))
        : "";
  }

  try {
    let summaryText: string;
    let summaryUsage: Usage;

    if (preparation.isSplitTurn && prefixPrep.messages.length > 0) {
      let historyText = preparation.previousSummary ?? "No prior history.";
      let historyUsage: Usage | undefined;

      if (historyPrep.messages.length > 0) {
        const prompt = buildOverflowHistoryPrompt(
          serializedHistory,
          preparation.previousSummary,
          customInstructions,
        );
        const res = await runStandaloneSummaryCall(prompt, model, ctx, settings, signal);
        historyText = res.text;
        historyUsage = res.usage;
      }

      const serializedPrefix = serializeConversation(
        convertMessagesForLlm(prefixPrep.messages, blockImages),
      );
      let prefixPrompt = `# Conversation\n${serializedPrefix}\n\n# Instructions\n${TURN_PREFIX_SUMMARIZATION_PROMPT}`;
      if (customInstructions?.trim()) {
        prefixPrompt += `\n\nAdditional focus: ${customInstructions.trim()}`;
      }
      const prefixRes = await runStandaloneSummaryCall(prefixPrompt, model, ctx, settings, signal);
      summaryText = `${historyText}\n\n---\n\n**Turn Context (split turn):**\n\n${prefixRes.text}`;
      summaryUsage = historyUsage ? combineUsage(historyUsage, prefixRes.usage) : prefixRes.usage;
    } else {
      const prompt = buildOverflowHistoryPrompt(
        serializedHistory,
        preparation.previousSummary,
        customInstructions,
      );
      const res = await runStandaloneSummaryCall(prompt, model, ctx, settings, signal);
      summaryText = res.text;
      summaryUsage = res.usage;
    }

    const { readFiles, modifiedFiles } = computeFileLists(preparation.fileOps);
    summaryText += formatFileOperations(readFiles, modifiedFiles);

    return {
      summary: summaryText,
      firstKeptEntryId: preparation.firstKeptEntryId,
      tokensBefore: preparation.tokensBefore,
      usage: summaryUsage,
      details: { readFiles, modifiedFiles },
    };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && /aborted|cancelled/i.test(error.message) && signal.aborted) {
      throw error;
    }
    return undefined;
  }
}

function buildOverflowHistoryPrompt(
  conversationText: string,
  previousSummary: string | undefined,
  customInstructions: string | undefined,
): string {
  let basePrompt = previousSummary
    ? OVERFLOW_UPDATE_SUMMARIZATION_PROMPT
    : OVERFLOW_SUMMARIZATION_PROMPT;
  if (customInstructions?.trim()) {
    basePrompt = `${basePrompt}\n\nAdditional focus: ${customInstructions.trim()}`;
  }
  let promptText = `<conversation>\n${conversationText}\n</conversation>\n\n`;
  if (previousSummary) {
    promptText += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`;
  }
  promptText += basePrompt;
  return promptText;
}
