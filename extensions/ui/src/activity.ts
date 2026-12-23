import type { Theme } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";
import { stripVtSequences } from "../../../shared/ui/inline.ts";
import type { NotificationActivity } from "../../../shared/ui/notification.ts";
import { formatMcpLabel } from "./tools.ts";

export const secondaryTools = new Set([
  "bash_cancel",
  "subagent",
  "subagent_cancel",
  "subagent_list",
  "subagent_send",
  "subagent_wait",
  "swarm",
]);

export interface Activity {
  name: string;
  status: "running" | "ok" | "error" | "cancelled";
  notice?: NotificationActivity["notice"];
}

type Counts = Record<Activity["status"], number>;
const empty = { running: 0, ok: 0, error: 0, cancelled: 0 };

interface Group {
  name: string;
  calls: Counts;
  notices: Partial<Record<NotificationActivity["notice"], Counts>>;
}

function total({ running, ok, error, cancelled }: Counts): number {
  return running + ok + error + cancelled;
}

function issue({ calls, notices }: Group) {
  const counts = [calls, ...Object.values(notices)];
  if (counts.some(({ error }) => error)) return "failed";
  return counts.some(({ cancelled }) => cancelled) ? "cancelled" : "";
}

function isChange({ name }: Group): boolean {
  return name === "edit" || name === "write";
}

function priority(group: Group): number {
  return issue(group) ? 0 : isChange(group) ? 1 : 2;
}

function problems({ error, cancelled }: Counts, theme: Theme): string {
  const notes = [];
  if (error) notes.push(theme.fg("error", `${error} failed`));
  if (cancelled) notes.push(theme.fg("warning", `${cancelled} cancelled`));
  return notes.join(", ");
}

function describe(group: Group, theme: Theme, width: number, canClip: boolean): string {
  const { name, calls, notices } = group;
  let label = formatMcpLabel(stripVtSequences(name, { collapseSpaces: true }));
  const problem = issue(group);
  const color =
    problem === "failed"
      ? "error"
      : problem
        ? "warning"
        : isChange(group) && calls.ok
          ? "accent"
          : "muted";
  const count = total(calls);
  const multiplier = count > 1 ? ` ×${count}` : "";
  let suffix = multiplier;
  const notes = [];
  if (count === 1) suffix = calls.error ? " failed" : calls.cancelled ? " cancelled" : "";
  else if (calls.error || calls.cancelled) notes.push(problems(calls, theme));
  const updates = Object.entries(notices);
  for (const [kind, counts] of updates) {
    const n = total(counts);
    notes.push(`${n} ${kind}${n === 1 ? "" : "s"}`);
    if (counts.error || counts.cancelled) notes.push(problems(counts, theme));
  }
  if (notes.length) suffix += ` (${notes.join(" · ")})`;

  // Drop optional details before clipping a launch count or the tool name.
  if (updates.length && visibleWidth(label + suffix) > width) {
    suffix = problem ? ` ${problem}` : multiplier;
    if (!count && !problem) label += "…";
  }
  if (!canClip) return theme.fg(color, label + suffix);

  // A long tool name must never push the failure itself off the line.
  if (visibleWidth(suffix) >= width) suffix = problem ? ` ${problem}` : "";
  const available = width - visibleWidth(suffix);
  if (available <= 0) return theme.fg(color, problem.slice(0, width));
  const title =
    visibleWidth(label) <= available ? label : `${sliceByColumn(label, 0, available - 1, true)}…`;
  return theme.fg(color, title + suffix);
}

function row(groups: Map<string, Group>, theme: Theme, remaining: number): string {
  const separator = theme.fg("muted", " · ");
  // Allocate space by priority, but render in first appearance order.
  const ordered = [...groups.values()];
  const visible = new Map<Group, string>();
  for (const group of ordered.toSorted((a, b) => priority(a) - priority(b))) {
    const text = describe(group, theme, remaining, visible.size === 0);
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
  return parts.join(separator);
}

export function activityLines(items: Iterable<Activity>, theme: Theme, width: number): string[] {
  const remaining = width - visibleWidth("└ ");
  if (remaining <= 0) return [];
  const primary = new Map<string, Group>();
  const secondary = new Map<string, Group>();
  for (const { name, status, notice } of items) {
    const groups = notice || secondaryTools.has(name) ? secondary : primary;
    let group = groups.get(name);
    if (!group) {
      group = { name, calls: { ...empty }, notices: {} };
      groups.set(name, group);
    }
    // Background completions stand alone. Other notices don't imply a launch.
    if (notice && notice !== "background") {
      group.notices[notice] ??= { ...empty };
      group.notices[notice][status]++;
    } else group.calls[status]++;
  }
  const rows = [primary, secondary].filter((groups) => groups.size);
  return rows.map((groups, i) => {
    const prefix = theme.fg("muted", i === rows.length - 1 ? "└ " : "├ ");
    return prefix + row(groups, theme, remaining);
  });
}
