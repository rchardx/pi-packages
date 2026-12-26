import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { panelScroll, panelSelection, renderPanel, showPanel } from "../../../shared/ui/panel.ts";
import { formatTokens, promptStats, sanitizeIdentifier } from "./footer.ts";

const limit = 12;
const unknown = "—";

function elapsed(ms: number) {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function describe(message: AssistantMessage) {
  const { usage, durationMs, stopReason } = message;
  const { tokens, hitRate } = promptStats(usage);
  const failed = stopReason === "error" || stopReason === "aborted";
  const complete = ["stop", "length", "toolUse"].includes(stopReason);
  const speed =
    complete && durationMs && usage.output
      ? ((usage.output * 1000) / durationMs).toFixed(1)
      : unknown;
  const tools = new Map<string, number>();
  for (const block of message.content) {
    if (block.type === "toolCall") tools.set(block.name, (tools.get(block.name) ?? 0) + 1);
  }
  return {
    time: new Date(message.timestamp).toTimeString().slice(0, 8),
    model: sanitizeIdentifier(`${message.provider}/${message.responseModel ?? message.model}`),
    thinking: message.thinkingLevel,
    stopReason,
    failed,
    duration: durationMs === undefined ? unknown : elapsed(durationMs),
    speed,
    prompt: tokens,
    cache: hitRate === undefined ? unknown : `${hitRate.toFixed(1)}%`,
    usage,
    tools: Array.from(
      tools,
      ([name, n]) => sanitizeIdentifier(name) + (n > 1 ? ` ×${n}` : ""),
    ).join(" · "),
  };
}

type Request = ReturnType<typeof describe>;

/** Use history, not the compacted projection. Only assistant entries represent responses. */
function timeline(branch: SessionEntry[]) {
  const rows: (Request | string)[] = [];
  const positions: number[] = [];
  let previous: Request | undefined;
  let count = 0;
  let start = branch.length;
  while (start > 0 && count < limit) {
    const entry = branch[--start];
    if (entry?.type === "message" && entry.message.role === "assistant") count++;
  }
  for (const entry of branch.slice(start)) {
    if (entry.type === "compaction" && previous) {
      rows.push(`Compaction · ${formatTokens(entry.tokensBefore)} before`);
    } else if (entry.type === "message" && entry.message.role === "assistant") {
      const request = describe(entry.message);
      if (previous && request.model !== previous.model) rows.push(request.model);
      previous = request;
      positions.push(rows.length);
      rows.push(request);
    }
  }
  return { rows, positions };
}

function details(request: Request) {
  const { usage } = request;
  const field = (label: string, value: string | number) => label.padEnd(14) + value;
  return [
    request.model,
    field("Thinking", request.thinking ?? unknown),
    field("Stop reason", request.stopReason),
    field("Duration", request.duration),
    field("Throughput", request.speed === unknown ? unknown : `${request.speed} tok/s`),
    field("Prompt", request.prompt),
    field("Cache read", usage.cacheRead),
    field("Cache write", usage.cacheWrite),
    field("Output", usage.output),
    ...(usage.reasoning === undefined ? [] : [field("Reasoning", usage.reasoning)]),
    ...(request.tools ? [field("Tool calls", request.tools)] : []),
  ];
}

function table(theme: Theme, width: number) {
  // Four marker cells plus fixed-width numeric columns.
  const showOut = width >= 28;
  const showTime = width >= 38;
  const showCache = width >= 56;
  const row = (r?: Request) => {
    const time = showTime ? (r?.time ?? "Time").padEnd(10) : "";
    const extra = showCache
      ? (r ? formatTokens(r.prompt) : "Prompt").padStart(9) + (r?.cache ?? "Cache").padStart(9)
      : "";
    const output = showOut ? (r ? formatTokens(r.usage.output) : "Out").padStart(8) : "";
    return (
      time +
      (r?.duration ?? "Duration").padStart(8) +
      extra +
      output +
      (r?.speed ?? "tok/s").padStart(8)
    );
  };
  return {
    heading: theme.fg("dim", `    ${row()}`),
    render(item: Request | string, selected: boolean) {
      if (typeof item === "string") return theme.fg("muted", `    ── ${item}`);
      const marker = item.failed
        ? theme.fg("error", item.stopReason === "error" ? "✗ " : "- ")
        : "  ";
      return (selected ? theme.fg("accent", "› ") : "  ") + marker + row(item);
    },
  };
}

export function inspectTrace(ctx: ExtensionContext) {
  const { rows, positions } = timeline(ctx.sessionManager.getBranch());
  return showPanel(ctx, (tui, theme, keys, close) => {
    const cancel = keys.getKeys("tui.select.cancel")[0];
    const confirm = keys.getKeys("tui.select.confirm")[0];
    let selected = positions.length - 1;
    let detail: Request | undefined;
    let page = 1;
    const scroll = panelScroll(tui, keys);
    return {
      invalidate: scroll.invalidate,
      handleInput(data) {
        if (keys.matches(data, "tui.select.cancel") || (!cancel && matchesKey(data, "escape"))) {
          if (!detail) return close();
          detail = undefined;
        } else if (detail) {
          return scroll.handleInput(data);
        } else if (keys.matches(data, "tui.select.confirm")) {
          const item = rows[positions[selected] ?? -1];
          if (!item || typeof item === "string") return;
          detail = item;
          scroll.reset();
        } else {
          const next = panelSelection(keys, data, selected, positions.length, page, "clamp");
          if (next === undefined) return;
          selected = next;
        }
        tui.requestRender();
      },
      render(width) {
        return renderPanel(theme, width, tui.terminal.rows, (w, height) => {
          const hints = [`${cancel ?? "escape"} ${detail ? "back" : "close"}`];
          if (detail) {
            const { lines, position } = scroll.render(w, height, details(detail).join("\n"));
            if (position) hints.push(position);
            return { title: `Trace · ${detail.time}`, lines, hints };
          }
          const title = "Trace";
          if (!positions.length) return { title, lines: ["No requests on this branch."], hints };
          if (confirm) hints.push(`${confirm} details`);
          const { heading, render } = table(theme, w);
          const lines = height > 1 ? [heading] : [];
          page = height - lines.length;
          const index = positions[selected] ?? 0;
          const start = Math.max(0, Math.min(index - Math.floor(page / 2), rows.length - page));
          for (const [i, item] of rows.slice(start, start + page).entries()) {
            lines.push(render(item, start + i === index));
          }
          return { title, status: `${selected + 1}/${positions.length} recent`, lines, hints };
        });
      },
    };
  });
}
