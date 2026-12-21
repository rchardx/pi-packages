import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, ScrollView, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { type JobRecord, type SessionJobs, sanitizeDisplay } from "./jobs.ts";
import { formatDuration, oneLine } from "./notify.ts";

const EMPTY = "No background jobs running.";
const NO_OUTPUT = "No output yet.";

function preview(text: string) {
  return oneLine(text, 512).replaceAll("\t", "   ");
}

export function captureSnapshot(job: JobRecord) {
  return {
    title: `Snapshot · ${job.id} · running · ${formatDuration(Date.now() - job.startedAtMs)}`,
    command: preview(job.command),
    marker: job.tail.truncated ? "Earlier output discarded" : "",
    output: job.tail.text().trimEnd() || NO_OUTPUT,
  };
}

function formatJobList(jobs: readonly JobRecord[]) {
  const now = Date.now();
  const rows = jobs.map(
    (job) =>
      `${job.id}  running  ${formatDuration(now - job.startedAtMs)}\n` +
      sanitizeDisplay(job.command)
        .trim()
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n"),
  );
  return `Background jobs · ${rows.length} running\n\n${rows.join("\n\n")}`;
}

function captureList(jobs: readonly JobRecord[]) {
  const now = Date.now();
  return jobs.map(({ id, startedAtMs, command, tail }) => {
    const output = tail.text().trimEnd();
    return {
      id,
      label: `${id}  ${formatDuration(now - startedAtMs)}  ${preview(command)}`,
      preview: preview(output.slice(output.lastIndexOf("\n") + 1)) || NO_OUTPUT,
    };
  });
}

function openDetail(job: JobRecord) {
  const { title, command, marker, output } = captureSnapshot(job);
  return {
    title,
    command,
    marker,
    view: new ScrollView(new Text(output, 0, 0), { follow: "end" }),
  };
}

export async function showInspector(
  ctx: ExtensionContext,
  session: SessionJobs,
  directJob?: JobRecord,
) {
  let items: ReturnType<typeof captureList> = [];
  if (!directJob) {
    const jobs = session.runningJobs();
    if (!jobs.length) return ctx.ui.notify(EMPTY, "info");
    if (ctx.mode !== "tui") return ctx.ui.notify(formatJobList(jobs), "info");
    items = captureList(jobs);
  } else if (ctx.mode !== "tui") {
    const { title, command, marker, output } = captureSnapshot(directJob);
    return ctx.ui.notify([title, command, marker, output].filter(Boolean).join("\n"), "info");
  }

  await ctx.ui.custom<void>(
    (tui, theme, keys, done) => {
      let detail = directJob && openDetail(directJob);
      let selectedId = items[0]?.id;
      const selectedIndex = () => items.findIndex(({ id }) => id === selectedId);
      const cancel = keys.getKeys("tui.select.cancel")[0];
      const confirm = keys.getKeys("tui.select.confirm")[0];
      const up = keys.getKeys("tui.select.up")[0];
      const down = keys.getKeys("tui.select.down")[0];
      const cancelKey = cancel ?? "escape";
      const closeHint = `${cancelKey} close`;
      let closed = false;
      // Pi can dispose an overlay on session replacement without a keypress.
      function close() {
        if (closed) return;
        closed = true;
        done();
      }

      function renderList(height: number) {
        if (!items.length) return [EMPTY, theme.fg("dim", closeHint)];
        const index = selectedIndex();
        const lines = [theme.fg("accent", `Background jobs · ${items.length} running`)];
        if (index < 0) lines.push(theme.fg("warning", `${selectedId} no longer running.`));
        const count = Math.max(1, Math.floor((height - lines.length - 1) / 2));
        const start = Math.max(0, Math.min(index - Math.floor(count / 2), items.length - count));
        for (const item of items.slice(start, start + count)) {
          lines.push(
            item.id === selectedId ? theme.fg("accent", `> ${item.label}`) : `  ${item.label}`,
            theme.fg("muted", `    ${item.preview}`),
          );
        }
        const hints = [];
        if (up && down) hints.push(`${up}/${down} select`);
        if (confirm && index >= 0) hints.push(`${confirm} view`);
        hints.push(closeHint);
        return [...lines, theme.fg("dim", hints.join(" · "))];
      }

      function renderDetail(
        { title, command, marker, view }: ReturnType<typeof openDetail>,
        width: number,
        height: number,
      ) {
        const header = [theme.fg("accent", title), theme.fg("muted", command)];
        if (marker) header.push(theme.fg("warning", marker));
        const lines = view.render(width);
        view.updateLayout(lines.length, Math.max(1, height - header.length - 1), () =>
          tui.requestRender(),
        );
        const start = view.scrollTop;
        const end = Math.min(lines.length, start + view.viewportHeight);
        const hints = [directJob ? closeHint : `${cancelKey} back`];
        if (lines.length > view.viewportHeight) {
          if (up && down) hints.push(`${up}/${down} scroll`);
          hints.push(`${start + 1}–${end}/${lines.length}`);
        }
        return [...header, ...lines.slice(start, end), theme.fg("dim", hints.join(" · "))];
      }

      return {
        dispose: close,
        invalidate: () => detail?.view.invalidate(),
        handleInput(data) {
          if (keys.matches(data, "tui.select.cancel") || (!cancel && matchesKey(data, "escape"))) {
            if (!detail || directJob) return close();
            detail = undefined;
            items = captureList(session.runningJobs());
          } else if (detail) {
            const { view } = detail;
            if (keys.matches(data, "tui.select.up")) view.scrollBy(-1);
            else if (keys.matches(data, "tui.select.down")) view.scrollBy(1);
            else if (keys.matches(data, "tui.select.pageUp")) view.scrollBy(-view.viewportHeight);
            else if (keys.matches(data, "tui.select.pageDown")) view.scrollBy(view.viewportHeight);
            else if (matchesKey(data, "home")) view.scrollToStart();
            else if (matchesKey(data, "end")) view.scrollToEnd();
            return;
          } else if (keys.matches(data, "tui.select.confirm")) {
            // An exit must never turn Enter into a request for the next row.
            const running = session.runningJobs();
            const selected = running.find(({ id }) => id === selectedId);
            if (selected) detail = openDetail(selected);
            else items = captureList(running);
          } else if (items.length) {
            const index = selectedIndex();
            if (keys.matches(data, "tui.select.up"))
              selectedId = items[index <= 0 ? items.length - 1 : index - 1]?.id;
            else if (keys.matches(data, "tui.select.down"))
              selectedId = items[(index + 1) % items.length]?.id;
            else return;
          }
          tui.requestRender();
        },
        render(width) {
          const { rows } = tui.terminal;
          const height = rows > 6 ? rows - 2 : rows;
          const lines = detail ? renderDetail(detail, width, height) : renderList(height);
          return lines
            .slice(0, height)
            .map((line) => theme.bg("customMessageBg", truncateToWidth(line, width, "…", true)));
        },
      };
    },
    { overlay: true, overlayOptions: { width: "90%" } },
  );
}
