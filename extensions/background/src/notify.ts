import type {
  MessageRenderOptions,
  Theme,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { compactMessage, compactTool } from "../../../shared/ui/compact.ts";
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

export function renderStartResult(
  details: StartDetails,
  _options: ToolRenderResultOptions,
  theme: Pick<Theme, "fg">,
  context: { durationMs: number | undefined },
) {
  const parts = [`Started background job ${sanitizeDisplay(details.jobId)}`];
  if (context.durationMs !== undefined) parts.push(`${(context.durationMs / 1000).toFixed(1)}s`);
  return new Text(theme.fg("dim", parts.join(" · ")), 0, 0);
}

function jobSummary(
  status: string,
  details: CancelDetails,
  expanded: boolean,
  theme: Theme,
  diagnostic = "",
) {
  const command = sanitizeDisplay(details.command);
  const tail = expanded ? sanitizeDisplay(details.tail).trim() : "";
  return {
    summary: status,
    summaryDetail: diagnostic + (command ? ` · ${theme.fg("muted", command)}` : ""),
    ...(tail ? { body: new Text(theme.fg("toolOutput", tail), 0, 0) } : {}),
  };
}

function requestedId(args: { job_id?: string } | undefined): string {
  return typeof args?.job_id === "string" ? sanitizeDisplay(args.job_id).trim() : "";
}

export const cancelRenderer = compactTool<{ job_id?: string }, CancelDetails | undefined>({
  call(args, theme) {
    const id = requestedId(args);
    return { label: "bash_cancel", target: id && theme.fg("accent", id) };
  },
  result({ content, details }, context, theme) {
    if (context.isPartial) return { summary: "stopping…" };
    if (context.isError || !hasJobSummary(details)) {
      const text = content
        .map((part) => (part.type === "text" ? sanitizeDisplay(part.text) : ""))
        .join("\n")
        .trim();
      return {
        status: "warning",
        summary: context.isError
          ? theme.fg("error", "failed")
          : theme.fg("warning", text || "No cancellation details"),
        summaryDetail: context.isError && text ? theme.fg("error", `: ${text}`) : "",
      };
    }
    const id =
      requestedId(context.args) === details.jobId ? "" : ` ${sanitizeDisplay(details.jobId)}`;
    return {
      status: "cancelled",
      ...jobSummary(`cancelled${id}`, details, context.expanded, theme),
    };
  },
});

export function renderNotification(
  { details }: { details?: NotificationDetails },
  options: MessageRenderOptions,
  theme: Theme,
) {
  if (!hasJobSummary(details) || !Number.isFinite(details.durationMs)) return undefined;
  const { outcome, exitCode, durationMs } = details;
  let status: string;
  if (outcome === "completed" || outcome === "failed") {
    status = `exit ${Number.isInteger(exitCode) ? exitCode : "?"}`;
  } else if (outcome === "aborted" || outcome === "timeout" || outcome === "error") {
    status = outcome;
  } else {
    return undefined;
  }

  const error = typeof details.error === "string" ? sanitizeDisplay(details.error).trim() : "";
  const ok = outcome === "completed";
  return compactMessage(
    {
      label: "background",
      target: theme.fg("accent", sanitizeDisplay(details.jobId)),
      status: ok ? "success" : "error",
      durationMs,
      ...jobSummary(
        theme.fg(ok ? "muted" : "error", status),
        details,
        options.expanded,
        theme,
        error ? theme.fg("error", `: ${error}`) : "",
      ),
    },
    options,
    theme,
  );
}
