import { getMarkdownTheme, type MessageRenderer } from "@earendil-works/pi-coding-agent";
import { Markdown } from "@earendil-works/pi-tui";
import { compactMessage } from "../../../shared/ui/compact.ts";
import {
  boundedUtf8,
  MAIN_AGENT_ID,
  type MessageEnvelope,
  type Result,
  type Status,
  sanitizeDisplayText,
  singleLine,
} from "./protocol.ts";

export { MESSAGE_TYPE } from "./protocol.ts";
export const NOTIFICATION_TYPE = "subagent:result";

export interface ResultDetails extends Result {
  id: string;
  role?: string;
  task: string;
  durationMs: number;
}

export function statusPhrase(status: Status): string {
  switch (status) {
    case "timed_out":
      return "timed out";
    case "limit_reached":
      return "limit reached";
    default:
      return status;
  }
}

export function buildNotification(
  child: { id: string; role?: string; task: string; startedAt: number },
  result: Result,
  now = Date.now(),
): { content: string; details: ResultDetails } {
  const durationMs = Math.max(0, now - child.startedAt);
  const roleTag = child.role ? ` (${child.role})` : "";
  const content =
    `Subagent ${child.id}${roleTag}: ${result.status}\n` +
    `Task: ${boundedUtf8(child.task, 512)}\n` +
    `Duration: ${Math.round(durationMs / 1000)}s; requests: ${result.requests}; tokens: ${result.tokens}\n\n` +
    result.report;
  return {
    content,
    details: {
      id: child.id,
      ...(child.role ? { role: child.role } : {}),
      task: singleLine(child.task),
      durationMs,
      ...result,
    },
  };
}

export function formatMessage(envelope: MessageEnvelope): string {
  const sender = envelope.from === MAIN_AGENT_ID ? MAIN_AGENT_ID : `subagent ${envelope.from}`;
  return `Message from ${sender}:\n\n${envelope.message}`;
}

function markdown(value: string) {
  const text = sanitizeDisplayText(value).trim();
  return text ? { body: new Markdown(text, 0, 0, getMarkdownTheme()) } : {};
}

export const renderNotification: MessageRenderer<ResultDetails> = ({ details }, options, theme) => {
  if (!details) return undefined;
  const { expanded } = options;
  const { status, durationMs, requests, tokens } = details;
  const id = sanitizeDisplayText(details.id);
  const role = details.role ? ` (${sanitizeDisplayText(details.role)})` : "";
  const task = sanitizeDisplayText(details.task);
  const usage = `${requests} request${requests === 1 ? "" : "s"} · ${tokens} tokens`;
  return compactMessage(
    {
      label: "subagent",
      target: theme.fg("accent", (expanded ? id : id.slice(0, 8)) + role),
      status: status === "completed" ? "success" : status === "cancelled" ? "cancelled" : "error",
      summary: sanitizeDisplayText(statusPhrase(status)),
      summaryDetail: task ? theme.fg("muted", ` · ${task}`) : "",
      durationMs,
      ...(expanded
        ? {
            meta: theme.fg("dim", sanitizeDisplayText(usage)),
            ...markdown(details.report),
          }
        : {}),
    },
    options,
    theme,
  );
};

export const renderMessageNotification: MessageRenderer<MessageEnvelope> = (
  { details },
  options,
  theme,
) => {
  if (!details) return undefined;
  const from = sanitizeDisplayText(details.from);
  const main = from === MAIN_AGENT_ID;
  const sender = main ? "" : from.slice(0, 8);
  return compactMessage(
    {
      status: "message",
      label: main ? MAIN_AGENT_ID : "subagent",
      summary: "",
      ...(options.expanded
        ? {
            target: theme.fg(
              "accent",
              `${main ? "" : `${from} `}→ ${sanitizeDisplayText(details.to)}`,
            ),
            ...markdown(details.message),
          }
        : {
            target: sender && theme.fg("accent", sender),
            preview: theme.fg("muted", singleLine(details.message, Infinity)),
          }),
    },
    options,
    theme,
  );
};
