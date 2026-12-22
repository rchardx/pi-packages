import type {
  AgentToolResult,
  ExtensionAPI,
  MessageRenderer,
  MessageRenderOptions,
  Theme,
  ToolDefinition,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Container,
  sliceByColumn,
  Spacer,
  Text,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type { Activity } from "./activity.ts";
import type { Conversation } from "./conversation.ts";
import { INLINE_SGR_RESET, sanitizeToolText } from "./inline.ts";
import { pathLabel } from "./path.ts";

export { sanitizeToolText };

/** Resolve the active UI through Pi's session bus, independent of package load order. */
export function conversationMessage<T extends object>(
  pi: ExtensionAPI,
  renderer: MessageRenderer<T>,
  describe: (details: T) => Activity[],
): MessageRenderer<T> {
  return (message, options, theme) => {
    const { details } = message;
    if (!details) return renderer(message, options, theme);
    let summary: Container | undefined;
    pi.events.emit("pi-ui:conversation", (view?: Conversation) => {
      // Reserve the component even if Pi mounts history before session_start.
      if (!options.expanded) summary ??= new Container();
      if (!view) return;
      const slot = view.message(details);
      slot.update(options.expanded ? [] : describe(details));
      summary?.addChild(slot.view(theme, options.outputPad));
    });
    return summary ?? renderer(message, options, theme);
  };
}

export type CompactContext<Args = unknown> = Omit<
  Parameters<NonNullable<ToolDefinition["renderResult"]>>[3],
  "args"
> & {
  args: Args;
};

/** Plain label and path; remaining fields may include trusted theme styles. */
export interface CompactCall {
  label: string;
  target?: string;
  /** File or directory following the label and optional target. */
  path?: string;
  preview?: string;
  suffix?: string;
}

export interface CompactResult {
  /** Actual nested calls replace argument previews and take priority over secondary counts. */
  composition?: string;
  summary: string;
  /** Continuation clipped before the target and primary summary. */
  summaryDetail?: string;
  /** A secondary count or badge, dropped before the summary. */
  meta?: string;
  /** Include the word "cancelled" or "skipped" in the summary for the shared "-" glyph. */
  status?: "warning" | "cancelled" | "skipped";
  /** Rich, unpadded content. Only construct it when expanded. */
  body?: Component;
}

const icons = {
  pending: ["dim", "•"],
  working: ["accent", "…"],
  success: ["muted", "✓"],
  error: ["error", "✗"],
  warning: ["warning", "!"],
  cancelled: ["muted", "-"],
  skipped: ["muted", "-"],
  message: ["accent", "→"],
} as const;

type Outcome = Omit<CompactResult, "status"> & {
  status: keyof typeof icons;
  durationMs?: number | undefined;
};

function horizontalMarginCols(width: number, outputPad: number, minContent = 1): number {
  return Math.min(Math.max(0, outputPad), Math.max(0, Math.floor((width - minContent) / 2)));
}

export function padComponent(inner: Component, outputPad: number): Component {
  let cache: { width: number; source: readonly string[]; lines: string[] } | undefined;
  return {
    invalidate() {
      cache = undefined;
      inner.invalidate?.();
    },
    render(width) {
      // Leave room for a wide grapheme; at one column even an unpadded Text can overflow.
      if (width === 1)
        return inner.render(width).map((line) => (visibleWidth(line) > width ? "…" : line));
      const marginCols = horizontalMarginCols(width, outputPad, 2);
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

function glyph(status: Outcome["status"], theme: Theme): string {
  const [color, icon] = icons[status];
  return theme.fg(color, icon);
}

function title(call: CompactCall, theme: Theme): string {
  const label = theme.fg("toolTitle", theme.bold(sanitizeToolText(call.label)));
  return label + (call.target ? ` ${call.target}` : "");
}

function heading(call: CompactCall, theme: Theme): string {
  return (
    title(call, theme) +
    (call.path ? ` ${theme.fg("accent", sanitizeToolText(call.path))}` : "") +
    (call.preview ? `  ${call.preview}` : "")
  );
}

function metadata(
  outcome: Outcome,
  options: Pick<MessageRenderOptions, "keyHint" | "expanded">,
  theme: Theme,
): string[] {
  const duration = formatDuration(outcome.durationMs);
  const hint =
    options.expanded || outcome.status === "error"
      ? options.keyHint("app.tools.expand", options.expanded ? "to collapse" : "to expand")
      : "";
  return [outcome.meta ?? "", duration ? theme.fg("dim", duration) : "", hint].filter(Boolean);
}

function expanded(
  call: CompactCall | undefined,
  outcome: Outcome,
  options: MessageRenderOptions,
  theme: Theme,
): Component {
  const view = new Container();
  const title = call
    ? `${glyph(outcome.status, theme)} ${heading(call, theme)}${call.suffix ?? ""}`
    : "";
  const header = [
    title,
    outcome.summary + (outcome.summaryDetail ?? ""),
    ...metadata(outcome, options, theme),
  ]
    .filter(Boolean)
    .join(theme.fg("dim", " · "));
  view.addChild(new Text(header, 0, 0));
  if (outcome.body) {
    view.addChild(new Spacer(1));
    view.addChild(outcome.body);
  }
  return padComponent(view, options.outputPad);
}

function compactLine(
  call: CompactCall | undefined,
  outcome: Outcome,
  keyHint: MessageRenderOptions["keyHint"],
  theme: Theme,
): (width: number) => string {
  const flat = (text: string) => text.replace(/\r\n?|\n/gu, " ⏎ ").replaceAll("\t", "   ");
  const prefix = `${glyph(outcome.status, theme)} `;
  const detail = flat(outcome.summaryDetail ?? "");
  const label = call ? flat(title(call, theme)) : flat(outcome.summary) + detail;
  const path = call?.path ? flat(sanitizeToolText(call.path)) : "";
  // Leave URLs alone without treating a Windows drive letter as a scheme.
  const location = path && !/^[a-z][a-z\d+.-]+:/iu.test(path) ? pathLabel(path) : undefined;
  const pathStart = location ? visibleWidth(label) + 1 : 0;
  const target = path ? `${label} ${theme.fg("accent", path)}` : label;
  const preview = call?.preview ? flat(`  ${call.preview}`) : "";
  const suffix = flat(call?.suffix ?? "");
  const summary = call ? flat(outcome.summary) : "";
  const meta = metadata(outcome, { keyHint, expanded: false }, theme).map(flat);
  const sep = theme.fg("dim", " · ");
  const ellipsis = theme.fg("dim", "…");

  function clip(text: string, columns: number): string {
    if (columns <= 0) return "";
    if (visibleWidth(text) <= columns) return text;
    const clipped = sliceByColumn(text, 0, columns - visibleWidth(ellipsis), true);
    if (!visibleWidth(clipped)) return ellipsis;
    return clipped + (clipped.includes("\u001b[") ? INLINE_SGR_RESET : "") + ellipsis;
  }

  if (outcome.composition) {
    const failed = outcome.status === "error";
    const result = flat(outcome.summary) + detail;
    const primary =
      prefix +
      [call && label, failed && result, flat(outcome.composition)].filter(Boolean).join(sep);
    const extras = [failed ? "" : result, ...meta].filter(Boolean);
    return (width) => {
      let line = primary;
      for (const extra of extras) {
        if (visibleWidth(line + sep + extra) > width) break;
        line += sep + extra;
      }
      return clip(line, width);
    };
  }
  meta.reverse();

  function fitTarget(columns: number): string {
    const budget = columns - pathStart;
    if (!location || budget <= 0) return clip(target, columns);
    const keepSuffix = budget >= location.basenameWidth + suffixWidth;
    const shortened = location.fit(keepSuffix ? budget - suffixWidth : budget);
    return `${label} ${theme.fg("accent", shortened)}${keepSuffix ? suffix : ""}`;
  }

  function clipCall(columns: number): string {
    if (columns < targetWidth + suffixWidth) return fitTarget(columns);
    const available = columns - suffixWidth;
    const body = preview && available >= targetWidth + 3 ? target + preview : target;
    return clip(body, available) + suffix;
  }

  const targetWidth = visibleWidth(target);
  const suffixWidth = visibleWidth(suffix);
  const summaryWidth = visibleWidth(summary);
  // Label-only calls (notably server/tool names) need the label itself to identify the action.
  const targetFloor = Math.min(targetWidth, call?.target || path ? 10 : 14);
  return (width) => {
    const available = width - visibleWidth(prefix) - (summary ? visibleWidth(sep) : 0);
    const diagnostic = Math.min(summaryWidth, 16);
    const pathBudget = available - diagnostic;
    const pathFloor = location && pathBudget > pathStart ? visibleWidth(fitTarget(pathBudget)) : 0;
    // Only spend space left by the fitted path, range and diagnostic on metadata.
    const primaryWidth = location ? pathFloor + diagnostic : targetWidth + summaryWidth;
    // Keep room for a recognizable target and diagnostic before secondary badges and time.
    let tail = "";
    for (const part of meta) {
      if (location && !pathFloor) break;
      const candidate = sep + part + tail;
      const hint = outcome.status === "error" && !tail;
      const targetMin = hint ? targetFloor : Math.min(targetWidth, 14);
      const summaryMin = hint ? Math.min(summaryWidth, 12) : diagnostic;
      const minimum = primaryWidth <= available ? primaryWidth : targetMin + summaryMin;
      if (available - visibleWidth(candidate) < minimum) break;
      tail = candidate;
    }
    const middle = available - visibleWidth(tail);
    if (middle < 6) {
      const columns = width - visibleWidth(prefix);
      return location && columns > pathStart
        ? prefix + clipCall(columns)
        : clip(prefix + target + suffix, width);
    }
    if (!summary) return prefix + clipCall(middle) + tail;
    const callCols = pathFloor
      ? Math.max(pathFloor, middle - summaryWidth)
      : Math.max(
          tail ? targetFloor : 0,
          middle - summaryWidth,
          Math.min(targetWidth, Math.floor(middle * 0.4)),
        );
    const left = clipCall(callCols);
    const remaining = middle - visibleWidth(left);
    const result = remaining > summaryWidth ? summary + detail : summary;
    return prefix + left + sep + clip(result, remaining) + tail;
  };
}

/** Pi composes both slots before painting in the TUI, but paints the call first in HTML. */
function row(
  call: CompactCall | undefined,
  { outputPad, keyHint }: MessageRenderOptions,
  theme: Theme,
  outcome: Outcome = { status: "pending", summary: "" },
) {
  let line: ((width: number) => string) | undefined;
  let cache: { width: number; lines: string[] } | undefined;
  return {
    outcome,
    painted: false,
    invalidate() {
      line = undefined;
      cache = undefined;
    },
    render(width: number) {
      this.painted = true;
      if (cache?.width !== width) {
        line ??= compactLine(call, this.outcome, keyHint, theme);
        const pad = horizontalMarginCols(width, outputPad);
        cache = { width, lines: [" ".repeat(pad) + line(width - pad * 2)] };
      }
      return cache.lines;
    },
  };
}

/** Standalone event with the same layout as a merged call and result. */
export function compactMessage(
  message: CompactCall & Outcome,
  options: MessageRenderOptions,
  theme: Theme,
): Component {
  return options.expanded
    ? expanded(message, message, options, theme)
    : row(message, options, theme, message);
}

interface RowState {
  compactCall?: ReturnType<typeof row> | undefined;
  expandedCall?: Component | undefined;
}

/** Spread the returned renderers into a tool definition. Never pass raw tool data as styled text. */
export function compactTool<Args = unknown, Details = unknown>(owner: {
  call(args: Args, theme: Theme): CompactCall;
  result(
    result: AgentToolResult<Details>,
    context: CompactContext<Args>,
    theme: Theme,
  ): CompactResult;
  expandedCall?(args: Args, theme: Theme, context: CompactContext<Args>, icon: string): Component;
}) {
  function expandedCall(args: Args, theme: Theme, context: CompactContext<Args>) {
    const state: RowState = context.state;
    if (owner.expandedCall) {
      const icon = glyph(
        context.isError ? "error" : context.isPartial ? "pending" : "success",
        theme,
      );
      const inner = owner.expandedCall(
        args,
        theme,
        { ...context, lastComponent: state.expandedCall },
        icon,
      );
      state.expandedCall = inner;
      return padComponent(inner, context.outputPad);
    }
    const call = owner.call(args, theme);
    return padComponent(
      new Text(`${heading(call, theme)}${call.suffix ?? ""}`, 0, 0),
      context.outputPad,
    );
  }

  return {
    renderShell: "self" as const,
    renderCall(args: Args, theme: Theme, context: CompactContext<Args>): Component {
      const state: RowState = context.state;
      if (context.expanded) {
        state.compactCall = undefined;
        return expandedCall(args, theme, context);
      }
      state.expandedCall = undefined;
      state.compactCall = row(owner.call(args, theme), context, theme);
      return state.compactCall;
    },
    renderResult(
      result: AgentToolResult<Details>,
      options: ToolRenderResultOptions,
      theme: Theme,
      context: CompactContext<Args>,
    ): Component {
      const state: RowState = context.state;
      const parts = owner.result(result, context, theme);
      const outcome: Outcome = {
        ...parts,
        status: context.isError
          ? "error"
          : options.isPartial
            ? "working"
            : (parts.status ?? "success"),
        durationMs: options.isPartial ? undefined : context.durationMs,
      };
      if (!options.expanded) {
        if (!state.compactCall || state.compactCall.painted)
          return row(undefined, context, theme, outcome);
        state.compactCall.outcome = outcome;
        return new Container();
      }
      // A default expanded heading shows just the arguments: the result owns its actual status.
      if (!owner.expandedCall) outcome.summary = `${glyph(outcome.status, theme)} ${parts.summary}`;
      const output = expanded(undefined, outcome, context, theme);
      if (!state.compactCall) return output;
      // HTML toggles only results. Include the full call alongside the expanded result.
      const view = new Container();
      view.addChild(expandedCall(context.args, theme, context));
      view.addChild(output);
      return view;
    },
  };
}
