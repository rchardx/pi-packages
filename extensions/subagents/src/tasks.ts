import { randomUUID } from "node:crypto";
import { singleLine } from "../../../shared/agents/text.ts";
import {
  type DeliveryAck,
  MAX_MESSAGE_BYTES,
  type ManagedChildHandle,
  type ManagedSpawnRequest,
  type Result,
} from "./bridge.ts";
import { MAX_CONCURRENT } from "./config.ts";
import { MAIN_AGENT_ID, type MessageEnvelope, type ModelUsage } from "./protocol.ts";
import { type Execution, type Launch, type RunnerOptions, startChild } from "./runner.ts";

const MAX_TERMINAL_RECORDS = 256;

export type RunningAgent = {
  id: string;
  role?: string;
  elapsedMs: number;
  task: string;
};

function validateMessage(message: string): void {
  if (!message.trim() || Buffer.byteLength(message) > MAX_MESSAGE_BYTES) {
    throw new Error(`Message must be nonempty and at most ${MAX_MESSAGE_BYTES} bytes.`);
  }
}

export interface Task {
  id: string;
  readonly startedAt: number;
  role?: string;
  task: string;
  finishedAt?: number;
  cancelRequested: boolean;
  execution?: Execution;
  result?: Result;
}

export type StopOutcome =
  { status: "stopped"; task: Task } | { status: "stopping" } | { status: "not_found" };

function unknownSubagent(id: string): Error {
  return new Error(
    `No subagent "${singleLine(id, 64)}" in this session. Pass the full UUID returned by subagent; subagent_list shows those still running, and old terminal records expire.`,
  );
}

export interface TasksOptions {
  notify?: (task: Task, result: Result) => void;
  start?: (launch: Launch, options: RunnerOptions) => Execution;
  onChange?: () => void;
  deliverToMain?: (envelope: MessageEnvelope) => DeliveryAck;
  onSettled?: () => void;
  onUsage?: (kind: string, usage: ModelUsage, note?: string) => void;
}

type ManagedLaunchOptions = Pick<
  ManagedSpawnRequest,
  "usageKind" | "usageNote" | "onProgress" | "onIdle" | "onExit" | "onExtensionCall"
> & {
  maxConcurrent?: number;
  signal?: AbortSignal;
};

type Viewer = (event: "update" | "shutdown") => void;

export class Tasks {
  // Only ordinary children that completed startup are addressable by the model.
  private readonly records = new Map<string, Task>();
  private readonly active = new Set<Execution>();
  private readonly viewers = new Set<Viewer>();
  private closed = false;

  private readonly options: TasksOptions;

  constructor(options: TasksOptions = {}) {
    this.options = options;
  }

  watch(viewer: Viewer): () => void {
    this.viewers.add(viewer);
    return () => this.viewers.delete(viewer);
  }

  private refreshViewers(): void {
    for (const viewer of this.viewers) viewer(this.closed ? "shutdown" : "update");
  }

  /** Includes starting, stopping, and managed children until process cleanup finishes. */
  activeCount(): number {
    return this.closed ? 0 : this.active.size;
  }

  runningTasks(): Task[] {
    if (this.closed) return [];
    return [...this.records.values()].filter((task) => task.execution && !task.cancelRequested);
  }

  runningCount(): number {
    return this.runningTasks().length;
  }

  unsettledCount(ids?: ReadonlySet<string>): number {
    if (this.closed) return 0;
    let count = 0;
    for (const task of this.records.values()) {
      if (task.execution && (!ids || ids.has(task.id))) count++;
    }
    return count;
  }

  resolveWaitIds(rawIds: readonly string[]): Set<string> {
    if (!rawIds.length) throw new Error("ids must contain at least one subagent ID.");
    const ids = new Set(rawIds.map((id) => id.trim()));
    for (const id of ids) {
      if (!this.records.has(id)) throw unknownSubagent(id);
    }
    return ids;
  }

  list(now = Date.now()): RunningAgent[] {
    return this.runningTasks().map((task) => ({
      id: task.id,
      ...(task.role ? { role: task.role } : {}),
      elapsedMs: Math.max(0, now - task.startedAt),
      task: singleLine(task.task, 120),
    }));
  }

  async sendToChild(rawTo: string, message: string): Promise<string> {
    if (this.closed) throw new Error("The owning session has ended.");
    validateMessage(message);
    const to = rawTo.trim();
    const target = this.records.get(to);
    if (!target) throw unknownSubagent(to);
    const { execution } = target;
    if (execution) {
      if (target.cancelRequested) {
        throw new Error(`Subagent ${to} is no longer running and cannot receive messages.`);
      }
      const ack = await new Promise<DeliveryAck>((resolve) => {
        execution.deliver({ id: randomUUID(), from: MAIN_AGENT_ID, to, message }, resolve);
      });
      if (ack.accepted) return to;
      if (ack.reason === "queue_full") throw new Error(`Subagent ${to} message queue is full.`);
      if (ack.reason === "unconfirmed") {
        throw new Error(`Delivery to subagent ${to} is unconfirmed. Retrying may duplicate work.`);
      }
    }
    const status = target.result ? ` (${target.result.status})` : "";
    throw new Error(`Subagent ${to} has already finished${status} and cannot receive messages.`);
  }

  private sendToMain(from: string, message: string): void {
    if (this.closed) throw new Error("The owning session has ended.");
    validateMessage(message);
    const ack = this.options.deliverToMain?.({
      id: randomUUID(),
      from,
      to: MAIN_AGENT_ID,
      message,
    });
    if (!ack?.accepted) {
      throw new Error(
        ack?.reason === "queue_full"
          ? "Main session message queue is full."
          : "The owning session has ended.",
      );
    }
  }

  private async start<T>(
    launch: Launch,
    runner: RunnerOptions,
    signal: AbortSignal | undefined,
    maxConcurrent: number,
    handOff: (execution: Execution) => T,
  ): Promise<T> {
    if (this.closed) throw new Error("The owning session has ended.");
    if (signal?.aborted) throw new Error("Subagent startup cancelled.");
    if (this.active.size >= maxConcurrent) {
      throw new Error(
        launch.managed
          ? `At most ${maxConcurrent} child agents may run in this session.`
          : `At most ${maxConcurrent} subagents may run in this session. Wait for a completion notification.`,
      );
    }
    const execution = (this.options.start ?? startChild)(launch, runner);
    this.active.add(execution);
    void execution.done.then(() => this.active.delete(execution));
    const abort = () => void execution.cancel();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      await execution.ready;
      if (this.closed || signal?.aborted || !this.active.has(execution)) {
        throw new Error("Subagent ended during startup.");
      }
      // Install the exit handler in the same turn as the readiness check.
      const handle = handOff(execution);
      setImmediate(() => execution.run());
      return handle;
    } catch (error) {
      await execution.cancel();
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  launch(launch: Launch, signal?: AbortSignal, maxConcurrent = MAX_CONCURRENT): Promise<string> {
    const id = randomUUID();
    const startedAt = Date.now();
    return this.start(
      launch,
      {
        onSend: (message) => this.sendToMain(id, message),
        onProgress: () => this.refreshViewers(),
        onUsage: (usage) => this.options.onUsage?.("subagent", usage, launch.role),
      },
      signal,
      maxConcurrent,
      (execution) => {
        const task: Task = {
          id,
          startedAt,
          execution,
          task: launch.task,
          cancelRequested: false,
          ...(launch.role ? { role: launch.role } : {}),
        };
        this.records.set(id, task);
        void execution.done.then((result) => {
          if (this.closed) return;
          task.finishedAt = Date.now();
          task.result = result;
          delete task.execution;
          if (!task.cancelRequested) this.options.onChange?.();
          this.refreshViewers();
          this.options.onSettled?.();
          if (!task.cancelRequested) this.options.notify?.(task, result);
          this.prune();
        });
        this.options.onChange?.();
        this.refreshViewers();
        return id;
      },
    );
  }

  spawnManaged(launch: Launch, options: ManagedLaunchOptions = {}): Promise<ManagedChildHandle> {
    const id = randomUUID();
    return this.start<ManagedChildHandle>(
      { ...launch, keepAlive: true, managed: true },
      {
        onUsage: (usage) =>
          this.options.onUsage?.(
            options.usageKind ?? "subagent",
            usage,
            options.usageNote ?? launch.role,
          ),
        ...(options.onProgress ? { onProgress: options.onProgress } : {}),
        ...(options.onIdle ? { onIdle: options.onIdle } : {}),
        ...(options.onExtensionCall ? { onExtensionCall: options.onExtensionCall } : {}),
      },
      options.signal,
      options.maxConcurrent ?? MAX_CONCURRENT,
      (execution) => {
        let cancelled = false;
        void execution.done.then((result) => {
          if (!cancelled && !this.closed) options.onExit?.(result);
        });
        return {
          id,
          ...(launch.role ? { role: launch.role } : {}),
          get progress() {
            return execution.progress;
          },
          deliver(message, onAck) {
            validateMessage(message);
            execution.deliver({ id: randomUUID(), from: MAIN_AGENT_ID, to: id, message }, onAck);
          },
          cancel() {
            cancelled = true;
            return execution.cancel();
          },
        };
      },
    );
  }

  private claimCancel(task: Task): void {
    if (task.cancelRequested) return;
    task.cancelRequested = true;
    if (!this.closed) {
      this.options.onChange?.();
      this.refreshViewers();
    }
  }

  async cancel(rawId: string): Promise<Result & { id: string }> {
    const id = rawId.trim();
    const task = this.records.get(id);
    if (!task) throw unknownSubagent(id);
    if (task.result) return { id, ...task.result };
    if (!task.execution) throw new Error("Subagent has no running execution.");
    this.claimCancel(task);
    return { id, ...(await task.execution.cancel()) };
  }

  /** Only claim cancellation when accepted, preserving in-flight failure reports. */
  async stop(id: string): Promise<StopOutcome> {
    if (this.closed) return { status: "not_found" };
    const task = this.records.get(id);
    if (!task?.execution) return { status: "not_found" };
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
    this.refreshViewers();
    if (hadRunning) this.options.onChange?.();
    await Promise.allSettled([...this.active].map((execution) => execution.cancel()));
    this.records.clear();
    if (hadUnsettled) this.options.onSettled?.();
  }

  private prune() {
    const terminal = [...this.records.values()].filter((task) => task.result);
    for (const task of terminal.slice(0, Math.max(0, terminal.length - MAX_TERMINAL_RECORDS)))
      this.records.delete(task.id);
  }
}
