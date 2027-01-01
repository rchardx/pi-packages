import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import { formatDuration, singleLine } from "../../../shared/agents/text.ts";
import { agentDetail } from "../../../shared/ui/agent.ts";
import { sanitizeToolText } from "../../../shared/ui/inline.ts";
import {
  panelItem,
  panelList,
  panelMarkdown,
  panelNavigation,
  panelScroll,
  renderPanel,
  showPanel,
} from "../../../shared/ui/panel.ts";
import { formatActivity, formatActivityLines } from "../../subagents/src/bridge.ts";
import type { InspectorWorker, SwarmBoard } from "./board.ts";
import type { BoardPost } from "./protocol.ts";
import { postHeading } from "./render.ts";

const PAUSED = "Peer wakeups paused · coordinator post/add to resume";
type Row = InspectorWorker | BoardPost | number; // Only the ID survives a post leaving the recent window.
export type SwarmViewer = (event: "update" | "close") => void;

export function inspectSwarm(
  ctx: ExtensionContext,
  getBoard: () => SwarmBoard | undefined,
  isActive: () => boolean,
  setViewer: (viewer: SwarmViewer | undefined) => void,
) {
  return showPanel(ctx, (tui, theme, keys, close) => {
    const nav = panelNavigation(keys);
    const workerList = panelList(keys, 3, "wrap");
    const postList = panelList(keys, 2, "clamp");
    let boardTab = false;
    const picker = () => (boardTab ? postList : workerList);
    let worker: InspectorWorker | undefined;
    let postId: number | undefined;
    let detail = false;
    const scroll = panelScroll(tui, keys);
    const markdown = panelMarkdown(theme);
    const workerHeadView = new Text("", 0, 0);
    const workerMessagesView = new Text("", 0, 0);
    let clock: ReturnType<typeof setInterval> | undefined;
    setViewer((event) => (event === "close" ? close() : tui.requestRender()));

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
      // Board changes request a render directly; tick only for visible cycle times.
      if (!boardTab && count && (!detail || (!paused && selected !== departed))) {
        clock ??= setInterval(() => tui.requestRender(), 1000).unref();
      } else {
        clearInterval(clock);
        clock = undefined;
      }
      function state(worker: InspectorWorker) {
        return worker === departed ? "left" : worker.state;
      }
      function heading(worker: InspectorWorker) {
        const role = worker.role ? ` · ${singleLine(worker.role)}` : "";
        return `@${worker.name} · ${state(worker)}${role}`;
      }
      function elapsed(worker: InspectorWorker) {
        return worker === departed ? "" : `cycle ${formatDuration(worker.elapsedMs)}`;
      }
      function expired(id: number) {
        return `#${id} no longer in recent posts`;
      }

      if (detail && selected !== undefined) {
        let title: string;
        let shortTitle: string;
        let status: string;
        let cycle = "";
        let content: string | readonly Component[];
        if (typeof selected === "number") {
          title = "Swarm · Board";
          shortTitle = "Board";
          status = `${count} recent`;
          content = expired(selected);
        } else if ("brief" in selected) {
          shortTitle = `@${selected.name}`;
          title = `Swarm · ${shortTitle}`;
          status = state(selected);
          cycle = elapsed(selected);
          const liveWorking = status === "working";
          const progress = liveWorking ? selected.progress : undefined;
          workerHeadView.setText(
            agentDetail(
              theme,
              selected.role,
              progress,
              "Brief",
              sanitizeToolText(selected.brief.message),
              liveWorking ? formatActivityLines(progress) : undefined,
            ),
          );
          const components: Component[] = [
            workerHeadView,
            ...markdown("Latest output", progress?.partial),
          ];
          // A departed name may already belong to a different assignment.
          const posts = selected === departed ? [] : (getBoard()?.recentPosts() ?? []);
          const related = posts.filter(
            (post) =>
              post.id > selected.brief.id &&
              (post.from === selected.name || post.to.includes(selected.name)),
          );
          if (related.length) {
            workerMessagesView.setText(
              [
                theme.fg("accent", "Recent messages"),
                ...related.map((post) => `${postHeading(post)} ${singleLine(post.message, 120)}`),
              ].join("\n"),
            );
            components.push(workerMessagesView);
          }
          content = components;
        } else {
          shortTitle = `#${selected.id}`;
          title = `Swarm · Board · ${shortTitle}`;
          status = `${count} recent`;
          content = markdown(postHeading(selected), selected.message);
        }
        const { lines, position } = scroll.render(width, height, content);
        const hints = [nav.back, ...nav.scrollHints(position)];
        return {
          title,
          shortTitle,
          status: paused ? `${status} · ${PAUSED}` : status,
          elapsed: paused ? "" : cycle,
          hints,
          lines,
        };
      }

      const { lines, position } = picker().render(rows, index, height, (row, current) => {
        if (typeof row === "number") return [panelItem(theme, width, current, expired(row), "")];
        if ("brief" in row) {
          const item: [string, ...string[]] = [
            panelItem(theme, width, current, heading(row), elapsed(row)),
            theme.fg("muted", row.briefSummary),
          ];
          if (state(row) === "working") {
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
      const hints = nav.list(rows.length, position, {
        tab: boardTab ? "Workers" : "Board",
        canView: typeof selected !== "number",
      });
      const active = boardTab ? "Board" : "Workers";
      const tabs = boardTab ? "Swarm · Workers  [Board]" : "Swarm · [Workers]  Board";
      const workers = count ? `${count} active` : isActive() ? "idle" : "inactive";
      const status = boardTab ? `${count} recent` : workers;
      return {
        title: tabs,
        shortTitle: active,
        status: paused ? PAUSED : status,
        hints,
        lines,
      };
    }

    return {
      dispose() {
        clearInterval(clock);
        setViewer(undefined);
      },
      invalidate: scroll.invalidate,
      handleInput(data) {
        if (nav.isCancel(data)) {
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
