import type {
  AgentToolResult,
  KeybindingHints,
  Theme,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import {
  Box,
  type Component,
  Container,
  Spacer,
  sliceByColumn,
  Text,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { type JobOutcome, type JobRecord, sanitizeDisplay } from "./jobs.ts";

export { sanitizeDisplay } from "./jobs.ts";

export const NOTIFICATION_TYPE = "bash-job:notification";

const TAIL_LINES = 40;
const TAIL_CHARS = 4000;
const COMMAND_DISPLAY_CHARS = 80;

export interface NotificationDetails {
  jobId: string;
  command: string;
  outcome: "completed" | "failed" | "aborted" | "timeout" | "error";
  exitCode?: number;
  durationMs: number;
  tail: string;
  error?: string;
}

export interface StartDetails {
  jobId: string;
}

export interface CancelDetails {
  jobId: string;
  command: string;
  tail: string;
}

export function isStartDetails(value: unknown): value is StartDetails {
  return (
    value !== null &&
    typeof value === "object" &&
    "jobId" in value &&
    typeof value.jobId === "string" &&
    value.jobId.length > 0
  );
}

// Tool and message history can predate the current details shape.
function hasJobSummary(details: CancelDetails | undefined): details is CancelDetails {
  return (
    isStartDetails(details) &&
    typeof details.command === "string" &&
    typeof details.tail === "string"
  );
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${minutes % 60}m`;
}

/** Single-line, codepoint-safe command preview for notifications and the TUI. */
export function oneLine(command: string, max = COMMAND_DISPLAY_CHARS): string {
  const flat = sanitizeDisplay(command).trim().split("\n").join(" ⏎ ");
  const chars = [...flat];
  return chars.length <= max ? flat : `${chars.slice(0, Math.max(0, max - 1)).join("")}…`;
}

/** Bounded model/user-facing tail from an already-sanitized TailBuffer snapshot. */
export function tailText(text: string, maxLines = TAIL_LINES, maxChars = TAIL_CHARS): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  const boundedLines = trimmed.split("\n").slice(-maxLines).join("\n");
  const chars = [...boundedLines];
  return chars.length > maxChars ? chars.slice(chars.length - maxChars).join("") : boundedLines;
}

export function buildNotification(
  job: JobRecord,
  outcome: JobOutcome,
  durationMs: number,
): { content: string; details: NotificationDetails } {
  const duration = formatDuration(durationMs);
  const command = oneLine(job.command);
  const tail = tailText(job.tail.text());
  const error = outcome.kind === "error" ? sanitizeDisplay(outcome.message) : undefined;

  let status: NotificationDetails["outcome"];
  let headline: string;
  switch (outcome.kind) {
    case "exit":
      status = outcome.exitCode === 0 ? "completed" : "failed";
      headline = `Background job ${job.id} ${status} (exit ${outcome.exitCode}, ${duration}): ${command}`;
      break;
    case "timeout":
      status = "timeout";
      headline = `Background job ${job.id} timed out after ${outcome.seconds}s (${duration}): ${command}`;
      break;
    case "error":
      status = "error";
      headline = `Background job ${job.id} failed (${duration}): ${command}\nError: ${error}`;
      break;
  }

  const lines = tail ? [headline, "", "Last output:", tail] : [headline];
  return {
    content: lines.join("\n"),
    details: {
      jobId: job.id,
      command,
      outcome: status,
      ...(outcome.kind === "exit" ? { exitCode: outcome.exitCode } : {}),
      durationMs,
      tail,
      ...(error !== undefined ? { error } : {}),
    },
  };
}

const INLINE_SGR_RESET = "\u001b[22;23;24;25;27;28;29;39m";

function clipLine(line: string, width: number, ellipsis: string): string {
  if (width <= 0) return "";
  if (visibleWidth(line) <= width) return line;
  const ellipsisWidth = visibleWidth(ellipsis);
  if (width <= ellipsisWidth) return sliceByColumn(ellipsis, 0, width, true);
  return `${sliceByColumn(line, 0, width - ellipsisWidth, true)}${INLINE_SGR_RESET}${ellipsis}`;
}

function oneLineText(text: string, theme: Pick<Theme, "fg">): Component {
  const line = (text.split("\n", 1)[0] ?? "").replaceAll("\t", "   ");
  const ellipsis = theme.fg("dim", "…");
  return {
    invalidate() {},
    render(width: number): string[] {
      return [clipLine(line, width, ellipsis)];
    },
  };
}

function formatSeconds(ms: number | undefined): string | undefined {
  return ms !== undefined ? `${(ms / 1000).toFixed(1)}s` : undefined;
}

export function renderStartResult(
  details: StartDetails,
  _options: ToolRenderResultOptions,
  theme: Pick<Theme, "fg">,
  context: { durationMs: number | undefined },
) {
  const parts = [`Started background job ${sanitizeDisplay(details.jobId)}`];
  const duration = formatSeconds(context.durationMs);
  if (duration) parts.push(duration);
  return new Text(theme.fg("dim", parts.join(" · ")), 0, 0);
}

export function renderCancelCall(
  args: { job_id?: string } | undefined,
  theme: Pick<Theme, "fg" | "bold">,
): Component {
  const title = theme.fg("toolTitle", theme.bold("bash_cancel"));
  const raw = typeof args?.job_id === "string" ? oneLine(args.job_id, 64) : "";
  return oneLineText(raw ? `${title}  ${theme.fg("accent", raw)}` : title, theme);
}

export function renderCancelResult(
  result: AgentToolResult<CancelDetails | undefined>,
  options: ToolRenderResultOptions,
  theme: Pick<Theme, "fg">,
  context: {
    isError: boolean;
    durationMs: number | undefined;
    keyHint: KeybindingHints["keyHint"];
  },
) {
  if (context.isError || !hasJobSummary(result.details)) {
    const text = result.content
      .filter((part): part is { type: "text"; text: string } => part.type === "text")
      .map((part) => sanitizeDisplay(part.text))
      .join("\n")
      .trim();
    return new Text(theme.fg("error", text || "Failed to cancel background job."), 0, 0);
  }
  const { details } = result;
  const tail = sanitizeDisplay(details.tail).trim();
  const sep = theme.fg("dim", " · ");
  const prefix = `${theme.fg("dim", `Cancelled ${sanitizeDisplay(details.jobId)}`)}${sep}`;
  const command = theme.fg("muted", sanitizeDisplay(details.command));
  const tailParts: string[] = [];
  const duration = formatSeconds(context.durationMs);
  if (duration) tailParts.push(theme.fg("dim", duration));
  if (tail) {
    tailParts.push(
      context.keyHint("app.tools.expand", options.expanded ? "to collapse" : "to expand"),
    );
  }
  const suffix = tailParts.length > 0 ? `${sep}${tailParts.join(sep)}` : "";
  const full = `${prefix}${command}${suffix}`;
  if (!options.expanded) {
    const ellipsis = theme.fg("dim", "…");
    const minCommandCols = visibleWidth(ellipsis) + 1;
    return {
      invalidate() {},
      render(width: number): string[] {
        if (visibleWidth(full) <= width) return [full];
        const commandBudget = width - visibleWidth(prefix) - visibleWidth(suffix);
        if (suffix && commandBudget >= minCommandCols) {
          return [`${prefix}${clipLine(command, commandBudget, ellipsis)}${suffix}`];
        }
        return [clipLine(full, width, ellipsis)];
      },
    };
  }
  const header = new Text(full, 0, 0);
  if (!tail) return header;
  const container = new Container();
  container.addChild(header);
  container.addChild(new Spacer(1));
  container.addChild(new Text(theme.fg("toolOutput", tail), 0, 0));
  return container;
}

export function renderNotification(
  message: { details?: NotificationDetails },
  { expanded, outputPad = 1 }: { expanded: boolean; outputPad?: number },
  theme: Pick<Theme, "bg" | "fg" | "bold">,
): Box | undefined {
  const { details } = message;
  if (!hasJobSummary(details) || !Number.isFinite(details.durationMs)) return undefined;

  const { outcome, exitCode } = details;
  const ok = outcome === "completed";
  let statusText: string;
  if (ok || outcome === "failed") {
    statusText = `exit ${Number.isInteger(exitCode) ? exitCode : "?"}`;
  } else if (outcome === "aborted" || outcome === "timeout" || outcome === "error") {
    statusText = outcome;
  } else {
    return undefined;
  }
  const icon = ok ? theme.fg("success", "✓") : theme.fg("error", "✗");
  const status = theme.fg(ok ? "muted" : "error", statusText);
  const summary =
    `${icon} ${theme.fg("accent", theme.bold(sanitizeDisplay(details.jobId)))} ` +
    `${theme.fg("dim", "·")} ${status} ` +
    `${theme.fg("dim", `· ${formatDuration(details.durationMs)} ·`)} ` +
    `${theme.fg("muted", sanitizeDisplay(details.command))}`;

  const box = new Box(outputPad, 1, (text) => theme.bg("customMessageBg", text));
  box.addChild(expanded ? new Text(summary, 0, 0) : oneLineText(summary, theme));
  if (expanded) {
    const error = typeof details.error === "string" ? sanitizeDisplay(details.error).trim() : "";
    const tail = sanitizeDisplay(details.tail).trim();
    if (error || tail) box.addChild(new Spacer(1));
    if (error) box.addChild(new Text(theme.fg("error", `Error: ${error}`), 0, 0));
    if (tail) box.addChild(new Text(theme.fg("toolOutput", tail), 0, 0));
  }
  return box;
}
