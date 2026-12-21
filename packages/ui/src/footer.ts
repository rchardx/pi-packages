import { isAbsolute, relative, resolve, sep } from "node:path";
import type {
  ContextUsage,
  ExtensionAPI,
  ExtensionContext,
  ReadonlyFooterDataProvider,
  SessionEntry,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { pathLabel } from "./path.ts";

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
  compactionCount: number;
  autoCompactEnabled: boolean;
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

function renderLocationRow(
  state: StatuslineState,
  width: number,
  theme: FooterTheme,
  separator: string,
): string {
  const segments: string[] = [];
  const ellipsis = theme.fg("dim", "...");
  let remaining = width;
  for (const status of orderExtensionStatuses(state.extensionStatuses)) {
    const cells = visibleWidth(status);
    if (!cells) continue;
    const styled = status.includes("\u001b")
      ? status.endsWith("\u001b[0m")
        ? status
        : `${status}\u001b[0m`
      : theme.fg("dim", status);
    if (cells > remaining) {
      // Spend the last usable columns on active work before the location.
      if (!segments.length || remaining > visibleWidth(ellipsis)) {
        segments.push(truncateToWidth(styled, remaining, ellipsis));
      }
      return segments.join(separator);
    }
    segments.push(styled);
    remaining -= cells + visibleWidth(separator);
  }

  if (remaining > 0) {
    const cwd = sanitizeIdentifier(formatCwd(state.cwd, state.home));
    const branch = state.branch ? sanitizeIdentifier(state.branch) : "";
    const session = state.sessionName ? sanitizePlainText(state.sessionName) : "";
    const location = branch.trim() ? `${cwd} (${branch})` : cwd;
    const full = session ? `${location} • ${session}` : location;
    const prefix = [full, location, cwd].find((text) => visibleWidth(text) <= remaining);
    if (prefix) segments.unshift(theme.fg("dim", prefix));
    else {
      const directory = pathLabel(cwd).fit(remaining);
      if (directory !== "…" || !segments.length) segments.unshift(theme.fg("dim", directory));
    }
  }
  return segments.join(separator);
}

function renderUsageRow(
  state: StatuslineState,
  width: number,
  theme: FooterTheme,
  separator: string,
): string {
  const { usageTotals, contextUsage, model } = state;
  const percent = contextUsage?.percent;
  const context = percent == null ? "?" : `${percent.toFixed(1)}%`;
  const level = percent ?? 0;
  const color = level > 90 ? "error" : level > 70 ? "warning" : "dim";
  const modelWidth = width - visibleWidth(context) - visibleWidth(separator);
  if (modelWidth <= 0)
    return truncateToWidth(theme.fg(color, context), width, theme.fg("dim", "…"));

  const id = model ? sanitizeIdentifier(model.id) : "";
  const name = id.trim() ? id : "no-model";
  let remaining = modelWidth - visibleWidth(name);
  if (remaining < 0) {
    const clipped = truncateToWidth(theme.fg("dim", name), modelWidth, theme.fg("dim", "…"));
    return clipped + separator + theme.fg(color, context);
  }

  // Allocate whole optional fields in priority order, independently of display order.
  const take = (text: string) => {
    const cells = visibleWidth(text);
    if (cells > remaining) return "";
    remaining -= cells;
    return text;
  };
  const effort = model?.reasoning
    ? take(` • ${sanitizePlainText(state.thinkingLevel) || "off"}`)
    : "";
  const contextWindow = contextUsage?.contextWindow ?? model?.contextWindow;
  const size = contextWindow ? take(`/${formatTokens(contextWindow)}`) : "";
  const cost =
    usageTotals.cost > 0
      ? take(separator + theme.fg("dim", `$${usageTotals.cost.toFixed(3)}`))
      : "";
  const provider =
    model && state.availableProviderCount > 1 ? sanitizeIdentifier(model.provider) : "";
  const suffix = provider.trim() ? take(` (${provider})`) : "";
  const auto = state.autoCompactEnabled ? take(" (auto)") : "";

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
  const counters = tokenParts.length ? take(separator + theme.fg("dim", tokenParts.join(" "))) : "";
  const compactions = state.compactionCount > 0 ? take(` ×${state.compactionCount}`) : "";
  return (
    theme.fg("dim", name + effort + suffix) +
    separator +
    theme.fg(color, context + size + auto + compactions) +
    cost +
    counters
  );
}

export function renderStatuslineRows(
  state: StatuslineState,
  width: number,
  theme: FooterTheme,
): [string, string] {
  const separator = theme.fg("dim", " · ");
  return [
    renderLocationRow(state, width, theme, separator),
    renderUsageRow(state, width, theme, separator),
  ];
}

type StatsSnapshot = Pick<
  StatuslineState,
  "sessionName" | "usageTotals" | "latestCacheHitRate" | "contextUsage" | "compactionCount"
>;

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
    const sessionName = ctx.sessionManager.getSessionName();
    const contextUsage = ctx.getContextUsage();
    const branch = ctx.sessionManager.getBranch();
    const snapshot: StatsSnapshot = {
      ...(sessionName !== undefined ? { sessionName } : {}),
      ...accumulateSessionStats(ctx.sessionManager.getEntries()),
      compactionCount: branch.filter((entry) => entry.type === "compaction").length,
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
      return renderStatuslineRows(
        {
          cwd: ctx.sessionManager.getCwd(),
          ...(home !== undefined ? { home } : {}),
          branch: footerData.getGitBranch(),
          extensionStatuses: footerData.getExtensionStatuses(),
          ...stats,
          autoCompactEnabled: pi.getSettings().compaction?.enabled !== false,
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
