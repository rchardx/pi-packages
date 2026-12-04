import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import {
  type BoardPost,
  type BoardUpdateDetails,
  boundedUtf8,
  isRecord,
  MAX_AUTONOMOUS_POSTS,
  MAX_BOARD_POSTS,
  MAX_BRIEF_BYTES,
  MAX_BRIEF_INPUT_BYTES,
  MAX_CONCURRENT_WORKERS,
  MAX_FAILED_WORKERS,
  MAX_MESSAGE_BYTES,
  MAX_POST_INPUT_BYTES,
  MAX_STATUS_POSTS,
  normalizeTargetName,
  RESERVED_WORKER_NAMES,
  SWARM_NOTIFICATION_TYPE,
  SWARM_POST_TOOL_NAME,
  SWARM_TOOL_NAME,
  SWARM_WORKER_ENV,
  singleLine,
  validateWorkerName,
  type WorkerSnapshot,
  type WorkerState,
} from "./protocol.ts";

export interface SubagentResult {
  status: "completed" | "failed" | "cancelled" | "timed_out" | "limit_reached";
  report: string;
  requests: number;
  tokens: number;
}

export type SubagentDeliveryAck =
  | { accepted: true }
  | { accepted: false; reason: "finished" | "queue_full" };

export interface SubagentChildHandle {
  readonly id: string;
  readonly role?: string;
  deliver(message: string): Promise<SubagentDeliveryAck>;
  cancel(): Promise<SubagentResult>;
}

export interface SubagentSpawnRequest {
  task: string;
  role?: string;
  extraExtensions?: readonly string[];
  includeTools?: readonly string[];
  omitTools?: readonly string[];
  env?: Record<string, string>;
  usageKind?: string;
  usageNote?: string;
  onIdle?: (result: SubagentResult) => void;
  onExit?: (result: SubagentResult) => void;
  onExtensionCall?: (payload: unknown) => Promise<unknown> | unknown;
}

export interface SubagentHostBridge {
  getRolesPrompt(): Promise<string | undefined>;
  spawn(
    req: SubagentSpawnRequest,
    ctx: ExtensionToolContext,
    signal?: AbortSignal,
  ): Promise<SubagentChildHandle>;
}

interface WorkerRecord {
  name: string;
  role?: string;
  briefSummary: string;
  state: WorkerState;
  cycleStartedAt: number;
  lastDeliveredPostId: number;
  postedInCycle: boolean;
  flushing: boolean;
  pendingWake: boolean;
  startupAbort: AbortController;
  startupDone: Promise<void>;
  error?: string;
  handle?: SubagentChildHandle;
}

export interface SwarmBoardOptions {
  swarmExtensionPath: string;
  maxConcurrent?: number;
  onUpdate: () => void;
  onCoordinatorWake: () => void;
}

export function isLiveState(state: WorkerState): boolean {
  return state === "starting" || state === "working" || state === "waiting";
}

export function formatPostBlock(post: BoardPost): string {
  const targets = post.to.map((name) => `@${name}`).join(", ");
  return `#${post.id} [${post.from} -> ${targets}]\n${post.message}`;
}

export class SwarmBoard {
  private readonly workers = new Map<string, WorkerRecord>();
  private readonly posts: BoardPost[] = [];
  private readonly options: SwarmBoardOptions;
  private readonly maxConcurrent: number;
  private nextPostId = 1;
  private coordinatorLastSeenId = 0;
  private coordinatorWakePending = false;
  private autonomousPosts = 0;
  private peerWakePaused = false;
  private closed = false;

  constructor(options: SwarmBoardOptions) {
    this.options = options;
    this.maxConcurrent = options.maxConcurrent ?? MAX_CONCURRENT_WORKERS;
  }

  liveWorkerNames(): string[] {
    const names: string[] = [];
    for (const worker of this.workers.values()) {
      if (isLiveState(worker.state)) names.push(worker.name);
    }
    return names;
  }

  counts(): { working: number; waiting: number; failed: number } {
    let working = 0;
    let waiting = 0;
    let failed = 0;
    for (const worker of this.workers.values()) {
      if (worker.state === "starting" || worker.state === "working") working++;
      else if (worker.state === "waiting") waiting++;
      else if (worker.state === "failed") failed++;
    }
    return { working, waiting, failed };
  }

  hasAnyWorkers(): boolean {
    return this.workers.size > 0;
  }

  snapshots(now = Date.now()): WorkerSnapshot[] {
    return [...this.workers.values()].map((worker) => ({
      name: worker.name,
      ...(worker.role ? { role: worker.role } : {}),
      state: worker.state,
      elapsedMs: Math.max(0, now - worker.cycleStartedAt),
      briefSummary: worker.briefSummary,
      ...(worker.error ? { error: worker.error } : {}),
    }));
  }

  recentPosts(limit = MAX_STATUS_POSTS): BoardPost[] {
    return this.posts.slice(-limit);
  }

  resolveTargets(from: string, rawTargets: readonly string[] | undefined): string[] {
    const liveWorkers = this.liveWorkerNames();
    const resolved: string[] = [];
    const addUnique = (target: string) => {
      if (!resolved.includes(target)) resolved.push(target);
    };

    if (from === "coordinator") {
      if (liveWorkers.length === 0) {
        throw new Error('No active swarm workers. Spawn a worker with action "add" first.');
      }
      if (!rawTargets || rawTargets.length === 0) {
        throw new Error(
          `Parameter 'to' must contain at least one recipient name. Active workers: ${liveWorkers.join(", ")} (or "all").`,
        );
      }
      for (const raw of rawTargets) {
        const target = normalizeTargetName(raw);
        if (!target) {
          throw new Error(
            `Recipient names in 'to' must be nonempty. Active workers: ${liveWorkers.join(", ")} (or "all").`,
          );
        }
        if (/[\s,]/u.test(target)) {
          throw new Error(
            `Invalid recipient "${raw.trim()}"; pass each target as a separate item in 'to'. Active workers: ${liveWorkers.join(", ")} (or "all").`,
          );
        }
        if (target === "all") {
          for (const workerName of liveWorkers) addUnique(workerName);
          continue;
        }
        if (target === "coordinator") {
          throw new Error(
            `Coordinator cannot target "coordinator". Active workers: ${liveWorkers.join(", ")}.`,
          );
        }
        if (!liveWorkers.includes(target)) {
          const dead = this.workers.get(target);
          if (dead?.state === "failed") {
            throw new Error(
              `Worker "${target}" exited (failed) and cannot receive posts; respawn it with action "add" if needed. Active workers: ${liveWorkers.join(", ")}.`,
            );
          }
          throw new Error(
            `Unknown or inactive worker "${target}". Active workers: ${liveWorkers.join(", ")} (or "all").`,
          );
        }
        addUnique(target);
      }
      return resolved;
    }

    const peerWorkers = liveWorkers.filter((name) => name !== from);
    const validTargets = ["coordinator", ...peerWorkers];
    if (!rawTargets || rawTargets.length === 0) {
      throw new Error(
        `Parameter 'to' must contain at least one recipient name. Active targets: ${[...validTargets, "all"].join(", ")}.`,
      );
    }
    let sawSelf = false;
    for (const raw of rawTargets) {
      const target = normalizeTargetName(raw);
      if (!target) {
        throw new Error(
          `Recipient names in 'to' must be nonempty. Active targets: ${[...validTargets, "all"].join(", ")}.`,
        );
      }
      if (/[\s,]/u.test(target)) {
        throw new Error(
          `Invalid recipient "${raw.trim()}"; pass each target as a separate item in 'to'. Active targets: ${[...validTargets, "all"].join(", ")}.`,
        );
      }
      if (target === "all") {
        for (const member of validTargets) addUnique(member);
        continue;
      }
      if (target === from) {
        sawSelf = true;
        continue;
      }
      if (!validTargets.includes(target)) {
        const dead = this.workers.get(target);
        if (dead?.state === "failed") {
          throw new Error(
            `Target worker "${target}" exited (failed) and is no longer running. Active targets: ${[...validTargets, "all"].join(", ")}.`,
          );
        }
        throw new Error(
          `Unknown or inactive target "${target}". Active targets: ${[...validTargets, "all"].join(", ")}.`,
        );
      }
      addUnique(target);
    }
    if (resolved.length === 0) {
      throw new Error(
        sawSelf
          ? `Worker "${from}" cannot post only to itself. Active targets: ${validTargets.join(", ")}.`
          : `No valid recipients specified. Active targets: ${validTargets.join(", ")}.`,
      );
    }
    return resolved;
  }

  async add(
    hostBridge: SubagentHostBridge,
    params: { name: string | undefined; role?: string; brief: string | undefined },
    ctx: ExtensionToolContext,
    signal?: AbortSignal,
  ): Promise<{ name: string; role?: string; postId: number }> {
    if (this.closed) throw new Error("The owning session has ended.");
    const name = validateWorkerName(params.name);
    const brief = params.brief?.trim() ?? "";
    if (!brief || Buffer.byteLength(brief, "utf8") > MAX_BRIEF_INPUT_BYTES) {
      throw new Error(`Worker brief must be nonempty and at most ${MAX_BRIEF_INPUT_BYTES} bytes.`);
    }
    const existing = this.workers.get(name);
    if (existing && isLiveState(existing.state)) {
      throw new Error(
        `Worker "${name}" already exists (${existing.state}). Use action "post" with to: ["${name}"] to message it instead of spawning a duplicate.`,
      );
    }
    if (this.liveWorkerNames().length >= this.maxConcurrent) {
      throw new Error(
        `At most ${this.maxConcurrent} swarm workers may be active in one session. Message an existing worker with "post" or "kill" an unneeded worker first.`,
      );
    }

    if (params.role !== undefined && !params.role.trim()) {
      throw new Error(
        "Role name must be nonempty when provided; omit 'role' for a general-purpose worker.",
      );
    }
    const roleHint = params.role?.trim();
    const startupAbort = new AbortController();
    let resolveStartupDone = () => {};
    const startupDone = new Promise<void>((resolve) => {
      resolveStartupDone = resolve;
    });
    const combinedSignal = signal
      ? AbortSignal.any([signal, startupAbort.signal])
      : startupAbort.signal;

    const worker: WorkerRecord = {
      name,
      ...(roleHint ? { role: roleHint } : {}),
      briefSummary: singleLine(brief, 100),
      state: "starting",
      cycleStartedAt: Date.now(),
      lastDeliveredPostId: 0,
      postedInCycle: false,
      flushing: false,
      pendingWake: false,
      startupAbort,
      startupDone,
    };
    this.workers.set(name, worker);
    this.autonomousPosts = 0;
    this.peerWakePaused = false;

    const briefPost = this.appendPost("coordinator", [name], "brief", brief);
    const initialTask = this.buildInitialWorkerTask(name, briefPost);
    worker.lastDeliveredPostId = briefPost.id;
    this.options.onUpdate();

    try {
      const handle = await hostBridge.spawn(
        {
          task: initialTask,
          ...(roleHint ? { role: roleHint } : {}),
          extraExtensions: [this.options.swarmExtensionPath],
          includeTools: [SWARM_POST_TOOL_NAME],
          omitTools: [SWARM_TOOL_NAME, "subagent_send", "subagent_wait"],
          env: { [SWARM_WORKER_ENV]: name },
          usageKind: "swarm",
          usageNote: roleHint ? `${name} (${roleHint})` : name,
          onIdle: (result) => this.handleWorkerIdle(worker, result),
          onExit: (result) => this.handleWorkerExit(worker, result),
          onExtensionCall: (payload) => this.handleWorkerCall(worker, payload),
        },
        ctx,
        combinedSignal,
      );
      if (this.closed || worker.state === "killed") {
        await handle.cancel();
        if (this.workers.get(name) === worker) {
          this.workers.delete(name);
        }
        throw new Error(
          this.closed
            ? "The owning session ended during worker startup."
            : `Worker "${name}" was killed during startup.`,
        );
      }
      worker.handle = handle;
      if (handle.role) worker.role = handle.role;
      worker.state = "working";
      worker.cycleStartedAt = Date.now();
      this.options.onUpdate();
      if (!this.peerWakePaused && (worker.pendingWake || this.hasUnseenTargetedPosts(worker))) {
        void this.flushToWorker(worker);
      }
      return {
        name,
        ...(worker.role ? { role: worker.role } : {}),
        postId: briefPost.id,
      };
    } catch (error) {
      if (this.workers.get(name) === worker) {
        this.workers.delete(name);
      }
      const postIdx = this.posts.indexOf(briefPost);
      if (postIdx !== -1) this.posts.splice(postIdx, 1);
      this.checkQuiescence();
      this.options.onUpdate();
      throw error;
    } finally {
      resolveStartupDone();
    }
  }

  postFromCoordinator(
    rawTo: readonly string[] | undefined,
    rawMessage: string | undefined,
  ): BoardPost {
    if (this.closed) throw new Error("The owning session has ended.");
    const message = this.validatePostBody(rawMessage);
    const to = this.resolveTargets("coordinator", rawTo);
    this.autonomousPosts = 0;
    this.peerWakePaused = false;
    const post = this.appendPost("coordinator", to, "post", message);
    for (const target of to) {
      const worker = this.workers.get(target);
      if (worker && isLiveState(worker.state)) {
        void this.flushToWorker(worker);
      }
    }
    this.options.onUpdate();
    return post;
  }

  async kill(rawName: string | undefined): Promise<string[]> {
    const normalized = normalizeTargetName(rawName ?? "");
    if (!normalized) {
      throw new Error("Worker 'name' (or 'all') is required for action 'kill'.");
    }
    if (normalized === "all") {
      const targets = [...this.workers.values()].filter((w) => isLiveState(w.state));
      for (const [key, worker] of this.workers) {
        if (isLiveState(worker.state)) {
          worker.state = "killed";
          worker.startupAbort.abort();
        }
        this.workers.delete(key);
      }
      this.options.onUpdate();
      await Promise.allSettled(
        targets.map(async (worker) => {
          await worker.startupDone;
          await worker.handle?.cancel();
        }),
      );
      this.checkQuiescence();
      return targets.map((worker) => worker.name);
    }

    if (RESERVED_WORKER_NAMES.has(normalized)) {
      throw new Error(`Cannot kill reserved name "${normalized}".`);
    }
    const name = validateWorkerName(normalized);
    const worker = this.workers.get(name);
    if (!worker) {
      throw new Error(`Unknown worker "${name}".`);
    }
    worker.state = "killed";
    worker.startupAbort.abort();
    if (this.workers.get(name) === worker) {
      this.workers.delete(name);
    }
    this.options.onUpdate();
    await worker.startupDone;
    await worker.handle?.cancel();
    this.checkQuiescence();
    return [name];
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    this.coordinatorWakePending = false;
    const active = [...this.workers.values()];
    for (const worker of active) {
      worker.state = "killed";
      worker.startupAbort.abort();
    }
    this.workers.clear();
    await Promise.allSettled(
      active.map(async (worker) => {
        await worker.startupDone;
        await worker.handle?.cancel();
      }),
    );
    this.options.onUpdate();
  }

  hasPendingCoordinatorUpdate(): boolean {
    return !this.closed && this.coordinatorWakePending && this.hasUnseenForCoordinator();
  }

  takePendingCoordinatorUpdate():
    | {
        customType: string;
        content: string;
        details: BoardUpdateDetails;
      }
    | undefined {
    if (!this.hasPendingCoordinatorUpdate()) {
      this.coordinatorWakePending = false;
      return undefined;
    }
    const unseen = this.posts.filter(
      (post) => post.id > this.coordinatorLastSeenId && post.from !== "coordinator",
    );
    const latestId = this.posts.at(-1)?.id ?? this.coordinatorLastSeenId;
    this.coordinatorLastSeenId = Math.max(this.coordinatorLastSeenId, latestId);
    this.coordinatorWakePending = false;
    if (unseen.length === 0) return undefined;

    const workers = this.snapshots().map(({ name, role, state }) => ({
      name,
      ...(role ? { role } : {}),
      state,
    }));
    const rosterSummary =
      workers.length > 0
        ? workers.map((w) => `${w.name}${w.role ? ` (${w.role})` : ""} [${w.state}]`).join(", ")
        : "none";
    const lines = [
      `Swarm board update · workers: ${rosterSummary}`,
      ...unseen.map(formatPostBlock),
    ];
    return {
      customType: SWARM_NOTIFICATION_TYPE,
      content: lines.join("\n\n"),
      details: { posts: unseen, workers },
    };
  }

  private validatePostBody(rawMessage: string | undefined): string {
    const message = rawMessage?.trim() ?? "";
    if (!message || Buffer.byteLength(message, "utf8") > MAX_POST_INPUT_BYTES) {
      throw new Error(`Board message must be nonempty and at most ${MAX_POST_INPUT_BYTES} bytes.`);
    }
    return message;
  }

  private appendPost(
    from: string,
    to: string[],
    kind: BoardPost["kind"],
    message: string,
  ): BoardPost {
    const post: BoardPost = {
      id: this.nextPostId++,
      from,
      to,
      kind,
      message,
      timestamp: Date.now(),
    };
    this.posts.push(post);
    if (this.posts.length > MAX_BOARD_POSTS) {
      this.posts.shift();
    }
    return post;
  }

  private buildInitialWorkerTask(workerName: string, briefPost: BoardPost): string {
    const header = `Swarm board assignment for @${workerName}:`;
    const ownBlock = formatPostBlock(briefPost);
    const prior = this.posts.filter((p) => p.id < briefPost.id);
    if (prior.length === 0) {
      return `${header}\n\n${ownBlock}`;
    }

    const baseBytes = Buffer.byteLength(`${header}\n\n${ownBlock}`, "utf8") + 64;
    let remaining = Math.max(0, MAX_BRIEF_BYTES - baseBytes);
    const selectedPrior: string[] = [];
    for (let i = prior.length - 1; i >= 0; i--) {
      const candidate = prior[i];
      if (!candidate) continue;
      const block = formatPostBlock(candidate);
      const cost = Buffer.byteLength(block, "utf8") + 2;
      if (cost > remaining) break;
      selectedPrior.unshift(block);
      remaining -= cost;
    }
    return [header, ...selectedPrior, ownBlock].join("\n\n");
  }

  private handleWorkerCall(
    worker: WorkerRecord,
    payload: unknown,
  ): { id: number; to: string[]; activeTargets: string[] } {
    if (this.closed || !isLiveState(worker.state)) {
      throw new Error(`Worker "${worker.name}" is no longer active.`);
    }
    if (
      !isRecord(payload) ||
      payload.type !== "post" ||
      !Array.isArray(payload.to) ||
      !payload.to.every((item): item is string => typeof item === "string") ||
      typeof payload.message !== "string"
    ) {
      throw new Error("Invalid swarm_post request payload.");
    }
    const message = this.validatePostBody(payload.message);
    const to = this.resolveTargets(worker.name, payload.to);
    const activeTargets = [
      "coordinator",
      ...this.liveWorkerNames().filter((name) => name !== worker.name),
    ];
    worker.postedInCycle = true;
    if (to.some((target) => target !== "coordinator")) {
      this.autonomousPosts++;
    }

    const post = this.appendPost(worker.name, to, "post", message);
    // Do not echo a worker's own post back to it when all prior posts were already delivered.
    if (worker.lastDeliveredPostId === post.id - 1) {
      worker.lastDeliveredPostId = post.id;
    }

    if (!this.peerWakePaused && this.autonomousPosts > MAX_AUTONOMOUS_POSTS) {
      this.peerWakePaused = true;
      this.appendPost(
        "system",
        ["coordinator"],
        "notice",
        `Workers exchanged ${MAX_AUTONOMOUS_POSTS} autonomous board posts without coordinator input; pausing automatic worker-to-worker wakeups for coordinator review.`,
      );
      this.markCoordinatorWake();
      this.options.onUpdate();
      return { id: post.id, to, activeTargets };
    }
    if (this.peerWakePaused) {
      if (to.includes("coordinator")) {
        this.markCoordinatorWake();
      }
      this.options.onUpdate();
      return { id: post.id, to, activeTargets };
    }

    for (const target of to) {
      if (target === "coordinator") continue;
      const recipient = this.workers.get(target);
      if (recipient && isLiveState(recipient.state)) {
        void this.flushToWorker(recipient);
      }
    }
    if (to.includes("coordinator")) {
      this.markCoordinatorWake();
    }
    this.options.onUpdate();
    return { id: post.id, to, activeTargets };
  }

  private handleWorkerIdle(worker: WorkerRecord, result: SubagentResult): void {
    if (this.closed || !isLiveState(worker.state)) return;
    const hadPost = worker.postedInCycle;
    worker.state = "waiting";

    if (!hadPost) {
      const autoBody = boundedUtf8(
        result.report.trim() || "(Completed turn without text output.)",
        MAX_POST_INPUT_BYTES,
      );
      const autoPost = this.appendPost(worker.name, ["coordinator"], "post", autoBody);
      if (worker.lastDeliveredPostId === autoPost.id - 1) {
        worker.lastDeliveredPostId = autoPost.id;
      }
      this.markCoordinatorWake();
    }

    if (!this.peerWakePaused && (worker.pendingWake || this.hasUnseenTargetedPosts(worker))) {
      void this.flushToWorker(worker);
    } else {
      this.checkQuiescence();
    }
    this.options.onUpdate();
  }

  private handleWorkerExit(worker: WorkerRecord, result: SubagentResult): void {
    if (this.closed || worker.state === "killed" || worker.state === "failed") return;
    worker.state = "failed";
    delete worker.handle;
    const summary = boundedUtf8(
      result.report.trim() || `Worker "${worker.name}" exited (${result.status}).`,
      MAX_POST_INPUT_BYTES,
    );
    worker.error = singleLine(summary, 160);
    if (this.workers.get(worker.name) === worker) {
      this.workers.delete(worker.name);
      this.workers.set(worker.name, worker);
    }
    this.pruneFailedWorkers();
    this.appendPost(
      "system",
      ["coordinator"],
      "notice",
      `Worker "${worker.name}" exited (${result.status}):\n${summary}`,
    );
    this.markCoordinatorWake();
    this.options.onUpdate();
  }

  private pruneFailedWorkers(): void {
    let failedCount = 0;
    for (const worker of this.workers.values()) {
      if (worker.state === "failed") failedCount++;
    }
    if (failedCount <= MAX_FAILED_WORKERS) return;
    for (const [key, worker] of this.workers) {
      if (failedCount <= MAX_FAILED_WORKERS) break;
      if (worker.state === "failed") {
        this.workers.delete(key);
        failedCount--;
      }
    }
  }

  private hasUnseenTargetedPosts(worker: WorkerRecord): boolean {
    return this.posts.some(
      (post) =>
        post.id > worker.lastDeliveredPostId &&
        post.from !== worker.name &&
        post.to.includes(worker.name),
    );
  }

  private hasUnseenForCoordinator(): boolean {
    return this.posts.some(
      (post) => post.id > this.coordinatorLastSeenId && post.from !== "coordinator",
    );
  }

  private checkQuiescence(): void {
    const anyBusy = [...this.workers.values()].some(
      (worker) =>
        worker.state === "starting" ||
        worker.state === "working" ||
        (isLiveState(worker.state) && worker.flushing),
    );
    if (!anyBusy && this.hasUnseenForCoordinator()) {
      this.markCoordinatorWake();
    }
  }

  private markCoordinatorWake(): void {
    this.coordinatorWakePending = true;
    this.options.onCoordinatorWake();
  }

  private async flushToWorker(worker: WorkerRecord): Promise<void> {
    if (this.closed || !isLiveState(worker.state) || this.peerWakePaused) return;
    if (worker.state === "starting" || !worker.handle) {
      worker.pendingWake = true;
      return;
    }
    if (worker.flushing) {
      worker.pendingWake = true;
      return;
    }
    worker.flushing = true;
    try {
      while (!this.closed && isLiveState(worker.state) && worker.handle && !this.peerWakePaused) {
        worker.pendingWake = false;
        const unseen = this.posts.filter(
          (post) => post.id > worker.lastDeliveredPostId && post.from !== worker.name,
        );
        if (unseen.length === 0) {
          const tailId = this.posts.at(-1)?.id;
          if (tailId !== undefined) {
            worker.lastDeliveredPostId = Math.max(worker.lastDeliveredPostId, tailId);
          }
          break;
        }

        const header = "Swarm board update:";
        const blocks: string[] = [];
        let lastBatchId = worker.lastDeliveredPostId;
        let usedBytes = Buffer.byteLength(header, "utf8") + 4;
        for (const post of unseen) {
          const block = formatPostBlock(post);
          const blockBytes = Buffer.byteLength(block, "utf8") + 2;
          if (blocks.length > 0 && usedBytes + blockBytes > MAX_MESSAGE_BYTES) break;
          blocks.push(
            blocks.length === 0 && usedBytes + blockBytes > MAX_MESSAGE_BYTES
              ? boundedUtf8(block, MAX_MESSAGE_BYTES - usedBytes)
              : block,
          );
          usedBytes += blockBytes;
          lastBatchId = post.id;
        }

        const payload = `${header}\n\n${blocks.join("\n\n")}`;
        const ack = await worker.handle.deliver(payload);
        if (!ack.accepted) break;
        worker.lastDeliveredPostId = lastBatchId;
        if (worker.state === "waiting") {
          worker.state = "working";
          worker.postedInCycle = false;
          worker.cycleStartedAt = Date.now();
          this.options.onUpdate();
        }
        if (lastBatchId < (unseen.at(-1)?.id ?? lastBatchId)) {
          worker.pendingWake = true;
        }
        if (!worker.pendingWake) break;
      }
    } finally {
      worker.flushing = false;
      if (!this.closed) {
        this.checkQuiescence();
      }
    }
  }
}

export function formatStatusReport(
  snapshots: readonly WorkerSnapshot[],
  posts: readonly BoardPost[],
): string {
  if (snapshots.length === 0 && posts.length === 0) {
    return "No swarm workers active.";
  }
  const sections: string[] = [];
  if (snapshots.length === 0) {
    sections.push("Workers: none active.");
  } else {
    const workerLines = snapshots.map((item) => {
      const roleTag = item.role ? `, role: ${item.role}` : "";
      const head = `- ${item.name} [${item.state}${roleTag}]: ${item.briefSummary}`;
      return item.error ? `${head}\n  Error: ${item.error}` : head;
    });
    sections.push(`Workers:\n${workerLines.join("\n")}`);
  }
  if (posts.length > 0) {
    const postLines = posts.map(
      (post) =>
        `#${post.id} [${post.from} -> ${post.to.map((t) => `@${t}`).join(", ")}]: ${singleLine(post.message, 120)}`,
    );
    sections.push(`Recent board posts:\n${postLines.join("\n")}`);
  }
  return sections.join("\n\n");
}

export function formatRosterSection(
  snapshots: readonly Pick<WorkerSnapshot, "name" | "role" | "state">[],
  rolesPrompt?: string,
): string {
  const guidance = [
    "You are coordinating a worker swarm over a shared message board:",
    '- Do lightweight read-only orientation first when needed to split clean, non-overlapping scopes, then spawn workers with `swarm({ action: "add", name, role?, brief })`.',
    '- Reuse \'waiting\' workers or coordinate \'working\' workers by posting on the shared board with `swarm({ action: "post", to: ["<worker>"], message })` (or `to: ["all"]`) instead of spawning duplicates.',
    "- Workers can collaborate directly with one another and with `@coordinator` on the board via `swarm_post`. Do not poll `status` in a loop; board updates wake you automatically when `@coordinator` is addressed or all workers settle into `waiting`.",
    '- Stop unneeded workers with `swarm({ action: "kill", name })` (or `name: "all"`).',
  ];
  const rosterBlock =
    snapshots.length === 0
      ? "Active workers: none."
      : `Active workers:\n${snapshots
          .map(({ name, role, state }) => `- ${name}${role ? ` (${role})` : ""} [${state}]`)
          .join("\n")}`;
  const adaptedRoles = rolesPrompt
    ? rolesPrompt.replace("pass `role` to `subagent`", "pass `role` to `swarm` `add`")
    : undefined;
  return [guidance.join("\n"), rosterBlock, ...(adaptedRoles ? [adaptedRoles] : [])].join("\n\n");
}

export function formatWorkerSection(workerName: string): string {
  return [
    `You are swarm worker "@${workerName}" collaborating on a shared message board.`,
    '- Call `swarm_post({ to: ["..."], message })` to share findings, ask questions, or coordinate interface changes with `@coordinator`, peer workers named on the board, or `"all"`. `swarm_post` validates recipients against the live roster and reports currently active targets.',
    "- Stay within your assigned scope and avoid overlapping file edits with peer workers.",
    `- When your current step is complete or you need a reply, post with \`swarm_post\` and end your turn; your session stays warm in \`waiting\` and wakes automatically when \`@${workerName}\` is addressed.`,
  ].join("\n");
}
