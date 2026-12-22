import {
  getCurrentSystemMessage,
  type ToolCall,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
  estimateTokens,
  type ExtensionContext,
  type SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { Container, matchesKey, ScrollView, Text } from "@earendil-works/pi-tui";
import { formatTokens } from "./footer.ts";
import { renderPanel, showPanel } from "./panel.ts";

/** Estimate retained content, not the sum of billed tokens or historical prompt patches. */
export function estimateComposition(messages: SessionProjection["messages"]) {
  const system = getCurrentSystemMessage(messages);
  const totals = {
    "Tool results": 0,
    Conversation: 0,
    "System & tools": system ? estimateTokens(system) : undefined,
    Other: 0,
  };
  let calls: ToolCall[] = [];
  const largest: { tokens: number; message: Result; calls: ToolCall[] }[] = [];
  for (const message of messages) {
    switch (message.role) {
      case "system":
        break;
      case "bashExecution":
      case "toolResult": {
        const tokens = estimateTokens(message);
        totals["Tool results"] += tokens;
        if (!tokens || (message.role === "bashExecution" && !message.output)) break;
        largest.push({ tokens, message, calls });
        // Stable sort keeps projection order for ties, including at the cutoff.
        largest.sort((a, b) => b.tokens - a.tokens);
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
  return {
    totals,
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

function resultLabel(message: Result, calls: ToolCall[]) {
  if (message.role === "bashExecution") {
    if (message.cancelled) return "shell (cancelled)";
    return message.exitCode ? "shell (error)" : "shell";
  }
  const name = /^[\w.:-]+$/u.test(message.toolName) ? message.toolName : "tool";
  return [
    name.length > 32 ? `${name.slice(0, 31)}…` : name,
    resultTarget(message, calls),
    message.isError && "(error)",
  ]
    .filter(Boolean)
    .join(" ");
}

function estimate(tokens: number | null | undefined) {
  return tokens == null ? "unknown" : `~${formatTokens(tokens)}`;
}

export async function inspectContext(ctx: ExtensionContext, autoCompact: boolean) {
  const { sessionManager } = ctx;
  const usage = ctx.getContextUsage();
  const size = usage?.contextWindow ?? ctx.model?.contextWindow;
  const remaining = usage?.tokens != null ? Math.max(0, usage.contextWindow - usage.tokens) : null;
  const percent = usage?.percent == null ? "?" : `${usage.percent.toFixed(1)}%`;
  const compactions = sessionManager
    .getBranch()
    .filter((entry) => entry.type === "compaction").length;
  const { totals, largest } = estimateComposition(sessionManager.buildSessionProjection().messages);

  await showPanel(
    ctx,
    // Freeze the snapshot data on open; theme changes restyle the frozen snapshot and resizing reflows it.
    (tui, theme, keys, close) => {
      const row = (label: string, value: string) => `${label.padEnd(16)}${value}`;
      const formatSnapshot = () => {
        const lines = [
          theme.fg(
            "accent",
            row(
              "Window",
              `${estimate(usage?.tokens)} / ${size ? formatTokens(size) : "?"} · ${percent}`,
            ),
          ),
          row("Remaining", estimate(remaining)),
          row("Compactions", String(compactions)),
          row("Auto compact", autoCompact ? "on" : "off"),
          "",
          theme.fg("accent", "Estimated composition"),
          ...Object.entries(totals).map(([label, tokens]) => row(label, estimate(tokens))),
          "",
        ];
        if (largest.length) {
          lines.push(
            theme.fg("accent", "Largest retained tool results"),
            ...largest.map(({ tokens, label }) => `  ${estimate(tokens).padEnd(8)}${label}`),
            "",
          );
        }
        lines.push(theme.fg("muted", "Local estimates, not window totals or billed tokens."));
        return lines.join("\n");
      };
      const text = new Text(formatSnapshot(), 0, 0);
      const container = new Container();
      container.addChild(text);
      const view = new ScrollView(container, { scrollbar: "hidden" });
      const cancel = keys.getKeys("tui.select.cancel")[0];
      return {
        invalidate() {
          text.setText(formatSnapshot());
          view.invalidate();
        },
        handleInput(data) {
          if (keys.matches(data, "tui.select.cancel") || (!cancel && matchesKey(data, "escape")))
            close();
          else if (keys.matches(data, "tui.select.up")) view.scrollBy(-1);
          else if (keys.matches(data, "tui.select.down")) view.scrollBy(1);
          else if (keys.matches(data, "tui.select.pageUp")) view.scrollBy(-view.viewportHeight);
          else if (keys.matches(data, "tui.select.pageDown")) view.scrollBy(view.viewportHeight);
          else if (matchesKey(data, "home")) view.scrollToStart();
          else if (matchesKey(data, "end")) view.scrollToEnd();
        },
        render(width) {
          return renderPanel(theme, width, tui.terminal.rows, (inner, height) => {
            const body = view.render(inner);
            view.updateLayout(body.length, height, () => tui.requestRender());
            const end = Math.min(body.length, view.scrollTop + height);
            const hints = [`${cancel ?? "escape"} close`];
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
