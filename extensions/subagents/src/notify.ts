import { getMarkdownTheme, type MessageRenderer } from "@earendil-works/pi-coding-agent";
import { Markdown } from "@earendil-works/pi-tui";
import { boundedUtf8 } from "../../../shared/agents/payload.ts";
import { singleLine } from "../../../shared/agents/text.ts";
import { compactMessage } from "../../../shared/ui/compact.ts";
import { sanitizeToolText } from "../../../shared/ui/inline.ts";
import type { Result, Status } from "./bridge.ts";
import { MAIN_AGENT_ID, type MessageEnvelope } from "./protocol.ts";

export const MESSAGE_TYPE = "subagent:message";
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
  const text = sanitizeToolText(value).trim();
  return text ? { body: new Markdown(text, 0, 0, getMarkdownTheme()) } : {};
}

export const renderNotification: MessageRenderer<ResultDetails> = ({ details }, options, theme) => {
  if (!details) return undefined;
  const { expanded } = options;
  const { status, durationMs, requests, tokens } = details;
  const id = sanitizeToolText(details.id);
  const role = details.role ? ` (${sanitizeToolText(details.role)})` : "";
  const task = sanitizeToolText(details.task);
  const usage = `${requests} request${requests === 1 ? "" : "s"} · ${tokens} tokens`;
  return compactMessage(
    {
      label: "subagent",
      target: theme.fg("accent", (expanded ? id : id.slice(0, 8)) + role),
      status: status === "completed" ? "success" : status === "cancelled" ? "cancelled" : "error",
      summary: sanitizeToolText(statusPhrase(status)),
      summaryDetail: task ? theme.fg("muted", ` · ${task}`) : "",
      durationMs,
      ...(expanded
        ? {
            meta: theme.fg("dim", sanitizeToolText(usage)),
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
  const from = sanitizeToolText(details.from);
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
              `${main ? "" : `${from} `}→ ${sanitizeToolText(details.to)}`,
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
