import type {
  ToolExecutionEndEvent,
  ToolExecutionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { boundedUtf8, record } from "../../../shared/agents/payload.ts";
import { singleLine } from "../../../shared/agents/text.ts";
import { toolDiagnostic } from "../../../shared/ui/diagnostic.ts";
import { sanitizeToolText } from "../../../shared/ui/inline.ts";

export const MAX_REPORT_BYTES = 32 * 1024;
const MAX_PARTIAL_TEXT_BYTES = 8 * 1024;
/** Room for the last assistant message plus the recent tool activity lines. */
export const MAX_PROGRESS_BYTES = 16 * 1024;
export const MAX_HEADLINE_BYTES = 8 * 1024;
export const MAX_ACTIVITY_ENTRIES = 8;
export const MAX_ACTIVITY_SUMMARY_BYTES = 768;
export const PHASES = ["thinking", "responding"] as const;
export type Phase = (typeof PHASES)[number];

interface ActivityEntry {
  summary: string;
  state: "running" | "ok" | "error";
  /** For inspectors only. Interrupted reports retain the call and outcome. */
  diagnostic?: string;
}

export interface ToolActivity {
  total: number;
  running: number;
  /** Bounded, oldest event first. Tool call IDs never leave the child. */
  entries: readonly ActivityEntry[];
}

export interface Progress {
  requests: number;
  tokens: number;
  phase?: Phase;
  /** Latest completed assistant text; tool lines are rendered from activity on interruption. */
  partial?: string;
  activity?: ToolActivity;
}

function phaseLabel(phase: Phase): string {
  return phase === "thinking" ? "Thinking…" : "Responding…";
}

export function activitySummary(text: string): string {
  return boundedUtf8(
    singleLine(text, Infinity).replace(/[\p{Cs}\p{Bidi_Control}]/gu, "\uFFFD"),
    MAX_ACTIVITY_SUMMARY_BYTES,
    "…",
  );
}

/** With progress, each part has its own allowance, so a long error cannot crowd it out. */
export function formatIncompleteReport(headline: string, partial?: string): string {
  if (!partial) return boundedUtf8(headline, MAX_REPORT_BYTES);
  return `${boundedUtf8(headline, MAX_HEADLINE_BYTES)}\n\n${boundedUtf8(partial, MAX_PROGRESS_BYTES)}`;
}

const PATH_TOOLS = new Set(["read", "write", "edit", "ls"]);
const SEARCH_TOOLS = new Set(["grep", "find"]);

/**
 * Single-line summary of a tool call, kept short for the parent: the path or search
 * pattern of a file tool and the first line of a shell command. Other tools are named only.
 */
function summarizeToolCall(toolName: string, args: unknown): string {
  const name = singleLine(toolName, 64) || "tool";
  if (!record(args)) return name;
  const path = typeof args.path === "string" && args.path.trim() ? singleLine(args.path, 120) : "";
  if (PATH_TOOLS.has(toolName)) return path ? `${name} ${path}` : name;
  if (SEARCH_TOOLS.has(toolName) && typeof args.pattern === "string" && args.pattern.trim()) {
    return `${name} ${singleLine(args.pattern, 60)}${path ? ` in ${path}` : ""}`;
  }
  if (toolName === "bash" && typeof args.command === "string" && args.command.trim()) {
    return `${name} ${singleLine(args.command.trim().split("\n", 1)[0] ?? "", 80)}`;
  }
  return name;
}

/** Account for JSON escaping within each field's share of the IPC budget. */
function boundedJsonText(text: string, maxBytes: number, suffix: string): string {
  const clean = boundedUtf8(text, maxBytes, suffix);
  const escaped = Buffer.byteLength(JSON.stringify(clean)) - 2;
  if (escaped <= maxBytes) return clean;
  const overhead = escaped - Buffer.byteLength(clean);
  return boundedUtf8(clean, Math.max(maxBytes / 2, maxBytes - overhead), suffix);
}

export function activityDiagnostic(text: string): string {
  // Eight entries share 8 KiB with the counters and JSON framing.
  return boundedJsonText(activitySummary(text), 160, "…");
}

/** Match concurrent calls locally. Completion order, not start order, determines recency. */
export class ActivityWindow {
  private readonly entries: (ActivityEntry & { id?: string })[] = [];
  private total = 0;
  private running = 0;

  record(event: ToolExecutionStartEvent | ToolExecutionEndEvent): void {
    const { toolCallId, toolName } = event;
    const start = event.type === "tool_execution_start";
    const index = start ? -1 : this.entries.findIndex((entry) => entry.id === toolCallId);
    const previous = index < 0 ? undefined : this.entries.splice(index, 1)[0];
    if (this.entries.length === MAX_ACTIVITY_ENTRIES) {
      // Keep long-running calls visible through short ones; count even evicted calls.
      const settled = this.entries.findIndex((entry) => entry.state !== "running");
      this.entries.splice(Math.max(0, settled), 1);
    }
    if (start) this.total++;
    this.running += start ? 1 : -1;
    const summary =
      previous?.summary ??
      activitySummary(summarizeToolCall(toolName, start ? event.args : undefined));
    const diagnostic =
      !start && event.isError
        ? activityDiagnostic(toolDiagnostic(toolName, event.result).message)
        : "";
    this.entries.push({
      ...(start ? { id: toolCallId } : {}),
      summary,
      ...(diagnostic ? { diagnostic } : {}),
      state: start ? "running" : event.isError ? "error" : "ok",
    });
  }

  snapshot(): ToolActivity {
    return {
      total: this.total,
      running: this.running,
      entries: this.entries.map(({ id: _, ...entry }) => entry),
    };
  }
}

/** Reserve half the IPC budget for activity, including on quote-heavy JSON lines. */
export function partialText(text: string): string {
  return boundedJsonText(
    sanitizeToolText(text).replace(/\p{Cs}/gu, "\uFFFD"),
    MAX_PARTIAL_TEXT_BYTES,
    "\n[truncated]",
  );
}

function formatCall({ state, summary, diagnostic }: ActivityEntry): string {
  const mark = state === "running" ? "…" : state === "ok" ? "✓" : "✗";
  return `${mark} ${summary}${diagnostic ? ` — ${diagnostic}` : ""}`;
}

export function formatActivity(progress?: Pick<Progress, "phase" | "activity">): string {
  const { phase, activity } = progress ?? {};
  if (activity && activity.running > 0) {
    const call = activity.entries.findLast((entry) => entry.state === "running");
    if (!call) return `… ${activity.running} tool${activity.running === 1 ? "" : "s"} running`;
    return `${formatCall(call)}${activity.running > 1 ? ` (+${activity.running - 1} more)` : ""}`;
  }
  if (phase) return phaseLabel(phase);
  const last = activity?.entries.at(-1);
  return last ? formatCall(last) : "Processing…";
}

export function formatActivityLines(progress?: Pick<Progress, "phase" | "activity">): string[] {
  const { phase, activity } = progress ?? {};
  const entries = activity?.entries ?? [];
  const live: string[] = [];
  const finished: string[] = [];
  for (const entry of entries) {
    const lines = entry.state === "running" ? live : finished;
    lines.unshift(`  ${formatCall(entry)}`);
  }
  if (!live.length && (!entries.length || activity?.running || phase)) {
    live.push(`  ${formatActivity(progress)}`);
  }
  return [...live, ...finished];
}

export function formatPartialProgress(progress?: Progress): string | undefined {
  const { partial, activity } = progress ?? {};
  const message = partial ? `Last assistant message:\n${partial}` : undefined;
  if (!activity?.entries.length) return message;
  const { total, entries } = activity;
  const heading =
    total > entries.length
      ? `Recent tool activity (last ${entries.length} of ${total}):`
      : "Recent tool activity:";
  const lines = entries.map(({ state, summary }) => {
    // A child can exit before the command it started.
    const suffix =
      state === "error" ? " (error)" : state === "running" ? " (completion unconfirmed)" : "";
    return `- ${summary}${suffix}`;
  });
  return `${message ? `${message}\n\n` : ""}${heading}\n${lines.join("\n")}`;
}
