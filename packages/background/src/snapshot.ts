import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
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

const graphemes = new Intl.Segmenter();

// Hard wrap so every screen row has a position in the sanitized stream.
// The ring may start inside a UTF-8 character; count only the decoded bytes.
function wrapTail({ tail }: JobRecord, width: number) {
  const raw = tail.text();
  let offset = tail.endOffset - Buffer.byteLength(raw);
  const text = raw.trimEnd();
  const rows = [];
  let start = 0;
  let columns = 0;
  for (const { segment, index } of graphemes.segment(text)) {
    const newline = segment === "\n";
    const cells = visibleWidth(segment);
    if (newline || (columns > 0 && columns + cells > width)) {
      const line = text.slice(start, index);
      rows.push({ offset, line });
      offset += Buffer.byteLength(line) + (newline ? 1 : 0);
      start = newline ? index + 1 : index;
      columns = 0;
    }
    columns += cells;
  }
  rows.push({ offset, line: text.slice(start) });
  return { width, end: tail.endOffset, rows };
}

function jobStatus({ result }: JobRecord) {
  if (!result) return "running";
  const { outcome } = result;
  switch (outcome.kind) {
    case "exit":
      return `exit ${outcome.exitCode}`;
    case "timeout":
      return `timeout (${outcome.seconds}s)`;
    case "error":
      return `error: ${preview(outcome.message)}`;
    case "stopped":
      return "stopped";
  }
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
      const direct = !!directJob;
      let selectedId = items[0]?.id;
      const selectedIndex = () => items.findIndex(({ id }) => id === selectedId);
      const cancel = keys.getKeys("tui.select.cancel")[0];
      const confirm = keys.getKeys("tui.select.confirm")[0];
      const up = keys.getKeys("tui.select.up")[0];
      const down = keys.getKeys("tui.select.down")[0];
      const cancelKey = cancel ?? "escape";
      const closeHint = `${cancelKey} close`;
      let detail = directJob && openDetail(directJob);
      let closed = false;
      // Pi can dispose an overlay on session replacement without a keypress.
      function close() {
        if (closed) return;
        closed = true;
        session.events.off("shutdown", close);
        detail?.dispose();
        detail = undefined;
        items = [];
        done();
      }
      session.events.on("shutdown", close);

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

      function openDetail(job: JobRecord) {
        const command = preview(job.command);
        let frame: ReturnType<typeof wrapTail> | undefined;
        let paused: { offset: number; end: number } | undefined;
        let top = 0;
        let page = 1;
        let pending = false;
        function refresh() {
          if (pending) return;
          pending = true;
          tui.requestRender();
        }
        function changed(updated: JobRecord) {
          if (updated !== job) return;
          if (job.result) dispose();
          refresh();
        }
        const clock = setInterval(refresh, 1000);
        session.events.on("change", changed);
        function dispose() {
          clearInterval(clock);
          session.events.off("change", changed);
        }

        // Navigate the last displayed frame, not output awaiting a redraw.
        function scroll(by: number) {
          if (!frame) return;
          const last = Math.max(top, frame.rows.length - page);
          const next = Math.max(0, Math.min(top + by, last));
          const row = frame.rows[next];
          if (!row || top === next) return;
          top = next;
          paused = { offset: row.offset, end: paused?.end ?? frame.end };
        }

        return {
          dispose,
          handleInput(data: string) {
            if (keys.matches(data, "tui.select.up")) scroll(-1);
            else if (keys.matches(data, "tui.select.down")) scroll(1);
            else if (keys.matches(data, "tui.select.pageUp")) scroll(-page);
            else if (keys.matches(data, "tui.select.pageDown")) scroll(page);
            else if (matchesKey(data, "home")) scroll(-top);
            else if (matchesKey(data, "end")) paused = undefined;
            else return;
            refresh();
          },
          render(width: number, height: number) {
            pending = false;
            if (!frame || frame.width !== width || frame.end !== job.tail.endOffset) {
              frame = wrapTail(job, width);
            }
            const { rows, end } = frame;
            const elapsed = job.result?.durationMs ?? Date.now() - job.startedAtMs;
            const status = `${jobStatus(job)} · ${formatDuration(elapsed)}`;
            const summary = `${job.id} · ${status}`;
            const title = [`Background · ${summary}`, summary].find(
              (text) => visibleWidth(text) <= width,
            );
            const header = [theme.fg("accent", title ?? status)];
            if (height >= (job.tail.truncated ? 5 : 4)) header.push(theme.fg("muted", command));
            const gap = paused && paused.offset < (rows[0]?.offset ?? 0);
            if (job.tail.truncated && height >= 4) {
              header.push(
                theme.fg("warning", gap ? "Paused output discarded" : "Earlier output discarded"),
              );
            }

            page = Math.max(1, height - header.length - 1);
            // Keep the anchor at the top even if a taller terminal now fits more rows.
            const anchor = paused?.offset;
            top = Math.max(
              0,
              anchor === undefined
                ? rows.length - page
                : rows.findLastIndex((row) => row.offset <= anchor),
            );
            const lines = rows
              .slice(top, top + page)
              .map(({ line }) => line.replaceAll("\t", "   "));
            if (rows.length === 1 && !lines[0]) lines[0] = job.result ? "No output." : NO_OUTPUT;
            const hints = [paused ? "Paused" : job.result ? "End of output" : "Following output"];
            if (gap && height < 4) hints.push("gap");
            if (paused && paused.end < end) hints.push("new output");
            if (paused) hints.push("end resume");
            hints.push(direct ? closeHint : `${cancelKey} back`);
            if (up && down && rows.length > page) hints.push(`${up}/${down} scroll`);
            return [...header, ...lines, theme.fg("dim", hints.join(" · "))];
          },
        };
      }

      return {
        dispose: close,
        invalidate() {},
        handleInput(data) {
          if (keys.matches(data, "tui.select.cancel") || (!cancel && matchesKey(data, "escape"))) {
            if (!detail || direct) return close();
            detail.dispose();
            detail = undefined;
            items = captureList(session.runningJobs());
          } else if (detail) {
            return detail.handleInput(data);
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
          const lines = detail ? detail.render(width, height) : renderList(height);
          return lines
            .slice(0, height)
            .map((line) => theme.bg("customMessageBg", truncateToWidth(line, width, "…", true)));
        },
      };
    },
    { overlay: true, overlayOptions: { width: "90%" } },
  );
}
