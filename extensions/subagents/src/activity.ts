import type {
  ToolExecutionEndEvent,
  ToolExecutionStartEvent,
} from "@earendil-works/pi-coding-agent";
import {
  type ActivityEntry,
  activitySummary,
  boundedUtf8,
  MAX_ACTIVITY_ENTRIES,
  MAX_PARTIAL_TEXT_BYTES,
  type Progress,
  record,
  sanitizeDisplayText,
  singleLine,
  type ToolActivity,
} from "./protocol.ts";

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
    this.entries.push({
      ...(start ? { id: toolCallId } : {}),
      summary:
        previous?.summary ??
        activitySummary(summarizeToolCall(toolName, start ? event.args : undefined)),
      state: start ? "running" : event.isError ? "error" : "ok",
    });
  }

  snapshot(): ToolActivity {
    return {
      total: this.total,
      running: this.running,
      entries: this.entries.map(({ summary, state }) => ({ summary, state })),
    };
  }
}

/** Reserve half the IPC budget for activity, including on quote-heavy JSON lines. */
export function partialText(text: string): string {
  const clean = boundedUtf8(
    sanitizeDisplayText(text).replace(/\p{Cs}/gu, "\uFFFD"),
    MAX_PARTIAL_TEXT_BYTES,
  );
  const escaped = Buffer.byteLength(JSON.stringify(clean)) - 2;
  if (escaped <= MAX_PARTIAL_TEXT_BYTES) return clean;
  const overhead = escaped - Buffer.byteLength(clean);
  return boundedUtf8(
    clean,
    Math.max(MAX_PARTIAL_TEXT_BYTES / 2, MAX_PARTIAL_TEXT_BYTES - overhead),
  );
}

export function formatActivity(activity?: ToolActivity): string {
  const last = activity?.entries.at(-1);
  if (!activity || !last) return "Processing…";
  if (activity.running > 0) {
    const call = activity.entries.findLast((entry) => entry.state === "running");
    if (!call) return `… ${activity.running} tool${activity.running === 1 ? "" : "s"} running`;
    return `… ${call.summary}${activity.running > 1 ? ` (+${activity.running - 1} more)` : ""}`;
  }
  return `${last.state === "error" ? "✗" : "✓"} ${last.summary}`;
}

export function formatPartialProgress(progress?: Progress): string | undefined {
  const { partial, activity } = progress ?? {};
  if (!activity?.entries.length) return partial;
  const { total, entries } = activity;
  const heading =
    total > entries.length
      ? `Recent tool activity (last ${entries.length} of ${total}):`
      : "Recent tool activity:";
  const lines = entries.map((entry) => {
    const suffix =
      entry.state === "error" ? " (error)" : entry.state === "running" ? " (interrupted)" : "";
    return `- ${entry.summary}${suffix}`;
  });
  return `${partial ? `${partial}\n\n` : ""}${heading}\n${lines.join("\n")}`;
}
