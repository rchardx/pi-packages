import type { Theme } from "@earendil-works/pi-coding-agent";
import { singleLine } from "../agents/text.ts";

interface Usage {
  requests: number;
  tokens: number;
}

export function turnCount(count: number) {
  return `${count} turn${count === 1 ? "" : "s"}`;
}

export function agentUsage({ requests, tokens }: Usage) {
  return `${turnCount(requests)} · ${tokens} token${tokens === 1 ? "" : "s"}`;
}

/** Keep live work near the top of both agent inspectors. */
export function agentDetail(
  theme: Theme,
  role: string | undefined,
  usage: Usage | undefined,
  label: "Task" | "Brief",
  task: string,
  activity?: string[],
) {
  const summary = [role && singleLine(role), usage && theme.fg("muted", agentUsage(usage))]
    .filter(Boolean)
    .join(" · ");
  const lines: string[] = [];
  if (summary) lines.push(summary);
  if (activity) lines.push(theme.fg("accent", "Recent activity"), ...activity);
  lines.push(theme.fg("accent", label), task);
  return lines.join("\n");
}
