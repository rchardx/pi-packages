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

const INLINE_SGR_RESET = "\u001b[22;23;24;25;27;28;29;39m";
const CODEMODE_SCRIPT_HEADER = /^Script (?:completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/;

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

/**
 * Single-line TUI component that clips `body` with `sliceByColumn` before `suffix` so
 * enclosing `Box` background fills are never cleared by full SGR resets.
 */
function oneLineText(body: string, theme: Pick<Theme, "fg">, prefix = "", suffix = ""): Component {
  const cleanBody = (body.split("\n", 1)[0] ?? "").replaceAll("\t", "   ");
  const full = prefix + cleanBody + suffix;
  const ellipsis = theme.fg("dim", "…");
  const ending = INLINE_SGR_RESET + ellipsis;
  return {
    invalidate() {},
    render(width: number): string[] {
      if (width <= 0) return [""];
      if (visibleWidth(full) <= width) return [full];
      const budget = width - visibleWidth(ellipsis);
      if (budget <= 0) return [ellipsis];
      if (suffix) {
        const available = budget - visibleWidth(prefix) - visibleWidth(suffix);
        if (available > 0) {
          const preview = sliceByColumn(cleanBody, 0, available, true);
          if (visibleWidth(preview) > 0) return [prefix + preview + ending + suffix];
        }
      }
      return [sliceByColumn(full, 0, budget, true) + ending];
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

/** Avoid clearing the enclosing Box background when Pi's `renderDiff` uses inverse SGR on word diffs. */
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

function renderCompactCall(
  toolName: string,
  args: unknown,
  theme: Theme,
  context: RenderContext,
): Component {
  const record = isRecord(args) ? args : undefined;
  const argument = (value: string, limit: number) =>
    context.expanded ? sanitizeToolText(value) : singleLine(value, limit);
  const title = (value: string) => theme.fg("toolTitle", theme.bold(value));
  const heading = (body: string, prefix: string, suffix = "") =>
    context.expanded
      ? new Text(prefix + body + suffix, 0, 0)
      : oneLineText(body, theme, prefix, suffix);
  // Show the supplied path; Pi owns path resolution, including aliases and file URLs.
  const pathLabel = (raw: unknown, fallback = "") => {
    if (raw != null && typeof raw !== "string") return theme.fg("error", "[invalid arg]");
    const value = raw || fallback;
    return value ? theme.fg("accent", sanitizeToolText(value)) : theme.fg("toolOutput", "...");
  };

  if (toolName === "edit" || toolName === "write" || toolName === "read") {
    const rawPath = record?.path ?? record?.file_path;
    const path = pathLabel(rawPath);
    const prefix = `${title(toolName)} `;
    if (toolName === "edit") {
      const count = Array.isArray(record?.edits) ? record.edits.length : 0;
      return heading(path, prefix, count > 1 ? theme.fg("dim", ` (${count} edits)`) : "");
    }
    if (toolName === "read") {
      const range = formatReadLineRange(
        record?.offset as number | undefined,
        record?.limit as number | undefined,
      );
      return heading(path, prefix, range ? theme.fg("warning", range) : "");
    }
    const source = typeof record?.content === "string" ? record.content : "";
    const count = lineCount(source.replace(/\r\n?/gu, "\n"));
    const suffix = count ? theme.fg("dim", ` (${lineLabel(count)})`) : "";
    if (!context.expanded || !source) return heading(path, prefix, suffix);
    const lang = typeof rawPath === "string" ? getLanguageFromPath(rawPath) : undefined;
    const body = renderHighlightedBlock(sanitizeToolText(source), lang, theme);
    return new Text(`${prefix}${path}${suffix}\n\n${body}`, 0, 0);
  }

  if (toolName === "bash" || toolName === "powershell") {
    const prompt = toolName === "powershell" ? "PS>" : "$";
    const rawCmd = record?.command;
    const prefix = `${title(prompt)} `;
    const timeout =
      typeof record?.timeout === "number" && Number.isFinite(record.timeout)
        ? theme.fg("muted", ` (timeout ${record.timeout}s)`)
        : "";
    if (rawCmd != null && typeof rawCmd !== "string")
      return heading(theme.fg("error", "[invalid arg]"), prefix, timeout);
    const command = context.expanded
      ? sanitizeToolText(rawCmd ?? "").replaceAll("\t", "   ")
      : singleLineCommand(rawCmd ?? "");
    return heading(command ? title(command) : theme.fg("toolOutput", "..."), prefix, timeout);
  }

  if (toolName === "codemode") {
    const label = title(toolName);
    const rawCode = record?.code;
    if (rawCode !== undefined && rawCode !== null && typeof rawCode !== "string") {
      return oneLineText(`${label} ${theme.fg("error", "[invalid arg]")}`, theme);
    }
    const code = typeof rawCode === "string" ? sanitizeToolText(rawCode).trim() : "";
    if (!code) return oneLineText(label, theme);
    if (context.expanded) {
      return new Text(`${label}\n\n${renderHighlightedBlock(code, "javascript", theme)}`, 0, 0);
    }
    const lines = code.split("\n");
    const firstMeaningful =
      lines
        .map((line) => line.trim())
        .find((line) => line.length > 0 && !line.startsWith("// @options:")) ?? "";
    const countSuffix = theme.fg("dim", ` (${lineLabel(lines.length)})`);
    const preview = firstMeaningful ? theme.fg("muted", singleLine(firstMeaningful, 96)) : "";
    return preview
      ? oneLineText(preview, theme, `${label}  `, countSuffix)
      : oneLineText(label + countSuffix, theme);
  }

  if (toolName === "find" || toolName === "grep") {
    const rawPattern = record?.pattern;
    const value = typeof rawPattern === "string" ? argument(rawPattern, 80) : "";
    const pattern =
      rawPattern != null && typeof rawPattern !== "string"
        ? theme.fg("error", "[invalid arg]")
        : theme.fg("accent", toolName === "grep" ? `/${value}/` : value);
    const inPath = ` ${theme.fg("toolOutput", "in")} ${pathLabel(record?.path, ".")}`;
    const extras: string[] = [];
    if (toolName === "grep" && typeof record?.glob === "string" && record.glob.trim()) {
      extras.push(`(${argument(record.glob, 40)})`);
    }
    if (typeof record?.limit === "number" && Number.isFinite(record.limit)) {
      extras.push(toolName === "grep" ? `limit ${record.limit}` : `(limit ${record.limit})`);
    }
    const suffix = extras.length > 0 ? theme.fg("toolOutput", ` ${extras.join(" ")}`) : "";
    return heading(pattern + inPath, `${title(toolName)} `, suffix);
  }

  if (toolName === "ls") {
    const suffix =
      typeof record?.limit === "number" && Number.isFinite(record.limit)
        ? theme.fg("toolOutput", ` (limit ${record.limit})`)
        : "";
    return heading(pathLabel(record?.path, "."), `${title(toolName)} `, suffix);
  }

  const label = title(argument(formatMcpLabel(toolName), 80));
  const formatted = formatGenericArgs(args, context.expanded);
  if (!formatted) return heading("", label);
  return heading(theme.fg("muted", formatted), label + (context.expanded ? "\n" : "  "));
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

function renderCompactResult(
  toolName: string,
  result: AgentToolResult<unknown>,
  { expanded, isPartial }: ToolRenderResultOptions,
  theme: Theme,
  context: RenderContext,
): Component {
  const { isError } = context;
  const args = isRecord(context.args) ? context.args : {};
  const details = isRecord(result.details) ? result.details : {};
  const path = args.path ?? args.file_path;
  const filePath = typeof path === "string" ? path : undefined;
  const script = toolName === "codemode";
  const shell = toolName === "bash" || toolName === "powershell";
  const calls = script ? ((result.details as CodemodeToolDetails | undefined)?.calls ?? []) : [];
  const dim = (text: string) => theme.fg("dim", text);
  const warning = (text: string) => theme.fg("warning", text);
  const duration = isPartial ? undefined : formatDuration(context.durationMs);
  const separator = dim(" · ");
  const hint = context.keyHint("app.tools.expand", expanded ? "to collapse" : "to expand");

  // Keep the outcome ahead of timing and shortcut hints on narrow terminals.
  function card(summary: string, body = "", expandable = true): Component {
    const header = [summary, duration && dim(duration), expandable && hint]
      .filter(Boolean)
      .join(separator);
    if (!expanded) return oneLineText(header, theme);
    const sections = [header];
    if (calls.length) sections.push(formatCodemodeCalls(calls, theme).join("\n"));
    if (body) sections.push(body);
    return new Text(sections.join("\n\n"), 0, 0);
  }

  // Writes and edits have authoritative structured inputs. The host's success
  // message is not the data being previewed.
  if (!isError && !isPartial) {
    if (toolName === "bash" && isBackgroundStartDetails(details)) {
      return card(dim(`Started background job ${sanitizeToolText(details.jobId)}`), "", false);
    }
    if (toolName === "write") return card(dim("Written"), "", Boolean(args.content));
    if (toolName === "edit") {
      const diff = typeof details.diff === "string" ? sanitizeToolText(details.diff) : "";
      const stats = countDiffLines(diff);
      if (!stats) return card(dim("Applied"), "", false);
      const summary = `${theme.fg("success", `+${stats.added}`)} ${dim("/")} ${theme.fg("error", `-${stats.removed}`)}`;
      return card(summary, expanded ? renderCardDiff(diff, filePath) : "");
    }
  }

  // Script output and diagnostics are combined before truncation. Only the
  // execution status is reliable, never a marker in the resulting text.
  if (isError && script && !expanded) return card(theme.fg("error", "Script failed"));
  const output = extractOutput(result, context.showImages, script);
  if (isError) {
    const message = output.trimEnd() || "Tool execution failed";
    if (expanded)
      return card(theme.fg("error", "Error"), theme.fg("error", message.replaceAll("\t", "   ")));
    const lines = message.split("\n");
    const diagnostic = shell ? lines.at(-1) : lines[0];
    const summary = theme.fg("error", `Error: ${singleLine(diagnostic ?? message)}`);
    return card(
      lines.length > 1 ? summary + separator + dim(`+${lineLabel(lines.length - 1)}`) : summary,
    );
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
      script && calls.length
        ? `${calls.filter((call) => call.status !== "running").length}/${calls.length} calls`
        : count
          ? lineLabel(count)
          : "";
    return card(dim(progress ? `Running (${progress})` : "Running…"), body, Boolean(progress));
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
    if (truncation)
      parts.push(warning(`truncated (${truncation.outputLines}/${truncation.totalLines})`));
    // A user limit can append a notice without any structured line count.
    else if (!image) parts.push(dim(typeof args.limit === "number" ? "Read" : lineLabel(count)));
    if (model)
      parts.push(
        warning(
          expanded
            ? `[${model} does not support images; it saw a placeholder instead]`
            : "model saw placeholder",
        ),
      );
    return card(parts.join(separator), body, Boolean(output || model || truncation));
  }

  const parts: string[] = [];
  if (calls.length) {
    const failed = calls.filter((call) => call.status === "error").length;
    parts.push(
      dim(`${calls.length} ${calls.length === 1 ? "call" : "calls"}`) +
        (failed ? theme.fg("error", ` (${failed} failed)`) : ""),
    );
  }
  if (count) parts.push(dim(lineLabel(count, script ? "output " : "")));
  else if (!calls.length) parts.push(dim(shell ? "No output" : script ? "Completed" : "Done"));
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
  return card(
    parts.join(separator),
    body,
    Boolean(count || calls.length || Object.keys(args).length),
  );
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
    renderShell: "default",
    renderCall(args, theme, context) {
      const lastComponent = context.state.callExpanded ? context.lastComponent : undefined;
      context.state.callExpanded = context.expanded;
      // Pi owns incremental write highlighting and script reuse. Only pass its own
      // previous component back to it, never the compact header on an expand toggle.
      if (
        context.expanded &&
        base?.renderCall &&
        (toolName === "write" || toolName === "codemode")
      ) {
        const clean = isRecord(args)
          ? Object.fromEntries(
              Object.entries(args).map(([key, value]) => [
                key,
                typeof value === "string" ? sanitizeToolText(value) : value,
              ]),
            )
          : args;
        return base.renderCall(clean, theme, { ...context, args: clean, lastComponent });
      }
      return renderCompactCall(toolName, args, theme, context);
    },
    renderResult(result, options, theme, context) {
      const output = renderCompactResult(toolName, result, options, theme, context);
      // HTML export renders the call once, collapsed, and toggles only the result.
      if (options.expanded && context.state.callExpanded === false) {
        const view = new Container();
        view.addChild(renderCompactCall(toolName, context.args, theme, context));
        view.addChild(output);
        return view;
      }
      return output;
    },
  };
};
