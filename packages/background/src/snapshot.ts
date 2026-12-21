import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, ScrollView, Text, truncateToWidth } from "@earendil-works/pi-tui";
import type { JobRecord } from "./jobs.ts";
import { formatDuration, oneLine } from "./notify.ts";

export function captureSnapshot(job: JobRecord) {
  return {
    title: `Snapshot · ${job.id} · running · ${formatDuration(Date.now() - job.startedAtMs)}`,
    command: oneLine(job.command, 512).replaceAll("\t", "   "),
    marker: job.tail.truncated ? "Earlier output discarded" : "",
    output: job.tail.text().trimEnd() || "No output yet.",
  };
}

export async function showSnapshot(ctx: ExtensionContext, job: JobRecord) {
  const { title, command, marker, output } = captureSnapshot(job);
  if (ctx.mode !== "tui") {
    ctx.ui.notify([title, command, marker, output].filter(Boolean).join("\n"), "info");
    return;
  }

  await ctx.ui.custom<void>(
    (tui, theme, keys, done) => {
      const view = new ScrollView(new Text(output, 0, 0), { follow: "end" });
      const cancel = keys.getKeys("tui.select.cancel")[0];
      const up = keys.getKeys("tui.select.up")[0];
      const down = keys.getKeys("tui.select.down")[0];
      const closeHint = `${cancel ?? "escape"} close`;
      let closed = false;
      // Pi can dispose an overlay on session replacement without a keypress.
      function close() {
        if (closed) return;
        closed = true;
        done();
      }

      return {
        dispose: close,
        invalidate: () => view.invalidate(),
        handleInput(data) {
          if (keys.matches(data, "tui.select.cancel") || (!cancel && matchesKey(data, "escape"))) {
            close();
          } else if (keys.matches(data, "tui.select.up")) view.scrollBy(-1);
          else if (keys.matches(data, "tui.select.down")) view.scrollBy(1);
          else if (keys.matches(data, "tui.select.pageUp")) view.scrollBy(-view.viewportHeight);
          else if (keys.matches(data, "tui.select.pageDown")) view.scrollBy(view.viewportHeight);
          else if (matchesKey(data, "home")) view.scrollToStart();
          else if (matchesKey(data, "end")) view.scrollToEnd();
        },
        render(width) {
          const { rows } = tui.terminal;
          const height = rows > 6 ? rows - 2 : rows;
          const header = [theme.fg("accent", title), theme.fg("muted", command)];
          if (marker) header.push(theme.fg("warning", marker));
          const lines = view.render(width);
          view.updateLayout(lines.length, Math.max(1, height - header.length - 1), () =>
            tui.requestRender(),
          );
          const start = view.scrollTop;
          const end = Math.min(lines.length, start + view.viewportHeight);
          const hints = [closeHint];
          if (lines.length > view.viewportHeight) {
            if (up && down) hints.push(`${up}/${down} scroll`);
            hints.push(`${start + 1}–${end}/${lines.length}`);
          }
          return [...header, ...lines.slice(start, end), theme.fg("dim", hints.join(" · "))]
            .slice(0, height)
            .map((line) => theme.bg("customMessageBg", truncateToWidth(line, width, "…", true)));
        },
      };
    },
    { overlay: true, overlayOptions: { width: "90%" } },
  );
}
