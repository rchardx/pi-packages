import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatDuration, sanitizeDisplayText, singleLine } from "@rchardx/pi-subagents/protocol";
import { panelItem, renderPanel, showPanel } from "@rchardx/pi-ui/panel";
import { formatPostPreview, type SwarmBoard } from "./board.ts";

const RECENT = "Recent board posts";
const PAUSED = "Peer wakeups paused · coordinator post/add to resume";
type Worker = ReturnType<SwarmBoard["inspectorWorkers"]>[number];
type Row = Worker | typeof RECENT;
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
    const arrows = [keys.getKeys("tui.select.up")[0], keys.getKeys("tui.select.down")[0]]
      .filter(Boolean)
      .join("/");
    let selected: Row | undefined;
    let detail = false;
    let page = 1;
    let top = 0;
    let clock: ReturnType<typeof setInterval> | undefined;
    setViewer((event) => (event === "close" ? close() : tui.requestRender()));

    // Keep just the departed selection until navigation. A name can be reused between frames.
    function list() {
      const board = getBoard();
      const workers = board?.inspectorWorkers() ?? [];
      const posts = board?.recentPosts() ?? [];
      const rows: Row[] = [...workers];
      if (posts.length) rows.push(RECENT);
      const previous = selected;
      const current =
        previous === RECENT ? RECENT : workers.find((w) => w.brief === previous?.brief);
      const departed = previous && !current ? previous : undefined;
      if (departed) rows.unshift(departed);
      selected = current ?? rows[0];
      return {
        rows,
        posts,
        departed,
        count: workers.length,
        index: selected ? rows.indexOf(selected) : 0,
      };
    }

    function layout(width: number, height: number) {
      const { rows, posts, departed, count, index } = list();
      const paused = getBoard()?.isPeerWakePaused;
      const hints = [`${cancel ?? "escape"} ${detail ? "back" : "close"}`];
      // Board changes request a render directly; tick only for visible cycle times.
      if (count && (!detail || (!paused && selected !== RECENT && selected !== departed))) {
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

      if (detail && selected) {
        let title: string;
        let status: string;
        let content: string[];
        if (selected === RECENT) {
          title = RECENT;
          status = `${posts.length} recent`;
          content = posts.map(formatPostPreview);
        } else {
          title = `Swarm · @${selected.name}`;
          status = selected === departed ? "left" : `${selected.state} · ${elapsed(selected)}`;
          content = [
            heading(selected),
            theme.fg("accent", "Brief"),
            sanitizeDisplayText(selected.brief.message).replaceAll("\t", "   "),
          ];
        }
        const lines = content.flatMap((line) => wrapTextWithAnsi(line, width));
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
        if (row === RECENT) {
          lines.push(panelItem(theme, width, row === selected, RECENT, `${posts.length} recent`));
          const latest = posts.at(-1);
          if (latest) lines.push(theme.fg("muted", `  ${formatPostPreview(latest)}`));
        } else {
          lines.push(panelItem(theme, width, row === selected, heading(row), elapsed(row)));
          lines.push(theme.fg("muted", `  ${row.briefSummary}`));
        }
      }
      if (!rows.length) {
        lines.push(
          isActive() ? "No workers running. Run /swarm stop to exit." : "No swarm workers active.",
        );
      }
      if (confirm && selected) hints.push(`${confirm} view`);
      if (arrows && rows.length > 1) hints.push(`${arrows} select`);
      if (posts.length && start + page < rows.length) hints.push("end posts");
      const status = count ? `${count} active` : isActive() ? "idle" : "inactive";
      return { title: "Swarm · Workers", status: paused ? PAUSED : status, hints, lines };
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
          if (!selected || detail) return;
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
          else return;
          if (detail) top = Number.isFinite(by) ? top + by : by;
          else {
            const { rows, index } = list();
            selected = rows[Math.max(0, Math.min(rows.length - 1, index + by))];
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
