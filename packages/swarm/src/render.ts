import {
  type AgentToolResult,
  getMarkdownTheme,
  type KeybindingHints,
  type Theme,
  type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, Spacer, Text, TruncatedText } from "@earendil-works/pi-tui";
import { formatPostBlock } from "./board.ts";
import {
  type BoardPost,
  type BoardUpdateDetails,
  isRecord,
  sanitizeText,
  singleLine,
  type SwarmInput,
  type SwarmOutput,
} from "./protocol.ts";

type RenderContext<TArgs = unknown> = KeybindingHints & {
  args: TArgs;
  isError: boolean;
  durationMs: number | undefined;
};

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${minutes % 60}m`;
}

export function formatStatusBarText(counts: {
  working: number;
  waiting: number;
  failed: number;
}): string | undefined {
  const parts: string[] = [];
  if (counts.working > 0) parts.push(`${counts.working} working`);
  if (counts.waiting > 0) parts.push(`${counts.waiting} waiting`);
  if (counts.failed > 0) parts.push(`${counts.failed} failed`);
  return parts.length > 0 ? `swarm: ${parts.join(" · ")}` : undefined;
}

function errorText(result: AgentToolResult<unknown>, theme: Theme): Text {
  const text = result.content
    .flatMap((item) => (item.type === "text" ? [item.text] : []))
    .join("\n");
  return new Text(theme.fg("error", sanitizeText(text)), 0, 0);
}

function durationPart(durationMs: number | undefined): string[] {
  return durationMs !== undefined ? [`${(durationMs / 1000).toFixed(1)}s`] : [];
}

export function renderSwarmCall(args: Partial<SwarmInput> | undefined, theme: Theme) {
  const action = typeof args?.action === "string" ? singleLine(args.action, 16) : "";
  const target =
    args?.action === "post" && Array.isArray(args.to)
      ? args.to
          .filter((item): item is string => typeof item === "string")
          .map((item) => `@${singleLine(item.replace(/^@+/u, ""), 24)}`)
          .join(", ")
      : typeof args?.name === "string"
        ? singleLine(args.name, 32)
        : "";
  const roleTag =
    args?.action === "add" && typeof args.role === "string" && args.role.trim()
      ? theme.fg("dim", ` (${singleLine(args.role, 24)})`)
      : "";
  const previewSource =
    args?.action === "add" ? args.brief : args?.action === "post" ? args.message : undefined;
  const preview = typeof previewSource === "string" ? singleLine(previewSource, 80) : "";
  const head =
    theme.fg("toolTitle", theme.bold("swarm")) +
    (action ? ` ${theme.fg("accent", action)}` : "") +
    (target ? ` ${theme.bold(target)}` : "") +
    roleTag;
  return new TruncatedText(head + (preview ? `  ${theme.fg("muted", preview)}` : ""), 0, 0);
}

export function renderSwarmResult(
  result: AgentToolResult<SwarmOutput>,
  { expanded }: ToolRenderResultOptions,
  theme: Theme,
  context: RenderContext<SwarmInput>,
) {
  if (context.isError) return errorText(result, theme);
  const details = result.details;
  const view = new Container();

  if (details.action === "status") {
    const workers = details.workers ?? [];
    const posts = details.posts ?? [];
    if (workers.length === 0 && posts.length === 0) {
      return new Text(theme.fg("dim", "No swarm workers active"), 0, 0);
    }
    const meta = [
      `${workers.length} worker${workers.length === 1 ? "" : "s"}`,
      `${posts.length} recent post${posts.length === 1 ? "" : "s"}`,
      ...durationPart(context.durationMs),
      context.keyHint("app.tools.expand", expanded ? "to collapse" : "to expand"),
    ];
    view.addChild(new Text(theme.fg("dim", meta.join(" · ")), 0, 0));
    if (expanded) {
      if (workers.length > 0) {
        view.addChild(new Spacer(1));
        for (const worker of workers) {
          const parts = [
            `- ${worker.name}`,
            ...(worker.role ? [worker.role] : []),
            worker.state,
            formatDuration(worker.elapsedMs),
            worker.briefSummary,
          ];
          view.addChild(new TruncatedText(theme.fg("muted", parts.join(" · ")), 0, 0));
        }
      }
      if (posts.length > 0) {
        view.addChild(new Spacer(1));
        for (const post of posts) {
          const line = `#${post.id} [${post.from} -> ${post.to.map((t) => `@${t}`).join(", ")}] ${singleLine(post.message, 96)}`;
          view.addChild(new TruncatedText(theme.fg("muted", line), 0, 0));
        }
      }
    }
    return view;
  }

  const summary =
    details.action === "add"
      ? `Started @${details.name ?? "worker"}${details.role ? ` (${details.role})` : ""} · #${details.postId ?? 1}`
      : details.action === "kill"
        ? details.killed && details.killed.length > 0
          ? `Killed ${details.killed.map((n) => `@${n}`).join(", ")}`
          : "No active workers to kill"
        : `Posted #${details.postId ?? 1} to ${(details.to ?? []).map((n) => `@${n}`).join(", ")}`;
  const meta = [
    summary,
    ...durationPart(context.durationMs),
    context.keyHint("app.tools.expand", expanded ? "to collapse" : "to expand"),
  ];
  view.addChild(new Text(theme.fg("dim", meta.join(" · ")), 0, 0));
  if (expanded) {
    const body = sanitizeText(context.args.brief ?? context.args.message ?? "").trim();
    if (body) {
      view.addChild(new Spacer(1));
      view.addChild(new Markdown(body, 0, 0, getMarkdownTheme()));
    }
  }
  return view;
}

function isBoardPost(value: unknown): value is BoardPost {
  return (
    isRecord(value) &&
    typeof value.id === "number" &&
    typeof value.from === "string" &&
    Array.isArray(value.to) &&
    value.to.every((item): item is string => typeof item === "string") &&
    typeof value.message === "string"
  );
}

function isBoardUpdateDetails(value: unknown): value is BoardUpdateDetails {
  return (
    isRecord(value) &&
    Array.isArray(value.posts) &&
    value.posts.every(isBoardPost) &&
    Array.isArray(value.workers)
  );
}

export function renderBoardNotification(
  message: { details?: unknown },
  options: { expanded: boolean; outputPad: number },
  theme: Pick<Theme, "bg" | "fg" | "bold">,
) {
  const details = message.details;
  if (!isBoardUpdateDetails(details) || details.posts.length === 0) return undefined;

  const latest = details.posts.at(-1);
  const hasNotice = details.posts.some((post) => post.kind === "notice");
  const icon = hasNotice ? theme.fg("warning", "!") : theme.fg("success", "●");
  const countLabel =
    details.posts.length === 1 && latest
      ? `#${latest.id} ${latest.from} -> ${latest.to.map((t) => `@${t}`).join(", ")}`
      : `${details.posts.length} board posts`;
  const preview = latest ? singleLine(latest.message, 72) : "";
  const headline = `${icon} ${theme.bold("swarm board")} · ${countLabel}${preview ? ` · ${preview}` : ""}`;

  const box = new Box(options.outputPad, 1, (text) => theme.bg("customMessageBg", text));
  box.addChild(options.expanded ? new Text(headline, 0, 0) : new TruncatedText(headline, 0, 0));
  if (options.expanded) {
    const body = details.posts
      .map((post) => sanitizeText(formatPostBlock(post)).trim())
      .filter(Boolean)
      .join("\n\n");
    if (body) {
      box.addChild(new Spacer(1));
      box.addChild(new Markdown(body, 0, 0, getMarkdownTheme()));
    }
  }
  return box;
}
