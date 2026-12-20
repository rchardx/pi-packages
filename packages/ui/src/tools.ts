import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type AgentToolResult,
  type CodemodeToolDetails,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type EditToolDetails,
  formatReadLineRange,
  formatSize,
  getLanguageFromPath,
  highlightCode,
  renderDiff,
  type Theme,
  type ToolDefinition,
  type ToolRendererResolver,
  type ToolRenderers,
  type ToolRenderResultOptions,
  type TruncationResult,
} from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  type Component,
  Container,
  getCapabilities,
  hyperlink,
  Spacer,
  sliceByColumn,
  stripTerminalSequences,
  Text,
  visibleWidth,
} from "@earendil-works/pi-tui";

type RenderContext = Parameters<NonNullable<ToolDefinition["renderResult"]>>[3];

const INLINE_SGR_RESET = "\u001b[22;23;24;25;27;28;29;39m";
const CODEMODE_SCRIPT_HEADER = /^Script (?:completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/;

/** Workspace suite tools that already render compact single-row collapsed cards. */
const PASSTHROUGH_TOOLS = new Set([
  "ask",
  "bash_cancel",
  "subagent",
  "subagent_cancel",
  "subagent_list",
  "subagent_send",
  "subagent_wait",
  "swarm",
  "web_fetch",
  "web_search",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Strip terminal escape sequences, cursor markers, and control characters while keeping tabs and newlines. */
export function sanitizeToolText(value: string): string {
  return stripTerminalSequences(value)
    .replaceAll(CURSOR_MARKER, "")
    .replace(/\r\n?/gu, "\n")
    .replace(/[\p{Cc}]/gu, (ch) => (ch === "\n" || ch === "\t" ? ch : ""));
}

/** Flatten arbitrary text into a single codepoint-safe display line. */
export function singleLine(value: string, max = 120): string {
  const flat = sanitizeToolText(value).trim().replace(/\s+/gu, " ");
  if (!Number.isFinite(max)) return flat;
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
export function oneLineText(
  body: string,
  theme: Pick<Theme, "fg">,
  prefix = "",
  suffix = "",
): Component {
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

function shortenHome(rawPath: string): string {
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  if (!home) return rawPath;
  const resolvedHome = resolve(home);
  const resolvedPath = isAbsolute(rawPath) ? resolve(rawPath) : undefined;
  if (!resolvedPath) return rawPath;
  const rel = relative(resolvedHome, resolvedPath);
  const inside = rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  if (!inside) return rawPath;
  return rel === "" ? "~" : `~${sep}${rel}`;
}

function formatToolPath(
  rawPath: unknown,
  theme: Theme,
  cwd: string,
  emptyFallback?: string,
): string {
  if (rawPath !== undefined && rawPath !== null && typeof rawPath !== "string") {
    return theme.fg("error", "[invalid arg]");
  }
  const clean = typeof rawPath === "string" ? sanitizeToolText(rawPath).trim() : "";
  const value = clean || emptyFallback || "";
  if (!value) return theme.fg("toolOutput", "...");
  const display = theme.fg("accent", shortenHome(value));
  if (!getCapabilities().hyperlinks) return display;
  const target = isAbsolute(value) ? value : resolve(cwd, value);
  return hyperlink(display, pathToFileURL(target).href);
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

function joinSummaryRow(
  styledParts: readonly string[],
  theme: Pick<Theme, "fg">,
  hint?: string,
): string {
  const sep = theme.fg("dim", " · ");
  const items = styledParts.filter(Boolean);
  if (hint) items.push(hint);
  return items.join(sep);
}

function extractTextOutput(result: AgentToolResult<unknown>): string {
  return result.content
    .flatMap((block) => (block.type === "text" ? [sanitizeToolText(block.text)] : []))
    .join("\n");
}

function trimTrailingBlankLines(lines: readonly string[]): string[] {
  let end = lines.length;
  while (end > 0 && lines[end - 1]?.trim() === "") end--;
  return lines.slice(0, end);
}

function countNonEmptyLines(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimTrailingBlankLines(trimmed.split("\n")).length;
}

export function countDiffLines(
  diff: string | undefined,
): { added: number; removed: number } | undefined {
  if (typeof diff !== "string" || diff.trim() === "") return undefined;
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

function getTruncation(details: unknown): TruncationResult | undefined {
  if (!isRecord(details) || !isRecord(details.truncation)) return undefined;
  return details.truncation.truncated === true
    ? (details.truncation as unknown as TruncationResult)
    : undefined;
}

function getFullOutputPath(details: unknown): string | undefined {
  if (!isRecord(details) || typeof details.fullOutputPath !== "string" || !details.fullOutputPath) {
    return undefined;
  }
  return sanitizeToolText(details.fullOutputPath);
}

function getFullOutputError(details: unknown): string | undefined {
  if (
    !isRecord(details) ||
    typeof details.fullOutputError !== "string" ||
    !details.fullOutputError
  ) {
    return undefined;
  }
  return sanitizeToolText(details.fullOutputError);
}

function formatMcpLabel(toolName: string): string {
  const match = /^mcp__(.+?)__(.+)$/u.exec(toolName);
  return match ? `${match[1]}/${match[2]}` : toolName;
}

function formatGenericArgsInline(args: unknown): string {
  if (args == null) return "";
  const entries = isRecord(args) ? Object.entries(args) : [["args", args] as const];
  if (entries.length === 0) return "";
  return entries
    .map(([key, val]) => {
      const cleanKey = singleLine(String(key), 32);
      const rawVal =
        typeof val === "string"
          ? singleLine(val, 48)
          : singleLine(JSON.stringify(val) ?? String(val), 48);
      return `${cleanKey}=${typeof val === "string" ? JSON.stringify(rawVal) : rawVal}`;
    })
    .join(" ");
}

function formatGenericArgsExpanded(args: unknown): string {
  if (args == null) return "";
  const entries = isRecord(args) ? Object.entries(args) : [["args", args] as const];
  if (entries.length === 0) return "";
  return entries
    .map(([key, val]) => {
      const cleanKey = singleLine(String(key), 64);
      const raw =
        typeof val === "string"
          ? sanitizeToolText(val)
          : sanitizeToolText(JSON.stringify(val, null, 2) ?? String(val));
      const indented = raw.replaceAll("\t", "   ").split("\n").join("\n    ");
      return `  ${cleanKey}: ${indented}`;
    })
    .join("\n");
}

function renderHighlightedBlock(code: string, lang: string | undefined, theme: Theme): string {
  const clean = sanitizeToolText(code).replaceAll("\t", "   ");
  const lines = trimTrailingBlankLines(
    lang
      ? highlightCode(clean, lang)
      : clean.split("\n").map((line) => theme.fg("toolOutput", line)),
  );
  return lines.join("\n");
}

function renderCompactCall(
  toolName: string,
  args: unknown,
  theme: Theme,
  context: RenderContext,
): Component {
  const record = isRecord(args) ? args : undefined;

  if (toolName === "edit") {
    const title = `${theme.fg("toolTitle", theme.bold("edit"))} `;
    const path = formatToolPath(record?.path ?? record?.file_path, theme, context.cwd);
    const editsCount = Array.isArray(record?.edits) ? record.edits.length : 0;
    const suffix = editsCount > 1 ? theme.fg("dim", ` (${editsCount} edits)`) : "";
    return oneLineText(path, theme, title, suffix);
  }

  if (toolName === "write") {
    const title = `${theme.fg("toolTitle", theme.bold("write"))} `;
    const rawPath = record?.path ?? record?.file_path;
    const path = formatToolPath(rawPath, theme, context.cwd);
    const content = record?.content;
    const lineCount =
      typeof content === "string" && content.length > 0
        ? trimTrailingBlankLines(content.replace(/\r\n?/gu, "\n").split("\n")).length
        : 0;
    const suffix =
      lineCount > 0 ? theme.fg("dim", ` (${lineCount} ${lineCount === 1 ? "line" : "lines"})`) : "";
    if (context.expanded && typeof content === "string" && content.length > 0) {
      const lang = typeof rawPath === "string" ? getLanguageFromPath(rawPath) : undefined;
      const body = renderHighlightedBlock(content, lang, theme);
      const view = new Container();
      view.addChild(new Text(title + path + suffix, 0, 0));
      if (body) {
        view.addChild(new Spacer(1));
        view.addChild(new Text(body, 0, 0));
      }
      return view;
    }
    return oneLineText(path, theme, title, suffix);
  }

  if (toolName === "read") {
    const title = `${theme.fg("toolTitle", theme.bold("read"))} `;
    const path = formatToolPath(record?.path ?? record?.file_path, theme, context.cwd);
    const range = formatReadLineRange(
      record?.offset as number | undefined,
      record?.limit as number | undefined,
    );
    const suffix = range ? theme.fg("warning", range) : "";
    return oneLineText(path, theme, title, suffix);
  }

  if (toolName === "bash" || toolName === "powershell") {
    const prompt = toolName === "powershell" ? "PS>" : "$";
    const rawCmd = record?.command;
    const invalid = rawCmd !== undefined && rawCmd !== null && typeof rawCmd !== "string";
    const timeout =
      typeof record?.timeout === "number" && Number.isFinite(record.timeout)
        ? theme.fg("muted", ` (timeout ${record.timeout}s)`)
        : "";
    if (context.expanded && typeof rawCmd === "string" && rawCmd.includes("\n")) {
      const cleanCmd = sanitizeToolText(rawCmd).trim().replaceAll("\t", "   ");
      return new Text(theme.fg("toolTitle", theme.bold(`${prompt} ${cleanCmd}`)) + timeout, 0, 0);
    }
    const prefix = `${theme.fg("toolTitle", theme.bold(prompt))} `;
    const cmdText = invalid
      ? theme.fg("error", "[invalid arg]")
      : typeof rawCmd === "string" && rawCmd.trim()
        ? theme.fg("toolTitle", theme.bold(singleLineCommand(rawCmd)))
        : theme.fg("toolOutput", "...");
    return oneLineText(cmdText, theme, prefix, timeout);
  }

  if (toolName === "codemode") {
    const title = theme.fg("toolTitle", theme.bold("codemode"));
    const rawCode = record?.code;
    if (rawCode !== undefined && rawCode !== null && typeof rawCode !== "string") {
      return oneLineText(`${title} ${theme.fg("error", "[invalid arg]")}`, theme);
    }
    const code = typeof rawCode === "string" ? sanitizeToolText(rawCode).trim() : "";
    if (!code) return oneLineText(title, theme);
    const lines = code.split("\n");
    if (context.expanded) {
      const view = new Container();
      view.addChild(new Text(title, 0, 0));
      view.addChild(new Spacer(1));
      view.addChild(new Text(renderHighlightedBlock(code, "javascript", theme), 0, 0));
      return view;
    }
    const firstMeaningful =
      lines
        .map((line) => line.trim())
        .find((line) => line.length > 0 && !line.startsWith("// @options:")) ?? "";
    const countSuffix = theme.fg(
      "dim",
      ` (${lines.length} ${lines.length === 1 ? "line" : "lines"})`,
    );
    const preview = firstMeaningful ? theme.fg("muted", singleLine(firstMeaningful, 96)) : "";
    return preview
      ? oneLineText(preview, theme, `${title}  `, countSuffix)
      : oneLineText(title + countSuffix, theme);
  }

  if (toolName === "find" || toolName === "grep") {
    const title = `${theme.fg("toolTitle", theme.bold(toolName))} `;
    const rawPattern = record?.pattern;
    const pattern =
      rawPattern !== undefined && rawPattern !== null && typeof rawPattern !== "string"
        ? theme.fg("error", "[invalid arg]")
        : theme.fg(
            "accent",
            toolName === "grep"
              ? `/${typeof rawPattern === "string" ? singleLine(rawPattern, 80) : ""}/`
              : typeof rawPattern === "string"
                ? singleLine(rawPattern, 80)
                : "",
          );
    const inPath = ` ${theme.fg("toolOutput", "in")} ${formatToolPath(record?.path, theme, context.cwd, ".")}`;
    const extras: string[] = [];
    if (toolName === "grep" && typeof record?.glob === "string" && record.glob.trim()) {
      extras.push(`(${singleLine(record.glob, 40)})`);
    }
    if (typeof record?.limit === "number" && Number.isFinite(record.limit)) {
      extras.push(toolName === "grep" ? `limit ${record.limit}` : `(limit ${record.limit})`);
    }
    const suffix = extras.length > 0 ? theme.fg("toolOutput", ` ${extras.join(" ")}`) : "";
    return oneLineText(pattern + inPath, theme, title, suffix);
  }

  if (toolName === "ls") {
    const title = `${theme.fg("toolTitle", theme.bold("ls"))} `;
    const path = formatToolPath(record?.path, theme, context.cwd, ".");
    const suffix =
      typeof record?.limit === "number" && Number.isFinite(record.limit)
        ? theme.fg("toolOutput", ` (limit ${record.limit})`)
        : "";
    return oneLineText(path, theme, title, suffix);
  }

  const label = formatMcpLabel(toolName);
  const title = theme.fg("toolTitle", theme.bold(singleLine(label, 80)));
  if (context.expanded) {
    const expandedArgs = formatGenericArgsExpanded(args);
    return new Text(expandedArgs ? `${title}\n${theme.fg("muted", expandedArgs)}` : title, 0, 0);
  }
  const inlineArgs = formatGenericArgsInline(args);
  return inlineArgs
    ? oneLineText(theme.fg("muted", inlineArgs), theme, `${title}  `)
    : oneLineText(title, theme);
}

function appendTruncationNotes(lines: string[], details: unknown, theme: Theme): void {
  const truncation = getTruncation(details);
  const fullPath = getFullOutputPath(details);
  const fullError = getFullOutputError(details);
  const warnings: string[] = [];
  if (isRecord(details)) {
    if (typeof details.matchLimitReached === "number") {
      warnings.push(`${details.matchLimitReached} matches limit`);
    }
    if (typeof details.resultLimitReached === "number") {
      warnings.push(`${details.resultLimitReached} results limit`);
    }
    if (typeof details.entryLimitReached === "number") {
      warnings.push(`${details.entryLimitReached} entries limit`);
    }
    if (details.linesTruncated === true) {
      warnings.push("some lines truncated");
    }
  }
  if (truncation?.truncated) {
    if (truncation.firstLineExceedsLimit) {
      warnings.push(
        `first line exceeds ${formatSize(truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit`,
      );
    } else if (truncation.truncatedBy === "lines") {
      warnings.push(
        `showing ${truncation.outputLines} of ${truncation.totalLines} lines (${truncation.maxLines ?? DEFAULT_MAX_LINES} line limit)`,
      );
    } else {
      warnings.push(
        `${truncation.outputLines} lines shown (${formatSize(truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit)`,
      );
    }
  }
  if (fullError) {
    warnings.push(`could not save full output: ${fullError}`);
  }
  if (warnings.length > 0) {
    lines.push(theme.fg("warning", `[Truncated: ${warnings.join(", ")}]`));
  }
  if (fullPath) {
    lines.push(theme.fg("muted", `Full output: ${fullPath}`));
  }
}

function formatCodemodeCalls(
  calls: NonNullable<CodemodeToolDetails["calls"]>,
  expanded: boolean,
  theme: Theme,
): string[] {
  return calls.map((call) => {
    const icon =
      call.status === "running"
        ? theme.fg("warning", "…")
        : call.status === "ok"
          ? theme.fg("success", "✓")
          : call.status === "error"
            ? theme.fg("error", "✗")
            : theme.fg("muted", "⊘");
    const name = theme.fg("toolTitle", singleLine(call.name, 64));
    const argPreview = call.args
      ? ` ${theme.fg("muted", expanded ? sanitizeToolText(call.args) : singleLine(call.args, 80))}`
      : "";
    const dur =
      call.durationMs !== undefined
        ? ` ${theme.fg("dim", call.durationMs < 1000 ? `${Math.round(call.durationMs)}ms` : `${(call.durationMs / 1000).toFixed(1)}s`)}`
        : "";
    let row = `${icon} ${name}${argPreview}${dur}`;
    if (expanded && call.error) {
      const cleanErr = sanitizeToolText(call.error).split("\n").join("\n    ");
      row += `\n    ${theme.fg("error", cleanErr)}`;
    }
    return row;
  });
}

function stripCodemodeHeader(result: AgentToolResult<unknown>): string {
  const [first, ...rest] = result.content;
  const blocks =
    first?.type === "text" && CODEMODE_SCRIPT_HEADER.test(first.text) ? rest : result.content;
  return blocks
    .flatMap((block) => (block.type === "text" ? [sanitizeToolText(block.text)] : []))
    .join("\n")
    .trim();
}

function renderCompactResult(
  toolName: string,
  result: AgentToolResult<unknown>,
  options: ToolRenderResultOptions,
  theme: Theme,
  context: RenderContext,
): Component {
  const { expanded, isPartial } = options;
  const duration = isPartial ? undefined : formatDuration(context.durationMs);
  const hint = (hasDetails: boolean) =>
    hasDetails
      ? context.keyHint("app.tools.expand", expanded ? "to collapse" : "to expand")
      : undefined;

  if (context.isError) {
    const rawError =
      toolName === "codemode"
        ? stripCodemodeHeader(result) || extractTextOutput(result).trim()
        : extractTextOutput(result).trim();
    const message = rawError || "Tool execution failed";
    const lines = trimTrailingBlankLines(message.split("\n"));
    const record = isRecord(context.args) ? context.args : undefined;
    const errorExpandable =
      lines.length > 1 ||
      (toolName === "write" && typeof record?.content === "string" && record.content.length > 0) ||
      (toolName === "codemode" &&
        (typeof record?.code === "string" ||
          ((result.details as CodemodeToolDetails | undefined)?.calls?.length ?? 0) > 0)) ||
      ((toolName === "bash" || toolName === "powershell") &&
        typeof record?.command === "string" &&
        record.command.includes("\n")) ||
      (!(
        toolName === "edit" ||
        toolName === "write" ||
        toolName === "read" ||
        toolName === "bash" ||
        toolName === "powershell" ||
        toolName === "codemode" ||
        toolName === "find" ||
        toolName === "grep" ||
        toolName === "ls"
      ) &&
        record !== undefined &&
        Object.keys(record).length > 0);
    if (!expanded) {
      const firstLine = singleLine(lines[0] ?? message, 120);
      const more = lines.length > 1 ? [theme.fg("dim", `+${lines.length - 1} lines`)] : [];
      const durPart = duration ? [theme.fg("dim", duration)] : [];
      const tailParts = [
        ...more,
        ...durPart,
        ...(errorExpandable ? [hint(true) ?? ""] : []),
      ].filter(Boolean);
      const sep = theme.fg("dim", " · ");
      const suffix = tailParts.length > 0 ? `${sep}${tailParts.join(sep)}` : "";
      return oneLineText(theme.fg("error", firstLine), theme, "", suffix);
    }
    const view = new Container();
    if (duration || hint(true)) {
      view.addChild(
        new Text(
          joinSummaryRow(
            [theme.fg("error", "Error"), ...(duration ? [theme.fg("dim", duration)] : [])],
            theme,
            hint(true),
          ),
          0,
          0,
        ),
      );
      if (toolName === "codemode") {
        const calls = (result.details as CodemodeToolDetails | undefined)?.calls ?? [];
        if (calls.length > 0) {
          view.addChild(new Spacer(1));
          view.addChild(new Text(formatCodemodeCalls(calls, true, theme).join("\n"), 0, 0));
        }
      }
      view.addChild(new Spacer(1));
    }
    view.addChild(new Text(theme.fg("error", message.replaceAll("\t", "   ")), 0, 0));
    return view;
  }

  // Preserve @rchardx/pi-background's single-line background-start summary.
  if (toolName === "bash" && !isPartial && isBackgroundStartDetails(result.details)) {
    const parts = [
      theme.fg("dim", `Started background job ${sanitizeToolText(result.details.jobId)}`),
    ];
    if (duration) parts.push(theme.fg("dim", duration));
    return oneLineText(joinSummaryRow(parts, theme), theme);
  }

  if (isPartial) {
    if (toolName === "codemode") {
      const calls = (result.details as CodemodeToolDetails | undefined)?.calls ?? [];
      const running = calls.filter((c) => c.status === "running").length;
      const done = calls.length - running;
      const summary = calls.length > 0 ? `Running (${done}/${calls.length} calls)` : "Running…";
      if (!expanded) {
        return oneLineText(
          joinSummaryRow([theme.fg("dim", summary)], theme, hint(calls.length > 0)),
          theme,
        );
      }
      const view = new Container();
      view.addChild(
        new Text(joinSummaryRow([theme.fg("dim", summary)], theme, hint(calls.length > 0)), 0, 0),
      );
      if (calls.length > 0) {
        view.addChild(new Spacer(1));
        view.addChild(new Text(formatCodemodeCalls(calls, true, theme).join("\n"), 0, 0));
      }
      return view;
    }
    const text = extractTextOutput(result);
    const lines = countNonEmptyLines(text);
    const label = lines > 0 ? `Running (${lines} ${lines === 1 ? "line" : "lines"})` : "Running…";
    if (!expanded || lines === 0) {
      return oneLineText(joinSummaryRow([theme.fg("dim", label)], theme, hint(lines > 0)), theme);
    }
    const view = new Container();
    view.addChild(new Text(joinSummaryRow([theme.fg("dim", label)], theme, hint(true)), 0, 0));
    view.addChild(new Spacer(1));
    view.addChild(new Text(theme.fg("toolOutput", text.trim().replaceAll("\t", "   ")), 0, 0));
    return view;
  }

  if (toolName === "edit") {
    const details = result.details as EditToolDetails | undefined;
    const diff = typeof details?.diff === "string" ? sanitizeToolText(details.diff) : undefined;
    const stats = countDiffLines(diff);
    const parts: string[] = [];
    if (stats) {
      parts.push(
        `${theme.fg("success", `+${stats.added}`)} ${theme.fg("dim", "/")} ${theme.fg("error", `-${stats.removed}`)}`,
      );
    } else {
      parts.push(theme.fg("dim", "Applied"));
    }
    if (duration) parts.push(theme.fg("dim", duration));
    const header = joinSummaryRow(parts, theme, hint(Boolean(diff)));
    if (!expanded || !diff) return oneLineText(header, theme);
    const record = isRecord(context.args) ? context.args : undefined;
    const rawPath =
      typeof (record?.path ?? record?.file_path) === "string"
        ? String(record?.path ?? record?.file_path)
        : undefined;
    const view = new Container();
    view.addChild(new Text(header, 0, 0));
    view.addChild(new Spacer(1));
    view.addChild(new Text(renderCardDiff(diff, rawPath), 0, 0));
    return view;
  }

  if (toolName === "write") {
    const record = isRecord(context.args) ? context.args : undefined;
    const hasContent = typeof record?.content === "string" && record.content.length > 0;
    const parts = [theme.fg("dim", "Written")];
    if (duration) parts.push(theme.fg("dim", duration));
    const header = joinSummaryRow(parts, theme, hint(hasContent));
    return expanded ? new Text(header, 0, 0) : oneLineText(header, theme);
  }

  if (toolName === "read") {
    const text = extractTextOutput(result);
    const hasImage = result.content.some((block) => block.type === "image");
    const unsupportedModel =
      isRecord(result.details) && typeof result.details.imageUnsupportedByModel === "string"
        ? sanitizeToolText(result.details.imageUnsupportedByModel)
        : undefined;
    const lineCount = hasImage && !text.trim() ? 0 : countNonEmptyLines(text);
    const truncation = getTruncation(result.details);
    const parts: string[] = [];
    if (hasImage && lineCount === 0) {
      parts.push(theme.fg("dim", "Image loaded"));
    } else {
      parts.push(theme.fg("dim", `${lineCount} ${lineCount === 1 ? "line" : "lines"}`));
    }
    if (truncation?.truncated) {
      parts.push(
        theme.fg(
          "warning",
          truncation.totalLines
            ? `truncated (${truncation.outputLines}/${truncation.totalLines})`
            : "truncated",
        ),
      );
    }
    if (duration) parts.push(theme.fg("dim", duration));
    const hasExpandable = lineCount > 0 || Boolean(truncation?.truncated);
    const header = joinSummaryRow(parts, theme, hint(hasExpandable));

    if (!expanded) {
      if (!unsupportedModel) return oneLineText(header, theme);
      const view = new Container();
      view.addChild(oneLineText(header, theme));
      view.addChild(
        new Text(
          theme.fg(
            "warning",
            `[${unsupportedModel} does not support images; it saw a placeholder instead]`,
          ),
          0,
          0,
        ),
      );
      return view;
    }

    const view = new Container();
    view.addChild(new Text(header, 0, 0));
    if (unsupportedModel) {
      view.addChild(
        new Text(
          theme.fg(
            "warning",
            `[${unsupportedModel} does not support images; it saw a placeholder instead]`,
          ),
          0,
          0,
        ),
      );
    }
    if (lineCount > 0) {
      const record = isRecord(context.args) ? context.args : undefined;
      const rawPath = record?.path ?? record?.file_path;
      const lang = typeof rawPath === "string" ? getLanguageFromPath(rawPath) : undefined;
      const body = renderHighlightedBlock(text, lang, theme);
      if (body) {
        view.addChild(new Spacer(1));
        view.addChild(new Text(body, 0, 0));
      }
    }
    const notes: string[] = [];
    appendTruncationNotes(notes, result.details, theme);
    if (notes.length > 0) {
      view.addChild(new Spacer(1));
      view.addChild(new Text(notes.join("\n"), 0, 0));
    }
    return view;
  }

  if (toolName === "codemode") {
    const details = result.details as CodemodeToolDetails | undefined;
    const calls = details?.calls ?? [];
    const output = stripCodemodeHeader(result);
    const outputLines = countNonEmptyLines(output);
    const failedCalls = calls.filter((c) => c.status === "error").length;
    const parts: string[] = [];
    if (calls.length > 0) {
      parts.push(
        theme.fg("dim", `${calls.length} ${calls.length === 1 ? "call" : "calls"}`) +
          (failedCalls > 0 ? theme.fg("error", ` (${failedCalls} failed)`) : ""),
      );
    }
    if (outputLines > 0) {
      parts.push(theme.fg("dim", `${outputLines} output ${outputLines === 1 ? "line" : "lines"}`));
    } else if (calls.length === 0) {
      parts.push(theme.fg("dim", "Completed"));
    }
    if (details?.fullOutputPath) parts.push(theme.fg("warning", "truncated"));
    if (duration) parts.push(theme.fg("dim", duration));
    const record = isRecord(context.args) ? context.args : undefined;
    const hasExpandable =
      (typeof record?.code === "string" && record.code.trim().length > 0) ||
      calls.length > 0 ||
      outputLines > 0 ||
      Boolean(details?.fullOutputPath);
    const header = joinSummaryRow(parts, theme, hint(hasExpandable));
    if (!expanded) return oneLineText(header, theme);

    const view = new Container();
    view.addChild(new Text(header, 0, 0));
    if (calls.length > 0) {
      view.addChild(new Spacer(1));
      view.addChild(new Text(formatCodemodeCalls(calls, true, theme).join("\n"), 0, 0));
    }
    if (output) {
      view.addChild(new Spacer(1));
      view.addChild(
        new Text(
          output
            .replaceAll("\t", "   ")
            .split("\n")
            .map((line) => theme.fg("toolOutput", line))
            .join("\n"),
          0,
          0,
        ),
      );
    }
    if (details?.fullOutputPath) {
      view.addChild(new Spacer(1));
      view.addChild(
        new Text(
          theme.fg("muted", `Full output: ${sanitizeToolText(details.fullOutputPath)}`),
          0,
          0,
        ),
      );
    }
    return view;
  }

  // bash, powershell, find, grep, ls, tool_search, MCP tools, and generic custom tools.
  let rawText = extractTextOutput(result).trim();
  const truncation = getTruncation(result.details);
  const fullPath = getFullOutputPath(result.details);
  const fullError = getFullOutputError(result.details);
  const footerMarker = fullPath ?? fullError;
  if (truncation?.truncated && footerMarker && rawText.endsWith("]")) {
    const footerIdx = rawText.lastIndexOf("\n\n[");
    if (footerIdx !== -1 && rawText.slice(footerIdx).includes(footerMarker)) {
      rawText = rawText.slice(0, footerIdx).trimEnd();
    }
  }
  const lineCount = countNonEmptyLines(rawText);
  const noun =
    toolName === "find"
      ? lineCount === 1
        ? "file"
        : "files"
      : toolName === "grep"
        ? lineCount === 1
          ? "match"
          : "matches"
        : toolName === "ls"
          ? lineCount === 1
            ? "entry"
            : "entries"
          : lineCount === 1
            ? "line"
            : "lines";
  const parts: string[] = [];
  if (lineCount > 0) {
    parts.push(theme.fg("dim", `${lineCount} ${noun}`));
  } else {
    parts.push(
      theme.fg("dim", toolName === "bash" || toolName === "powershell" ? "No output" : "Done"),
    );
  }
  const wasTruncated =
    Boolean(truncation?.truncated) ||
    Boolean(fullPath) ||
    Boolean(fullError) ||
    (isRecord(result.details) &&
      (typeof result.details.matchLimitReached === "number" ||
        typeof result.details.resultLimitReached === "number" ||
        typeof result.details.entryLimitReached === "number" ||
        result.details.linesTruncated === true));
  if (wasTruncated) parts.push(theme.fg("warning", "truncated"));
  if (duration) parts.push(theme.fg("dim", duration));

  const record = isRecord(context.args) ? context.args : undefined;
  const multiLineCall =
    ((toolName === "bash" || toolName === "powershell") &&
      typeof record?.command === "string" &&
      record.command.includes("\n")) ||
    (!(
      toolName === "bash" ||
      toolName === "powershell" ||
      toolName === "find" ||
      toolName === "grep" ||
      toolName === "ls"
    ) &&
      record !== undefined &&
      Object.keys(record).length > 0);
  const hasExpandable = lineCount > 0 || wasTruncated || multiLineCall;
  const header = joinSummaryRow(parts, theme, hint(hasExpandable));

  if (!expanded) return oneLineText(header, theme);

  const view = new Container();
  view.addChild(new Text(header, 0, 0));
  if (rawText) {
    view.addChild(new Spacer(1));
    view.addChild(
      new Text(
        rawText
          .replaceAll("\t", "   ")
          .split("\n")
          .map((line) => theme.fg("toolOutput", line))
          .join("\n"),
        0,
        0,
      ),
    );
  }
  const notes: string[] = [];
  appendTruncationNotes(notes, result.details, theme);
  if (notes.length > 0) {
    view.addChild(new Spacer(1));
    view.addChild(new Text(notes.join("\n"), 0, 0));
  }
  return view;
}

export function createCompactToolRenderers(toolName: string): ToolRenderers {
  return {
    renderShell: "default",
    renderCall(args, theme, context) {
      return renderCompactCall(toolName, args, theme, context);
    },
    renderResult(result, options, theme, context) {
      return renderCompactResult(toolName, result, options, theme, context);
    },
  };
}

export const resolveCompactToolRenderer: ToolRendererResolver = (toolName, next) => {
  const base = next();
  if (PASSTHROUGH_TOOLS.has(toolName)) return base;
  // Preserve custom extension tool renderers except Pi's verbose built-ins, background's bash override, and MCP tools.
  const isBuiltInOrVerbose =
    toolName === "edit" ||
    toolName === "write" ||
    toolName === "read" ||
    toolName === "bash" ||
    toolName === "powershell" ||
    toolName === "codemode" ||
    toolName === "find" ||
    toolName === "grep" ||
    toolName === "ls" ||
    toolName === "tool_search" ||
    toolName === "list_mcp_resources" ||
    toolName === "list_mcp_resource_templates" ||
    toolName === "read_mcp_resource" ||
    toolName.startsWith("mcp__");
  if (!isBuiltInOrVerbose && base?.renderCall && base?.renderResult) {
    return base;
  }
  return createCompactToolRenderers(toolName);
};
