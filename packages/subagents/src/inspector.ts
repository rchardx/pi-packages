import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, ScrollView, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatActivity } from "./activity.ts";
import { statusPhrase } from "./notify.ts";
import { activitySummary, formatDuration } from "./protocol.ts";
import type { Task, Tasks } from "./tasks.ts";

function describe(task: Task) {
  const progress = task.execution?.progress;
  const { requests = 0, tokens = 0 } = task.result ?? progress ?? {};
  const status = task.result
    ? statusPhrase(task.result.status)
    : task.cancelRequested
      ? "stopping"
      : undefined;
  return {
    label: `${task.id.slice(0, 8)}${task.role ? ` (${activitySummary(task.role)})` : ""}`,
    elapsed: formatDuration(Date.now() - task.startedAt),
    usage: `${requests} request${requests === 1 ? "" : "s"} · ${tokens} tokens`,
    task: activitySummary(task.task),
    activity: progress?.activity,
    status,
  };
}

function detailLines(task: Task, theme: Theme) {
  const info = describe(task);
  const lines = [
    theme.fg("accent", `Subagent · ${info.label} · ${info.status ?? `running · ${info.elapsed}`}`),
    task.id,
    info.usage,
    "",
    theme.fg("accent", "Task"),
    `  ${info.task}`,
  ];
  if (info.status) return lines;

  lines.push("", theme.fg("accent", "Recent activity"));
  const entries = info.activity?.entries ?? [];
  if (!entries.length) lines.push("  Processing…");
  for (const { state, summary } of entries) {
    const mark = state === "running" ? "…" : state === "ok" ? "✓" : "✗";
    lines.push(`  ${mark} ${summary}`);
  }
  return lines;
}

export async function inspectSubagents(ctx: ExtensionContext, tasks: Tasks, first: Task) {
  await ctx.ui.custom<void>(
    (tui, theme, keys, done) => {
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
            detailLines(selected, theme).flatMap((line) => wrapTextWithAnsi(line, width)),
          invalidate() {},
        },
        { scrollbar: "hidden" },
      );
      let closed = false;
      const unwatch = tasks.watch((event) => {
        if (event === "shutdown") close();
        else tui.requestRender();
      });

      function close() {
        if (closed) return;
        closed = true;
        unwatch();
        done();
      }

      // Keep only the selected record if it exits, so Enter cannot target its successor.
      function list() {
        const rows = tasks.runningTasks();
        const running = rows.length;
        const index = rows.findIndex((task) => task.id === selected.id);
        if (index < 0) rows.unshift(selected);
        return { rows, running, index: Math.max(0, index) };
      }

      return {
        dispose: close,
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
          const height = tui.terminal.rows > 6 ? tui.terminal.rows - 2 : tui.terminal.rows;
          const hints = [`${cancel ?? "escape"} ${detail ? "back" : "close"}`];
          const lines: string[] = [];
          if (detail) {
            const body = view.render(width);
            view.updateLayout(body.length, Math.max(1, height - 1), () => tui.requestRender());
            const end = Math.min(body.length, view.scrollTop + view.viewportHeight);
            lines.push(...body.slice(view.scrollTop, end));
            if (body.length > view.viewportHeight) {
              if (arrows) hints.push(`${arrows} scroll`);
              hints.push(`${view.scrollTop + 1}–${end}/${body.length}`);
            }
          } else {
            const { rows, index, running } = list();
            const size = Math.max(1, Math.floor((height - 2) / 3));
            const start = Math.max(0, Math.min(index - Math.floor(size / 2), rows.length - size));
            lines.push(theme.fg("accent", `Subagents · ${running} running`));
            for (const task of rows.slice(start, start + size)) {
              const info = describe(task);
              const label = [info.label, info.status ? "" : info.elapsed, info.usage]
                .filter(Boolean)
                .join("  ");
              lines.push(
                task.id === selected.id ? theme.fg("accent", `> ${label}`) : `  ${label}`,
                `  ${info.task}`,
                theme.fg("muted", `  ${info.status ?? formatActivity(info.activity)}`),
              );
            }
            if (arrows) hints.push(`${arrows} select`);
            if (confirm) hints.push(`${confirm} view`);
          }
          lines.push(theme.fg("dim", hints.join(" · ")));
          return lines
            .slice(0, height)
            .map((line) => theme.bg("customMessageBg", truncateToWidth(line, width, "…", true)));
        },
      };
    },
    { overlay: true, overlayOptions: { width: "90%" } },
  );
}
