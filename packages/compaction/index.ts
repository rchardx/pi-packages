import {
  type BoundaryState,
  type CompactionEntryDraft,
  compact,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import {
  COMPACTION_CONFIG_CHANGED_EVENT,
  formatTokenCount,
  getCompactionConfigPath,
  loadConfig,
  parseThresholdInput,
  resolveCappedThresholdTokens,
  resolveEffectiveThresholdTokens,
  resolveModelCompactionSettings,
  saveConfig,
} from "./src/config.ts";
import {
  estimateProjectedTokens,
  findLastAssistantStopReason,
  hasNonZeroUsage,
  prepareBranchCompaction,
  SUBAGENT_CHILD_ENV,
  SWARM_WORKER_ENV,
} from "./src/prepare.ts";

export const MAX_CONSECUTIVE_FAILURES = 3;

const COMPLETION_PRESETS: readonly { value: string; description: string }[] = [
  { value: "off", description: "Disable global threshold (use model context window)" },
  { value: "400k", description: "Compact above 400,000 tokens" },
  { value: "200k", description: "Compact above 200,000 tokens" },
  { value: "600k", description: "Compact above 600,000 tokens" },
];

export function completeAutocompactArgs(prefix: string): AutocompleteItem[] | null {
  const trimmedStart = prefix.trimStart();
  if (/\s/u.test(trimmedStart)) return null;
  const query = trimmedStart.toLowerCase();
  const items = COMPLETION_PRESETS.filter((preset) => preset.value.startsWith(query)).map(
    (preset) => ({
      value: preset.value,
      label: preset.value,
      description: preset.description,
    }),
  );
  return items.length > 0 ? items : null;
}

export function formatAutocompactStatus(options: {
  thresholdTokens: number | null;
  autoCompactEnabled: boolean;
  reserveTokens: number;
  contextWindow?: number;
  currentTokens?: number | null;
}): string {
  const { thresholdTokens, autoCompactEnabled, reserveTokens, contextWindow, currentTokens } =
    options;
  const disabledNote = autoCompactEnabled ? "" : " · auto-compaction disabled in Pi settings";
  const currentNote =
    currentTokens !== undefined && currentTokens !== null
      ? `; current ${formatTokenCount(currentTokens)}`
      : "";

  if (thresholdTokens === null) {
    if (contextWindow && contextWindow > 0) {
      const nativeTrigger = Math.max(0, contextWindow - reserveTokens);
      return (
        `Autocompact threshold: off (native trigger ${formatTokenCount(nativeTrigger)} ` +
        `on ${formatTokenCount(contextWindow)} window${currentNote})${disabledNote}`
      );
    }
    return `Autocompact threshold: off (using model context window)${disabledNote}`;
  }

  const configuredDisplay = `${formatTokenCount(thresholdTokens)} (${thresholdTokens.toLocaleString("en-US")} tokens)`;
  if (!contextWindow || contextWindow <= 0) {
    return `Autocompact threshold: ${configuredDisplay}${disabledNote}`;
  }

  const effective = resolveEffectiveThresholdTokens(contextWindow, reserveTokens, thresholdTokens);
  const capped = resolveCappedThresholdTokens(contextWindow, reserveTokens, thresholdTokens);
  const detail =
    capped !== null
      ? `effective trigger ${formatTokenCount(effective)} on ${formatTokenCount(contextWindow)} window`
      : `effective trigger ${formatTokenCount(effective)} capped by ${formatTokenCount(contextWindow)} model window`;
  return `Autocompact threshold: ${configuredDisplay} (${detail}${currentNote})${disabledNote}`;
}

function isPersistentInteractiveMode(mode: ExtensionContext["mode"]): boolean {
  return mode === "tui" || mode === "rpc";
}

export default function compactionExtension(pi: ExtensionAPI) {
  let disposed = false;
  let consecutiveFailures = 0;
  let lastAttemptedLeafId: string | null | undefined;
  let pendingManualLeafId: string | null | undefined;

  const resetSessionGuards = () => {
    consecutiveFailures = 0;
    lastAttemptedLeafId = undefined;
    pendingManualLeafId = undefined;
  };

  pi.on("session_start", () => {
    disposed = false;
    resetSessionGuards();
  });

  pi.on("session_shutdown", () => {
    disposed = true;
    pendingManualLeafId = undefined;
  });

  pi.on("session_compact", () => {
    consecutiveFailures = 0;
    pendingManualLeafId = undefined;
  });

  pi.on("session_compact_failed", (event) => {
    if (pendingManualLeafId !== undefined) {
      pendingManualLeafId = undefined;
      if (!event.aborted) {
        consecutiveFailures++;
      }
    }
  });

  const tryBoundaryCompaction = async (
    event: BoundaryState,
    ctx: ExtensionContext,
  ): Promise<{ entries: BoundaryState["entries"] } | undefined> => {
    if (
      disposed ||
      event.outcome !== "completed" ||
      ctx.signal?.aborted ||
      consecutiveFailures >= MAX_CONSECUTIVE_FAILURES ||
      event.entries.some((entry) => entry.type === "compaction")
    ) {
      return undefined;
    }

    const model = ctx.model;
    if (!model) return undefined;

    const leafId = ctx.sessionManager.getLeafId();
    if (leafId !== null && leafId === lastAttemptedLeafId) return undefined;

    const settings = pi.getSettings();
    const compactionSettings = resolveModelCompactionSettings(settings, model);
    if (!compactionSettings.enabled) return undefined;

    let thresholdTokens: number | null;
    try {
      thresholdTokens = (await loadConfig()).thresholdTokens;
    } catch {
      return undefined;
    }
    if (thresholdTokens === null || disposed || ctx.signal?.aborted) return undefined;

    const contextWindow = ctx.getContextUsage()?.contextWindow ?? model.contextWindow ?? 0;
    const cappedThreshold = resolveCappedThresholdTokens(
      contextWindow,
      compactionSettings.reserveTokens,
      thresholdTokens,
    );
    if (cappedThreshold === null) return undefined;

    const persistedBranch = ctx.sessionManager.getBranch();
    const hasDraftContextEdit = event.entries.some((entry) => entry.type === "context_edit");
    const currentTokens = estimateProjectedTokens(
      event.context.contextEntries,
      event.context.contextMessages,
      persistedBranch,
      hasDraftContextEdit,
    );
    if (currentTokens <= cappedThreshold) return undefined;

    const preparation = prepareBranchCompaction(persistedBranch, compactionSettings);
    if (!preparation) return undefined;

    lastAttemptedLeafId = leafId;
    const retry = settings.retry
      ? {
          enabled: settings.retry.enabled ?? true,
          maxRetries: settings.retry.maxRetries ?? 3,
          baseDelayMs: settings.retry.baseDelayMs ?? 2000,
          ...(settings.retry.maxAgentDelayMs !== undefined
            ? { maxAgentDelayMs: settings.retry.maxAgentDelayMs }
            : {}),
        }
      : { enabled: true, maxRetries: 3, baseDelayMs: 2000 };

    if (ctx.mode === "tui") {
      ctx.ui.setWorkingMessage("Auto-compacting context...");
    }
    try {
      const thinkingLevel = ctx.thinkingLevel ?? pi.getThinkingLevel();
      const result = await compact(
        preparation,
        model,
        undefined,
        undefined,
        undefined,
        ctx.signal,
        thinkingLevel,
        (targetModel, context, options) =>
          ctx.modelRegistry.streamSimple(targetModel, context, options),
        undefined,
        retry,
      );
      if (ctx.signal?.aborted || disposed) return undefined;

      consecutiveFailures = 0;
      if (
        process.env[SUBAGENT_CHILD_ENV] === "1" &&
        result.usage &&
        hasNonZeroUsage(result.usage)
      ) {
        const lastAssistant = [...persistedBranch]
          .reverse()
          .find((entry) => entry.type === "message" && entry.message.role === "assistant");
        const usageProvider =
          lastAssistant?.type === "message" && lastAssistant.message.role === "assistant"
            ? lastAssistant.message.provider
            : model.provider;
        const usageModel =
          lastAssistant?.type === "message" && lastAssistant.message.role === "assistant"
            ? (lastAssistant.message.responseModel ?? lastAssistant.message.model)
            : model.id;
        pi.appendUsage({
          kind: "compaction",
          provider: usageProvider,
          model: usageModel,
          usage: result.usage,
        });
      }

      const draft: CompactionEntryDraft = {
        type: "compaction",
        summary: result.summary,
        firstKeptEntryId: result.firstKeptEntryId,
        ...(result.details !== undefined ? { details: result.details } : {}),
        ...(result.usage !== undefined ? { usage: result.usage } : {}),
      };
      return { entries: [...event.entries, draft] };
    } catch (error) {
      if (ctx.signal?.aborted || disposed) return undefined;
      consecutiveFailures++;
      if (isPersistentInteractiveMode(ctx.mode)) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`Auto-compaction failed: ${message}`, "error");
      }
      return undefined;
    } finally {
      if (ctx.mode === "tui") {
        ctx.ui.setWorkingMessage();
      }
    }
  };

  // Mid-turn compaction between tool-loop steps (covers tui, rpc, print, json, subagents, swarm).
  pi.on("turn_end", async (event, ctx) => {
    if (!event.continue && !event.context.canContinue) return undefined;
    return await tryBoundaryCompaction(event, ctx);
  });

  // Pre-settle compaction when another handler continues the run or in persistent swarm workers.
  pi.on("agent_before_settle", async (event, ctx) => {
    if (!event.continue && !process.env[SWARM_WORKER_ENV]) return undefined;
    return await tryBoundaryCompaction(event, ctx);
  });

  // Idle post-run compaction in persistent tui/rpc sessions via Pi's native compaction UI/pipeline.
  pi.on("agent_settled", (event, ctx) => {
    if (event.aborted || !isPersistentInteractiveMode(ctx.mode)) return;
    const sessionId = ctx.sessionManager.getSessionId();
    setImmediate(() => {
      void (async () => {
        if (
          disposed ||
          !ctx.isIdle() ||
          ctx.hasPendingMessages() ||
          ctx.sessionManager.getSessionId() !== sessionId ||
          consecutiveFailures >= MAX_CONSECUTIVE_FAILURES
        ) {
          return;
        }
        const model = ctx.model;
        if (!model) return;

        const leafId = ctx.sessionManager.getLeafId();
        if (leafId !== null && leafId === lastAttemptedLeafId) return;

        const compactionSettings = resolveModelCompactionSettings(pi.getSettings(), model);
        if (!compactionSettings.enabled) return;

        let thresholdTokens: number | null;
        try {
          thresholdTokens = (await loadConfig()).thresholdTokens;
        } catch {
          return;
        }
        if (
          thresholdTokens === null ||
          disposed ||
          !ctx.isIdle() ||
          ctx.hasPendingMessages() ||
          ctx.sessionManager.getSessionId() !== sessionId ||
          ctx.sessionManager.getLeafId() !== leafId
        ) {
          return;
        }

        const usage = ctx.getContextUsage();
        if (!usage || usage.tokens === null) return;

        const cappedThreshold = resolveCappedThresholdTokens(
          usage.contextWindow,
          compactionSettings.reserveTokens,
          thresholdTokens,
        );
        if (cappedThreshold === null || usage.tokens <= cappedThreshold) return;

        const branch = ctx.sessionManager.getBranch();
        const lastStopReason = findLastAssistantStopReason(branch);
        if (lastStopReason === "error" || lastStopReason === "aborted") return;
        if (!prepareBranchCompaction(branch, compactionSettings)) return;

        lastAttemptedLeafId = leafId;
        pendingManualLeafId = leafId;
        ctx.compact();
      })();
    });
  });

  pi.registerCommand("autocompact", {
    description: "Show or set the global context compaction threshold (<tokens>|off)",
    getArgumentCompletions: (prefix) => completeAutocompactArgs(prefix),
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      const configPath = getCompactionConfigPath();

      if (trimmed === "") {
        try {
          const config = await loadConfig(configPath);
          const compactionSettings = resolveModelCompactionSettings(pi.getSettings(), ctx.model);
          const usage = ctx.getContextUsage();
          const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow;
          ctx.ui.notify(
            formatAutocompactStatus({
              thresholdTokens: config.thresholdTokens,
              autoCompactEnabled: compactionSettings.enabled,
              reserveTokens: compactionSettings.reserveTokens,
              ...(contextWindow !== undefined ? { contextWindow } : {}),
              ...(usage !== undefined ? { currentTokens: usage.tokens } : {}),
            }),
            "info",
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(message, "error");
        }
        return;
      }

      let nextConfig: { thresholdTokens: number | null };
      try {
        nextConfig = parseThresholdInput(trimmed);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(message, "error");
        return;
      }

      try {
        const saved = await saveConfig(nextConfig, configPath);
        resetSessionGuards();
        pi.events.emit(COMPACTION_CONFIG_CHANGED_EVENT, saved);
        const compactionSettings = resolveModelCompactionSettings(pi.getSettings(), ctx.model);
        const usage = ctx.getContextUsage();
        const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow;
        ctx.ui.notify(
          formatAutocompactStatus({
            thresholdTokens: saved.thresholdTokens,
            autoCompactEnabled: compactionSettings.enabled,
            reserveTokens: compactionSettings.reserveTokens,
            ...(contextWindow !== undefined ? { contextWindow } : {}),
            ...(usage !== undefined ? { currentTokens: usage.tokens } : {}),
          }),
          "info",
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(message, "error");
      }
    },
  });
}
