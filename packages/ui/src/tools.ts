import { stripVTControlCharacters } from "node:util";
import {
  type AgentToolResult,
  type CodemodeToolDetails,
  formatReadLineRange,
  getLanguageFromPath,
  highlightCode,
  renderDiff,
  type Theme,
  type ToolDefinition,
  type ToolRendererResolver,
  type ToolRenderers,
  type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Container,
  CURSOR_MARKER,
  getCapabilities,
  getImageDimensions,
  imageFallback,
  sliceByColumn,
  Text,
  visibleWidth,
} from "@earendil-works/pi-tui";

type RenderContext = Parameters<NonNullable<ToolDefinition["renderResult"]>>[3];

interface CompactCallParts {
  prefix: string;
  body: string;
  suffix: string;
}

interface ResultSummary {
  summary: string;
  meta: string;
  calls: string[];
  body: string;
}

interface CompactLineOptions {
  prefix: string;
  body?: string | undefined;
  bodySuffix?: string | undefined;
  summary?: string | undefined;
  meta?: string | undefined;
  outputPad?: number | undefined;
}

interface DynamicSlot extends Component {
  set(inner: Component, onRender?: () => void): void;
}

interface CompactRowState {
  callSlot?: DynamicSlot | undefined;
  callParts?: CompactCallParts | undefined;
  baseCallComponent?: Component | undefined;
  callExpanded?: boolean | undefined;
  callUnrendered?: boolean | undefined;
}

const INLINE_SGR_RESET = "\u001b[22;23;24;25;27;28;29;39m";
const CODEMODE_SCRIPT_HEADER = /^Script (?:completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/;
const EMPTY_LINES: string[] = [];
const EMPTY_COMPONENT: Component = {
  invalidate() {},
  render: () => EMPTY_LINES,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Strip terminal escape sequences, cursor markers, and control characters while keeping tabs and newlines. */
function sanitizeToolText(value: string): string {
  return stripVTControlCharacters(value.replaceAll(CURSOR_MARKER, ""))
    .replace(/\r\n?/gu, "\n")
    .replace(/[\p{Cc}]/gu, (ch) => (ch === "\n" || ch === "\t" ? ch : ""));
}

/** Flatten arbitrary text into a single codepoint-safe display line. */
function singleLine(value: string, max = 120): string {
  const flat = sanitizeToolText(value).trim().replace(/\s+/gu, " ");
  const chars = [...flat];
  return chars.length <= max ? flat : `${chars.slice(0, Math.max(0, max - 1)).join("")}…`;
}

/** Flatten multi-line shell commands onto one row with explicit newline markers. */
function singleLineCommand(command: string): string {
  return sanitizeToolText(command)
    .trim()
    .split("\n")
    .map((line) => line.replace(/\s+/gu, " ").trim())
    .filter(Boolean)
    .join(" ⏎ ");
}

function horizontalMarginCols(width: number, outputPad: number): number {
  return Math.min(Math.max(0, outputPad), Math.max(0, Math.floor((width - 1) / 2)));
}

function callBullet(theme: Pick<Theme, "fg">): string {
  return theme.fg("dim", "•");
}

function statusGlyph(isPartial: boolean, isError: boolean, theme: Pick<Theme, "fg">): string {
  if (isPartial) return theme.fg("accent", "◌");
  return isError ? theme.fg("error", "✗") : theme.fg("muted", "✓");
}

function createDynamicSlot(onInvalidate?: () => void): DynamicSlot {
  let current: Component = EMPTY_COMPONENT;
  let onRender: (() => void) | undefined;
  return {
    set(next, hook) {
      current = next;
      onRender = hook;
    },
    invalidate() {
      onInvalidate?.();
      current.invalidate?.();
    },
    render(width) {
      onRender?.();
      return current.render(width);
    },
  };
}

function padComponent(inner: Component, outputPad: number): Component {
  if (outputPad <= 0) return inner;
  let cache: { width: number; source: readonly string[]; lines: string[] } | undefined;
  return {
    invalidate() {
      cache = undefined;
      inner.invalidate?.();
    },
    render(width) {
      const marginCols = horizontalMarginCols(width, outputPad);
      if (marginCols <= 0) return inner.render(width);
      const contentWidth = Math.max(1, width - marginCols * 2);
      const source = inner.render(contentWidth);
      if (cache?.width === width && cache.source === source) return cache.lines;
      const margin = " ".repeat(marginCols);
      const lines = source.map((line) => (line ? margin + line : line));
      cache = { width, source, lines };
      return lines;
    },
  };
}

/**
 * Single-line TUI component that protects trailing metadata (duration, line count badge,
 * expand hint) while sharing remaining width between call arguments and outcome diagnostics.
 */
function compactRowLine(options: CompactLineOptions, theme: Pick<Theme, "fg">): Component {
  const { prefix, bodySuffix = "", outputPad = 0 } = options;
  const cleanBody = (options.body ?? "").replaceAll("\n", " ⏎ ").replaceAll("\t", "   ");
  const cleanSummary = (options.summary ?? "").replaceAll("\n", " ⏎ ").replaceAll("\t", "   ");
  const cleanMeta = (options.meta ?? "").replaceAll("\n", " ⏎ ").replaceAll("\t", "   ");
  const sep = theme.fg("dim", " · ");
  const sepWidth = visibleWidth(sep);
  const summaryPart = cleanSummary ? sep + cleanSummary : "";
  const metaPart = cleanMeta ? sep + cleanMeta : "";
  const full = prefix + cleanBody + bodySuffix + summaryPart + metaPart;
  const ellipsis = theme.fg("dim", "…");
  const ellipsisWidth = visibleWidth(ellipsis);
  const ending = INLINE_SGR_RESET + ellipsis;

  function clip(text: string, maxCols: number): string {
    if (maxCols <= 0) return "";
    if (visibleWidth(text) <= maxCols) return text;
    const budget = maxCols - ellipsisWidth;
    if (budget <= 0) return maxCols >= ellipsisWidth ? ellipsis : "";
    const preview = sliceByColumn(text, 0, budget, true);
    return visibleWidth(preview) > 0 ? preview + ending : ellipsis;
  }

  function clipCallBody(maxCols: number): string {
    const callText = cleanBody + bodySuffix;
    if (visibleWidth(callText) <= maxCols) return callText;
    if (!cleanBody) return clip(bodySuffix, maxCols);
    const suffixWidth = visibleWidth(bodySuffix);
    if (suffixWidth > 0 && maxCols > suffixWidth + ellipsisWidth) {
      return clip(cleanBody, maxCols - suffixWidth) + bodySuffix;
    }
    return clip(callText, maxCols);
  }

  function clipContent(contentWidth: number): string {
    if (contentWidth <= 0) return "";
    if (visibleWidth(full) <= contentWidth) return full;

    const prefixWidth = visibleWidth(prefix);
    const metaWidth = visibleWidth(metaPart);
    const callWidth = visibleWidth(cleanBody + bodySuffix);

    if (cleanSummary) {
      const middleBudget = contentWidth - prefixWidth - metaWidth - sepWidth;
      if (middleBudget >= 4) {
        if (callWidth === 0) {
          return prefix + sep + clip(cleanSummary, middleBudget) + metaPart;
        }
        const sumWidth = visibleWidth(cleanSummary);
        const minCallCols = Math.min(callWidth, Math.max(2, Math.floor(middleBudget / 3)));
        const callCols = Math.max(middleBudget - sumWidth, minCallCols);
        const renderedCall = clipCallBody(callCols);
        const sumCols = middleBudget - visibleWidth(renderedCall);
        if (sumCols >= 1) {
          return prefix + renderedCall + sep + clip(cleanSummary, sumCols) + metaPart;
        }
      }
      if (metaWidth > 0 && callWidth === 0) {
        const tightSumCols = contentWidth - prefixWidth - metaWidth - sepWidth;
        if (tightSumCols >= 1) return prefix + sep + clip(cleanSummary, tightSumCols) + metaPart;
      }
    } else {
      const bodyBudget = contentWidth - prefixWidth - metaWidth;
      if (bodyBudget >= 1 && callWidth > 0) {
        return prefix + clipCallBody(bodyBudget) + metaPart;
      }
    }

    return clip(full, contentWidth);
  }

  function renderRow(width: number): string {
    if (width <= 0) return "";
    const marginCols = horizontalMarginCols(width, outputPad);
    const contentWidth = Math.max(1, width - marginCols * 2);
    const clipped = clipContent(contentWidth);
    return clipped && marginCols > 0 ? `${" ".repeat(marginCols)}${clipped}` : clipped;
  }

  let row: { width: number; lines: string[] } | undefined;
  return {
    invalidate() {
      row = undefined;
    },
    render(width) {
      if (row?.width !== width) row = { width, lines: [renderRow(width)] };
      return row.lines;
    },
  };
}

function formatDuration(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return undefined;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const totalSeconds = Math.floor(seconds);
  const minutes = Math.floor(totalSeconds / 60);
  const remainder = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${remainder}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${remainder}s`;
}

function extractOutput(
  result: AgentToolResult<unknown>,
  showImages: boolean,
  codemode: boolean,
): string {
  const inlineImages = showImages && getCapabilities().images;
  return result.content
    .flatMap((block, index) => {
      if (block.type === "text") {
        if (codemode && index === 0 && CODEMODE_SCRIPT_HEADER.test(block.text)) return [];
        return [sanitizeToolText(block.text)];
      }
      if (inlineImages) return [];
      const dimensions = getImageDimensions(block.data, block.mimeType) ?? undefined;
      return [sanitizeToolText(imageFallback(block.mimeType, dimensions))];
    })
    .join("\n");
}

function lineCount(text: string): number {
  return text ? text.replace(/\n$/u, "").split("\n").length : 0;
}

function lineLabel(count: number, qualifier = ""): string {
  return `${count} ${qualifier}${count === 1 ? "line" : "lines"}`;
}

function countDiffLines(diff: string): { added: number; removed: number } | undefined {
  if (!diff.trim()) return undefined;
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added++;
    else if (line.startsWith("-") && !line.startsWith("---")) removed++;
  }
  return { added, removed };
}

/** Normalize full SGR resets from Pi's `renderDiff` into inline foreground/attribute resets. */
function renderCardDiff(diff: string, filePath?: string): string {
  return renderDiff(diff, filePath ? { filePath } : {})
    .replaceAll("\u001b[0m", INLINE_SGR_RESET)
    .replaceAll("\u001b[m", INLINE_SGR_RESET)
    .replaceAll("\u001b[49m", "");
}

function isBackgroundStartDetails(details: unknown): details is { jobId: string } {
  return (
    isRecord(details) &&
    typeof details.jobId === "string" &&
    details.jobId.length > 0 &&
    !("command" in details)
  );
}

function formatMcpLabel(toolName: string): string {
  const match = /^mcp__(.+?)__(.+)$/u.exec(toolName);
  return match ? `${match[1]}/${match[2]}` : toolName;
}

function formatGenericArgs(args: unknown, expanded: boolean): string {
  if (args == null) return "";
  const entries = isRecord(args) ? Object.entries(args) : [["args", args] as const];
  return entries
    .map(([key, value]) => {
      const raw =
        typeof value === "string"
          ? value
          : (JSON.stringify(value, null, expanded ? 2 : undefined) ?? String(value));
      if (expanded) {
        const indented = sanitizeToolText(raw).replaceAll("\t", "   ").replaceAll("\n", "\n    ");
        return `  ${sanitizeToolText(key)}: ${indented}`;
      }
      const preview = singleLine(raw, 48);
      return `${singleLine(key, 32)}=${typeof value === "string" ? JSON.stringify(preview) : preview}`;
    })
    .join(expanded ? "\n" : " ");
}

function renderHighlightedBlock(text: string, lang: string | undefined, theme: Theme): string {
  const code = text.replaceAll("\t", "   ").replace(/\n$/u, "");
  return (
    lang ? highlightCode(code, lang) : code.split("\n").map((line) => theme.fg("toolOutput", line))
  ).join("\n");
}

function formatPathLabel(raw: unknown, theme: Theme, fallback = ""): string {
  if (raw != null && typeof raw !== "string") return theme.fg("error", "[invalid arg]");
  const value = raw || fallback;
  return value ? theme.fg("accent", sanitizeToolText(value)) : theme.fg("toolOutput", "...");
}

function describeCompactCall(toolName: string, args: unknown, theme: Theme): CompactCallParts {
  const record = isRecord(args) ? args : undefined;
  const title = (value: string) => theme.fg("toolTitle", theme.bold(value));

  if (toolName === "edit" || toolName === "write" || toolName === "read") {
    const rawPath = record?.path ?? record?.file_path;
    const path = formatPathLabel(rawPath, theme);
    const prefix = `${title(toolName)} `;
    if (toolName === "edit") {
      const count = Array.isArray(record?.edits) ? record.edits.length : 0;
      return { prefix, body: path, suffix: count > 1 ? theme.fg("dim", ` (${count} edits)`) : "" };
    }
    if (toolName === "read") {
      const range = formatReadLineRange(
        record?.offset as number | undefined,
        record?.limit as number | undefined,
      );
      return { prefix, body: path, suffix: range ? theme.fg("warning", range) : "" };
    }
    const source = typeof record?.content === "string" ? record.content : "";
    const count = lineCount(source.replace(/\r\n?/gu, "\n"));
    return { prefix, body: path, suffix: count ? theme.fg("dim", ` (${lineLabel(count)})`) : "" };
  }

  if (toolName === "bash" || toolName === "powershell") {
    const prompt = toolName === "powershell" ? "PS>" : "$";
    const rawCmd = record?.command;
    const prefix = `${title(prompt)} `;
    const timeout =
      typeof record?.timeout === "number" && Number.isFinite(record.timeout)
        ? theme.fg("muted", ` (timeout ${record.timeout}s)`)
        : "";
    if (rawCmd != null && typeof rawCmd !== "string") {
      return { prefix, body: theme.fg("error", "[invalid arg]"), suffix: timeout };
    }
    const command = singleLineCommand(rawCmd ?? "");
    return {
      prefix,
      body: command ? title(command) : theme.fg("toolOutput", "..."),
      suffix: timeout,
    };
  }

  if (toolName === "codemode") {
    const label = title(toolName);
    const rawCode = record?.code;
    if (rawCode !== undefined && rawCode !== null && typeof rawCode !== "string") {
      return { prefix: label, body: "", suffix: ` ${theme.fg("error", "[invalid arg]")}` };
    }
    const code = typeof rawCode === "string" ? sanitizeToolText(rawCode).trim() : "";
    if (!code) return { prefix: label, body: "", suffix: "" };
    const lines = code.split("\n");
    const firstMeaningful =
      lines
        .map((line) => line.trim())
        .find((line) => line.length > 0 && !line.startsWith("// @options:")) ?? "";
    const countSuffix = theme.fg("dim", ` (${lineLabel(lines.length)})`);
    const preview = firstMeaningful ? theme.fg("muted", singleLine(firstMeaningful, 96)) : "";
    return preview
      ? { prefix: `${label}  `, body: preview, suffix: countSuffix }
      : { prefix: label, body: "", suffix: countSuffix };
  }

  if (toolName === "find" || toolName === "grep" || toolName === "ls") {
    const { path, pattern, ...options } = record ?? {};
    const location = formatPathLabel(path, theme, ".");
    const prefix = `${title(toolName)} `;
    let body = location;
    if (toolName !== "ls") {
      const value = typeof pattern === "string" ? singleLine(pattern, 80) : "";
      const regex = toolName === "grep" && !options.literal;
      const query =
        pattern != null && typeof pattern !== "string"
          ? theme.fg("error", "[invalid arg]")
          : theme.fg("accent", regex ? `/${value}/` : value);
      body = `${query} ${theme.fg("toolOutput", "in")} ${location}`;
    }
    const extra = formatGenericArgs(options, false);
    if (extra) body += theme.fg("muted", ` ${extra}`);
    return { prefix, body, suffix: "" };
  }

  const label = title(singleLine(formatMcpLabel(toolName), 80));
  const formatted = formatGenericArgs(args, false);
  return formatted
    ? { prefix: `${label}  `, body: theme.fg("muted", formatted), suffix: "" }
    : { prefix: label, body: "", suffix: "" };
}

function renderExpandedCall(
  toolName: string,
  args: unknown,
  theme: Theme,
  context: RenderContext,
  base: ToolRenderers | undefined,
  state: CompactRowState,
): Component {
  const pad = context.outputPad ?? 0;
  // Pi owns incremental write highlighting and script reuse. Keep its component in dedicated slot state.
  if (base?.renderCall && (toolName === "write" || toolName === "codemode")) {
    const clean = isRecord(args)
      ? Object.fromEntries(
          Object.entries(args).map(([key, value]) => [
            key,
            typeof value === "string" ? sanitizeToolText(value) : value,
          ]),
        )
      : args;
    const inner = base.renderCall(clean, theme, {
      ...context,
      args: clean,
      lastComponent: state.baseCallComponent,
    });
    state.baseCallComponent = inner;
    return padComponent(inner, pad);
  }

  const record = isRecord(args) ? args : undefined;
  const icon =
    context.isPartial && !context.isError
      ? callBullet(theme)
      : statusGlyph(Boolean(context.isPartial), Boolean(context.isError), theme);
  const title = (value: string) => theme.fg("toolTitle", theme.bold(value));

  if (toolName === "edit" || toolName === "write" || toolName === "read") {
    const call = describeCompactCall(toolName, args, theme);
    const heading = `${icon} ${call.prefix}${call.body}${call.suffix}`;
    if (toolName !== "write") return new Text(heading, pad, 0);
    const rawPath = record?.path ?? record?.file_path;
    const source = typeof record?.content === "string" ? sanitizeToolText(record.content) : "";
    if (!source) return new Text(heading, pad, 0);
    const lang = typeof rawPath === "string" ? getLanguageFromPath(rawPath) : undefined;
    return new Text(`${heading}\n\n${renderHighlightedBlock(source, lang, theme)}`, pad, 0);
  }

  if (toolName === "bash" || toolName === "powershell") {
    const prompt = toolName === "powershell" ? "PS>" : "$";
    const rawCmd = record?.command;
    const timeout =
      typeof record?.timeout === "number" && Number.isFinite(record.timeout)
        ? theme.fg("muted", ` (timeout ${record.timeout}s)`)
        : "";
    const body =
      rawCmd != null && typeof rawCmd !== "string"
        ? theme.fg("error", "[invalid arg]")
        : sanitizeToolText(rawCmd ?? "").replaceAll("\t", "   ");
    const styled =
      rawCmd != null && typeof rawCmd !== "string"
        ? body
        : body
          ? title(body)
          : theme.fg("toolOutput", "...");
    return new Text(`${icon} ${title(prompt)} ${styled}${timeout}`, pad, 0);
  }

  if (toolName === "codemode") {
    const label = `${icon} ${title(toolName)}`;
    const rawCode = record?.code;
    if (rawCode !== undefined && rawCode !== null && typeof rawCode !== "string") {
      return new Text(`${label} ${theme.fg("error", "[invalid arg]")}`, pad, 0);
    }
    const code = typeof rawCode === "string" ? sanitizeToolText(rawCode).trim() : "";
    if (!code) return new Text(label, pad, 0);
    return new Text(`${label}\n\n${renderHighlightedBlock(code, "javascript", theme)}`, pad, 0);
  }

  if (toolName === "find" || toolName === "grep" || toolName === "ls") {
    const { path, pattern, ...options } = record ?? {};
    const location = formatPathLabel(path, theme, ".");
    let body = location;
    if (toolName !== "ls") {
      const value = typeof pattern === "string" ? sanitizeToolText(pattern) : "";
      const regex = toolName === "grep" && !options.literal;
      const query =
        pattern != null && typeof pattern !== "string"
          ? theme.fg("error", "[invalid arg]")
          : theme.fg("accent", regex ? `/${value}/` : value);
      body = `${query} ${theme.fg("toolOutput", "in")} ${location}`;
    }
    const extra = formatGenericArgs(options, true);
    const suffix = extra ? theme.fg("muted", `\n${extra}`) : "";
    return new Text(`${icon} ${title(toolName)} ${body}${suffix}`, pad, 0);
  }

  const label = `${icon} ${title(sanitizeToolText(formatMcpLabel(toolName)))}`;
  const formatted = formatGenericArgs(args, true);
  return new Text(formatted ? `${label}\n${theme.fg("muted", formatted)}` : label, pad, 0);
}

function renderCallComponent(
  toolName: string,
  args: unknown,
  theme: Theme,
  context: RenderContext,
  base: ToolRenderers | undefined,
  state: CompactRowState,
): Component {
  if (!context.expanded) {
    state.baseCallComponent = undefined;
    const call = describeCompactCall(toolName, args, theme);
    state.callParts = call;
    return compactRowLine(
      {
        prefix: `${callBullet(theme)} ${call.prefix}`,
        body: call.body,
        bodySuffix: call.suffix,
        outputPad: context.outputPad,
      },
      theme,
    );
  }
  state.callParts = undefined;
  return renderExpandedCall(toolName, args, theme, context, base, state);
}

function formatCodemodeCalls(
  calls: NonNullable<CodemodeToolDetails["calls"]>,
  theme: Theme,
): string[] {
  const formatCost = (cost: number) => `$${cost >= 0.01 ? cost.toFixed(2) : cost.toPrecision(2)}`;
  const rows = calls.map((call) => {
    const icon =
      call.status === "running"
        ? theme.fg("warning", "…")
        : call.status === "ok"
          ? theme.fg("success", "✓")
          : call.status === "error"
            ? theme.fg("error", "✗")
            : theme.fg("muted", "⊘");
    const name = theme.fg("toolTitle", sanitizeToolText(call.name));
    const argPreview = call.args ? ` ${theme.fg("muted", sanitizeToolText(call.args))}` : "";
    const dur =
      call.durationMs !== undefined
        ? ` ${theme.fg("dim", call.durationMs < 1000 ? `${Math.round(call.durationMs)}ms` : `${(call.durationMs / 1000).toFixed(1)}s`)}`
        : "";
    let row = `${icon} ${name}${argPreview}${dur}`;
    if (call.cost) row += ` ${theme.fg("dim", formatCost(call.cost))}`;
    if (call.error) {
      const cleanErr = sanitizeToolText(call.error).split("\n").join("\n    ");
      row += `\n    ${theme.fg("error", cleanErr)}`;
    }
    return row;
  });
  const priced = calls.filter((call) => call.cost);
  if (priced.length > 1) {
    const total = priced.reduce((sum, call) => sum + (call.cost ?? 0), 0);
    rows.push(theme.fg("muted", `Model calls: ${formatCost(total)}`));
  }
  return rows;
}

function summarizeResult(
  toolName: string,
  result: AgentToolResult<unknown>,
  { expanded, isPartial }: ToolRenderResultOptions,
  theme: Theme,
  context: RenderContext,
): ResultSummary {
  const { isError } = context;
  const args = isRecord(context.args) ? context.args : {};
  const details = isRecord(result.details) ? result.details : {};
  const path = args.path ?? args.file_path;
  const filePath = typeof path === "string" ? path : undefined;
  const script = toolName === "codemode";
  const shell = toolName === "bash" || toolName === "powershell";
  const rawCalls = script ? ((result.details as CodemodeToolDetails | undefined)?.calls ?? []) : [];
  const dim = (text: string) => theme.fg("dim", text);
  const warning = (text: string) => theme.fg("warning", text);
  const duration = isPartial ? undefined : formatDuration(context.durationMs);
  const separator = dim(" · ");

  // Omit expand shortcut clutter on non-error collapsed rows; retain it on errors and all expanded views.
  function pack(summary: string, body = "", expandable = true, extraMeta = ""): ResultSummary {
    const showHint = expanded || (isError && expandable);
    const hint = showHint
      ? context.keyHint("app.tools.expand", expanded ? "to collapse" : "to expand")
      : "";
    const meta = [extraMeta, duration && dim(duration), hint].filter(Boolean).join(separator);
    return {
      summary,
      meta,
      calls: expanded && rawCalls.length ? formatCodemodeCalls(rawCalls, theme) : [],
      body: expanded ? body : "",
    };
  }

  // Writes and edits have authoritative structured inputs. The host's success
  // message is not the data being previewed.
  if (!isError && !isPartial) {
    if (toolName === "bash" && isBackgroundStartDetails(details)) {
      return pack(dim(`Started background job ${sanitizeToolText(details.jobId)}`), "", false);
    }
    if (toolName === "write") return pack(dim("Written"), "", Boolean(args.content));
    if (toolName === "edit") {
      const diff = typeof details.diff === "string" ? sanitizeToolText(details.diff) : "";
      const stats = countDiffLines(diff);
      if (!stats) return pack(dim("Applied"), "", false);
      const summary = `${theme.fg("success", `+${stats.added}`)} ${dim("/")} ${theme.fg("error", `-${stats.removed}`)}`;
      return pack(summary, expanded ? renderCardDiff(diff, filePath) : "");
    }
  }

  // Script output and diagnostics are combined before truncation. Only the
  // execution status is reliable, never a marker in the resulting text.
  if (isError && script && !expanded) return pack(theme.fg("error", "Script failed"));
  const output = extractOutput(result, context.showImages, script);
  if (isError) {
    const message = output.trimEnd() || "Tool execution failed";
    if (expanded) {
      return pack(theme.fg("error", "Error"), theme.fg("error", message.replaceAll("\t", "   ")));
    }
    const lines = message.split("\n");
    const diagnostic = shell ? lines.at(-1) : lines[0];
    const extra = lines.length > 1 ? dim(`+${lineLabel(lines.length - 1)}`) : "";
    return pack(theme.fg("error", `Error: ${singleLine(diagnostic ?? message)}`), "", true, extra);
  }

  const count = lineCount(output);
  const body =
    expanded && output
      ? renderHighlightedBlock(
          output,
          toolName === "read" && filePath ? getLanguageFromPath(filePath) : undefined,
          theme,
        )
      : "";

  if (isPartial) {
    const progress =
      script && rawCalls.length
        ? `${rawCalls.filter((call) => call.status !== "running").length}/${rawCalls.length} calls`
        : count
          ? lineLabel(count)
          : "";
    return pack(dim(progress ? `Running (${progress})` : "Running…"), body, Boolean(progress));
  }

  // Pi includes continuation and recovery notices in content. Use metadata
  // for badges only, without parsing or appending those notices a second time.
  const truncation =
    isRecord(details.truncation) && details.truncation.truncated ? details.truncation : undefined;
  if (toolName === "read") {
    const image = result.content.some((block) => block.type === "image");
    const model =
      typeof details.imageUnsupportedByModel === "string"
        ? sanitizeToolText(details.imageUnsupportedByModel)
        : "";
    const parts: string[] = [];
    if (image) parts.push(dim("Image loaded"));
    if (truncation) {
      parts.push(warning(`truncated (${truncation.outputLines}/${truncation.totalLines})`));
    } else if (!image) {
      // A user limit can append a notice without any structured line count.
      parts.push(dim(typeof args.limit === "number" ? "Read" : lineLabel(count)));
    }
    if (model) {
      parts.push(
        warning(
          expanded
            ? `[${model} does not support images; it saw a placeholder instead]`
            : "model saw placeholder",
        ),
      );
    }
    return pack(parts.join(separator), body, Boolean(output || model || truncation));
  }

  const parts: string[] = [];
  if (rawCalls.length) {
    const failed = rawCalls.filter((call) => call.status === "error").length;
    parts.push(
      dim(`${rawCalls.length} ${rawCalls.length === 1 ? "call" : "calls"}`) +
        (failed ? theme.fg("error", ` (${failed} failed)`) : ""),
    );
  }
  if (count) parts.push(dim(lineLabel(count, script ? "output " : "")));
  else if (!rawCalls.length) parts.push(dim(shell ? "No output" : script ? "Completed" : "Done"));
  if (
    truncation ||
    details.fullOutputPath ||
    details.fullOutputError ||
    details.matchLimitReached ||
    details.resultLimitReached ||
    details.entryLimitReached ||
    details.linesTruncated
  ) {
    parts.push(warning("truncated"));
  }
  return pack(
    parts.join(separator),
    body,
    Boolean(count || rawCalls.length || Object.keys(args).length),
  );
}

function renderMergedCompactRow(
  toolName: string,
  result: AgentToolResult<unknown>,
  options: ToolRenderResultOptions,
  theme: Theme,
  context: RenderContext,
  cachedCall: CompactCallParts | undefined,
): Component {
  const call = cachedCall ?? describeCompactCall(toolName, context.args, theme);
  const { summary, meta } = summarizeResult(toolName, result, options, theme, context);
  const icon = statusGlyph(options.isPartial, context.isError, theme);
  return compactRowLine(
    {
      prefix: `${icon} ${call.prefix}`,
      body: call.body,
      bodySuffix: call.suffix,
      summary,
      meta,
      outputPad: context.outputPad,
    },
    theme,
  );
}

function renderResultComponent(
  toolName: string,
  result: AgentToolResult<unknown>,
  options: ToolRenderResultOptions,
  theme: Theme,
  context: RenderContext,
): Component {
  const pad = context.outputPad ?? 0;
  const { summary, meta, calls, body } = summarizeResult(toolName, result, options, theme, context);
  if (!options.expanded) {
    const icon = statusGlyph(options.isPartial, context.isError, theme);
    return compactRowLine({ prefix: `${icon} `, body: summary, meta, outputPad: pad }, theme);
  }
  const header = [summary, meta].filter(Boolean).join(theme.fg("dim", " · "));
  const sections = [header];
  if (calls.length) sections.push(calls.join("\n"));
  if (body) sections.push(body);
  return new Text(sections.join("\n\n"), pad, 0);
}

const COMPACT_TOOLS = new Set([
  "edit",
  "write",
  "read",
  "bash",
  "powershell",
  "codemode",
  "find",
  "grep",
  "ls",
  "tool_search",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);

export const resolveCompactToolRenderer: ToolRendererResolver = (toolName, next) => {
  const base = next();
  if (!COMPACT_TOOLS.has(toolName) && !toolName.startsWith("mcp__")) return base;
  return {
    renderShell: "self",
    renderCall(args, theme, context) {
      const state = context.state as CompactRowState;
      state.callSlot ??= createDynamicSlot(() => {
        state.baseCallComponent = undefined;
      });
      const slot = state.callSlot;
      state.callExpanded = context.expanded;
      state.callUnrendered = true;
      const view = renderCallComponent(toolName, args, theme, context, base, state);
      slot.set(view, () => {
        state.callUnrendered = false;
      });
      return slot;
    },
    renderResult(result, options, theme, context) {
      const state = context.state as CompactRowState;
      // In TUI rows, updateDisplay() calls renderCall then renderResult before painting:
      // fold collapsed call + result onto one borderless line and emit 0 result lines.
      if (!options.expanded && state.callUnrendered && state.callSlot) {
        const merged = renderMergedCompactRow(
          toolName,
          result,
          options,
          theme,
          context,
          state.callParts,
        );
        state.callSlot.set(merged, () => {
          state.callUnrendered = false;
        });
        return EMPTY_COMPONENT;
      }
      const output = renderResultComponent(toolName, result, options, theme, context);
      // HTML export renders the call once, collapsed, and toggles only the result.
      if (options.expanded && state.callExpanded === false) {
        const view = new Container();
        view.addChild(
          renderCallComponent(
            toolName,
            context.args,
            theme,
            { ...context, expanded: true },
            base,
            state,
          ),
        );
        view.addChild(output);
        return view;
      }
      return output;
    },
  };
};
