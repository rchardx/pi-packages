import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, ScrollView, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatDuration } from "../../../shared/agents/text.ts";
import { panelItem, renderPanel, showPanel } from "../../../shared/ui/panel.ts";
import { activitySummary, formatActivity } from "./activity.ts";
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
    requests,
    tokens,
    turns: `${requests}/${task.maxRequests}`,
    elapsedMs,
    elapsed: formatDuration(elapsedMs),
    task: activitySummary(task.task),
    activity: progress?.activity,
    status: statusOf(task),
  };
}

function detailLines(task: Task, theme: Theme, width: number) {
  const info = describe(task);
  const remaining = task.deadlineMs - info.elapsedMs;
  const time =
    `${info.elapsed}/${formatDuration(task.deadlineMs)}` +
    (task.result ? "" : ` · ${formatDuration(remaining)} left`);
  // Both bars share the space left after labels, gaps and exact counts.
  const size = Math.min(16, width - 9 - Math.max(info.turns.length, time.length));
  function bar(used: number, limit: number) {
    if (size < 6) return "";
    const filled = used === 0 ? 0 : Math.min(size, Math.max(1, Math.floor((size * used) / limit)));
    const blocks = theme.fg("accent", "█".repeat(filled));
    return `${blocks}${theme.fg("dim", "░".repeat(size - filled))}  `;
  }
  const lines = [
    `Turns  ${bar(info.requests, task.maxRequests)}${info.turns}`,
    `Time   ${bar(info.elapsedMs, task.deadlineMs)}${time}`,
    theme.fg("muted", `${info.tokens} tokens`),
    task.role ? `${activitySummary(task.role)} · ${task.id}` : task.id,
    `${theme.fg("accent", "Task")}  ${info.task}`,
  ];
  if (info.status) return lines;

  lines.push(theme.fg("accent", "Recent activity"));
  const entries = info.activity?.entries ?? [];
  if (!entries.length) lines.push("  Processing…");
  for (const { state, summary } of entries) {
    const mark = state === "running" ? "…" : state === "ok" ? "✓" : "✗";
    lines.push(`  ${mark} ${summary}`);
  }
  return lines;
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
      let selected = first;
      let detail = false;
      const view = new ScrollView(
        {
          render: (width) =>
            detailLines(selected, theme, width).flatMap((line) => wrapTextWithAnsi(line, width)),
          invalidate() {},
        },
        { scrollbar: "hidden" },
      );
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
        const body = view.render(width);
        view.updateLayout(body.length, height, () => tui.requestRender());
        const end = Math.min(body.length, view.scrollTop + height);
        const hints = [`${cancel ?? "escape"} back`];
        if (body.length > height) {
          if (arrows) hints.push(`${arrows} scroll`);
          hints.push(`${view.scrollTop + 1}–${end}/${body.length}`);
        }
        return {
          title: `Subagent · ${selected.id.slice(0, 8)}`,
          status: statusOf(selected) ?? "running",
          lines: body.slice(view.scrollTop, end),
          hints,
        };
      }

      function renderList(width: number, height: number) {
        const { rows, index, running } = list();
        const size = Math.max(1, Math.floor(height / 3));
        const start = Math.max(0, Math.min(index - Math.floor(size / 2), rows.length - size));
        const lines = [];
        for (const task of rows.slice(start, start + size)) {
          const info = describe(task);
          const id = task.id.slice(0, 8);
          const label = task.role ? `${activitySummary(task.role)} · ${id}` : id;
          const metadata = `${info.turns} turns · ${info.elapsed}`;
          const compact = width < metadata.length + 20;
          lines.push(
            panelItem(
              theme,
              width,
              task.id === selected.id,
              compact ? `${info.turns} · ${info.elapsed}  ${id}` : label,
              compact ? "" : metadata,
            ),
            `  ${info.task}`,
            theme.fg("muted", `  ${info.status ?? formatActivity(info.activity)}`),
          );
        }
        const hints = [`${cancel ?? "escape"} close`];
        if (confirm) hints.push(`${confirm} view`);
        if (arrows) hints.push(`${arrows} select`);
        return { title: "Subagents", status: `${running} running`, lines, hints };
      }

      return {
        dispose: unwatch,
        invalidate: () => view.invalidate(),
        handleInput(data) {
          const previous = keys.matches(data, "tui.select.up");
          const next = keys.matches(data, "tui.select.down");
          if (keys.matches(data, "tui.select.cancel") || (!cancel && matchesKey(data, "escape"))) {
            if (!detail) return close();
            detail = false;
          } else if (detail) {
            if (previous) view.scrollBy(-1);
            else if (next) view.scrollBy(1);
            else if (keys.matches(data, "tui.select.pageUp")) view.scrollBy(-view.viewportHeight);
            else if (keys.matches(data, "tui.select.pageDown")) view.scrollBy(view.viewportHeight);
            else if (matchesKey(data, "home")) view.scrollToStart();
            else if (matchesKey(data, "end")) view.scrollToEnd();
            return;
          } else if (keys.matches(data, "tui.select.confirm")) {
            detail = true;
            view.scrollToStart();
          } else if (previous || next) {
            const { rows, index } = list();
            selected = rows[(index + (previous ? -1 : 1) + rows.length) % rows.length] ?? selected;
          } else return;
          tui.requestRender();
        },
        render(width) {
          return renderPanel(theme, width, tui.terminal.rows, detail ? renderDetail : renderList);
        },
      };
    },
  );
}
