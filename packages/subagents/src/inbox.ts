import { Type } from "typebox";
import { formatDuration } from "./notify.ts";
import {
  DEFAULT_WAIT_SECONDS,
  MAX_INBOX_MESSAGES,
  MAX_WAIT_SECONDS,
  type RunningAgent,
  STATUSES,
  validateWaitTimeout,
  WAIT_COALESCE_MS,
} from "./protocol.ts";

export const SubagentLaunchOutputSchema = Type.Object(
  {
    id: Type.String(),
    role: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const SubagentCancelOutputSchema = Type.Object(
  {
    id: Type.String(),
    status: Type.Enum([...STATUSES]),
    report: Type.String(),
    requests: Type.Number({ minimum: 0 }),
    tokens: Type.Number({ minimum: 0 }),
  },
  { additionalProperties: false },
);

export const SubagentListOutputSchema = Type.Object(
  {
    agents: Type.Array(
      Type.Object(
        {
          id: Type.String(),
          role: Type.Optional(Type.String()),
          elapsedMs: Type.Number({ minimum: 0 }),
          task: Type.String({
            description: "Single-line task summary (at most 120 characters).",
          }),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export const SubagentSendOutputSchema = Type.Object(
  { to: Type.String() },
  { additionalProperties: false },
);

export type WaitOutcome =
  | { outcome: "woke" | "idle" | "timeout"; waitedMs: number }
  /** A wait for every subagent that ran out of time while children remained unsettled. */
  | { outcome: "timeout"; waitedMs: number; unsettled: number };

/** Event-driven waiting on updates that an agent has not yet been shown. */
export abstract class Waitable {
  private readonly waiters = new Set<() => void>();

  protected readonly maxWaitSeconds: number = MAX_WAIT_SECONDS;

  abstract hasQueued(): boolean;

  wake(): void {
    for (const notify of [...this.waiters]) notify();
  }

  async wait(
    timeoutSeconds: number | undefined,
    signal?: AbortSignal,
    canStillReceive?: () => boolean,
    /** What ends the wait as "woke"; by default, any queued update. */
    ready: () => boolean = () => this.hasQueued(),
  ): Promise<{ outcome: "woke" | "idle" | "timeout"; waitedMs: number }> {
    const seconds = validateWaitTimeout(timeoutSeconds, this.maxWaitSeconds);
    if (signal?.aborted) throw new Error("Wait cancelled.");
    if (ready()) return { outcome: "woke", waitedMs: 0 };
    if (canStillReceive && !canStillReceive()) return { outcome: "idle", waitedMs: 0 };

    const startedAt = Date.now();
    return new Promise<WaitOutcome>((resolve, reject) => {
      let settled = false;
      let coalesceTimer: NodeJS.Timeout | undefined;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        clearTimeout(deadlineTimer);
        if (coalesceTimer) clearTimeout(coalesceTimer);
        this.waiters.delete(onWake);
        signal?.removeEventListener("abort", onAbort);
      };
      const finish = (outcome: WaitOutcome["outcome"]) => {
        if (settled) return;
        cleanup();
        resolve({ outcome, waitedMs: Math.max(0, Date.now() - startedAt) });
      };
      const onAbort = () => {
        if (settled) return;
        cleanup();
        reject(new Error("Wait cancelled."));
      };
      const onWake = () => {
        if (settled) return;
        if (!ready() && canStillReceive && !canStillReceive()) {
          finish("idle");
          return;
        }
        if (!ready()) return;
        if (coalesceTimer) return;
        coalesceTimer = setTimeout(() => finish("woke"), WAIT_COALESCE_MS);
        coalesceTimer.unref();
      };
      const deadlineTimer = setTimeout(() => finish("timeout"), Math.round(seconds * 1000));
      deadlineTimer.unref();
      this.waiters.add(onWake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

/**
 * Child-side record of steering messages accepted into the host queue and not yet
 * committed to the transcript. A child runs headless, where nothing clears that
 * queue, so every accepted message reaches a message_end.
 */
export class AgentInbox extends Waitable {
  private readonly queuedMessageIds = new Set<string>();
  private readonly maxMessages: number;

  constructor(maxMessages = MAX_INBOX_MESSAGES) {
    super();
    this.maxMessages = maxMessages;
  }

  acceptMessage(id: string): boolean {
    if (this.queuedMessageIds.size >= this.maxMessages) return false;
    this.queuedMessageIds.add(id);
    this.wake();
    return true;
  }

  markMessageCommitted(id: string): void {
    this.queuedMessageIds.delete(id);
  }

  hasQueued(): boolean {
    return this.queuedMessageIds.size > 0;
  }

  clear(): void {
    this.queuedMessageIds.clear();
    this.wake();
  }
}

export function formatAgentList(agents: readonly RunningAgent[]): string {
  if (agents.length === 0) return "No subagents running.";
  const lines = agents.map((agent) => {
    const parts = [`- ${agent.id}`];
    if (agent.role) parts.push(agent.role);
    parts.push(formatDuration(agent.elapsedMs), agent.task);
    return parts.join(" · ");
  });
  return `Running subagents (${agents.length}):\n${lines.join("\n")}`;
}

export function formatWaitOutcome(result: WaitOutcome, scoped = false): string {
  switch (result.outcome) {
    case "woke":
      return "Incoming update queued; continuing to process it.";
    case "idle":
      return scoped
        ? "No targeted subagents remain active or have queued updates."
        : "No active subagents or queued updates remain.";
    case "timeout":
      if ("unsettled" in result) {
        return scoped
          ? `${result.unsettled} targeted subagent(s) still active (running or stopping) after ${formatDuration(result.waitedMs)}.`
          : `${result.unsettled} subagent(s) still active (running or stopping) after ${formatDuration(result.waitedMs)}.`;
      }
      return scoped
        ? `No matching updates arrived within ${formatDuration(result.waitedMs)}.`
        : `No updates arrived within ${formatDuration(result.waitedMs)}.`;
  }
}

/** The wait limit differs between the root session and a child. */
export const waitTimeoutParameter = (maxSeconds: number) =>
  Type.Optional(
    Type.Number({
      description: `Maximum seconds to wait before returning (default ${DEFAULT_WAIT_SECONDS}, max ${maxSeconds}).`,
    }),
  );
