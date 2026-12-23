import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { renderPanel, showPanel } from "../../../shared/ui/panel.ts";
import { formatTokens, promptStats, sanitizeIdentifier } from "./footer.ts";

const limit = 12;
const unknown = "—";

export interface StreamTiming {
  firstMs: number;
  streamed: boolean;
}

/** A logical assistant response can span transport retries. Neither headers nor start carry tokens. */
export function trackTimings(pi: ExtensionAPI, recent: Map<string, StreamTiming>) {
  let first: number | undefined;
  let streamed = false;
  const reset = () => {
    first = undefined;
    streamed = false;
  };
  const subscriptions = [
    pi.on("turn_start", reset),
    pi.on("message_update", ({ assistantMessageEvent: event }) => {
      if (streamed || !("delta" in event) || !event.delta.trim()) return;
      const now = Date.now();
      if (first === undefined) first = now;
      else if (now > first) streamed = true;
    }),
    pi.on("turn_end", ({ messageEntryId, message }) => {
      if (first === undefined || message.role !== "assistant") return;
      const firstMs = first - message.timestamp;
      if (firstMs >= 0 && message.durationMs !== undefined && firstMs <= message.durationMs) {
        recent.set(messageEntryId, { firstMs, streamed });
        if (recent.size > limit) {
          const oldest = recent.keys().next().value;
          if (oldest !== undefined) recent.delete(oldest);
        }
      }
      reset();
    }),
  ];
  return () => {
    for (const unsubscribe of subscriptions) unsubscribe();
    recent.clear();
  };
}

function elapsed(ms: number) {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function describe(message: AssistantMessage, timing?: StreamTiming) {
  const { usage, durationMs, stopReason } = message;
  const { tokens, hitRate } = promptStats(usage);
  const failed = stopReason === "error" || stopReason === "aborted";
  const complete = ["stop", "length", "toolUse"].includes(stopReason);
  const speed =
    complete && durationMs && usage.output
      ? ((usage.output * 1000) / durationMs).toFixed(1)
      : unknown;
  const firstMs = complete ? timing?.firstMs : undefined;
  // Reported output includes reasoning and image tokens that may never appear in the stream.
  const streamingMs =
    durationMs !== undefined && firstMs !== undefined ? durationMs - firstMs : undefined;
  const tpot =
    timing?.streamed &&
    streamingMs &&
    usage.output > 1 &&
    !usage.reasoning &&
    !usage.imageOutput &&
    !message.content.some((block) => block.type === "thinking") &&
    (usage.reasoning === 0 || message.thinkingLevel === "off")
      ? streamingMs / (usage.output - 1)
      : undefined;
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
    durationMs,
    duration: durationMs === undefined ? unknown : elapsed(durationMs),
    firstMs,
    ttft: firstMs === undefined ? unknown : `~${elapsed(firstMs)}`,
    tpot,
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
function timeline(branch: SessionEntry[], timings: ReadonlyMap<string, StreamTiming>) {
  const rows: (Request | string)[] = [];
  const positions: number[] = [];
  let previous: Request | undefined;
  let longest = 0;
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
      const request = describe(entry.message, timings.get(entry.id));
      if (previous && request.model !== previous.model) rows.push(request.model);
      previous = request;
      longest = Math.max(longest, request.durationMs ?? 0);
      positions.push(rows.length);
      rows.push(request);
    }
  }
  return { rows, positions, longest };
}

function details(request: Request, theme: Theme, width: number) {
  const { usage } = request;
  const field = (label: string, value: string | number) => label.padEnd(14) + value;
  return [
    request.model,
    ...(request.firstMs !== undefined && request.durationMs
      ? [
          latencyBar(theme, request, width),
          `${request.ttft} first output · ~${elapsed(request.durationMs - request.firstMs)} remainder`,
        ]
      : []),
    field("Thinking", request.thinking ?? unknown),
    field("Stop reason", request.stopReason),
    field("Duration", request.duration),
    field("TTFT", request.ttft),
    field("TPOT", request.tpot ? `~${request.tpot.toPrecision(3)} ms/token` : unknown),
    field("Generation", request.tpot ? `~${(1000 / request.tpot).toFixed(1)} tok/s` : unknown),
    field("End-to-end", request.speed === unknown ? unknown : `${request.speed} tok/s`),
    field("Prompt", request.prompt),
    field("Cache read", usage.cacheRead),
    field("Cache write", usage.cacheWrite),
    field("Output", usage.output),
    ...(usage.reasoning === undefined ? [] : [field("Reasoning", usage.reasoning)]),
    ...(request.tools ? [field("Tool calls", request.tools)] : []),
  ];
}

function latencyBar(theme: Theme, request: Request, size: number) {
  if (!request.durationMs || request.firstMs === undefined)
    return theme.fg("muted", "─".repeat(size));
  const wait = Math.round((size * request.firstMs) / request.durationMs);
  return theme.fg("muted", "▒".repeat(wait)) + theme.fg("accent", "█".repeat(size - wait));
}

function table(theme: Theme, width: number, longest: number) {
  // Four marker cells plus fixed-width numeric columns; only the latency bar stretches.
  const showTiming = width >= 38;
  const showTime = width >= 48;
  const showCache = width >= 80;
  const remaining = width - 48 - (showCache ? 18 : 0);
  const barWidth = remaining >= 12 ? Math.min(24, remaining - 2) : 0;
  const row = (r?: Request) => {
    const size =
      r?.durationMs && longest ? Math.max(1, Math.round((r.durationMs / longest) * barWidth)) : 0;
    const bar = !barWidth
      ? ""
      : r
        ? latencyBar(theme, r, size) + " ".repeat(barWidth - size + 2)
        : "Duration".padEnd(barWidth + 2);
    const time = showTime ? (r?.time ?? "Time").padEnd(10) : "";
    const extra = showCache
      ? (r ? formatTokens(r.prompt) : "Prompt").padStart(9) + (r?.cache ?? "Cache").padStart(9)
      : "";
    const output = width >= 28 ? (r ? formatTokens(r.usage.output) : "Out").padStart(8) : "";
    return (
      time +
      bar +
      (r?.duration ?? "Total").padStart(8) +
      (showTiming ? (r?.ttft ?? "TTFT").padStart(10) : "") +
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

export function inspectTrace(ctx: ExtensionContext, timings: ReadonlyMap<string, StreamTiming>) {
  const { rows, positions, longest } = timeline(ctx.sessionManager.getBranch(), timings);
  return showPanel(ctx, (tui, theme, keys, close) => {
    const cancel = keys.getKeys("tui.select.cancel")[0];
    const confirm = keys.getKeys("tui.select.confirm")[0];
    let selected = positions.length - 1;
    let detail: Request | undefined;
    let top = 0;
    let page = 1;
    let last = 0;
    return {
      invalidate() {},
      handleInput(data) {
        if (keys.matches(data, "tui.select.cancel") || (!cancel && matchesKey(data, "escape"))) {
          if (!detail) return close();
          detail = undefined;
        } else if (!detail && keys.matches(data, "tui.select.confirm")) {
          const item = rows[positions[selected] ?? -1];
          if (!item || typeof item === "string") return;
          detail = item;
          top = 0;
        } else {
          let next = detail ? top : selected;
          const end = detail ? last : positions.length - 1;
          if (keys.matches(data, "tui.select.up")) next--;
          else if (keys.matches(data, "tui.select.down")) next++;
          else if (keys.matches(data, "tui.select.pageUp")) next -= page;
          else if (keys.matches(data, "tui.select.pageDown")) next += page;
          else if (matchesKey(data, "home")) next = 0;
          else if (matchesKey(data, "end")) next = end;
          else return;
          next = Math.max(0, Math.min(next, end));
          if (detail) top = next;
          else selected = next;
        }
        tui.requestRender();
      },
      render(width) {
        return renderPanel(theme, width, tui.terminal.rows, (w, height) => {
          const hints = [`${cancel ?? "escape"} ${detail ? "back" : "close"}`];
          if (detail) {
            page = height;
            const lines = details(detail, theme, w).flatMap((line) => wrapTextWithAnsi(line, w));
            last = Math.max(0, lines.length - height);
            top = Math.min(top, last);
            if (last) hints.push(`${top + 1}–${top + height}/${lines.length}`);
            return { title: `Trace · ${detail.time}`, lines: lines.slice(top), hints };
          }
          const title = "Trace";
          if (!positions.length) return { title, lines: ["No requests on this branch."], hints };
          if (confirm) hints.push(`${confirm} details`);
          if (w >= 60 && rows.some((r) => typeof r !== "string" && r.firstMs !== undefined))
            hints.push("▒ first output", "█ remainder");
          const { heading, render } = table(theme, w, longest);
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
