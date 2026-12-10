import { randomUUID } from "node:crypto";
import { oneLine } from "./notify.ts";
import {
  type DeliveryAck,
  type Launch,
  MAIN_AGENT_ID,
  MAX_CONCURRENT,
  MAX_TERMINAL_RECORDS,
  type ManagedChildHandle,
  type MessageEnvelope,
  type ModelUsage,
  type Result,
  type RunningAgent,
  validateMessage,
} from "./protocol.ts";
import { type Execution, type RunnerOptions, startChild } from "./runner.ts";

export interface Task {
  id: string;
  role?: string;
  task: string;
  startedAt: number;
  managed: boolean;
  handedOff: boolean;
  cancelRequested: boolean;
  execution?: Execution;
  result?: Result;
}

export type StopOutcome =
  | { status: "stopped"; task: Task }
  | { status: "stopping" }
  | { status: "not_found" };

/** Names what the model passed and what is accepted; a truncated card ID is the usual cause. */
function unknownSubagent(id: string): Error {
  return new Error(
    `No subagent "${oneLine(id, 64)}" in this session. Pass the full UUID returned by subagent; subagent_list shows those still running, and old terminal records expire.`,
  );
}

export type StartChild = (launch: Launch, options?: RunnerOptions) => Execution;

export interface TasksOptions {
  notify?: (task: Task, result: Result) => void;
  start?: StartChild;
  onChange?: () => void;
  deliverToMain?: (envelope: MessageEnvelope) => DeliveryAck;
  onSettled?: () => void;
  onUsage?: (kind: string, usage: ModelUsage, note?: string) => void;
}

export interface ManagedLaunchOptions {
  maxConcurrent?: number;
  signal?: AbortSignal;
  usageKind?: string;
  usageNote?: string;
  onIdle?: (result: Result) => void;
  onExit?: (result: Result) => void;
  onExtensionCall?: (payload: unknown) => Promise<unknown> | unknown;
}

export class Tasks {
  readonly records = new Map<string, Task>();
  private closed = false;

  private readonly notify: (task: Task, result: Result) => void;
  private readonly start: StartChild;
  private readonly onChange: () => void;
  private readonly deliverToMain: (envelope: MessageEnvelope) => DeliveryAck;
  private readonly onSettled: () => void;
  private readonly onUsage: (kind: string, usage: ModelUsage, note?: string) => void;

  constructor(options: TasksOptions = {}) {
    this.notify = options.notify ?? (() => {});
    this.start = options.start ?? startChild;
    this.onChange = options.onChange ?? (() => {});
    this.deliverToMain =
      options.deliverToMain ??
      (() => ({
        accepted: false,
        reason: "finished",
      }));
    this.onSettled = options.onSettled ?? (() => {});
    this.onUsage = options.onUsage ?? (() => {});
  }

  /** Total active records in this table, including startups, stopping tasks, and managed children. */
  activeCount(): number {
    if (this.closed) return 0;
    return [...this.records.values()].filter((task) => !task.result).length;
  }

  runningTasks(): Task[] {
    if (this.closed) return [];
    return [...this.records.values()].filter(
      (task) => !task.managed && task.handedOff && !task.result && !task.cancelRequested,
    );
  }

  runningCount(): number {
    return this.runningTasks().length;
  }

  /** Handed-off ordinary children whose process has not yet settled, including those stopping. */
  unsettledCount(ids?: ReadonlySet<string>): number {
    if (this.closed) return 0;
    if (!ids) {
      return [...this.records.values()].filter(
        (task) => !task.managed && task.handedOff && !task.result,
      ).length;
    }
    let count = 0;
    for (const id of ids) {
      const task = this.records.get(id);
      if (task && !task.managed && task.handedOff && !task.result) count++;
    }
    return count;
  }

  /** Validate and deduplicate subagent IDs for a scoped wait; finished records remain valid. */
  resolveWaitIds(rawIds: readonly string[]): Set<string> {
    if (rawIds.length === 0) throw new Error("ids must contain at least one subagent ID.");
    const resolved = new Set<string>();
    for (const rawId of rawIds) {
      const id = rawId.trim();
      const target = this.records.get(id);
      if (!target || target.managed || (!target.handedOff && !target.result)) {
        throw unknownSubagent(id);
      }
      resolved.add(id);
    }
    return resolved;
  }

  list(now = Date.now()): RunningAgent[] {
    return this.runningTasks().map((task) => ({
      id: task.id,
      ...(task.role ? { role: task.role } : {}),
      elapsedMs: Math.max(0, now - task.startedAt),
      task: oneLine(task.task, 120),
    }));
  }

  /** Resolves once the running child has accepted the message into its queue. */
  async sendToChild(rawTo: string, message: string): Promise<string> {
    if (this.closed) throw new Error("The owning session has ended.");
    validateMessage(message);
    const to = rawTo.trim();
    const target = this.records.get(to);
    if (!target || target.managed || (!target.handedOff && !target.result)) {
      throw unknownSubagent(to);
    }
    if (target.result) {
      throw new Error(
        `Subagent ${to} has already finished (${target.result.status}) and cannot receive messages.`,
      );
    }
    if (!target.execution || target.cancelRequested) {
      throw new Error(`Subagent ${to} is no longer running and cannot receive messages.`);
    }
    const ack = await target.execution.deliver({
      id: randomUUID(),
      from: MAIN_AGENT_ID,
      to,
      message,
    });
    if (!ack.accepted) {
      if (ack.reason === "queue_full") throw new Error(`Subagent ${to} message queue is full.`);
      const status = this.records.get(to)?.result?.status;
      throw new Error(
        status
          ? `Subagent ${to} has already finished (${status}) and cannot receive messages.`
          : `Subagent ${to} has already finished and cannot receive messages.`,
      );
    }
    return to;
  }

  private sendToMain(from: string, message: string): void {
    if (this.closed) throw new Error("The owning session has ended.");
    validateMessage(message);
    const ack = this.deliverToMain({ id: randomUUID(), from, to: MAIN_AGENT_ID, message });
    if (!ack.accepted) {
      throw new Error(
        ack.reason === "queue_full"
          ? "Main session message queue is full."
          : "The owning session has ended.",
      );
    }
  }

  private async startTask(
    launch: Launch,
    options: {
      managed: boolean;
      maxConcurrent: number;
      signal?: AbortSignal;
      buildRunnerOptions: (task: Task) => RunnerOptions;
      onExit?: (result: Result) => void;
    },
  ): Promise<{ task: Task; execution: Execution }> {
    if (this.closed) throw new Error("The owning session has ended.");
    if (options.signal?.aborted) throw new Error("Subagent startup cancelled.");
    if (this.activeCount() >= options.maxConcurrent) {
      throw new Error(
        options.managed
          ? `At most ${options.maxConcurrent} child agents may run in this session.`
          : `At most ${options.maxConcurrent} subagents may run in this session. Wait for a completion notification.`,
      );
    }
    const task: Task = {
      id: randomUUID(),
      ...(launch.role ? { role: launch.role } : {}),
      task: launch.task,
      startedAt: Date.now(),
      managed: options.managed,
      handedOff: false,
      cancelRequested: false,
    };
    // Reserve before startup so concurrent calls cannot overbook the session.
    this.records.set(task.id, task);
    let execution: Execution;
    try {
      execution = this.start({ ...launch, id: task.id }, options.buildRunnerOptions(task));
    } catch (error) {
      this.records.delete(task.id);
      throw error;
    }
    task.execution = execution;
    const abort = () => {
      this.claimCancel(task);
      void execution.cancel();
    };
    options.signal?.addEventListener("abort", abort, { once: true });
    void execution.done.then((result) => {
      if (task.managed) {
        this.records.delete(task.id);
        if (task.handedOff && !task.cancelRequested && !this.closed) {
          options.onExit?.(result);
        }
        return;
      }
      const wasRunning = task.handedOff && !task.result && !task.cancelRequested;
      task.result = result;
      delete task.execution;
      if (wasRunning && !this.closed) this.onChange();
      if (task.handedOff && !this.closed) {
        this.onSettled();
        if (!task.cancelRequested) this.notify(task, result);
      }
      this.prune();
    });
    try {
      await execution.ready;
      if (this.closed || options.signal?.aborted || task.result || !this.records.has(task.id)) {
        throw new Error("Subagent ended during startup.");
      }
      options.signal?.removeEventListener("abort", abort);
      task.handedOff = true;
      if (!task.managed) this.onChange();
      // Resume the child after the launch tool has returned its acknowledgement.
      setImmediate(() => execution.run());
      return { task, execution };
    } catch (error) {
      this.claimCancel(task);
      await execution.cancel();
      this.records.delete(task.id);
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", abort);
    }
  }

  async launch(
    launch: Launch,
    signal?: AbortSignal,
    maxConcurrent = MAX_CONCURRENT,
  ): Promise<string> {
    const { task } = await this.startTask(launch, {
      managed: false,
      maxConcurrent,
      ...(signal ? { signal } : {}),
      buildRunnerOptions: (created) => ({
        onSend: (message) => this.sendToMain(created.id, message),
        onUsage: (usage) => this.onUsage("subagent", usage, created.role),
      }),
    });
    return task.id;
  }

  async spawnManaged(
    launch: Launch,
    options: ManagedLaunchOptions = {},
  ): Promise<ManagedChildHandle> {
    const { task, execution } = await this.startTask(
      { ...launch, keepAlive: true, managed: true },
      {
        managed: true,
        maxConcurrent: options.maxConcurrent ?? MAX_CONCURRENT,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.onExit ? { onExit: options.onExit } : {}),
        buildRunnerOptions: (created) => ({
          onUsage: (usage) =>
            this.onUsage(options.usageKind ?? "subagent", usage, options.usageNote ?? created.role),
          ...(options.onIdle ? { onIdle: options.onIdle } : {}),
          ...(options.onExtensionCall ? { onExtensionCall: options.onExtensionCall } : {}),
        }),
      },
    );
    return {
      id: task.id,
      ...(task.role ? { role: task.role } : {}),
      deliver(message: string) {
        validateMessage(message);
        return execution.deliver({
          id: randomUUID(),
          from: MAIN_AGENT_ID,
          to: task.id,
          message,
        });
      },
      cancel: () => {
        this.claimCancel(task);
        return execution.cancel();
      },
    };
  }

  private claimCancel(task: Task): void {
    const wasRunning = !task.managed && task.handedOff && !task.result && !task.cancelRequested;
    task.cancelRequested = true;
    if (wasRunning && !this.closed) this.onChange();
  }

  /** The result carries the ID the task is recorded under, without the caller's padding. */
  async cancel(rawId: string): Promise<Result & { id: string }> {
    const id = rawId.trim();
    const task = this.records.get(id);
    if (!task || task.managed) throw unknownSubagent(id);
    if (task.result) return { id, ...task.result };
    if (!task.execution) throw new Error("Subagent has no running execution.");
    this.claimCancel(task);
    return { id, ...(await task.execution.cancel()) };
  }

  /**
   * Stop a running handed-off subagent owned by this session. Claims cancellation only
   * when the runner accepts it, preserving in-flight timeout/error reports.
   */
  async stop(id: string): Promise<StopOutcome> {
    if (this.closed) return { status: "not_found" };
    const task = this.records.get(id);
    if (!task || task.managed || !task.handedOff || task.result || !task.execution) {
      return { status: "not_found" };
    }
    if (task.cancelRequested) return { status: "stopping" };
    const claim = task.execution.tryCancel();
    if (!claim.accepted) {
      return { status: claim.reason === "stopping" ? "stopping" : "not_found" };
    }
    this.claimCancel(task);
    await claim.done;
    return { status: "stopped", task };
  }

  async shutdown(): Promise<void> {
    const hadRunning = this.runningCount() > 0;
    const hadUnsettled = this.unsettledCount() > 0;
    this.closed = true;
    if (hadRunning) this.onChange();
    await Promise.allSettled([...this.records.values()].map((task) => task.execution?.cancel()));
    this.records.clear();
    if (hadUnsettled) this.onSettled();
  }

  private prune() {
    const terminal = [...this.records.values()].filter((task) => !task.managed && task.result);
    for (const task of terminal.slice(0, Math.max(0, terminal.length - MAX_TERMINAL_RECORDS)))
      this.records.delete(task.id);
  }
}
