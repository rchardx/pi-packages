import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import {
  estimateTokens,
  type ExtensionContext,
  type SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { matchesKey, ScrollView, Text } from "@earendil-works/pi-tui";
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
  for (const message of messages) {
    switch (message.role) {
      case "system":
        break;
      case "bashExecution":
      case "toolResult":
        totals["Tool results"] += estimateTokens(message);
        break;
      case "user":
      case "assistant":
        totals.Conversation += estimateTokens(message);
        break;
      default:
        totals.Other += estimateTokens(message);
    }
  }
  return totals;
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
  const totals = estimateComposition(sessionManager.buildSessionProjection().messages);

  await showPanel(
    ctx,
    // Freeze the snapshot on open; resizing only reflows the existing text.
    (tui, theme, keys, close) => {
      const row = (label: string, value: string) => `${label.padEnd(16)}${value}`;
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
        theme.fg("muted", "Local estimates may differ from the window total."),
      ];
      const view = new ScrollView(new Text(lines.join("\n"), 0, 0), { scrollbar: "hidden" });
      const cancel = keys.getKeys("tui.select.cancel")[0];
      return {
        invalidate: () => view.invalidate(),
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
