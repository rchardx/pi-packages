import type { Theme } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";
import { stripVtSequences } from "../../../shared/ui/inline.ts";
import type { NotificationActivity } from "../../../shared/ui/notification.ts";
import { formatMcpLabel, isCompactTool, mcpParts } from "./tools.ts";

const management = new Set(["subagent_cancel", "subagent_list", "subagent_send", "subagent_wait"]);
const secondaryTools = new Set(["bash_cancel", "subagent", ...management, "swarm"]);
const webTools = new Set(["web_search", "web_fetch"]);

export function participates(name: string) {
  return isCompactTool(name) || name === "ask" || webTools.has(name) || secondaryTools.has(name);
}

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
  details: Map<string, Counts & { action?: string }>;
}

function operation(name: string) {
  if (management.has(name)) return { family: "subagent", action: name.slice("subagent_".length) };
  if (name === "bash_cancel") return { family: "background", action: "cancel" };
  if (webTools.has(name)) {
    return { key: "web:", family: "web", action: name.slice("web_".length) };
  }
  const mcp = mcpParts(name);
  // At Pi's 64-character limit the name may be shortened. Extra or overlapping
  // separators also make the server boundary ambiguous. Keep those calls separate.
  if (mcp && name.length < 64 && name.indexOf("__", "mcp__".length) === name.lastIndexOf("__")) {
    // A server called "web" or "edit" must not look like a built-in group.
    const key = `mcp:${mcp.server}`;
    const family = mcp.server === "web" || participates(mcp.server) ? key : mcp.server;
    return { key, family, action: mcp.method };
  }
  return undefined;
}

function standalone(group: Group): Group {
  // Only subagent management is always nested, even without a launch.
  if (total(group.calls) || group.details.size !== 1) return group;
  for (const [name, counts] of group.details) {
    if (counts.action && !management.has(name)) return { name, calls: counts, details: new Map() };
  }
  return group;
}

function total({ running, ok, error, cancelled }: Counts): number {
  return running + ok + error + cancelled;
}

function issue({ calls, details }: Group) {
  const counts = [calls, ...details.values()];
  if (counts.some(({ error }) => error)) return "failed";
  return counts.some(({ cancelled }) => cancelled) ? "cancelled" : "";
}

function isChange({ name }: Group): boolean {
  return name === "edit" || name === "write";
}

function priority(group: Group): number {
  const problem = issue(group);
  return problem === "failed" ? 0 : problem ? 1 : isChange(group) ? 2 : 3;
}

function problems({ error, cancelled }: Counts, theme: Theme): string {
  const notes = [];
  if (error) notes.push(theme.fg("error", `${error} failed`));
  if (cancelled) notes.push(theme.fg("warning", `${cancelled} cancelled`));
  return notes.join(", ");
}

function toolLabel(name: string): string {
  return formatMcpLabel(stripVtSequences(name, { collapseSpaces: true }));
}

function callSuffix(calls: Counts, theme: Theme, notes: string[] = []): string {
  const count = total(calls);
  let suffix = count > 1 || (count && notes.length) ? ` ×${count}` : "";
  if (count === 1) {
    if (calls.error) suffix = " failed";
    if (calls.cancelled) suffix = " cancelled";
  } else if (calls.error || calls.cancelled) notes.unshift(problems(calls, theme));
  return notes.length ? `${suffix} (${notes.join(" · ")})` : suffix;
}

function describe(
  group: Group,
  theme: Theme,
  width: number,
  canClip: boolean,
  level: "outcome" | "failures" | "problems" | "full",
): string {
  const { name, calls, details } = group;
  let label = toolLabel(name);
  const problem = issue(group);
  const color =
    problem === "failed"
      ? "error"
      : problem
        ? "warning"
        : isChange(group) && calls.ok
          ? "accent"
          : "muted";
  if (level === "failures" || level === "problems") {
    let head = calls.error ? `${label} failed` : label;
    let remaining = width - visibleWidth(`${head} ()`);
    const selected = new Map<string, string>();
    let single = "";
    for (const status of ["error", "cancelled"] as const) {
      if (level === "failures" && status === "cancelled") break;
      const outcome = status === "error" ? "failed" : "cancelled";
      if (status === "cancelled" && calls.cancelled && !calls.error) {
        if (remaining < visibleWidth(" cancelled")) break;
        head += " cancelled";
        remaining -= visibleWidth(" cancelled");
      }
      for (const [tool, counts] of details) {
        if (!counts[status] || selected.has(tool)) continue;
        const action = stripVtSequences(counts.action ?? tool, { collapseSpaces: true });
        const note = `${action} ${outcome}`;
        const cells = visibleWidth(note) + (selected.size ? 3 : 0);
        if (!selected.size && counts.action && !management.has(tool) && outcome === problem) {
          const short = `${toolLabel(tool)} ${outcome}`;
          if (visibleWidth(short) <= width) single = short;
        }
        if (cells > remaining) continue;
        selected.set(tool, note);
        remaining -= cells;
      }
      if (outcome === problem && !selected.size && !calls[status]) break;
    }
    if (single && (!selected.size || (selected.size === 1 && head === label))) {
      return theme.fg(color, single);
    }
    const notes = Array.from(details.keys()).flatMap((key) => selected.get(key) ?? []);
    return notes.length ? theme.fg(color, `${head} (${notes.join(" · ")})`) : "";
  }
  const notes = [];
  for (const [kind, counts] of details) {
    if (counts.action) {
      const action = stripVtSequences(counts.action, { collapseSpaces: true });
      notes.push(action + callSuffix(counts, theme));
    } else {
      const n = total(counts);
      notes.push(`${n} ${kind}${n === 1 ? "" : "s"}`);
      if (counts.error || counts.cancelled) notes.push(problems(counts, theme));
    }
  }
  let suffix = callSuffix(calls, theme, notes);

  if (level === "outcome") suffix = ` ${problem}`;
  else if (problem && visibleWidth(label + suffix) > width) return "";
  else if (details.size && visibleWidth(label + suffix) > width) {
    const count = total(calls);
    suffix = count ? ` ×${count}` : "";
    if (!count) label += "…";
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
  const ordered = Array.from(groups.values(), standalone);
  const visible = new Map<Group, string>();
  const ranked = ordered.toSorted((a, b) => priority(a) - priority(b));
  // Reserve group outcomes, then failing operations across the entire row
  // before adding cancellation details or counts to any one group.
  const gap = visibleWidth(separator);
  const problems = ranked.filter(issue);
  for (const [level, candidates] of [
    ["outcome", problems],
    ["failures", problems.filter((group) => issue(group) === "failed")],
    ["problems", problems],
    ["full", ranked],
  ] as const) {
    for (const group of candidates) {
      const reserved = visible.get(group);
      // A reserved label can grow into the final separator's unused space.
      const budget = remaining + (reserved ? visibleWidth(reserved) + gap : 0);
      if (budget <= 0) continue;
      const text = describe(group, theme, budget, visible.size === 0, level);
      if (!text) continue;
      const cells = visibleWidth(text);
      if (cells > budget) continue;
      visible.set(group, text);
      remaining = budget - cells - gap;
    }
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
    const op = operation(name);
    const label = op?.family ?? name;
    const key = op?.key ?? label;
    let group = groups.get(key);
    if (!group) {
      group = { name: label, calls: { ...empty }, details: new Map() };
      groups.set(key, group);
    }
    // Background counts completions. Subagent and Swarm count launches only.
    const detail = op ? name : notice;
    if (detail && detail !== "background") {
      let counts = group.details.get(detail);
      if (!counts) {
        counts = op ? { ...empty, action: op.action } : { ...empty };
        group.details.set(detail, counts);
      }
      counts[status]++;
    } else group.calls[status]++;
  }
  const rows = [primary, secondary].filter((groups) => groups.size);
  return rows.map((groups, i) => {
    const prefix = theme.fg("muted", i === rows.length - 1 ? "└ " : "├ ");
    return prefix + row(groups, theme, remaining);
  });
}
