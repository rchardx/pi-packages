import {
  type ExtensionContext,
  getMarkdownTheme,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { type Component, Markdown, matchesKey, Text } from "@earendil-works/pi-tui";
import { formatDuration } from "../../../shared/agents/text.ts";
import { sanitizeToolText } from "../../../shared/ui/inline.ts";
import {
  panelItem,
  panelList,
  panelScroll,
  renderPanel,
  showPanel,
} from "../../../shared/ui/panel.ts";
import { activitySummary, formatActivity, formatActivityLines } from "./activity.ts";
import { statusPhrase } from "./notify.ts";
import type { Task, Tasks } from "./tasks.ts";

function statusOf(task: Task) {
  if (task.result) return statusPhrase(task.result.status);
  return task.cancelRequested ? "stopping" : undefined;
}

function describe(task: Task) {
  const progress = task.execution?.progress;
  const { requests = 0, tokens = 0 } = task.result ?? progress ?? {};
  const elapsedMs = Math.max(0, (task.finishedAt ?? Date.now()) - task.startedAt);
  return {
    turns: requests,
    tokens,
    elapsed: formatDuration(elapsedMs),
    task: activitySummary(task.task),
    progress,
    status: statusOf(task),
  };
}

function detailSummary(task: Task, theme: Theme) {
  const info = describe(task);
  const lines = [
    `Turns  ${info.turns}`,
    `Time   ${info.elapsed}`,
    theme.fg("muted", `${info.tokens} tokens`),
    task.role ? `${activitySummary(task.role)} · ${task.id}` : task.id,
    `${theme.fg("accent", "Task")}  ${info.task}`,
  ];
  if (info.status) {
    const report = task.result?.report.trim();
    return { meta: lines.join("\n"), ...(report ? { heading: "Report", body: report } : {}) };
  }
  lines.push(theme.fg("accent", "Recent activity"), ...formatActivityLines(info.progress));
  const latest = info.progress?.partial?.trim();
  return {
    meta: lines.join("\n"),
    ...(latest ? { heading: "Latest output", body: latest } : {}),
  };
}

export async function inspectSubagents(ctx: ExtensionContext, tasks: Tasks, first: Task) {
  await showPanel(
    ctx,
    // Keep the selected task across list updates and detail navigation.
    (tui, theme, keys, close) => {
      const cancel = keys.getKeys("tui.select.cancel")[0];
      const confirm = keys.getKeys("tui.select.confirm")[0];
      const up = keys.getKeys("tui.select.up")[0];
      const down = keys.getKeys("tui.select.down")[0];
      const arrows = [up, down].filter(Boolean).join("/");
      const picker = panelList(keys, 3, "wrap");
      let selected = first;
      let detail = false;
      const scroll = panelScroll(tui, keys);
      const metaView = new Text("", 0, 0);
      let metaValue = "";
      let outputView: { key: string; heading: Text; body: Markdown } | undefined;
      const unwatch = tasks.watch((event) => {
        if (event === "shutdown") close();
        else tui.requestRender();
      });

      // Keep only the selected record if it exits, so Enter cannot target its successor.
      function list() {
        const rows = tasks.runningTasks();
        const running = rows.length;
        const index = rows.findIndex((task) => task.id === selected.id);
        if (index < 0) rows.unshift(selected);
        return { rows, running, index: Math.max(0, index) };
      }

      function detailComponents(task: Task): readonly Component[] {
        const { meta, heading, body } = detailSummary(task, theme);
        if (meta !== metaValue) {
          metaValue = meta;
          metaView.setText(meta);
        }
        if (!heading || !body) {
          outputView = undefined;
          return [metaView];
        }
        const key = `${heading}\0${body}`;
        if (outputView?.key !== key) {
          outputView = {
            key,
            heading: new Text(theme.fg("accent", heading), 0, 0),
            body: new Markdown(sanitizeToolText(body), 0, 0, getMarkdownTheme()),
          };
        }
        return [metaView, outputView.heading, outputView.body];
      }

      function renderDetail(width: number, height: number) {
        const { lines, position } = scroll.render(width, height, detailComponents(selected));
        const hints = [`${cancel ?? "escape"} back`];
        if (position) {
          if (arrows) hints.push(`${arrows} scroll`);
          hints.push(position);
        }
        return {
          title: `Subagent · ${selected.id.slice(0, 8)}`,
          status: statusOf(selected) ?? "running",
          lines,
          hints,
        };
      }

      function renderList(width: number, height: number) {
        const { rows, index, running } = list();
        const { lines, position } = picker.render(rows, index, height, (task, current) => {
          const info = describe(task);
          const id = task.id.slice(0, 8);
          const label = task.role ? `${activitySummary(task.role)} · ${id}` : id;
          const metadata = `${info.turns} turn${info.turns === 1 ? "" : "s"} · ${info.elapsed}`;
          const compact = width < metadata.length + 20;
          return [
            panelItem(
              theme,
              width,
              current,
              compact ? `${info.turns} · ${info.elapsed}  ${id}` : label,
              compact ? "" : metadata,
            ),
            info.task,
            theme.fg("muted", info.status ?? formatActivity(info.progress)),
          ];
        });
        const hints = [`${cancel ?? "escape"} close`];
        if (confirm) hints.push(`${confirm} view`);
        if (arrows) hints.push(`${arrows} select`);
        if (position) hints.push(position);
        return { title: "Subagents", status: `${running} running`, lines, hints };
      }

      return {
        dispose() {
          outputView = undefined;
          unwatch();
        },
        invalidate() {
          metaValue = "";
          outputView = undefined;
          scroll.invalidate();
        },
        handleInput(data) {
          if (keys.matches(data, "tui.select.cancel") || (!cancel && matchesKey(data, "escape"))) {
            if (!detail) return close();
            detail = false;
          } else if (detail) {
            return scroll.handleInput(data);
          } else if (keys.matches(data, "tui.select.confirm")) {
            detail = true;
            scroll.reset();
          } else {
            const { rows, index } = list();
            const next = picker.select(data, index, rows.length);
            if (next === undefined) return;
            selected = rows[next] ?? selected;
          }
          tui.requestRender();
        },
        render(width) {
          return renderPanel(theme, width, tui.terminal.rows, detail ? renderDetail : renderList);
        },
      };
    },
  );
}
