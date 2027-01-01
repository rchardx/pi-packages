import { type ExtensionContext, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { type Component, Markdown, matchesKey, Text } from "@earendil-works/pi-tui";
import { formatDuration, singleLine } from "../../../shared/agents/text.ts";
import { sanitizeToolText } from "../../../shared/ui/inline.ts";
import {
  panelItem,
  panelList,
  panelScroll,
  renderPanel,
  showPanel,
} from "../../../shared/ui/panel.ts";
import { formatActivity, formatActivityLines } from "../../subagents/src/bridge.ts";
import type { SwarmBoard } from "./board.ts";
import type { BoardPost } from "./protocol.ts";
import { postHeading, postMarkdown } from "./render.ts";

const PAUSED = "Peer wakeups paused · coordinator post/add to resume";
type Worker = ReturnType<SwarmBoard["inspectorWorkers"]>[number];
type Row = Worker | BoardPost | number; // Only the ID survives a post leaving the recent window.
export type SwarmViewer = (event: "update" | "close") => void;

export function inspectSwarm(
  ctx: ExtensionContext,
  getBoard: () => SwarmBoard | undefined,
  isActive: () => boolean,
  setViewer: (viewer: SwarmViewer | undefined) => void,
) {
  return showPanel(ctx, (tui, theme, keys, close) => {
    const cancel = keys.getKeys("tui.select.cancel")[0];
    const confirm = keys.getKeys("tui.select.confirm")[0];
    const tab = keys.getKeys("tui.input.tab")[0];
    const arrows = [keys.getKeys("tui.select.up")[0], keys.getKeys("tui.select.down")[0]]
      .filter(Boolean)
      .join("/");
    const workerList = panelList(keys, 3, "clamp");
    const postList = panelList(keys, 2, "clamp");
    let boardTab = false;
    const picker = () => (boardTab ? postList : workerList);
    let worker: Worker | undefined;
    let postId: number | undefined;
    let detail = false;
    const scroll = panelScroll(tui, keys);
    let postView: { post: BoardPost; heading: Text; body: Markdown } | undefined;
    const workerHeadView = new Text("", 0, 0);
    let workerHeadValue = "";
    let workerOutputView: { text: string; heading: Text; body: Markdown } | undefined;
    const workerMessagesView = new Text("", 0, 0);
    let workerMessagesValue = "";
    let clock: ReturnType<typeof setInterval> | undefined;
    setViewer((event) => (event === "close" ? close() : tui.requestRender()));

    function clearDetailViews() {
      postView = undefined;
      workerHeadValue = "";
      workerOutputView = undefined;
      workerMessagesValue = "";
    }

    function list() {
      const board = getBoard();
      if (boardTab) {
        const posts = board?.recentPosts() ?? [];
        postId ??= posts.at(-1)?.id;
        const index = posts.findIndex((post) => post.id === postId);
        const rows: Row[] = [...posts];
        if (index < 0 && postId !== undefined) rows.unshift(postId);
        return { rows, count: posts.length, index: Math.max(0, index) };
      }
      // A name can be reused between frames. Keep just the departed selection until navigation.
      const workers = board?.inspectorWorkers() ?? [];
      const current = workers.find((w) => w.brief === worker?.brief);
      const departed = current ? undefined : worker;
      const count = workers.length;
      if (departed) workers.unshift(departed);
      worker = current ?? workers[0];
      return { rows: workers, count, departed, index: worker ? workers.indexOf(worker) : 0 };
    }

    function layout(width: number, height: number) {
      const { rows, departed, count, index } = list();
      const selected = rows[index];
      const paused = getBoard()?.isPeerWakePaused;
      const hints = [`${cancel ?? "escape"} ${detail ? "back" : "close"}`];
      // Board changes request a render directly; tick only for visible cycle times.
      if (!boardTab && count && (!detail || (!paused && selected !== departed))) {
        clock ??= setInterval(() => tui.requestRender(), 1000).unref();
      } else {
        clearInterval(clock);
        clock = undefined;
      }
      function heading(worker: Worker) {
        const state = worker === departed ? "left" : worker.state;
        const role = worker.role ? ` · ${singleLine(worker.role)}` : "";
        return `@${worker.name} · ${state}${role}`;
      }
      function elapsed(worker: Worker) {
        return worker === departed ? "" : `cycle ${formatDuration(worker.elapsedMs)}`;
      }
      function expired(id: number) {
        return `#${id} no longer in recent posts`;
      }

      if (detail && selected !== undefined) {
        let title: string;
        let status: string;
        let content: string | readonly Component[];
        if (typeof selected === "number") {
          title = "Swarm · Board";
          status = `${count} recent`;
          clearDetailViews();
          content = expired(selected);
        } else if ("brief" in selected) {
          title = `Swarm · @${selected.name}`;
          status = selected === departed ? "left" : `${selected.state} · ${elapsed(selected)}`;
          postView = undefined;
          const liveWorking = selected !== departed && selected.state === "working";
          const progress = liveWorking ? selected.progress : undefined;
          const sections = [heading(selected)];
          if (progress) {
            sections.push(
              `Turns  ${progress.requests} · ${theme.fg("muted", `${progress.tokens} tokens`)}`,
            );
          }
          sections.push(theme.fg("accent", "Brief"), sanitizeToolText(selected.brief.message));
          if (liveWorking) {
            sections.push(theme.fg("accent", "Recent activity"), ...formatActivityLines(progress));
          }
          const headText = sections.join("\n");
          if (headText !== workerHeadValue) {
            workerHeadValue = headText;
            workerHeadView.setText(headText);
          }
          const components: Component[] = [workerHeadView];
          const latest = progress?.partial?.trim();
          if (latest) {
            if (workerOutputView?.text !== latest) {
              workerOutputView = {
                text: latest,
                heading: new Text(theme.fg("accent", "Latest output"), 0, 0),
                body: new Markdown(sanitizeToolText(latest), 0, 0, getMarkdownTheme()),
              };
            }
            components.push(workerOutputView.heading, workerOutputView.body);
          } else {
            workerOutputView = undefined;
          }
          // A departed name may already belong to a different assignment.
          const posts = selected === departed ? [] : (getBoard()?.recentPosts() ?? []);
          const related = posts.filter(
            (post) =>
              post.id > selected.brief.id &&
              (post.from === selected.name || post.to.includes(selected.name)),
          );
          if (related.length) {
            const msgLines = [
              theme.fg("accent", "Recent messages"),
              ...related.map((post) => `${postHeading(post)} ${singleLine(post.message, 120)}`),
            ].join("\n");
            if (msgLines !== workerMessagesValue) {
              workerMessagesValue = msgLines;
              workerMessagesView.setText(msgLines);
            }
            components.push(workerMessagesView);
          } else {
            workerMessagesValue = "";
          }
          content = components;
        } else {
          title = `Swarm · Board · #${selected.id}`;
          status = `${count} recent`;
          workerHeadValue = "";
          workerOutputView = undefined;
          workerMessagesValue = "";
          if (postView?.post !== selected) {
            postView = {
              post: selected,
              heading: new Text(theme.fg("accent", postHeading(selected)), 0, 0),
              body: postMarkdown(selected),
            };
          }
          content = [postView.heading, postView.body];
        }
        const { lines, position } = scroll.render(width, height, content);
        if (position) {
          if (arrows) hints.push(`${arrows} scroll`);
          hints.push(position);
        }
        return {
          title,
          status: paused ? PAUSED : status,
          hints,
          lines,
        };
      }
      clearDetailViews();

      const { lines, position } = picker().render(rows, index, height, (row, current) => {
        if (typeof row === "number") return [panelItem(theme, width, current, expired(row), "")];
        if ("brief" in row) {
          const item: [string, ...string[]] = [
            panelItem(theme, width, current, heading(row), elapsed(row)),
            theme.fg("muted", row.briefSummary),
          ];
          if (row !== departed && row.state === "working") {
            item.push(theme.fg("muted", formatActivity(row.progress)));
          }
          return item;
        }
        return [
          panelItem(theme, width, current, postHeading(row), ""),
          theme.fg("muted", singleLine(row.message, 120)),
        ];
      });
      if (!rows.length) {
        lines.push(
          boardTab
            ? "No recent posts."
            : isActive()
              ? "No workers running. Run /swarm stop to exit."
              : "No swarm workers active.",
        );
      }
      if (tab) hints.push(`${tab} ${boardTab ? "Workers" : "Board"}`);
      if (confirm && selected && typeof selected !== "number") hints.push(`${confirm} view`);
      if (arrows && rows.length > 1) hints.push(`${arrows} select`);
      if (position) hints.push(position);
      const active = boardTab ? "Board" : "Workers";
      const tabs = boardTab ? "Swarm · Workers  [Board]" : "Swarm · [Workers]  Board";
      // Keep the current tab visible when the count and both tabs won't fit.
      if (width < 24 && !paused) return { title: active, hints, lines };
      const workers = count ? `${count} active` : isActive() ? "idle" : "inactive";
      const status = boardTab ? `${count} recent` : workers;
      return {
        title: width < 42 ? active : tabs,
        status: paused ? PAUSED : status,
        hints,
        lines,
      };
    }

    return {
      dispose() {
        clearInterval(clock);
        clearDetailViews();
        setViewer(undefined);
      },
      invalidate() {
        clearDetailViews();
        scroll.invalidate();
      },
      handleInput(data) {
        if (keys.matches(data, "tui.select.cancel") || (!cancel && matchesKey(data, "escape"))) {
          if (!detail) return close();
          detail = false;
        } else if (keys.matches(data, "tui.select.confirm")) {
          if (detail) return;
          const { rows, index } = list();
          if (!rows.length || typeof rows[index] === "number") return;
          detail = true;
          scroll.reset();
        } else if (keys.matches(data, "tui.input.tab")) {
          boardTab = !boardTab;
          detail = false;
        } else if (detail) {
          return scroll.handleInput(data);
        } else {
          const { rows, index } = list();
          const next = picker().select(data, index, rows.length);
          if (next === undefined) return;
          const row = rows[next];
          if (row && typeof row !== "number") {
            if ("brief" in row) worker = row;
            else postId = row.id;
          }
        }
        tui.requestRender();
      },
      render(width) {
        return renderPanel(theme, width, tui.terminal.rows, layout);
      },
    };
  });
}
