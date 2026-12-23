import {
  getCurrentSystemMessage,
  type ToolCall,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
  type ContextUsage,
  estimateTokens,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionProjection,
  SettingsManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { Container, matchesKey, ScrollView, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { renderPanel, showPanel } from "../../../shared/ui/panel.ts";
import { formatTokens } from "./footer.ts";

interface TokenRow {
  label: string;
  tokens: number;
  count?: number;
}

function bySize(a: { tokens: number }, b: { tokens: number }) {
  return b.tokens - a.tokens;
}

function tokenTotal(rows: TokenRow[]) {
  return rows.reduce((sum, row) => sum + row.tokens, 0);
}

/** Estimate retained content, not the sum of billed tokens or historical prompt patches. */
export function estimateComposition(messages: SessionProjection["messages"]) {
  const system = getCurrentSystemMessage(messages);
  const totals = {
    Conversation: 0,
    "System & tools": system ? estimateTokens(system) : 0,
    Other: 0,
  };
  // Keep model-visible ! commands separate even from a tool named "shell".
  const groups = new Map<string | null, { count: number; tokens: number }>();
  let calls: ToolCall[] = [];
  const largest: { tokens: number; message: Result; calls: ToolCall[] }[] = [];
  for (const message of messages) {
    switch (message.role) {
      case "system":
        break;
      case "bashExecution":
      case "toolResult": {
        const tokens = estimateTokens(message);
        if (!tokens) break;
        const name = message.role === "bashExecution" ? null : message.toolName;
        const group = groups.get(name) ?? { count: 0, tokens: 0 };
        group.tokens += tokens;
        group.count++;
        groups.set(name, group);
        if (message.role === "bashExecution" && !message.output) break;
        largest.push({ tokens, message, calls });
        // Stable sort keeps projection order for ties, including at the cutoff.
        largest.sort(bySize);
        if (largest.length > 5) largest.pop();
        break;
      }
      case "user":
      case "assistant":
        totals.Conversation += estimateTokens(message);
        calls =
          message.role === "assistant"
            ? message.content.filter((block) => block.type === "toolCall")
            : [];
        break;
      default:
        totals.Other += estimateTokens(message);
    }
  }
  const tools = Array.from(groups, ([name, group]) => ({
    label: name === null ? "! shell" : toolLabel(name),
    ...group,
  })).sort(bySize);
  if (tools.length > 4) {
    const other = { label: "Other tools", count: 0, tokens: 0 };
    for (const group of tools.splice(4)) {
      other.count += group.count;
      other.tokens += group.tokens;
    }
    tools.push(other);
  }
  const categories = Object.entries({ "Tool results": tokenTotal(tools), ...totals })
    .filter(([, tokens]) => tokens > 0)
    .map(([label, tokens]) => ({ label, tokens }))
    .sort(bySize);
  return {
    categories,
    tools,
    largest: largest.map(({ tokens, message, calls }) => ({
      tokens,
      label: resultLabel(message, calls),
    })),
  };
}

type Result = Extract<
  SessionProjection["messages"][number],
  { role: "toolResult" | "bashExecution" }
>;

// Only display fixed, recognizable targets. Never preview arbitrary arguments,
// infer a target from the result body, or show parent directories.
const projectFiles = new Set([
  "AGENTS.md",
  "README.md",
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "Cargo.toml",
  "go.mod",
  "pyproject.toml",
]);

function resultTarget(message: ToolResultMessage, calls: ToolCall[]) {
  const [call, duplicate] = calls.filter(({ id }) => id && id === message.toolCallId);
  if (!call || duplicate || call.name !== message.toolName) return;
  switch (call.name) {
    case "read":
    case "edit":
    case "write": {
      const { path } = call.arguments;
      if (typeof path !== "string" || /[\p{C}\p{Zl}\p{Zp}?#@=&%]|:\/\//u.test(path)) return;
      const file = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
      if (projectFiles.has(file)) return file === path ? file : `…/${file}`;
      break;
    }
    case "bash":
    case "powershell": {
      const { command } = call.arguments;
      if (command === "npm test" || command === "npm run check" || command === "git status")
        return command;
      break;
    }
    case "codemode": {
      const count = message.nestedCalls?.complete && message.nestedCalls.calls.length;
      if (count) return `${count} nested call${count === 1 ? "" : "s"}`;
      break;
    }
  }
}

function toolLabel(name: string) {
  if (!/^[\w.:-]+$/u.test(name)) return "tool";
  return name.length > 32 ? `${name.slice(0, 31)}…` : name;
}

function resultLabel(message: Result, calls: ToolCall[]) {
  if (message.role === "bashExecution") {
    if (message.cancelled) return "shell (cancelled)";
    return message.exitCode ? "shell (error)" : "shell";
  }
  return [toolLabel(message.toolName), resultTarget(message, calls), message.isError && "(error)"]
    .filter(Boolean)
    .join(" ");
}

function estimate(tokens: number | null | undefined) {
  return tokens == null ? "unknown" : `~${formatTokens(tokens)}`;
}

// Only bar lengths and styling depend on the current terminal.
function chart(title: string, rows: TokenRow[]) {
  const total = tokenTotal(rows);
  const heading = `${title} · ${estimate(total)}`;
  const data = rows.map(({ label, tokens, count }) => {
    const share = tokens / total;
    return {
      label,
      count: count ? ` ×${count}` : "",
      size: estimate(tokens),
      share,
      percent: share < 0.01 ? "<1%" : `${Math.round(share * 100)}%`,
    };
  });
  const labels = Math.max(0, ...data.map((row) => row.label.length));
  const counts = Math.max(0, ...data.map((row) => row.count.length));
  const sizes = Math.max(0, ...data.map((row) => row.size.length));

  return (theme: Theme, width: number) => {
    const room = width - counts - sizes - 6; // Two gaps and a four-column percentage.
    // Reserve bar space after a full category name. On smaller screens keep
    // estimates, counts and percentages together before spending space on bars.
    const labelWidth = Math.min(labels, room >= 20 ? room - 6 : Math.max(8, room));
    const barWidth = Math.min(32, room - labelWidth - 1);
    return [
      theme.fg("accent", heading),
      ...data.map(({ label, count, size, share, percent }) => {
        const name = truncateToWidth(label, labelWidth, "…", true);
        const values = `${size.padStart(sizes)} ${percent.padStart(4)}`;
        let bar = "";
        if (barWidth >= 4) {
          const filled = Math.round(share * barWidth);
          bar =
            theme.fg("accent", "█".repeat(filled)) +
            theme.fg("dim", "░".repeat(barWidth - filled)) +
            " ";
        }
        return `${name}${count.padStart(counts)} ${bar}${values}`;
      }),
    ];
  };
}

export function renderCapacity(
  theme: Pick<Theme, "fg">,
  width: number,
  usage: ContextUsage | undefined,
  reserveTokens: number | undefined,
) {
  if (usage?.tokens == null) return [];
  const { tokens, contextWindow } = usage;
  const free = Math.max(0, contextWindow - tokens);
  const reserved = Math.min(free, reserveTokens ?? 0);
  const available = free - reserved;

  // Round boundaries, not segments, so the bar fills exactly one row.
  const usedEnd = Math.round((width * (contextWindow - free)) / contextWindow);
  const availableEnd = Math.round((width * (contextWindow - reserved)) / contextWindow);
  return [
    theme.fg("accent", "█".repeat(usedEnd)) +
      theme.fg("success", "░".repeat(availableEnd - usedEnd)) +
      theme.fg("muted", "▒".repeat(width - availableEnd)),
    reserveTokens === undefined
      ? theme.fg("success", `${estimate(available)} free`)
      : theme.fg("success", `${estimate(available)} available before auto-compaction`) +
        theme.fg("muted", ` · ${formatTokens(reserveTokens)} reserved`),
  ];
}

export async function inspectContext(pi: ExtensionAPI, ctx: ExtensionContext) {
  const { sessionManager } = ctx;
  const usage = ctx.getContextUsage();
  const size = usage?.contextWindow ?? ctx.model?.contextWindow;
  const { enabled, reserveTokens } = SettingsManager.inMemory(
    pi.getSettings(),
  ).getCompactionSettings(ctx.model);
  const percent = usage?.percent == null ? "?" : `${usage.percent.toFixed(1)}%`;
  const compactions = sessionManager
    .getBranch()
    .filter((entry) => entry.type === "compaction").length;
  const { categories, tools, largest } = estimateComposition(
    sessionManager.buildSessionProjection().messages,
  );
  const overview = chart("Estimated composition", categories);
  const breakdown = chart("Tool results by type", tools);
  const results = largest.map(({ tokens, label }) => `  ${estimate(tokens).padEnd(8)}${label}`);
  const used = `Used ${estimate(usage?.tokens)} / ${size ? formatTokens(size) : "?"} · ${percent} · ${compactions} compaction${compactions === 1 ? "" : "s"}`;

  await showPanel(
    ctx,
    // Freeze the snapshot data on open; theme changes restyle the frozen snapshot and resizing reflows it.
    (tui, theme, keys, close) => {
      let showTools = false;
      const formatSnapshot = (width: number) => {
        const lines = showTools
          ? breakdown(theme, width)
          : [
              theme.fg("accent", used),
              ...renderCapacity(theme, width, usage, enabled ? reserveTokens : undefined),
              ...overview(theme, width),
            ];
        if (results.length) {
          lines.push(
            theme.fg("accent", "Largest retained tool results"),
            ...(showTools ? results : results.slice(0, 3)),
          );
        } else if (showTools && !tools.length) {
          lines.push(theme.fg("muted", "No retained tool results."));
        }
        return lines.join("\n");
      };
      const text = new Text("", 0, 0);
      const container = new Container();
      container.addChild(text);
      const view = new ScrollView(container, { scrollbar: "hidden" });
      const cancel = keys.getKeys("tui.select.cancel")[0];
      const tab = keys.getKeys("tui.input.tab")[0];
      return {
        invalidate() {
          view.invalidate();
        },
        handleInput(data) {
          if (keys.matches(data, "tui.select.cancel") || (!cancel && matchesKey(data, "escape")))
            close();
          else if (keys.matches(data, "tui.input.tab")) {
            showTools = !showTools;
            view.scrollToStart();
          } else if (keys.matches(data, "tui.select.up")) view.scrollBy(-1);
          else if (keys.matches(data, "tui.select.down")) view.scrollBy(1);
          else if (keys.matches(data, "tui.select.pageUp")) view.scrollBy(-view.viewportHeight);
          else if (keys.matches(data, "tui.select.pageDown")) view.scrollBy(view.viewportHeight);
          else if (matchesKey(data, "home")) view.scrollToStart();
          else if (matchesKey(data, "end")) view.scrollToEnd();
        },
        render(width) {
          return renderPanel(theme, width, tui.terminal.rows, (inner, height) => {
            text.setText(formatSnapshot(inner));
            const body = view.render(inner);
            view.updateLayout(body.length, height, () => tui.requestRender());
            const end = Math.min(body.length, view.scrollTop + height);
            const hints = [];
            if (tab) hints.push(`${tab} ${showTools ? "back" : "tools"}`);
            hints.push(`${cancel ?? "escape"} close`);
            if (body.length > height) hints.push(`${view.scrollTop + 1}–${end}/${body.length}`);
            return {
              title: "Context",
              lines: body.slice(view.scrollTop, end),
              hints,
            };
          });
        },
      };
    },
  );
}
