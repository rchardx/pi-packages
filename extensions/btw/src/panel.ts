import {
  type ExtensionCommandContext,
  getMarkdownTheme,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Input,
  type KeybindingsManager,
  Markdown,
  matchesKey,
  Spacer,
  Text,
} from "@earendil-works/pi-tui";
import { formatDuration, singleLine } from "../../../shared/agents/text.ts";
import { sanitizeToolText } from "../../../shared/ui/inline.ts";
import {
  panelItem,
  panelList,
  panelScroll,
  renderPanel,
  showPanel,
} from "../../../shared/ui/panel.ts";
import { type BtwStore, type BtwTopic, type BtwTurn, latestTurn } from "./store.ts";
import type { BtwRunner } from "./turn.ts";

const SELECT_ACTIONS = [
  "tui.select.cancel",
  "tui.select.up",
  "tui.select.down",
  "tui.select.confirm",
  "tui.select.pageUp",
  "tui.select.pageDown",
] as const;

function isClaimedBySelect(keys: KeybindingsManager, data: string): boolean {
  return SELECT_ACTIONS.some((action) => keys.matches(data, action));
}

function statusLabel(turn: BtwTurn): string {
  if (turn.status === "running") {
    if (turn.phase === "reading") return "Reading…";
    if (turn.phase === "responding") return "Responding…";
    return "Thinking…";
  }
  if (turn.status !== "complete") return turn.status;
  return formatDuration(Math.max(0, (turn.finishedAt ?? Date.now()) - turn.startedAt));
}

function topicPreview(topic: BtwTopic): string {
  const turn = latestTurn(topic);
  const answer = turn.answer.trim();
  if (answer) return singleLine(answer, 120);
  if (turn.status === "running") return statusLabel(turn);
  if (turn.status === "error") return singleLine(turn.error ?? "Request failed.", 120);
  if (turn.status === "cancelled") return "(Cancelled)";
  if (turn.status === "truncated") return "(Truncated)";
  return "";
}

function topicMetadata(topic: BtwTopic): string {
  const turn = latestTurn(topic);
  const status = statusLabel(turn);
  return topic.turns.length > 1 ? `${topic.turns.length} turns · ${status}` : status;
}

interface TurnRenderCache {
  key: string;
  items: Component[];
}

export async function inspectBtw(
  ctx: ExtensionCommandContext,
  store: BtwStore,
  runner: BtwRunner,
  initialQuestion?: string,
): Promise<void> {
  await showPanel(ctx, (tui, theme, keys, close) => {
    const cancel = keys.getKeys("tui.select.cancel")[0];
    const confirm = keys.getKeys("tui.select.confirm")[0];
    const up = keys.getKeys("tui.select.up")[0];
    const down = keys.getKeys("tui.select.down")[0];
    const arrows = [up, down].filter(Boolean).join("/");
    const picker = panelList(keys, 2, "wrap");
    const scroll = panelScroll(tui, keys, "end");

    const fromList = initialQuestion === undefined;
    let detail = !fromList;
    let selected = initialQuestion ? runner(ctx, initialQuestion) : store.topics[0];
    let composing = false;
    let panelFocused = false;
    let turnCache: TurnRenderCache[] = [];
    const spacerCache: Spacer[] = [];

    const input = new Input({
      prompt: "› ",
      placeholder: "Ask a follow-up…",
      placeholderStyle: (text) => theme.fg("dim", text),
    });

    function syncInputFocus() {
      input.focused = panelFocused && composing;
    }

    input.onEscape = () => {
      composing = false;
      syncInputFocus();
      tui.requestRender();
    };

    input.onSubmit = (raw) => {
      const next = raw.trim();
      composing = false;
      syncInputFocus();
      if (!next || !selected) {
        tui.requestRender();
        return;
      }
      if (!ctx.model) {
        ctx.ui.notify("Select a model before running /btw.", "error");
        tui.requestRender();
        return;
      }
      runner(ctx, next, selected);
      scroll.scrollToEnd();
      tui.requestRender();
    };

    const unwatch = store.watch((event) => {
      if (event === "reset") {
        close();
        return;
      }
      tui.requestRender();
    });

    function clearCache() {
      turnCache = [];
    }

    function detailComponents(topic: BtwTopic, currentTheme: Theme): readonly Component[] {
      const result: Component[] = [];
      for (const [index, turn] of topic.turns.entries()) {
        if (index > 0) {
          let spacer = spacerCache[index - 1];
          if (!spacer) {
            spacer = new Spacer(1);
            spacerCache[index - 1] = spacer;
          }
          result.push(spacer);
        }
        const answer = turn.answer.trim();
        const key = `${turn.question}\0${answer}\0${turn.status}\0${turn.error ?? ""}`;
        let cached = turnCache[index];
        if (cached?.key !== key) {
          const items: Component[] = [
            new Text(
              currentTheme.fg("accent", `› ${sanitizeToolText(turn.question).trim()}`),
              0,
              0,
            ),
          ];
          if (answer) {
            items.push(new Markdown(sanitizeToolText(answer), 0, 0, getMarkdownTheme()));
          }
          if (turn.status === "error") {
            items.push(
              new Text(
                currentTheme.fg("error", sanitizeToolText(turn.error ?? "Request failed.")),
                0,
                0,
              ),
            );
          } else if (!answer && turn.status === "cancelled") {
            items.push(new Text(currentTheme.fg("muted", "(Cancelled)"), 0, 0));
          } else if (!answer && turn.status === "truncated") {
            items.push(new Text(currentTheme.fg("muted", "(Truncated)"), 0, 0));
          }
          cached = { key, items };
          turnCache[index] = cached;
        }
        result.push(...cached.items);
      }
      turnCache.length = topic.turns.length;
      return result;
    }

    function renderDetail(topic: BtwTopic, width: number, height: number) {
      const latest = latestTurn(topic);
      const running = latest.status === "running";
      const scrollHeight = composing && height > 1 ? height - 1 : height;
      const { lines: bodyLines, position } = scroll.render(
        width,
        scrollHeight,
        detailComponents(topic, theme),
      );
      const lines =
        composing && height === 1
          ? input.render(width)
          : composing
            ? [...bodyLines, ...input.render(width)]
            : bodyLines;

      let hints: string[];
      if (composing) {
        hints = [
          `${keys.getKeys("tui.input.submit")[0] ?? "enter"} ask`,
          `${cancel ?? "escape"} cancel`,
        ];
      } else if (running) {
        hints = [`${cancel ?? "escape"} cancel`];
        if (position && arrows) hints.push(`${arrows} scroll`);
        if (position) hints.push(position);
      } else {
        const followKey = confirm && confirm !== "f" ? `f/${confirm}` : "f";
        hints = [`${cancel ?? "escape"} ${fromList ? "back" : "close"}`, `${followKey} follow up`];
        if (position && arrows) hints.push(`${arrows} scroll`);
        if (position) hints.push(position);
      }
      return {
        title: "BTW",
        status: statusLabel(latest),
        lines,
        hints,
      };
    }

    function listSelection() {
      const rows = store.topics;
      if (!rows.length) return { rows, index: 0 };
      const index = selected ? rows.indexOf(selected) : 0;
      const safeIndex = Math.max(index, 0);
      selected = rows[safeIndex];
      return { rows, index: safeIndex };
    }

    function renderList(width: number, height: number) {
      const { rows, index } = listSelection();
      const { lines, position } = picker.render(rows, index, height, (topic, current) => {
        const question = singleLine(topic.turns[0]?.question ?? "", 100);
        const metadata = topicMetadata(topic);
        const compact = width < metadata.length + 20;
        return [
          panelItem(theme, width, current, question, compact ? "" : metadata),
          theme.fg("muted", topicPreview(topic)),
        ];
      });
      const hints = [`${cancel ?? "escape"} close`];
      if (confirm && rows.length) hints.push(`${confirm} view`);
      if (arrows && rows.length > 1) hints.push(`${arrows} select`);
      if (position) hints.push(position);
      return {
        title: "BTW",
        status: `${rows.length} topic${rows.length === 1 ? "" : "s"}`,
        lines,
        hints,
      };
    }

    return {
      get focused() {
        return panelFocused;
      },
      set focused(value: boolean) {
        panelFocused = value;
        syncInputFocus();
      },
      dispose() {
        // Closing the inspector stops any in-flight ephemeral side request cleanly.
        store.cancelActive();
        clearCache();
        unwatch();
      },
      invalidate() {
        clearCache();
        input.invalidate();
        scroll.invalidate();
      },
      handleInput(data) {
        if (composing) {
          input.handleInput(data);
          tui.requestRender();
          return;
        }
        const isCancel =
          keys.matches(data, "tui.select.cancel") || (!cancel && matchesKey(data, "escape"));
        if (detail && selected) {
          const latest = latestTurn(selected);
          if (isCancel) {
            if (latest.status === "running") {
              store.cancelActive();
              return;
            }
            if (!fromList) {
              close();
              return;
            }
            detail = false;
            clearCache();
            tui.requestRender();
            return;
          }
          if (
            latest.status !== "running" &&
            (keys.matches(data, "tui.select.confirm") ||
              (!isClaimedBySelect(keys, data) && matchesKey(data, "f")))
          ) {
            composing = true;
            input.setValue("");
            syncInputFocus();
            tui.requestRender();
            return;
          }
          scroll.handleInput(data);
          tui.requestRender();
          return;
        }

        if (isCancel) {
          close();
          return;
        }
        const { rows, index } = listSelection();
        if (!rows.length) return;
        if (keys.matches(data, "tui.select.confirm")) {
          selected = rows[index];
          detail = true;
          clearCache();
          scroll.reset();
          tui.requestRender();
          return;
        }
        const next = picker.select(data, index, rows.length);
        if (next === undefined) return;
        selected = rows[next];
        tui.requestRender();
      },
      render(width) {
        return renderPanel(theme, width, tui.terminal.rows, (w, h) =>
          detail && selected ? renderDetail(selected, w, h) : renderList(w, h),
        );
      },
    };
  });
}
