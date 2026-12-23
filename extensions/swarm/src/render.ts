import {
  getMarkdownTheme,
  type MessageRenderer,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { formatDuration } from "../../../shared/agents/text.ts";
import { compactMessage, compactTool } from "../../../shared/ui/compact.ts";
import { sanitizeToolText } from "../../../shared/ui/inline.ts";
import type { NotificationActivity } from "../../../shared/ui/notification.ts";
import type { SwarmBoard } from "./board.ts";
import {
  type BoardPost,
  type BoardUpdateDetails,
  normalizeTargetName,
  type SwarmInput,
  type SwarmOutput,
  type WorkerSnapshot,
} from "./protocol.ts";

export function formatStatusBarText(
  board: SwarmBoard | undefined,
  active: boolean,
): string | undefined {
  const counts = board?.counts() ?? { working: 0, waiting: 0 };
  const parts: string[] = [];
  if (counts.working > 0) parts.push(`${counts.working} working`);
  if (counts.waiting > 0) parts.push(`${counts.waiting} waiting`);
  const activity = parts.join(", ") || (active ? "idle" : "");
  const status = [board?.isPeerWakePaused && "peers paused", activity].filter(Boolean).join(" · ");
  return status ? `swarm: ${status}` : undefined;
}

function count(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

function addresses(names: string[]): string {
  return names.map((name) => `@${normalizeTargetName(sanitizeToolText(name))}`).join(", ");
}

export function postHeading(post: BoardPost): string {
  return sanitizeToolText(`#${post.id} [${post.from} → ${addresses(post.to)}]`);
}

export function postMarkdown(post: BoardPost) {
  return new Markdown(sanitizeToolText(post.message), 0, 0, getMarkdownTheme());
}

function boardBody(
  workers: BoardUpdateDetails["workers"] | WorkerSnapshot[],
  posts: BoardPost[],
  theme: Theme,
) {
  const body = new Container();
  for (const worker of workers) {
    const parts = [`@${worker.name}`, worker.role, worker.state];
    if ("elapsedMs" in worker) parts.push(formatDuration(worker.elapsedMs), worker.briefSummary);
    const line = sanitizeToolText(parts.filter(Boolean).join(" · "));
    body.addChild(new Text(theme.fg("muted", line), 0, 0));
  }
  for (const [index, post] of posts.entries()) {
    if (workers.length || index) body.addChild(new Spacer(1));
    const header = postHeading(post);
    const title =
      post.kind === "notice" ? theme.fg("warning", `! ${header}`) : theme.fg("accent", header);
    body.addChild(new Text(title, 0, 0));
    // Each post owns its Markdown scope, even if a worker left a fence open.
    body.addChild(postMarkdown(post));
  }
  return body;
}

type CallArgs = Partial<SwarmInput> | undefined;

function describeCall(args: CallArgs, theme: Theme) {
  const action = args?.action;
  const targets =
    action === "post" && Array.isArray(args?.to)
      ? args.to.filter((name) => typeof name === "string")
      : typeof args?.name === "string"
        ? [args.name]
        : [];
  const role = action === "add" && typeof args?.role === "string" ? args.role : "";
  const body = action === "add" ? args?.brief : action === "post" ? args?.message : undefined;
  return {
    label: typeof action === "string" && action ? `swarm ${sanitizeToolText(action)}` : "swarm",
    target:
      (targets.length ? theme.fg("accent", addresses(targets)) : "") +
      (role ? theme.fg("dim", ` (${sanitizeToolText(role)})`) : ""),
    preview: typeof body === "string" && body ? theme.fg("muted", sanitizeToolText(body)) : "",
  };
}

export const swarmRenderer = compactTool<CallArgs, SwarmOutput | undefined>({
  call: describeCall,
  expandedCall(args, theme, context, icon) {
    const { label, target, preview } = describeCall(args, theme);
    // On success the result supplies the accepted brief or message as Markdown.
    const title = [icon, theme.fg("toolTitle", theme.bold(label)), target];
    if (context.isPartial || context.isError) title.push(preview);
    return new Text(title.filter(Boolean).join(" "), 0, 0);
  },
  result({ details, content }, { args, expanded, isError, isPartial }, theme) {
    if (isError || isPartial || !details?.action) {
      const text = content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
      const diagnostic = sanitizeToolText(text).trim();
      return {
        summary: isError
          ? theme.fg("error", diagnostic || "Failed")
          : diagnostic || (isPartial ? "Working" : "No output"),
      };
    }
    if (details.action === "status") {
      const { workers = [], posts = [] } = details;
      const latest = posts.at(-1);
      if (!workers.length && !latest) return { summary: "No swarm workers active" };
      const summary = `${count(workers.length, "worker")} · ${count(posts.length, "recent post")}`;
      if (expanded) return { summary, body: boardBody(workers, posts, theme) };
      const preview = latest ? sanitizeToolText(` · ${latest.from}: ${latest.message}`) : "";
      return { summary: summary + preview };
    }
    if (details.action === "kill") {
      return {
        summary: details.killed?.length
          ? `Killed ${addresses(details.killed)}`
          : "No active workers to kill",
      };
    }
    const id = details.postId === undefined ? "" : sanitizeToolText(` #${details.postId}`);
    let summary: string;
    if (details.action === "add") {
      const name = details.name && !args?.name ? ` ${addresses([details.name])}` : "";
      const role =
        details.role && details.role !== args?.role ? ` (${sanitizeToolText(details.role)})` : "";
      summary = `Started${name}${role}${id}`;
    } else {
      const broadcast = args?.to?.some((name) => normalizeTargetName(name) === "all");
      const recipients =
        details.to?.length && (!args?.to?.length || broadcast)
          ? ` to ${addresses(details.to)}`
          : "";
      summary = `Posted${id}${recipients}`;
    }
    return expanded && details.body
      ? { summary, body: new Markdown(sanitizeToolText(details.body), 0, 0, getMarkdownTheme()) }
      : { summary };
  },
});

export function boardActivity({ posts = [] }: BoardUpdateDetails): NotificationActivity[] {
  return posts.map(({ kind, exitStatus }) => ({
    name: "swarm",
    notice: kind === "notice" ? "notice" : "post",
    status:
      !exitStatus || exitStatus === "completed"
        ? "ok"
        : exitStatus === "cancelled"
          ? "cancelled"
          : "error",
  }));
}

export const renderBoardNotification: MessageRenderer<BoardUpdateDetails> = (
  message,
  options,
  theme,
) => {
  const { posts = [], workers = [] } = message.details ?? {};
  const latest = posts.at(-1);
  if (!latest) return undefined;
  return compactMessage(
    {
      label: "swarm board",
      status: posts.some((post) => post.kind === "notice") ? "warning" : "message",
      target: count(posts.length, "post"),
      summary: options.expanded ? "" : `${postHeading(latest)} ${sanitizeToolText(latest.message)}`,
      ...(options.expanded ? { body: boardBody(workers, posts, theme) } : {}),
    },
    options,
    theme,
  );
};
