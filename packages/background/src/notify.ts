import type {
  AgentToolResult,
  KeybindingHints,
  Theme,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Box, Container, Spacer, Text, TruncatedText } from "@earendil-works/pi-tui";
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

const OUTCOMES = new Set<NotificationDetails["outcome"]>([
  "completed",
  "failed",
  "aborted",
  "timeout",
  "error",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isStartDetails(value: unknown): value is StartDetails {
  return isRecord(value) && typeof value.jobId === "string" && value.jobId.length > 0;
}

export function isCancelDetails(value: unknown): value is CancelDetails {
  return (
    isRecord(value) &&
    typeof value.jobId === "string" &&
    value.jobId.length > 0 &&
    typeof value.command === "string" &&
    typeof value.tail === "string"
  );
}

export function isNotificationDetails(value: unknown): value is NotificationDetails {
  return (
    isRecord(value) &&
    typeof value.jobId === "string" &&
    value.jobId.length > 0 &&
    typeof value.command === "string" &&
    typeof value.outcome === "string" &&
    OUTCOMES.has(value.outcome as NotificationDetails["outcome"]) &&
    (value.exitCode === undefined ||
      (typeof value.exitCode === "number" && Number.isFinite(value.exitCode))) &&
    typeof value.durationMs === "number" &&
    Number.isFinite(value.durationMs) &&
    value.durationMs >= 0 &&
    typeof value.tail === "string" &&
    (value.error === undefined || typeof value.error === "string")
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

function outcomeOf(outcome: JobOutcome): NotificationDetails["outcome"] {
  switch (outcome.kind) {
    case "exit":
      return outcome.exitCode === 0 ? "completed" : "failed";
    case "aborted":
      return "aborted";
    case "timeout":
      return "timeout";
    case "error":
      return "error";
  }
}

export function buildNotification(
  job: JobRecord,
  outcome: JobOutcome,
  durationMs: number,
): { content: string; details: NotificationDetails } {
  const duration = formatDuration(durationMs);
  const command = oneLine(job.command);
  const tail = tailText(job.tail.text());
  const status = outcomeOf(outcome);
  const error = outcome.kind === "error" ? sanitizeDisplay(outcome.message) : undefined;

  let headline: string;
  switch (outcome.kind) {
    case "exit":
      headline = `Background job ${job.id} ${status} (exit ${outcome.exitCode}, ${duration}): ${command}`;
      break;
    case "aborted":
      headline = `Background job ${job.id} aborted (${duration}): ${command}`;
      break;
    case "timeout":
      headline = `Background job ${job.id} timed out after ${outcome.seconds}s (${duration}): ${command}`;
      break;
    case "error":
      headline = `Background job ${job.id} failed (${duration}): ${command}\nError: ${error}`;
      break;
  }

  const lines = [headline];
  if (tail) {
    lines.push("", "Last output:", tail);
  }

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
): TruncatedText {
  const title = theme.fg("toolTitle", theme.bold("bash_cancel"));
  const raw = typeof args?.job_id === "string" ? oneLine(args.job_id, 64) : "";
  return new TruncatedText(raw ? `${title}  ${theme.fg("accent", raw)}` : title, 0, 0);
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
  if (context.isError || !isCancelDetails(result.details)) {
    const text = result.content
      .filter((part): part is { type: "text"; text: string } => part.type === "text")
      .map((part) => sanitizeDisplay(part.text))
      .join("\n")
      .trim();
    return new Text(theme.fg("error", text || "Failed to cancel background job."), 0, 0);
  }
  const { details } = result;
  const tail = sanitizeDisplay(details.tail).trim();
  const parts = [`Cancelled ${sanitizeDisplay(details.jobId)}`, sanitizeDisplay(details.command)];
  const duration = formatSeconds(context.durationMs);
  if (duration) parts.push(duration);
  if (tail) {
    parts.push(context.keyHint("app.tools.expand", options.expanded ? "to collapse" : "to expand"));
  }
  if (!options.expanded) {
    return new TruncatedText(theme.fg("dim", parts.join(" · ")), 0, 0);
  }
  const header = new Text(theme.fg("dim", parts.join(" · ")), 0, 0);
  if (!tail) return header;
  const container = new Container();
  container.addChild(header);
  container.addChild(new Spacer(1));
  container.addChild(new Text(theme.fg("toolOutput", tail), 0, 0));
  return container;
}

export function renderNotification(
  message: { details?: unknown },
  { expanded, outputPad = 1 }: { expanded: boolean; outputPad?: number },
  theme: Pick<Theme, "bg" | "fg" | "bold">,
): Box | undefined {
  const details = message.details;
  if (!isNotificationDetails(details)) return undefined;

  const ok = details.outcome === "completed";
  const icon = ok ? theme.fg("success", "✓") : theme.fg("error", "✗");
  const statusText =
    details.outcome === "completed" || details.outcome === "failed"
      ? `exit ${details.exitCode ?? "?"}`
      : details.outcome;
  const status = ok ? theme.fg("muted", statusText) : theme.fg("error", statusText);
  const jobId = sanitizeDisplay(details.jobId);
  const command = sanitizeDisplay(details.command);

  const summary =
    `${icon} ${theme.fg("accent", theme.bold(jobId))} ` +
    `${theme.fg("dim", "·")} ${status} ` +
    `${theme.fg("dim", `· ${formatDuration(details.durationMs)} ·`)} ` +
    `${theme.fg("muted", command)}`;

  const box = new Box(outputPad, 1, (text) => theme.bg("customMessageBg", text));
  box.addChild(expanded ? new Text(summary, 0, 0) : new TruncatedText(summary, 0, 0));
  if (expanded) {
    const error = details.error ? sanitizeDisplay(details.error).trim() : "";
    if (error) {
      box.addChild(new Text(theme.fg("error", `Error: ${error}`), 0, 0));
    }
    const tail = sanitizeDisplay(details.tail).trim();
    if (tail) {
      box.addChild(new Text(theme.fg("toolOutput", tail), 0, 0));
    }
  }
  return box;
}
