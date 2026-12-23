import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatDuration, singleLine } from "../../../shared/agents/text.ts";
import { sanitizeToolText } from "../../../shared/ui/inline.ts";
import { panelItem, renderPanel, showPanel } from "../../../shared/ui/panel.ts";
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
    let boardTab = false;
    let worker: Worker | undefined;
    let postId: number | undefined;
    let detail = false;
    let page = 1;
    let top = 0;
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
        let lines: string[];
        if (typeof selected === "number") {
          title = "Swarm · Board";
          status = `${count} recent`;
          lines = wrapTextWithAnsi(expired(selected), width);
        } else if ("brief" in selected) {
          title = `Swarm · @${selected.name}`;
          status = selected === departed ? "left" : `${selected.state} · ${elapsed(selected)}`;
          const content = [
            heading(selected),
            theme.fg("accent", "Brief"),
            sanitizeToolText(selected.brief.message).replaceAll("\t", "   "),
          ];
          // A departed name may already belong to a different assignment.
          const posts = selected === departed ? [] : (getBoard()?.recentPosts() ?? []);
          const related = posts.filter(
            (post) =>
              post.id > selected.brief.id &&
              (post.from === selected.name || post.to.includes(selected.name)),
          );
          if (related.length) {
            content.push(theme.fg("accent", "Recent messages"));
            for (const post of related) {
              content.push(`${postHeading(post)} ${singleLine(post.message, 120)}`);
            }
          }
          lines = content.flatMap((line) => wrapTextWithAnsi(line, width));
        } else {
          title = `Swarm · Board · #${selected.id}`;
          status = `${count} recent`;
          lines = [
            ...wrapTextWithAnsi(theme.fg("accent", postHeading(selected)), width),
            ...postMarkdown(selected).render(width),
          ];
        }
        page = height;
        top = Math.max(0, Math.min(top, lines.length - page));
        if (lines.length > page) {
          if (arrows) hints.push(`${arrows} scroll`);
          hints.push(`${top + 1}–${top + page}/${lines.length}`);
        }
        return {
          title,
          status: paused ? PAUSED : status,
          hints,
          lines: lines.slice(top, top + page),
        };
      }

      const lines = [];
      page = Math.max(1, Math.floor(height / 2));
      const start = Math.max(0, Math.min(index - Math.floor(page / 2), rows.length - page));
      for (const row of rows.slice(start, start + page)) {
        if (typeof row === "number") {
          lines.push(panelItem(theme, width, true, expired(row), ""));
        } else if ("brief" in row) {
          lines.push(panelItem(theme, width, row === selected, heading(row), elapsed(row)));
          lines.push(theme.fg("muted", `  ${row.briefSummary}`));
        } else {
          lines.push(panelItem(theme, width, row === selected, postHeading(row), ""));
          lines.push(theme.fg("muted", `  ${singleLine(row.message, 120)}`));
        }
      }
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
        setViewer(undefined);
      },
      invalidate() {},
      handleInput(data) {
        if (keys.matches(data, "tui.select.cancel") || (!cancel && matchesKey(data, "escape"))) {
          if (!detail) return close();
          detail = false;
        } else if (keys.matches(data, "tui.select.confirm")) {
          if (detail) return;
          const { rows, index } = list();
          if (!rows.length || typeof rows[index] === "number") return;
          detail = true;
          top = 0;
        } else {
          let by: number;
          if (keys.matches(data, "tui.select.up")) by = -1;
          else if (keys.matches(data, "tui.select.down")) by = 1;
          else if (keys.matches(data, "tui.select.pageUp")) by = -page;
          else if (keys.matches(data, "tui.select.pageDown")) by = page;
          else if (matchesKey(data, "home")) by = -Infinity;
          else if (matchesKey(data, "end")) by = Infinity;
          else if (keys.matches(data, "tui.input.tab")) {
            boardTab = !boardTab;
            detail = false;
            return tui.requestRender();
          } else return;
          if (detail) top = Number.isFinite(by) ? top + by : by;
          else {
            const { rows, index } = list();
            const row = rows[Math.max(0, Math.min(rows.length - 1, index + by))];
            if (row && typeof row !== "number") {
              if ("brief" in row) worker = row;
              else postId = row.id;
            }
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
