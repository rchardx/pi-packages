import type { Theme } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";
import { stripVtSequences } from "../../../shared/ui/inline.ts";
import { formatMcpLabel } from "./tools.ts";

export interface Activity {
  name: string;
  status: "running" | "ok" | "error" | "cancelled";
}

interface Group extends Record<Activity["status"], number> {
  name: string;
  count: number;
}

function isChange({ name }: Group): boolean {
  return name === "edit" || name === "write";
}

function priority(group: Group): number {
  return group.error || group.cancelled ? 0 : isChange(group) ? 1 : 2;
}

function describe(group: Group, theme: Theme, width: number): string {
  const { name, count, error, cancelled, ok } = group;
  const label = formatMcpLabel(stripVtSequences(name, { collapseSpaces: true }));
  const issue = error ? "failed" : cancelled ? "cancelled" : "";
  const color = error
    ? "error"
    : cancelled
      ? "warning"
      : isChange(group) && ok
        ? "accent"
        : "muted";
  let suffix = count > 1 ? ` ×${count}` : "";
  if (issue && count === 1) suffix = ` ${issue}`;
  else if (issue) {
    const notes = [];
    if (error) notes.push(theme.fg("error", `${error} failed`));
    if (cancelled) notes.push(theme.fg("warning", `${cancelled} cancelled`));
    suffix += ` (${notes.join(", ")})`;
  }

  // A long tool name must never push the failure itself off the line.
  if (visibleWidth(suffix) >= width) suffix = issue ? ` ${issue}` : "";
  const available = width - visibleWidth(suffix);
  if (available <= 0) return theme.fg(color, issue.slice(0, width));
  const title =
    visibleWidth(label) <= available ? label : `${sliceByColumn(label, 0, available - 1, true)}…`;
  return theme.fg(color, title + suffix);
}

export function activityLine(items: Iterable<Activity>, theme: Theme, width: number): string {
  const prefix = theme.fg("muted", "└ ");
  const separator = theme.fg("muted", " · ");
  let remaining = width - visibleWidth(prefix);
  if (remaining <= 0) return "";

  const groups = new Map<string, Group>();
  for (const { name, status } of items) {
    let group = groups.get(name);
    if (!group) {
      group = { name, count: 0, ok: 0, running: 0, error: 0, cancelled: 0 };
      groups.set(name, group);
    }
    group.count++;
    group[status]++;
  }
  if (!groups.size) return "";

  // Allocate space by priority, but render in first appearance order.
  const ordered = [...groups.values()];
  const visible = new Map<Group, string>();
  for (const group of ordered.toSorted((a, b) => priority(a) - priority(b))) {
    const text = describe(group, theme, visible.size ? Infinity : remaining);
    const cells = visibleWidth(text);
    if (cells > remaining) continue;
    visible.set(group, text);
    remaining -= cells + visibleWidth(separator);
    if (remaining <= 0) break;
  }
  const parts = ordered.flatMap((group) => visible.get(group) ?? []);
  const omitted = groups.size - visible.size;
  if (omitted && visibleWidth(`+${omitted}`) <= remaining) {
    parts.push(theme.fg("muted", `+${omitted}`));
  }
  return prefix + parts.join(separator);
}
