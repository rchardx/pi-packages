import {
  type AgentToolResult,
  type CodemodeToolDetails,
  formatReadLineRange,
  getLanguageFromPath,
  highlightCode,
  renderDiff,
  type Theme,
  type ToolRendererResolver,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  getCapabilities,
  getImageDimensions,
  imageFallback,
  sliceByColumn,
  Text,
} from "@earendil-works/pi-tui";
import {
  type CompactCall,
  type CompactContext,
  type CompactResult,
  compactTool,
} from "../../../shared/ui/compact.ts";
import { INLINE_SGR_RESET, sanitizeToolText } from "../../../shared/ui/inline.ts";

const CODEMODE_SCRIPT_HEADER = /^Script (?:completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Bound retained argument and diagnostic previews without splitting graphemes. */
function singleLine(value: string, columns = 120): string {
  const flat = sanitizeToolText(value).trim().replace(/\s+/gu, " ");
  const preview = sliceByColumn(flat, 0, columns, true);
  return preview === flat ? flat : `${sliceByColumn(preview, 0, columns - 1, true)}…`;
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

function outputWarning(toolName: string, details: Record<string, unknown>): string {
  const { fullOutputError, fullOutputPath, truncation } = details;
  const shell = toolName === "bash" || toolName === "powershell";
  // Codemode reports a saved path, but a failed save only appears in the output text.
  if (shell && typeof fullOutputError === "string" && fullOutputError.trim()) {
    return "unsaved · truncated";
  }
  if (
    (shell || toolName === "codemode") &&
    typeof fullOutputPath === "string" &&
    fullOutputPath.trim()
  ) {
    return "truncated · saved";
  }

  const reasons: string[] = [];
  function limit(kind: string, value: unknown) {
    if (typeof value === "number" && value > 0 && Number.isSafeInteger(value)) {
      reasons.push(`${kind} limit ${value}`);
    }
  }
  if (toolName === "grep") {
    limit("match", details.matchLimitReached);
    if (details.linesTruncated === true) reasons.push("long lines clipped");
  }
  if (toolName === "find") limit("result", details.resultLimitReached);
  if (toolName === "ls") limit("entry", details.entryLimitReached);
  if ((isRecord(truncation) && truncation.truncated) || fullOutputPath || fullOutputError) {
    reasons.push("truncated");
  }
  return reasons.join(", ");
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

export function mcpParts(toolName: string) {
  const match = /^mcp__(.+?)__(.+)$/u.exec(toolName);
  return match?.[1] && match[2] ? { server: match[1], method: match[2] } : undefined;
}

export function formatMcpLabel(toolName: string): string {
  const parts = mcpParts(toolName);
  return parts ? `${parts.server}/${parts.method}` : toolName;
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

function compactLocation(raw: unknown, theme: Theme, prefix = "", fallback = "") {
  if (typeof raw === "string" && raw) {
    return { target: prefix, path: raw };
  }
  return { target: [prefix, formatPathLabel(raw, theme, fallback)].filter(Boolean).join(" ") };
}

function describeCompactCall(toolName: string, args: unknown, theme: Theme): CompactCall {
  const record = isRecord(args) ? args : undefined;
  if (toolName === "edit" || toolName === "write" || toolName === "read") {
    const location = compactLocation(record?.path ?? record?.file_path, theme);
    let suffix = "";
    if (toolName === "edit") {
      const count = Array.isArray(record?.edits) ? record.edits.length : 0;
      if (count > 1) suffix = theme.fg("dim", ` (${count} edits)`);
    } else if (toolName === "read") {
      const range = formatReadLineRange(
        record?.offset as number | undefined,
        record?.limit as number | undefined,
      );
      if (range) suffix = theme.fg("warning", range);
    } else {
      const source = typeof record?.content === "string" ? record.content : "";
      const count = lineCount(source.replace(/\r\n?/gu, "\n"));
      if (count) suffix = theme.fg("dim", ` (${lineLabel(count)})`);
    }
    return { label: toolName, ...location, suffix };
  }

  if (toolName === "bash" || toolName === "powershell") {
    const label = toolName === "powershell" ? "PS>" : "$";
    const rawCmd = record?.command;
    const suffix =
      typeof record?.timeout === "number" && Number.isFinite(record.timeout)
        ? theme.fg("muted", ` (timeout ${record.timeout}s)`)
        : "";
    if (rawCmd != null && typeof rawCmd !== "string") {
      return { label, target: theme.fg("error", "[invalid arg]"), suffix };
    }
    const command = singleLineCommand(rawCmd ?? "");
    const target = command
      ? theme.fg("toolTitle", theme.bold(command))
      : theme.fg("toolOutput", "...");
    return { label, target, suffix };
  }

  if (toolName === "codemode") {
    const rawCode = record?.code;
    if (rawCode !== undefined && rawCode !== null && typeof rawCode !== "string") {
      return { label: toolName, target: theme.fg("error", "[invalid arg]") };
    }
    const code = typeof rawCode === "string" ? sanitizeToolText(rawCode).trim() : "";
    if (!code) return { label: toolName };
    const lines = code.split("\n");
    const firstMeaningful =
      lines
        .map((line) => line.trim())
        .find((line) => line.length > 0 && !line.startsWith("// @options:")) ?? "";
    return {
      label: toolName,
      preview: firstMeaningful ? theme.fg("muted", singleLine(firstMeaningful, 96)) : "",
      suffix: theme.fg("dim", ` (${lineLabel(lines.length)})`),
    };
  }

  if (toolName === "find" || toolName === "grep" || toolName === "ls") {
    const { path, pattern, ...options } = record ?? {};
    let prefix = "";
    if (toolName !== "ls") {
      const value = typeof pattern === "string" ? singleLine(pattern, 80) : "";
      const regex = toolName === "grep" && !options.literal;
      const query =
        pattern != null && typeof pattern !== "string"
          ? theme.fg("error", "[invalid arg]")
          : theme.fg("accent", regex ? `/${value}/` : value);
      prefix = `${query} ${theme.fg("toolOutput", "in")}`;
    }
    const extra = formatGenericArgs(options, false);
    return {
      label: toolName,
      ...compactLocation(path, theme, prefix, "."),
      preview: extra ? theme.fg("muted", extra) : "",
    };
  }

  const formatted = formatGenericArgs(args, false);
  return {
    label: singleLine(formatMcpLabel(toolName)),
    preview: formatted ? theme.fg("muted", formatted) : "",
  };
}

function renderExpandedCall(
  toolName: string,
  args: unknown,
  theme: Theme,
  context: CompactContext,
  base: ToolRenderers | undefined,
  icon: string,
): Component {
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
    return base.renderCall(clean, theme, { ...context, args: clean });
  }

  const record = isRecord(args) ? args : undefined;
  const title = (value: string) => theme.fg("toolTitle", theme.bold(value));

  if (toolName === "edit" || toolName === "write" || toolName === "read") {
    const call = describeCompactCall(toolName, args, theme);
    const location = call.path ? formatPathLabel(call.path, theme) : call.target;
    const heading = `${icon} ${title(call.label)} ${location}${call.suffix}`;
    if (toolName !== "write") return new Text(heading, 0, 0);
    const rawPath = record?.path ?? record?.file_path;
    const source = typeof record?.content === "string" ? sanitizeToolText(record.content) : "";
    if (!source) return new Text(heading, 0, 0);
    const lang = typeof rawPath === "string" ? getLanguageFromPath(rawPath) : undefined;
    return new Text(`${heading}\n\n${renderHighlightedBlock(source, lang, theme)}`, 0, 0);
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
    return new Text(`${icon} ${title(prompt)} ${styled}${timeout}`, 0, 0);
  }

  if (toolName === "codemode") {
    const label = `${icon} ${title(toolName)}`;
    const rawCode = record?.code;
    if (rawCode !== undefined && rawCode !== null && typeof rawCode !== "string") {
      return new Text(`${label} ${theme.fg("error", "[invalid arg]")}`, 0, 0);
    }
    const code = typeof rawCode === "string" ? sanitizeToolText(rawCode).trim() : "";
    if (!code) return new Text(label, 0, 0);
    return new Text(`${label}\n\n${renderHighlightedBlock(code, "javascript", theme)}`, 0, 0);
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
    return new Text(`${icon} ${title(toolName)} ${body}${suffix}`, 0, 0);
  }

  const label = `${icon} ${title(sanitizeToolText(formatMcpLabel(toolName)))}`;
  const formatted = formatGenericArgs(args, true);
  return new Text(formatted ? `${label}\n${theme.fg("muted", formatted)}` : label, 0, 0);
}

type CodemodeCalls = CodemodeToolDetails["calls"];

function compactCodemodeCalls(calls: CodemodeCalls, theme: Theme): string {
  type Group = { name: string; count: number; failed: number; cancelled: number; applied: number };
  const groups = new Map<string, Group>();
  for (const { name, status } of calls) {
    const group = groups.get(name) ?? { name, count: 0, failed: 0, cancelled: 0, applied: 0 };
    group.count++;
    if (status === "error") group.failed++;
    if (status === "cancelled") group.cancelled++;
    if (status === "ok" && (name === "edit" || name === "write")) group.applied++;
    groups.set(name, group);
  }

  const ordered = [...groups.values()];
  const priority = (group: Group) =>
    group.failed ? 0 : group.cancelled ? 1 : group.applied ? 2 : 3;
  ordered.sort((a, b) => priority(a) - priority(b));
  // Always reserve a slot for each confirmed change, even if several other tools failed.
  const visible = new Set(ordered.filter((group) => group.applied));
  for (const group of ordered) {
    if (visible.size === 3) break;
    visible.add(group);
  }

  function notes(failed: number, cancelled: number, applied = 0) {
    const items = [];
    if (failed) items.push(theme.fg("error", `${failed} failed`));
    if (cancelled) items.push(theme.fg("warning", `${cancelled} cancelled`));
    if (applied) items.push(theme.fg("success", `${applied} ok`));
    return items.length ? ` (${items.join(", ")})` : "";
  }
  const parts = [];
  let hiddenErrors = 0;
  let hiddenCancelled = 0;
  for (const group of ordered) {
    if (!visible.has(group)) {
      hiddenErrors += group.failed;
      hiddenCancelled += group.cancelled;
      continue;
    }
    const { name, count, failed, cancelled, applied } = group;
    const label = singleLine(formatMcpLabel(name), 32) + (count > 1 ? ` ×${count}` : "");
    if (failed === count) parts.push(theme.fg("error", `✗ ${label}`));
    else if (cancelled === count) parts.push(theme.fg("warning", `cancelled ${label}`));
    else if (applied === count) parts.push(theme.fg("success", `✓ ${label}`));
    else parts.push(label + notes(failed, cancelled, applied));
  }
  const hidden = groups.size - visible.size;
  if (hidden) {
    const label = theme.fg("dim", `+${hidden} ${hidden === 1 ? "tool" : "tools"}`);
    parts.push(label + notes(hiddenErrors, hiddenCancelled));
  }
  return parts.join(theme.fg("dim", " · "));
}

function formatCodemodeCalls(calls: CodemodeCalls, theme: Theme): string[] {
  const formatCost = (cost: number) => `$${cost >= 0.01 ? cost.toFixed(2) : cost.toPrecision(2)}`;
  const rows = calls.map((call) => {
    const icon =
      call.status === "running"
        ? theme.fg("warning", "…")
        : call.status === "ok"
          ? theme.fg("success", "✓")
          : call.status === "error"
            ? theme.fg("error", "✗")
            : theme.fg("muted", "- cancelled");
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
  theme: Theme,
  context: CompactContext,
  rawCalls: CodemodeCalls,
): CompactResult {
  const { isError, expanded, isPartial } = context;
  const args = isRecord(context.args) ? context.args : {};
  const details = isRecord(result.details) ? result.details : {};
  const path = args.path ?? args.file_path;
  const filePath = typeof path === "string" ? path : undefined;
  const script = toolName === "codemode";
  const shell = toolName === "bash" || toolName === "powershell";
  const dim = (text: string) => theme.fg("dim", text);
  const warning = (text: string) => theme.fg("warning", text);
  const separator = dim(" · ");

  function pack(summary: string, body = "", meta = ""): CompactResult {
    if (!expanded) {
      const notice = !isPartial && toolName !== "read" && outputWarning(toolName, details);
      return { summary: notice ? warning(notice) + separator + summary : summary, meta };
    }
    const calls = formatCodemodeCalls(rawCalls, theme).join("\n");
    const content = [calls, body].filter(Boolean).join("\n\n");
    return content ? { summary, body: new Text(content, 0, 0) } : { summary };
  }

  // Writes and edits have authoritative structured inputs. The host's success
  // message is not the data being previewed.
  if (!isError && !isPartial) {
    if (toolName === "bash" && isBackgroundStartDetails(details)) {
      return pack(dim(`Started background job ${sanitizeToolText(details.jobId)}`));
    }
    if (toolName === "write") return pack(dim("Written"));
    if (toolName === "edit") {
      const diff = typeof details.diff === "string" ? sanitizeToolText(details.diff) : "";
      const note = expanded ? extractOutput(result, false, false).trim() : "";
      const stats = countDiffLines(diff);
      const summary = stats
        ? `${theme.fg("success", `+${stats.added}`)} ${dim("/")} ${theme.fg("error", `-${stats.removed}`)}`
        : dim("Applied");
      const body = expanded
        ? [note ? dim(note) : "", stats ? renderCardDiff(diff, filePath) : ""]
            .filter(Boolean)
            .join("\n\n")
        : "";
      return pack(summary, body);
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
    return pack(theme.fg("error", `Error: ${singleLine(diagnostic ?? message)}`), "", extra);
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
    if (rawCalls.length) {
      const done = rawCalls.filter((call) => call.status !== "running").length;
      const progress = `${done}/${rawCalls.length}`;
      return pack(dim(expanded ? `Running (${progress} calls)` : `${progress} done/seen`), body);
    }
    return pack(dim(count ? `Running (${lineLabel(count)})` : "Running…"), body);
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
      parts.push(
        warning(sanitizeToolText(`truncated (${truncation.outputLines}/${truncation.totalLines})`)),
      );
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
    return pack(parts.join(separator), body);
  }

  const parts: string[] = [];
  if (expanded && rawCalls.length) {
    const failed = rawCalls.filter((call) => call.status === "error").length;
    parts.push(
      dim(`${rawCalls.length} ${rawCalls.length === 1 ? "call" : "calls"}`) +
        (failed ? theme.fg("error", ` (${failed} failed)`) : ""),
    );
  }
  if (count) parts.push(dim(lineLabel(count, script ? "output " : "")));
  else if (!rawCalls.length) parts.push(dim(shell ? "No output" : script ? "Completed" : "Done"));
  return pack(parts.join(separator), body);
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

export function isCompactTool(toolName: string) {
  return COMPACT_TOOLS.has(toolName) || toolName.startsWith("mcp__");
}

export const resolveCompactToolRenderer: ToolRendererResolver = (toolName, next) => {
  const base = next();
  if (!isCompactTool(toolName)) return base;
  return compactTool({
    call: (args, theme) => describeCompactCall(toolName, args, theme),
    expandedCall: (args, theme, context, icon) =>
      renderExpandedCall(toolName, args, theme, context, base, icon),
    result: (result, context, theme) => {
      const calls =
        toolName === "codemode"
          ? ((result.details as CodemodeToolDetails | undefined)?.calls ?? [])
          : [];
      const parts = summarizeResult(toolName, result, theme, context, calls);
      if (!context.expanded && calls.length) parts.composition = compactCodemodeCalls(calls, theme);
      return parts;
    },
  });
};
