import {
  type AgentToolResult,
  getMarkdownTheme,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { Markdown, Text } from "@earendil-works/pi-tui";
import { formatDuration } from "../../../shared/agents/text.ts";
import {
  type CompactContext,
  type CompactResult,
  compactTool,
} from "../../../shared/ui/compact.ts";
import { sanitizeToolText } from "../../../shared/ui/inline.ts";
import type { Result } from "./bridge.ts";
import type { WaitOutcome } from "./inbox.ts";
import { statusPhrase } from "./notify.ts";
import { MAIN_AGENT_ID } from "./protocol.ts";
import type { RunningAgent } from "./tasks.ts";

export type WaitDetails = WaitOutcome & { ids?: string[] };
type LaunchArgs = { task?: string; role?: string };
type SendArgs = { to?: string; message?: string };
type WaitArgs = { timeoutSeconds?: number; all?: boolean; ids?: string[] };

function clean(value: unknown): string {
  return typeof value === "string" ? sanitizeToolText(value).trim() : "";
}

function shortId(value: unknown): string {
  return clean(value).slice(0, 8);
}

function markdown(summary: string, body: unknown, expanded: boolean): CompactResult {
  const text = expanded && clean(body);
  return text ? { summary, body: new Markdown(text, 0, 0, getMarkdownTheme()) } : { summary };
}

function targets(summary: string, ids?: unknown[]): CompactResult {
  const text = ids?.map(clean).filter(Boolean).join("\n");
  return text ? { summary, body: new Text(text, 0, 0) } : { summary };
}

// Errors and streaming updates don't carry a terminal result. Keep the full diagnostic on expansion.
function terminal<Details, Args = unknown>(
  describe: (details: Details, context: CompactContext<Args>) => CompactResult,
  requestedIds?: (args: Args) => unknown[],
) {
  return (result: AgentToolResult<Details>, context: CompactContext<Args>, theme: Theme) => {
    if (!context.isError && !context.isPartial && result.details) {
      return describe(result.details, context);
    }
    const output = clean(
      result.content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n"),
    );
    const message =
      (context.expanded ? output : output.split("\n", 1)[0]) ||
      (context.isError ? "Tool execution failed" : context.isPartial ? "working" : "done");
    const summary = context.isError ? theme.fg("error", message) : message;
    return context.expanded ? targets(summary, requestedIds?.(context.args)) : { summary };
  };
}

function roleTag(role: unknown, theme: Theme) {
  const name = clean(role);
  return name ? theme.fg("accent", `(${name})`) : "";
}

export const subagentRenderer = compactTool<LaunchArgs, LaunchArgs & { id: string }>({
  call(args, theme) {
    const task = clean(args?.task);
    return {
      label: "subagent",
      target: roleTag(args?.role, theme),
      preview: task && theme.fg("muted", task),
    };
  },
  expandedCall(args, theme, context, icon) {
    const title = `${icon} ${theme.fg("toolTitle", theme.bold("subagent"))}`;
    const task = context.isPartial || context.isError ? clean(args?.task) : "";
    return new Text([title, roleTag(args?.role, theme), task].filter(Boolean).join(" "), 0, 0);
  },
  result: terminal(({ id, task }, { expanded, args }) =>
    markdown(`started ${expanded ? clean(id) : shortId(id)}`, task ?? args?.task, expanded),
  ),
});

export const sendRenderer = compactTool<SendArgs, { to: string; message?: string }>({
  call(args, theme) {
    const to = shortId(args?.to);
    const message = clean(args?.message);
    return {
      label: "subagent_send",
      target: to ? theme.fg("accent", `→ ${to}`) : "",
      preview: message && theme.fg("muted", message),
    };
  },
  expandedCall(args, theme, context, icon) {
    const title = `${icon} ${theme.fg("toolTitle", theme.bold("subagent_send"))}`;
    const inputs =
      context.isPartial || context.isError ? [clean(args?.to), clean(args?.message)] : [];
    return new Text([title, ...inputs].filter(Boolean).join(" "), 0, 0);
  },
  result: terminal(({ to, message }, { expanded, args }) =>
    markdown(
      expanded ? `${MAIN_AGENT_ID} → ${clean(to)} · queued` : "queued",
      message ?? args?.message,
      expanded,
    ),
  ),
});

export const cancelRenderer = compactTool<{ id?: string }, Result & { id: string }>({
  call(args, theme) {
    const id = shortId(args?.id);
    return { label: "subagent_cancel", target: id && theme.fg("accent", id) };
  },
  result: terminal(
    ({ id, status, requests, tokens, report }, { expanded }) => {
      const phrase = clean(statusPhrase(status));
      const warning = status !== "completed" && status !== "cancelled";
      const summary = expanded ? `${clean(id)} · ${phrase}` : phrase;
      return {
        ...markdown(summary, report, expanded),
        ...(warning ? { status: "warning" } : status === "cancelled" ? { status } : {}),
        ...(expanded
          ? { meta: `${requests} request${requests === 1 ? "" : "s"} · ${tokens} tokens` }
          : {}),
      };
    },
    (args) => [args?.id],
  ),
});

export const listRenderer = compactTool<unknown, { agents: RunningAgent[] }>({
  call: () => ({ label: "subagent_list" }),
  result: terminal(({ agents }, { expanded }) => {
    if (!agents.length) return { summary: "no subagents running" };
    const summary = `${agents.length} running`;
    if (!expanded) return { summary };
    const lines = agents.map(({ id, role, elapsedMs, task }) =>
      [`- ${clean(id)}`, clean(role), formatDuration(elapsedMs), clean(task)]
        .filter(Boolean)
        .join(" · "),
    );
    return { summary, body: new Text(lines.join("\n"), 0, 0) };
  }),
});

const wait = compactTool<WaitArgs, WaitDetails>({
  call(args, theme) {
    const ids = Array.isArray(args?.ids) ? args.ids.map(shortId).filter(Boolean) : [];
    const scope = args?.all === true ? "all" : "any";
    return {
      label: "subagent_wait",
      preview: typeof args?.timeoutSeconds === "number" ? `limit ${args.timeoutSeconds}s` : "",
      target: theme.fg("accent", [scope, ids.join(", ")].filter(Boolean).join(" ")),
    };
  },
  result: terminal(
    (details, { expanded }) => {
      const summary =
        details.outcome === "woke"
          ? "update queued"
          : details.outcome === "idle"
            ? "idle"
            : "unsettled" in details
              ? `timeout · ${details.unsettled} still active`
              : "timeout";
      return expanded ? targets(summary, details.ids) : { summary };
    },
    (args) => (Array.isArray(args?.ids) ? args.ids : []),
  ),
});

// Report time spent waiting, not the surrounding tool execution as a second duration.
export const waitRenderer: typeof wait = {
  ...wait,
  renderResult(result, options, theme, context) {
    return wait.renderResult(result, options, theme, {
      ...context,
      durationMs: context.isError
        ? context.durationMs
        : (result.details?.waitedMs ?? context.durationMs),
    });
  },
};
