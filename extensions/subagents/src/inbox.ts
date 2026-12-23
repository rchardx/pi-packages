import { Type } from "typebox";
import { formatDuration } from "../../../shared/agents/text.ts";
import { MAX_MESSAGE_BYTES, STATUSES } from "./bridge.ts";
import type { RunningAgent } from "./tasks.ts";

export const MAX_INBOX_MESSAGES = 32;
const DEFAULT_WAIT_SECONDS = 120;
export const MAX_WAIT_SECONDS = 300;
/** The root session may wait as long as Pi keeps its prompt cache warm during a run. */
export const MAX_ROOT_WAIT_SECONDS = 3600;
export const WAIT_COALESCE_MS = 25;

function validateWaitTimeout(timeoutSeconds: number | undefined, maxSeconds: number): number {
  const seconds = timeoutSeconds ?? DEFAULT_WAIT_SECONDS;
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > maxSeconds) {
    throw new Error(`timeoutSeconds must be greater than 0 and at most ${maxSeconds}.`);
  }
  return seconds;
}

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
 * Bounded counter of child steering deliveries accepted into Pi's agent queue and not yet
 * emitted to `message_end` (custom `pi.sendMessage` steering is outside `ctx.hasPendingMessages()`).
 */
export class AgentInbox extends Waitable {
  private pending = 0;
  private readonly maxMessages: number;

  constructor(maxMessages = MAX_INBOX_MESSAGES) {
    super();
    this.maxMessages = maxMessages;
  }

  acceptMessage(): boolean {
    if (this.pending >= this.maxMessages) return false;
    this.pending++;
    this.wake();
    return true;
  }

  consumeMessage(): void {
    if (this.pending > 0) this.pending--;
  }

  hasQueued(): boolean {
    return this.pending > 0;
  }

  clear(): void {
    this.pending = 0;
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

export const messageParameter = Type.String({
  description: `Nonempty message (at most ${MAX_MESSAGE_BYTES / 1024} KiB UTF-8).`,
});

/** The wait limit differs between the root session and a child. */
export const waitTimeoutParameter = (maxSeconds: number) =>
  Type.Optional(
    Type.Number({
      description: `Maximum seconds to wait before returning (default ${DEFAULT_WAIT_SECONDS}, max ${maxSeconds}).`,
    }),
  );
