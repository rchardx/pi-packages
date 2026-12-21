import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

interface Panel {
  title: string;
  status?: string;
  lines: readonly string[];
  /** Most important first. Omit whole optional hints rather than clipping shortcuts. */
  hints: readonly string[];
}

/** One selectable heading. Keep room for the label before optional metadata. */
export function panelItem(
  theme: Theme,
  width: number,
  selected: boolean,
  label: string,
  metadata: string,
) {
  const room = width - visibleWidth(metadata) - 2;
  const text = selected ? theme.fg("accent", `› ${label}`) : `  ${label}`;
  if (room < 16) return text;
  return truncateToWidth(text, room, "…", true) + theme.fg("muted", `  ${metadata}`);
}

/** Lay out inside the rails first. Pi composites the entire rectangle without a background tint. */
export function renderPanel(
  theme: Theme,
  width: number,
  rows: number,
  layout: (width: number, height: number) => Panel,
) {
  const height = rows > 6 ? rows - 2 : rows;
  // Reclaim the rails on tiny screens, e.g. to fit "Paused · new output".
  const framed = width >= 26 && height >= 3;
  const inner = framed ? width - 4 : width;
  const available = Math.max(1, height - 2);
  const { title, status, lines, hints } = layout(inner, available);
  const room = framed ? width - 6 : width;
  let hint = "";
  for (const item of hints) {
    const next = hint ? `${hint} · ${item}` : item;
    if (hint && visibleWidth(next) > room) break;
    hint = next;
  }
  const border = (text: string) => theme.fg("borderMuted", text);
  const fit = (text: string) => truncateToWidth(text, inner, "…", true);
  const body = lines
    .slice(0, available)
    .map((line) => (framed ? border("│ ") + fit(line) + border(" │") : fit(line)));
  if (!framed) {
    if (height < 3) return [...body, fit(status ?? title)].slice(0, height);
    return [theme.fg("accent", fit(status ?? title)), ...body, theme.fg("dim", fit(hint))];
  }

  // A label needs six cells for the corners, short rules and surrounding spaces.
  function edge(top: boolean, label: string, right?: string) {
    const gap = room - visibleWidth(label) - visibleWidth(right ?? "");
    const both = right && gap >= 3;
    const text = truncateToWidth(both ? label : (right ?? label), room, "…");
    const rule = both
      ? `${border("─".repeat(gap - 2))} ${theme.fg("muted", right)} ${border("─")}`
      : border("─".repeat(room - visibleWidth(text) + 1));
    return (
      border(top ? "╭─ " : "╰─ ") +
      theme.fg(top ? "accent" : "dim", text) +
      " " +
      rule +
      border(top ? "╮" : "╯")
    );
  }

  return [edge(true, title, status), ...body, edge(false, hint)];
}
