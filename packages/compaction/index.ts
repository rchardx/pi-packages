import {
  type CompactionEntryDraft,
  compact,
  type ExtensionAPI,
  SettingsManager,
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
import { estimateProjectedTokens, prepareBranchCompaction } from "./src/prepare.ts";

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

export default function compactionExtension(pi: ExtensionAPI) {
  let consecutiveFailures = 0;
  const resetFailures = () => {
    consecutiveFailures = 0;
  };
  pi.on("session_start", resetFailures);
  pi.on("session_compact", resetFailures);

  // Only turn_end has the active run's abort signal. Persistent sessions must
  // also handle final replies: a later handler can continue or wait for work.
  pi.on("turn_end", async (event, ctx) => {
    const { model, signal } = ctx;
    const interactive = ctx.mode === "tui" || ctx.mode === "rpc";
    if (
      !model ||
      !signal ||
      signal.aborted ||
      event.outcome !== "completed" ||
      consecutiveFailures >= MAX_CONSECUTIVE_FAILURES ||
      (!interactive &&
        !process.env.PI_SWARM_WORKER &&
        !event.continue &&
        !event.context.canContinue) ||
      event.entries.some((entry) => entry.type === "compaction")
    )
      return;

    let thresholdTokens: number | null;
    try {
      ({ thresholdTokens } = await loadConfig());
    } catch {
      return;
    }
    if (thresholdTokens === null || signal.aborted) return;

    const settings = pi.getSettings();
    const compactionSettings = resolveModelCompactionSettings(settings, model);
    if (!compactionSettings.enabled) return;
    const usage = ctx.getContextUsage();
    const contextWindow = usage?.contextWindow ?? model.contextWindow;
    const { reserveTokens } = compactionSettings;
    const cap = resolveCappedThresholdTokens(contextWindow, reserveTokens, thresholdTokens);
    if (cap === null) return;

    const tokens = estimateProjectedTokens(event, usage?.tokens ?? null);
    // Leave native threshold and overflow recovery (including cancellation) to Pi.
    if (tokens <= cap || tokens > contextWindow - reserveTokens) return;
    const preparation = prepareBranchCompaction(event, compactionSettings, tokens);
    if (!preparation) return;

    if (ctx.mode === "tui") ctx.ui.setWorkingMessage("Auto-compacting context...");
    try {
      const policy = SettingsManager.inMemory(settings);
      const provider = policy.getProviderRetrySettings();
      const idleTimeout = policy.getHttpIdleTimeoutMs();
      const websocketConnectTimeoutMs = policy.getWebSocketConnectTimeoutMs();
      const result = await compact(
        preparation,
        model,
        undefined,
        undefined,
        undefined,
        signal,
        ctx.thinkingLevel ?? pi.getThinkingLevel(),
        (targetModel, context, options) =>
          ctx.modelRegistry.streamSimple(targetModel, context, {
            ...options,
            timeoutMs: provider.timeoutMs ?? (idleTimeout === 0 ? 2147483647 : idleTimeout),
            ...(websocketConnectTimeoutMs !== undefined ? { websocketConnectTimeoutMs } : {}),
            ...(provider.maxRetries !== undefined ? { maxRetries: provider.maxRetries } : {}),
            maxRetryDelayMs: provider.maxRetryDelayMs,
          }),
        undefined,
        policy.getRetrySettings(),
      );
      if (signal.aborted) return;

      resetFailures();
      const draft: CompactionEntryDraft = {
        type: "compaction",
        summary: result.summary,
        firstKeptEntryId: result.firstKeptEntryId,
        details: result.details,
        ...(result.usage !== undefined ? { usage: result.usage } : {}),
      };
      return { entries: [...event.entries, draft] };
    } catch (error) {
      if (signal.aborted) return;
      consecutiveFailures++;
      if (interactive) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`Auto-compaction failed: ${message}`, "error");
      }
      return;
    } finally {
      if (ctx.mode === "tui") ctx.ui.setWorkingMessage();
    }
  });

  pi.registerCommand("autocompact", {
    description: "Show or set the global context compaction threshold (<tokens>|off)",
    getArgumentCompletions: (prefix) => completeAutocompactArgs(prefix),
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      const configPath = getCompactionConfigPath();

      try {
        const saved =
          trimmed === ""
            ? await loadConfig(configPath)
            : await saveConfig(parseThresholdInput(trimmed), configPath);
        if (trimmed !== "") {
          resetFailures();
          pi.events.emit(COMPACTION_CONFIG_CHANGED_EVENT, saved);
        }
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
