import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { formatDuration } from "../../../shared/agents/text.ts";
import { agentDetail, turnCount } from "../../../shared/ui/agent.ts";
import {
  panelItem,
  panelList,
  panelMarkdown,
  panelNavigation,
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
  const usage = task.result ?? progress ?? { requests: 0, tokens: 0 };
  return {
    usage,
    elapsed: formatDuration((task.finishedAt ?? Date.now()) - task.startedAt),
    task: activitySummary(task.task),
    progress,
    status: statusOf(task),
  };
}

export async function inspectSubagents(ctx: ExtensionContext, tasks: Tasks, first: Task) {
  await showPanel(
    ctx,
    // Keep the selected task across list updates and detail navigation.
    (tui, theme, keys, close) => {
      const nav = panelNavigation(keys);
      const picker = panelList(keys, 3, "wrap");
      let selected = first;
      let detail = false;
      const scroll = panelScroll(tui, keys);
      const metaView = new Text("", 0, 0);
      const idView = new Text("", 0, 0);
      const markdown = panelMarkdown(theme);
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

      function renderDetail(width: number, height: number) {
        const info = describe(selected);
        const shortTitle = selected.id.slice(0, 8);
        metaView.setText(
          agentDetail(
            theme,
            selected.role,
            info.usage,
            "Task",
            info.task,
            info.status ? undefined : formatActivityLines(info.progress),
          ),
        );
        idView.setText(theme.fg("muted", `ID  ${selected.id}`));
        const output = info.status
          ? markdown("Report", selected.result?.report.trim())
          : markdown("Latest output", info.progress?.partial);
        const { lines, position } = scroll.render(width, height, [metaView, ...output, idView]);
        const hints = [nav.back, ...nav.scrollHints(position)];
        return {
          title: `Subagent · ${shortTitle}`,
          shortTitle,
          status: info.status ?? "running",
          elapsed: info.elapsed,
          lines,
          hints,
        };
      }

      function renderList(width: number, height: number) {
        const { rows, index, running } = list();
        const { lines, position } = picker.render(rows, index, height, (task, current) => {
          const info = describe(task);
          const id = task.id.slice(0, 8);
          const label = task.role ? `${id} · ${task.role}` : id;
          const metadata = `${turnCount(info.usage.requests)} · ${info.elapsed}`;
          return [
            panelItem(theme, width, current, label, metadata),
            info.task,
            theme.fg("muted", info.status ?? formatActivity(info.progress)),
          ];
        });
        const hints = nav.list(rows.length, position);
        return { title: "Subagents", status: `${running} running`, lines, hints };
      }

      return {
        dispose: unwatch,
        invalidate: scroll.invalidate,
        handleInput(data) {
          if (nav.isCancel(data)) {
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
