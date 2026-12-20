import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  type ContextUsage,
  DEFAULT_COMPACTION_SETTINGS,
  type ExtensionAPI,
  type ExtensionContext,
  type ReadonlyFooterDataProvider,
  type SessionEntry,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
  resolveCappedThresholdTokens,
  resolveModelCompactionSettings,
} from "@rchardx/pi-compaction/config";

const PRIORITY_STATUS_KEYS: readonly string[] = ["swarm", "subagents", "background"];

type VtState = "ground" | "esc" | "esc_int" | "csi" | "osc" | "osc_esc" | "dcs" | "dcs_esc";

export type FooterTheme = Pick<Theme, "fg">;

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

export interface ModelSummary {
  id: string;
  provider: string;
  reasoning: boolean;
  contextWindow: number;
}

export interface StatuslineState {
  cwd: string;
  home?: string;
  branch: string | null;
  sessionName?: string;
  extensionStatuses: ReadonlyMap<string, string>;
  usageTotals: UsageTotals;
  latestCacheHitRate?: number;
  contextUsage?: ContextUsage;
  autoCompactEnabled: boolean;
  compactionThresholdTokens?: number | null;
  reserveTokens?: number;
  model?: ModelSummary;
  thinkingLevel: string;
  availableProviderCount: number;
}

function stripFooterSequences(text: string, allowSgr: boolean, collapseSpaces: boolean): string {
  let state: VtState = "ground";
  let pendingCr = false;
  let hasVisible = false;
  let csiParams = "";
  let sgrValid = false;
  let out = "";
  const emitSpace = (code: number) => {
    if (code === 0x0a && pendingCr) {
      pendingCr = false;
      return;
    }
    pendingCr = code === 0x0d;
    out += " ";
  };
  const emitChar = (ch: string) => {
    pendingCr = false;
    if (ch.trim()) hasVisible = true;
    out += ch;
  };

  for (let i = 0; i < text.length; ) {
    const code = text.codePointAt(i) ?? 0;
    const step = code > 0xffff ? 2 : 1;
    const ch = text.slice(i, i + step);
    i += step;

    if (state === "osc_esc" || state === "dcs_esc") {
      if (code === 0x5c) {
        state = "ground";
        continue;
      }
      state = "esc";
    }
    if (code === 0x18 || code === 0x1a) {
      state = "ground";
      continue;
    }
    if (code === 0x1b) {
      state = state === "osc" ? "osc_esc" : state === "dcs" ? "dcs_esc" : "esc";
      continue;
    }
    if (code >= 0x80 && code <= 0x9f) {
      if (code === 0x9b) {
        state = "csi";
        csiParams = "";
        sgrValid = false;
      } else if (code === 0x9d || code === 0x9f) {
        state = "osc";
      } else if (code === 0x90 || code === 0x98 || code === 0x9e) {
        state = "dcs";
      } else {
        state = "ground";
      }
      continue;
    }
    if (state === "osc") {
      if (code === 0x07) state = "ground";
      continue;
    }
    if (state === "dcs") {
      continue;
    }
    if (state === "esc") {
      if (code >= 0x20 && code <= 0x2f) {
        state = "esc_int";
      } else if (code === 0x5b) {
        state = "csi";
        csiParams = "";
        sgrValid = allowSgr;
      } else if (code === 0x5d || code === 0x5f) {
        state = "osc";
      } else if (code === 0x50 || code === 0x58 || code === 0x5e) {
        state = "dcs";
      } else if (code >= 0x30 && code <= 0x7e) {
        state = "ground";
      } else if (code === 0x09 || code === 0x0a || code === 0x0d) {
        emitSpace(code);
      } else if (code >= 0xa0) {
        state = "ground";
        emitChar(ch);
      }
      continue;
    }
    if (state === "esc_int") {
      if (code >= 0x30 && code <= 0x7e) state = "ground";
      else if (code === 0x09 || code === 0x0a || code === 0x0d) emitSpace(code);
      else if (code >= 0xa0) {
        state = "ground";
        emitChar(ch);
      }
      continue;
    }
    if (state === "csi") {
      if (code >= 0x30 && code <= 0x3f) {
        if (sgrValid && code <= 0x3b) csiParams += ch;
        else sgrValid = false;
      } else if (code >= 0x20 && code <= 0x2f) {
        sgrValid = false;
      } else if (code >= 0x40 && code <= 0x7e) {
        if (sgrValid && code === 0x6d) {
          pendingCr = false;
          out += `\u001b[${csiParams}m`;
        }
        state = "ground";
      } else if (code === 0x09 || code === 0x0a || code === 0x0d) {
        sgrValid = false;
        emitSpace(code);
      } else if (code >= 0xa0) {
        state = "ground";
        emitChar(ch);
      }
      continue;
    }
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      emitSpace(code);
    } else if (code >= 0x20 && code !== 0x7f) {
      emitChar(ch);
    }
  }

  if (!collapseSpaces) return out;
  return hasVisible ? out.replace(/ +/gu, " ").trim() : "";
}

/** Single-line identifier text preserving literal spaces while stripping terminal sequences and controls. */
export function sanitizeIdentifier(text: string): string {
  return stripFooterSequences(text, false, false);
}

/** Single-line plain display text with all terminal sequences and control characters removed. */
export function sanitizePlainText(text: string): string {
  return stripFooterSequences(text, false, true);
}

/**
 * Single-line extension status text preserving valid 7-bit SGR styling while
 * stripping non-SGR terminal sequences, control characters, and blank-only SGR runs.
 */
export function sanitizeStatusText(text: string): string {
  return stripFooterSequences(text, true, true);
}

export function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
  return `${Math.round(count / 1000000)}M`;
}

export function formatCwd(cwd: string, home: string | undefined): string {
  if (!home) return cwd;
  const resolvedCwd = resolve(cwd);
  const resolvedHome = resolve(home);
  const relativeToHome = relative(resolvedHome, resolvedCwd);
  const isInsideHome =
    relativeToHome === "" ||
    (relativeToHome !== ".." &&
      !relativeToHome.startsWith(`..${sep}`) &&
      !isAbsolute(relativeToHome));
  if (!isInsideHome) return cwd;
  return relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`;
}

export function orderExtensionStatuses(statuses: ReadonlyMap<string, string>): string[] {
  const keys = [
    ...PRIORITY_STATUS_KEYS.filter((key) => statuses.has(key)),
    ...[...statuses.keys()]
      .filter((key) => !PRIORITY_STATUS_KEYS.includes(key))
      .sort((a, b) => a.localeCompare(b)),
  ];
  return keys.flatMap((key) => {
    const clean = sanitizeStatusText(statuses.get(key) ?? "");
    return clean ? [clean] : [];
  });
}

export function accumulateSessionStats(entries: readonly SessionEntry[]): {
  usageTotals: UsageTotals;
  latestCacheHitRate?: number;
} {
  const usageTotals: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  let latestCacheHitRate: number | undefined;
  const add = (usage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cost: { total: number };
  }) => {
    usageTotals.input += usage.input;
    usageTotals.output += usage.output;
    usageTotals.cacheRead += usage.cacheRead;
    usageTotals.cacheWrite += usage.cacheWrite;
    usageTotals.cost += usage.cost.total;
  };
  for (const entry of entries) {
    if (entry.type === "usage") {
      add(entry.usage);
    } else if (entry.type === "message" && entry.message.role === "assistant") {
      add(entry.message.usage);
      const latestPromptTokens =
        entry.message.usage.input + entry.message.usage.cacheRead + entry.message.usage.cacheWrite;
      latestCacheHitRate =
        latestPromptTokens > 0
          ? (entry.message.usage.cacheRead / latestPromptTokens) * 100
          : undefined;
    } else if (
      entry.type === "message" &&
      entry.message.role === "toolResult" &&
      entry.message.usage
    ) {
      add(entry.message.usage);
    } else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
      add(entry.usage);
    }
  }
  return {
    usageTotals,
    ...(latestCacheHitRate !== undefined ? { latestCacheHitRate } : {}),
  };
}

export function renderStatuslineRows(
  state: StatuslineState,
  width: number,
  theme: FooterTheme,
): [string, string] {
  let pwd = sanitizeIdentifier(formatCwd(state.cwd, state.home));
  const cleanBranch = state.branch ? sanitizeIdentifier(state.branch) : "";
  if (cleanBranch.trim()) pwd = `${pwd} (${cleanBranch})`;
  const cleanSessionName = state.sessionName ? sanitizePlainText(state.sessionName) : "";
  if (cleanSessionName) pwd = `${pwd} • ${cleanSessionName}`;

  const location = theme.fg("dim", pwd);
  const separator = theme.fg("dim", " · ");
  const ellipsis = theme.fg("dim", "...");
  const statuses = orderExtensionStatuses(state.extensionStatuses);
  let pwdLine: string;
  if (statuses.length === 0) {
    pwdLine = truncateToWidth(location, width, ellipsis);
  } else {
    const statusText = statuses
      .map((status) =>
        status.includes("\u001b")
          ? status.endsWith("\u001b[0m")
            ? status
            : `${status}\u001b[0m`
          : theme.fg("dim", status),
      )
      .join(separator);
    const fullLine = `${location}${separator}${statusText}`;
    const availableForLocation = width - visibleWidth(separator) - visibleWidth(statusText);
    if (visibleWidth(fullLine) <= width) {
      pwdLine = fullLine;
    } else if (availableForLocation > visibleWidth(ellipsis)) {
      const truncatedLocation = truncateToWidth(location, availableForLocation, ellipsis);
      pwdLine = `${truncatedLocation}${separator}${statusText}`;
    } else {
      pwdLine = truncateToWidth(statusText, width, ellipsis);
    }
  }

  const rawModelName = state.model ? sanitizeIdentifier(state.model.id) : "";
  const modelName = rawModelName.trim() ? rawModelName : "no-model";
  let modelText = modelName;
  if (state.model?.reasoning) {
    const level = sanitizePlainText(state.thinkingLevel) || "off";
    modelText = level === "off" ? `${modelName} • thinking off` : `${modelName} • ${level}`;
  }
  const providerName = state.model ? sanitizeIdentifier(state.model.provider) : "";
  if (state.availableProviderCount > 1 && providerName.trim()) {
    modelText = `${modelText} (${providerName})`;
  }

  const { usageTotals, contextUsage } = state;
  const contextWindow = contextUsage?.contextWindow ?? state.model?.contextWindow ?? 0;
  const contextPercentValue = contextUsage?.percent ?? 0;
  const contextPercent =
    contextUsage && contextUsage.percent !== null ? contextPercentValue.toFixed(1) : "?";
  const cappedThreshold = state.autoCompactEnabled
    ? resolveCappedThresholdTokens(
        contextWindow,
        state.reserveTokens ?? DEFAULT_COMPACTION_SETTINGS.reserveTokens,
        state.compactionThresholdTokens,
      )
    : null;
  const autoIndicator = state.autoCompactEnabled
    ? cappedThreshold !== null
      ? ` (auto ${formatTokens(cappedThreshold)})`
      : " (auto)"
    : "";
  const contextPercentDisplay =
    contextPercent === "?"
      ? `?/${formatTokens(contextWindow)}${autoIndicator}`
      : `${contextPercent}%/${formatTokens(contextWindow)}${autoIndicator}`;
  const severityPercent =
    cappedThreshold !== null && contextUsage?.tokens !== null && contextUsage?.tokens !== undefined
      ? Math.max(contextPercentValue, (contextUsage.tokens / cappedThreshold) * 100)
      : contextPercentValue;
  const styledContext =
    severityPercent > 90
      ? theme.fg("error", contextPercentDisplay)
      : severityPercent > 70
        ? theme.fg("warning", contextPercentDisplay)
        : theme.fg("dim", contextPercentDisplay);

  const line2Segments = [theme.fg("dim", modelText), styledContext];
  if (usageTotals.cost > 0) {
    line2Segments.push(theme.fg("dim", `$${usageTotals.cost.toFixed(3)}`));
  }

  const tokenParts: string[] = [];
  if (usageTotals.input) tokenParts.push(`↑${formatTokens(usageTotals.input)}`);
  if (usageTotals.output) tokenParts.push(`↓${formatTokens(usageTotals.output)}`);
  if (usageTotals.cacheRead) tokenParts.push(`R${formatTokens(usageTotals.cacheRead)}`);
  if (usageTotals.cacheWrite) tokenParts.push(`W${formatTokens(usageTotals.cacheWrite)}`);
  if (
    (usageTotals.cacheRead > 0 || usageTotals.cacheWrite > 0) &&
    state.latestCacheHitRate !== undefined
  ) {
    tokenParts.push(`CH${state.latestCacheHitRate.toFixed(1)}%`);
  }
  if (tokenParts.length > 0) {
    line2Segments.push(theme.fg("dim", tokenParts.join(" ")));
  }

  const statsLine = truncateToWidth(line2Segments.join(separator), width, ellipsis);

  return [pwdLine, statsLine];
}

type StatsSnapshot = Pick<StatuslineState, "usageTotals" | "latestCacheHitRate" | "contextUsage">;

interface CachedStats {
  sessionId: string;
  leafId: string | null;
  modelKey: string;
  treeVersion: number;
  snapshot: StatsSnapshot;
}

export function createStatuslineFooter(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  tui: TUI,
  theme: Theme,
  footerData: ReadonlyFooterDataProvider,
  getTreeVersion: () => number = () => 0,
  getCompactionThresholdTokens: () => number | null = () => null,
): Component & { dispose(): void } {
  const unsubscribeBranch = footerData.onBranchChange(() => tui.requestRender());
  let cached: CachedStats | undefined;

  const readStats = (): StatsSnapshot => {
    const sessionId = ctx.sessionManager.getSessionId();
    const leafId = ctx.sessionManager.getLeafId();
    const model = ctx.model;
    const modelKey = model ? `${model.provider}\0${model.id}\0${model.contextWindow}` : "";
    const treeVersion = getTreeVersion();
    if (
      cached &&
      cached.sessionId === sessionId &&
      cached.leafId === leafId &&
      cached.modelKey === modelKey &&
      cached.treeVersion === treeVersion
    ) {
      return cached.snapshot;
    }
    const contextUsage = ctx.getContextUsage();
    const snapshot: StatsSnapshot = {
      ...accumulateSessionStats(ctx.sessionManager.getEntries()),
      ...(contextUsage !== undefined ? { contextUsage } : {}),
    };
    cached = { sessionId, leafId, modelKey, treeVersion, snapshot };
    return snapshot;
  };

  return {
    dispose() {
      unsubscribeBranch();
    },
    invalidate() {},
    render(width: number): string[] {
      const stats = readStats();
      const model = ctx.model;
      const home = process.env.HOME || process.env.USERPROFILE;
      const sessionName = ctx.sessionManager.getSessionName();
      const compactionSettings = resolveModelCompactionSettings(pi.getSettings(), model);
      return renderStatuslineRows(
        {
          cwd: ctx.sessionManager.getCwd(),
          ...(home !== undefined ? { home } : {}),
          branch: footerData.getGitBranch(),
          ...(sessionName !== undefined ? { sessionName } : {}),
          extensionStatuses: footerData.getExtensionStatuses(),
          ...stats,
          autoCompactEnabled: compactionSettings.enabled,
          compactionThresholdTokens: getCompactionThresholdTokens(),
          reserveTokens: compactionSettings.reserveTokens,
          ...(model !== undefined
            ? {
                model: {
                  id: model.id,
                  provider: model.provider,
                  reasoning: model.reasoning,
                  contextWindow: model.contextWindow,
                },
              }
            : {}),
          thinkingLevel: ctx.thinkingLevel ?? pi.getThinkingLevel(),
          availableProviderCount: footerData.getAvailableProviderCount(),
        },
        width,
        theme,
      );
    },
  };
}
