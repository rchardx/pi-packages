import {
  type AgentToolResult,
  getMarkdownTheme,
  type KeybindingHints,
  type Theme,
  type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text, TruncatedText } from "@earendil-works/pi-tui";
import type { WaitOutcome } from "./inbox.ts";
import { formatDuration, oneLine, sanitizeDisplayText, statusPhrase } from "./notify.ts";
import { MAIN_AGENT_ID, type Result, type RunningAgent } from "./protocol.ts";

export type WaitDetails = WaitOutcome & { ids?: string[] };

type RenderContext = KeybindingHints & {
  isError: boolean;
  durationMs: number | undefined;
};

function errorText(result: AgentToolResult<unknown>, theme: Theme): Text {
  const text = result.content
    .flatMap((item) => (item.type === "text" ? [item.text] : []))
    .join("\n");
  return new Text(theme.fg("error", sanitizeDisplayText(text)), 0, 0);
}

function durationPart(durationMs: number | undefined): string[] {
  return durationMs !== undefined ? [`${(durationMs / 1000).toFixed(1)}s`] : [];
}

function singleLine(text: string): string {
  return sanitizeDisplayText(text).replace(/\s+/gu, " ").trim();
}

export function renderSubagentCall(
  args: Partial<{ task: string; role: string }> | undefined,
  theme: Theme,
) {
  const role = typeof args?.role === "string" ? oneLine(args.role, 64) : "";
  const task = typeof args?.task === "string" ? singleLine(args.task) : "";
  const title =
    theme.fg("toolTitle", theme.bold("subagent")) +
    (role ? ` ${theme.fg("accent", `(${role})`)}` : "");
  return new TruncatedText(title + (task ? `  ${theme.fg("muted", task)}` : ""), 0, 0);
}

export function renderSubagentResult(
  result: AgentToolResult<{ id: string; role?: string; task?: string }>,
  { expanded }: ToolRenderResultOptions,
  theme: Theme,
  context: RenderContext,
) {
  if (context.isError) return errorText(result, theme);
  const { id, task } = result.details;
  const taskText = task ? sanitizeDisplayText(task).trim() : "";
  const metadata = [
    expanded ? `Started ${id}` : `Started ${id.slice(0, 8)}`,
    ...durationPart(context.durationMs),
    context.keyHint("app.tools.expand", expanded ? "to collapse" : "to expand"),
  ];
  const view = new Container();
  view.addChild(new Text(theme.fg("dim", metadata.join(" · ")), 0, 0));
  if (expanded && taskText) {
    view.addChild(new Spacer(1));
    view.addChild(new Markdown(taskText, 0, 0, getMarkdownTheme()));
  }
  return view;
}

export function renderCancelCall(args: Partial<{ id: string }> | undefined, theme: Theme) {
  const id = typeof args?.id === "string" ? oneLine(args.id, 64).slice(0, 8) : "";
  return new TruncatedText(
    theme.fg("toolTitle", theme.bold("subagent_cancel")) + (id ? `  ${theme.fg("muted", id)}` : ""),
    0,
    0,
  );
}

export function renderCancelResult(
  result: AgentToolResult<{ id: string } & Result>,
  { expanded }: ToolRenderResultOptions,
  theme: Theme,
  context: RenderContext,
) {
  if (context.isError) return errorText(result, theme);
  const { details } = result;
  const report = sanitizeDisplayText(details.report).trim();
  const requestLabel = details.requests === 1 ? "1 request" : `${details.requests} requests`;
  const metadata = [
    ...(expanded ? [details.id] : []),
    statusPhrase(details.status),
    requestLabel,
    `${details.tokens} tokens`,
    ...durationPart(context.durationMs),
    context.keyHint("app.tools.expand", expanded ? "to collapse" : "to expand"),
  ];
  const view = new Container();
  view.addChild(new Text(theme.fg("dim", metadata.join(" · ")), 0, 0));
  if (expanded && report) {
    view.addChild(new Spacer(1));
    view.addChild(new Markdown(report, 0, 0, getMarkdownTheme()));
  }
  return view;
}

export function renderListCall(_args: unknown, theme: Theme) {
  return new TruncatedText(theme.fg("toolTitle", theme.bold("subagent_list")), 0, 0);
}

export function renderListResult(
  result: AgentToolResult<{ agents: RunningAgent[] }>,
  { expanded }: ToolRenderResultOptions,
  theme: Theme,
  context: RenderContext,
) {
  if (context.isError) return errorText(result, theme);
  const { agents } = result.details;
  if (agents.length === 0) return new Text(theme.fg("dim", "No subagents running"), 0, 0);
  const metadata = [
    `${agents.length} running`,
    ...durationPart(context.durationMs),
    context.keyHint("app.tools.expand", expanded ? "to collapse" : "to expand"),
  ];
  const view = new Container();
  view.addChild(new Text(theme.fg("dim", metadata.join(" · ")), 0, 0));
  if (expanded) {
    view.addChild(new Spacer(1));
    for (const agent of agents) {
      const parts = [`- ${sanitizeDisplayText(agent.id)}`];
      if (agent.role) parts.push(sanitizeDisplayText(agent.role));
      parts.push(formatDuration(agent.elapsedMs), oneLine(agent.task, 120));
      view.addChild(new Text(theme.fg("muted", parts.join(" · ")), 0, 0));
    }
  }
  return view;
}

export function renderSendCall(
  args: Partial<{ to: string; message: string }> | undefined,
  theme: Theme,
) {
  const target = typeof args?.to === "string" ? oneLine(args.to, 64).slice(0, 8) : "";
  const preview = typeof args?.message === "string" ? singleLine(args.message) : "";
  const title =
    theme.fg("toolTitle", theme.bold("subagent_send")) +
    (target ? ` ${theme.fg("accent", `→ ${target}`)}` : "");
  return new TruncatedText(title + (preview ? `  ${theme.fg("muted", preview)}` : ""), 0, 0);
}

export function renderSendResult(
  result: AgentToolResult<{ to: string; message?: string }>,
  { expanded }: ToolRenderResultOptions,
  theme: Theme,
  context: RenderContext,
) {
  if (context.isError) return errorText(result, theme);
  const { to, message } = result.details;
  const messageText = message ? sanitizeDisplayText(message).trim() : "";
  const metadata = [
    expanded ? `${MAIN_AGENT_ID} → ${to} · queued` : `Queued for ${to.slice(0, 8)}`,
    ...durationPart(context.durationMs),
    context.keyHint("app.tools.expand", expanded ? "to collapse" : "to expand"),
  ];
  const view = new Container();
  view.addChild(new Text(theme.fg("dim", metadata.join(" · ")), 0, 0));
  if (expanded && messageText) {
    view.addChild(new Spacer(1));
    view.addChild(new Markdown(messageText, 0, 0, getMarkdownTheme()));
  }
  return view;
}

export function renderWaitCall(
  args: Partial<{ timeoutSeconds: number; all: boolean; ids: string[] }> | undefined,
  theme: Theme,
) {
  const ids = Array.isArray(args?.ids)
    ? args.ids
        .filter((id): id is string => typeof id === "string")
        .map((id) => oneLine(id, 64).slice(0, 8))
        .filter((id) => id.length > 0)
    : [];
  const summary = [
    ...(args?.all === true ? ["all"] : []),
    ...(ids.length > 0 ? [ids.join(", ")] : []),
    ...(typeof args?.timeoutSeconds === "number" ? [`${args.timeoutSeconds}s`] : []),
  ].join(" · ");
  return new TruncatedText(
    theme.fg("toolTitle", theme.bold("subagent_wait")) +
      (summary ? `  ${theme.fg("muted", summary)}` : ""),
    0,
    0,
  );
}

export function renderWaitResult(
  result: AgentToolResult<WaitDetails>,
  { expanded }: ToolRenderResultOptions,
  theme: Theme,
  context: RenderContext,
) {
  if (context.isError) return errorText(result, theme);
  const { details } = result;
  const ids = details.ids ?? [];
  const scoped = ids.length > 0;
  const phrase =
    details.outcome === "woke"
      ? `Update queued · ${formatDuration(details.waitedMs)}`
      : details.outcome === "idle"
        ? scoped
          ? "No targeted subagents active"
          : "No active subagents"
        : "unsettled" in details
          ? scoped
            ? `${details.unsettled} targeted still active after ${formatDuration(details.waitedMs)}`
            : `${details.unsettled} still active after ${formatDuration(details.waitedMs)}`
          : scoped
            ? `No matching updates within ${formatDuration(details.waitedMs)}`
            : `No updates within ${formatDuration(details.waitedMs)}`;
  if (!scoped) {
    return new Text(theme.fg("dim", phrase), 0, 0);
  }
  const metadata = [
    phrase,
    context.keyHint("app.tools.expand", expanded ? "to collapse" : "to expand"),
  ];
  const view = new Container();
  view.addChild(new Text(theme.fg("dim", metadata.join(" · ")), 0, 0));
  if (expanded) {
    view.addChild(new Spacer(1));
    for (const id of ids) {
      view.addChild(new Text(theme.fg("muted", `- ${sanitizeDisplayText(id)}`), 0, 0));
    }
  }
  return view;
}
