import { boundedUtf8, record } from "../../../shared/agents/payload.ts";
import { SWARM_TOOL_NAME } from "../../../shared/agents/session.ts";
import { singleLine } from "../../../shared/agents/text.ts";
import {
  MAX_MESSAGE_BYTES,
  type ManagedChildHandle,
  type ManagedSpawnRequest,
  type Result,
} from "../../subagents/src/bridge.ts";
import {
  type BoardPost,
  type BoardUpdateDetails,
  isWorkerFailure,
  MAX_AUTONOMOUS_POSTS,
  MAX_BOARD_POSTS,
  MAX_BRIEF_INPUT_BYTES,
  MAX_CONCURRENT_WORKERS,
  MAX_POST_INPUT_BYTES,
  MAX_STATUS_POSTS,
  normalizeTargetName,
  RESERVED_WORKER_NAMES,
  SWARM_NOTIFICATION_TYPE,
  SWARM_POST_TOOL_NAME,
  SWARM_WORKER_ENV,
  type SwarmPostOutput,
  validateWorkerName,
  type WorkerSnapshot,
  type WorkerState,
} from "./protocol.ts";

interface WorkerRecord {
  name: string;
  role?: string;
  briefPost: BoardPost;
  state: WorkerState;
  cycleStartedAt: number;
  lastDeliveredPostId: number;
  postedInCycle: boolean;
  flushing: boolean;
  pendingWake: boolean;
  startupAbort: AbortController;
  startupDone: Promise<void>;
  handle?: ManagedChildHandle;
}

export interface SwarmBoardOptions {
  swarmExtensionPath: string;
  maxConcurrent?: number;
  onUpdate: () => void;
  onCoordinatorWake: () => void;
}

function isLiveWorker(worker: WorkerRecord): boolean {
  return worker.state !== "killed";
}

function snapshot(worker: WorkerRecord, now: number): WorkerSnapshot {
  return {
    name: worker.name,
    ...(worker.role ? { role: worker.role } : {}),
    state: worker.state,
    elapsedMs: Math.max(0, now - worker.cycleStartedAt),
    briefSummary: singleLine(worker.briefPost.message, 100),
  };
}

function postHeader(post: BoardPost): string {
  const targets = post.to.map((name) => `@${name}`).join(", ");
  return `#${post.id} [${post.from} -> ${targets}]`;
}

export function formatPostPreview(post: BoardPost): string {
  return `${postHeader(post)}: ${singleLine(post.message, 120)}`;
}

export function formatPostBlock(post: BoardPost): string {
  return `${postHeader(post)}\n${post.message}`;
}

export class SwarmBoard {
  private readonly workers = new Map<string, WorkerRecord>();
  private readonly stopping = new Set<Promise<void>>();
  private readonly posts: BoardPost[] = [];
  private readonly options: SwarmBoardOptions;
  private readonly maxConcurrent: number;
  private nextPostId = 1;
  private coordinatorLastSeenId = 0;
  private autonomousPosts = 0;
  private peerWakePaused = false;
  private closed = false;
  private closePromise?: Promise<string[]>;

  constructor(options: SwarmBoardOptions) {
    this.options = options;
    this.maxConcurrent = options.maxConcurrent ?? MAX_CONCURRENT_WORKERS;
  }

  liveWorkerNames(): string[] {
    return [...this.workers.keys()];
  }

  counts(): { working: number; waiting: number } {
    let working = 0;
    let waiting = 0;
    for (const worker of this.workers.values()) {
      if (worker.state === "waiting") waiting++;
      else working++;
    }
    return { working, waiting };
  }

  snapshots(now = Date.now()): WorkerSnapshot[] {
    return [...this.workers.values()].map((worker) => snapshot(worker, now));
  }

  get isPeerWakePaused(): boolean {
    return this.peerWakePaused;
  }

  // The original brief identifies this assignment even during startup or after history eviction.
  inspectorWorkers(now = Date.now()) {
    return [...this.workers.values()].map((worker) => ({
      ...snapshot(worker, now),
      brief: worker.briefPost,
    }));
  }

  recentPosts(limit = MAX_STATUS_POSTS): BoardPost[] {
    return this.posts.slice(-limit);
  }

  resolveTargets(from: string, rawTargets: readonly string[] | undefined): string[] {
    const liveWorkers = this.liveWorkerNames();
    const isCoord = from === "coordinator";
    if (isCoord && liveWorkers.length === 0) {
      throw new Error('No active swarm workers. Spawn a worker with action "add" first.');
    }
    const validTargets = isCoord
      ? liveWorkers
      : ["coordinator", ...liveWorkers.filter((name) => name !== from)];
    const hint = isCoord
      ? `Active workers: ${liveWorkers.join(", ")} (or "all").`
      : `Active targets: ${[...validTargets, "all"].join(", ")}.`;

    if (!rawTargets || rawTargets.length === 0) {
      throw new Error(`Parameter 'to' must contain at least one recipient name. ${hint}`);
    }
    const resolved = new Set<string>();
    for (const raw of rawTargets) {
      const target = normalizeTargetName(raw);
      if (!target) throw new Error(`Recipient names in 'to' must be nonempty. ${hint}`);
      if (/[\s,]/u.test(target)) {
        throw new Error(
          `Invalid recipient "${raw.trim()}"; pass each target as a separate item in 'to'. ${hint}`,
        );
      }
      if (target === "all") {
        for (const member of validTargets) resolved.add(member);
      } else if (target === from) {
        if (isCoord) {
          throw new Error(
            `Coordinator cannot target "coordinator". Active workers: ${liveWorkers.join(", ")}.`,
          );
        }
      } else if (!validTargets.includes(target)) {
        throw new Error(
          `Unknown or inactive ${isCoord ? "worker" : "target"} "${target}". ${hint}`,
        );
      } else {
        resolved.add(target);
      }
    }
    if (resolved.size === 0) {
      throw new Error(
        `Worker "${from}" cannot post only to itself. Active targets: ${validTargets.join(", ")}.`,
      );
    }
    return [...resolved];
  }

  async add(
    spawn: (request: ManagedSpawnRequest, signal: AbortSignal) => Promise<ManagedChildHandle>,
    params: { name: string | undefined; role?: string; brief: string | undefined },
    signal?: AbortSignal,
  ): Promise<{ name: string; role?: string; postId: number; body: string }> {
    if (this.closed) throw new Error("The owning session has ended.");
    const name = validateWorkerName(params.name);
    const brief = params.brief?.trim() ?? "";
    if (!brief || Buffer.byteLength(brief, "utf8") > MAX_BRIEF_INPUT_BYTES) {
      throw new Error(`Worker brief must be nonempty and at most ${MAX_BRIEF_INPUT_BYTES} bytes.`);
    }
    const existing = this.workers.get(name);
    if (existing) {
      throw new Error(
        `Worker "${name}" already exists (${existing.state}). Use action "post" with to: ["${name}"] to message it instead of spawning a duplicate.`,
      );
    }
    if (this.workers.size >= this.maxConcurrent) {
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

    // Reserve the delivery cursor now, but only commit the brief after startup succeeds.
    const briefPost = this.createPost("coordinator", [name], "brief", brief);
    const worker: WorkerRecord = {
      name,
      ...(roleHint ? { role: roleHint } : {}),
      briefPost,
      state: "starting",
      cycleStartedAt: Date.now(),
      lastDeliveredPostId: briefPost.id,
      postedInCycle: false,
      flushing: false,
      pendingWake: false,
      startupAbort,
      startupDone,
    };
    this.workers.set(name, worker);

    const initialTask = this.buildInitialWorkerTask(name, briefPost);
    this.resumeCoordinatorBudget();
    this.options.onUpdate();

    try {
      const handle = await spawn(
        {
          task: initialTask,
          ...(roleHint ? { role: roleHint } : {}),
          extraExtensions: [this.options.swarmExtensionPath],
          includeTools: [SWARM_POST_TOOL_NAME],
          omitTools: [SWARM_TOOL_NAME],
          env: { [SWARM_WORKER_ENV]: name },
          usageKind: "swarm",
          usageNote: roleHint ? `${name} (${roleHint})` : name,
          onIdle: (result) => this.handleWorkerIdle(worker, result),
          onExit: (result) => this.handleWorkerExit(worker, result),
          onExtensionCall: (payload) => this.handleWorkerCall(worker, payload),
        },
        combinedSignal,
      );
      // Retirement waits for startupDone and owns cancellation, even across spawn handoff.
      worker.handle = handle;
      if (this.closed || worker.state === "killed") {
        throw new Error(
          this.closed
            ? "The owning session ended during worker startup."
            : `Worker "${name}" was killed during startup.`,
        );
      }
      if (signal?.aborted) {
        void this.retireWorker(worker).catch(() => {});
        signal.throwIfAborted();
      }
      this.retainPost(briefPost);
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
        body: briefPost.message,
      };
    } catch (error) {
      if (this.workers.get(name) === worker) {
        this.workers.delete(name);
      }
      this.wakeCoordinatorIfReady();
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
    const post = this.appendPost("coordinator", to, "post", message);
    this.resumeCoordinatorBudget();
    this.wakeTargets(to);
    this.options.onUpdate();
    return post;
  }

  private wakeTargets(to: readonly string[]): void {
    for (const name of to) {
      const worker = this.workers.get(name);
      if (worker) void this.flushToWorker(worker);
    }
  }

  private retireWorker(worker: WorkerRecord): Promise<void> {
    worker.state = "killed";
    if (this.workers.get(worker.name) === worker) {
      this.workers.delete(worker.name);
    }
    const stopping = worker.startupDone.then(async () => {
      await worker.handle?.cancel();
    });
    const settled = stopping
      .catch(() => {})
      .finally(() => {
        this.stopping.delete(settled);
      });
    this.stopping.add(settled);
    worker.startupAbort.abort();
    return stopping;
  }

  private async stopAll(): Promise<string[]> {
    const names = this.liveWorkerNames();
    for (const worker of this.workers.values()) void this.retireWorker(worker).catch(() => {});
    if (!this.closed) this.options.onUpdate();
    await Promise.all(this.stopping);
    return names;
  }

  async kill(rawName: string | undefined): Promise<string[]> {
    const normalized = normalizeTargetName(rawName ?? "");
    if (!normalized) {
      throw new Error("Worker 'name' (or 'all') is required for action 'kill'.");
    }
    if (normalized === "all") {
      const killed = await this.stopAll();
      this.wakeCoordinatorIfReady();
      return killed;
    }
    if (RESERVED_WORKER_NAMES.has(normalized)) {
      throw new Error(`Cannot kill reserved name "${normalized}".`);
    }
    const name = validateWorkerName(normalized);
    const worker = this.workers.get(name);
    if (!worker) throw new Error(`Unknown worker "${name}".`);
    const stopping = this.retireWorker(worker);
    this.options.onUpdate();
    try {
      await stopping;
    } finally {
      this.wakeCoordinatorIfReady();
    }
    return [name];
  }

  closeAll(): Promise<string[]> {
    if (!this.closePromise) {
      this.closed = true;
      this.closePromise = this.stopAll().finally(() => this.options.onUpdate());
    }
    return this.closePromise;
  }

  hasPendingCoordinatorUpdate(options?: { includeProgress?: boolean }): boolean {
    if (this.closed) return false;
    const includeProgress = options?.includeProgress || !this.isAnyWorkerBusy();
    return this.posts.some(
      (post) => this.isUnreadForCoordinator(post) && (includeProgress || isWorkerFailure(post)),
    );
  }

  takePendingCoordinatorUpdate(options?: { includeProgress?: boolean }):
    | {
        customType: string;
        content: string;
        details: BoardUpdateDetails;
      }
    | undefined {
    if (!this.hasPendingCoordinatorUpdate(options)) {
      return undefined;
    }
    // A failure changes when the batch is delivered, not which posts it contains.
    const unseen = this.consumeUnseenForCoordinator();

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

  consumeStatus(now = Date.now()): {
    workers: WorkerSnapshot[];
    posts: BoardPost[];
    text: string;
  } {
    const workers = this.snapshots(now);
    const posts = this.recentPosts();
    const unseen = this.closed ? [] : this.consumeUnseenForCoordinator();
    const previews = posts.filter((post) => !unseen.includes(post));
    const base = formatStatusReport(workers, previews);
    const text =
      unseen.length === 0
        ? base
        : `${base}\n\nUnseen board posts:\n\n${unseen.map(formatPostBlock).join("\n\n")}`;
    return { workers, posts, text };
  }

  private isUnreadForCoordinator(post: BoardPost): boolean {
    return post.id > this.coordinatorLastSeenId && post.from !== "coordinator";
  }

  private consumeUnseenForCoordinator(): BoardPost[] {
    const unseen = this.posts.filter((post) => this.isUnreadForCoordinator(post));
    const latestId = this.posts.at(-1)?.id ?? this.coordinatorLastSeenId;
    this.coordinatorLastSeenId = Math.max(this.coordinatorLastSeenId, latestId);
    return unseen;
  }

  private resumeCoordinatorBudget(): void {
    const wasPaused = this.peerWakePaused;
    this.autonomousPosts = 0;
    this.peerWakePaused = false;
    if (!wasPaused) return;
    for (const worker of this.workers.values()) {
      if (isLiveWorker(worker) && (worker.pendingWake || this.hasUnseenTargetedPosts(worker))) {
        void this.flushToWorker(worker);
      }
    }
  }

  private validatePostBody(rawMessage: string | undefined): string {
    const message = rawMessage?.trim() ?? "";
    if (!message || Buffer.byteLength(message, "utf8") > MAX_POST_INPUT_BYTES) {
      throw new Error(`Board message must be nonempty and at most ${MAX_POST_INPUT_BYTES} bytes.`);
    }
    return message;
  }

  private hasPendingTarget(post: BoardPost): boolean {
    return post.to.some((name) => {
      if (name === "coordinator") return post.id > this.coordinatorLastSeenId;
      const worker = this.workers.get(name);
      return worker !== undefined && post.id > worker.lastDeliveredPostId;
    });
  }

  private createPost(
    from: string,
    to: string[],
    kind: BoardPost["kind"],
    message: string,
  ): BoardPost {
    return {
      id: this.nextPostId++,
      from,
      to,
      kind,
      message,
      timestamp: Date.now(),
    };
  }

  private appendPost(
    from: string,
    to: string[],
    kind: "post" | "notice",
    message: string,
  ): BoardPost {
    const post = this.createPost(from, to, kind, message);
    this.retainPost(post);
    return post;
  }

  private retainPost(post: BoardPost): void {
    // A brief can precede posts published while its worker was starting.
    const position = this.posts.findLastIndex((p) => p.id < post.id) + 1;
    this.posts.splice(position, 0, post);
    if (this.posts.length > MAX_BOARD_POSTS) {
      // Keep the recent status window intact. If every older post is pending, expire the oldest.
      const recentStart = this.posts.length - MAX_STATUS_POSTS;
      const index = this.posts.findIndex((p, i) => i < recentStart && !this.hasPendingTarget(p));
      this.posts.splice(Math.max(0, index), 1);
    }
  }

  private buildInitialWorkerTask(workerName: string, briefPost: BoardPost): string {
    return `Swarm board assignment for @${workerName}:\n\n${formatPostBlock(briefPost)}`;
  }

  private handleWorkerCall(worker: WorkerRecord, payload: unknown): SwarmPostOutput {
    if (this.closed || !isLiveWorker(worker)) {
      throw new Error(`Worker "${worker.name}" is no longer active.`);
    }
    if (
      !record(payload) ||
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

    if (!this.peerWakePaused && this.autonomousPosts > MAX_AUTONOMOUS_POSTS) {
      this.peerWakePaused = true;
      this.appendPost(
        "system",
        ["coordinator"],
        "notice",
        `Workers exchanged ${MAX_AUTONOMOUS_POSTS} autonomous board posts without coordinator input; pausing automatic worker-to-worker wakeups for coordinator review.`,
      );
    } else if (!this.peerWakePaused) {
      this.wakeTargets(to);
    }
    this.options.onUpdate();
    return { id: post.id, to, activeTargets };
  }

  private handleWorkerIdle(worker: WorkerRecord, result: Result): void {
    if (this.closed || !isLiveWorker(worker)) return;
    const hadPost = worker.postedInCycle;
    worker.state = "waiting";

    if (!hadPost) {
      const autoBody = boundedUtf8(
        result.report.trim() || "(Completed turn without text output.)",
        MAX_POST_INPUT_BYTES,
      );
      this.appendPost(worker.name, ["coordinator"], "post", autoBody);
    }

    if (!this.peerWakePaused && (worker.pendingWake || this.hasUnseenTargetedPosts(worker))) {
      void this.flushToWorker(worker);
    } else {
      this.wakeCoordinatorIfReady();
    }
    this.options.onUpdate();
  }

  private handleWorkerExit(worker: WorkerRecord, result: Result): void {
    if (this.closed || !isLiveWorker(worker)) return;
    worker.state = "killed";
    delete worker.handle;
    if (this.workers.get(worker.name) === worker) {
      this.workers.delete(worker.name);
    }
    const summary = boundedUtf8(
      result.report.trim() || `Worker "${worker.name}" exited (${result.status}).`,
      MAX_POST_INPUT_BYTES,
    );
    this.retainPost({
      ...this.createPost(
        "system",
        ["coordinator"],
        "notice",
        `Worker "${worker.name}" exited (${result.status}):\n${summary}`,
      ),
      exitStatus: result.status,
    });
    this.wakeCoordinatorIfReady();
    this.options.onUpdate();
  }

  private isUnreadForWorker(worker: WorkerRecord, post: BoardPost): boolean {
    return (
      post.id > worker.lastDeliveredPostId &&
      post.from !== worker.name &&
      post.to.includes(worker.name)
    );
  }

  private hasUnseenTargetedPosts(worker: WorkerRecord): boolean {
    return this.posts.some((post) => this.isUnreadForWorker(worker, post));
  }

  private isAnyWorkerBusy(): boolean {
    for (const worker of this.workers.values()) {
      if (worker.state === "starting" || worker.state === "working" || worker.flushing) {
        return true;
      }
    }
    return false;
  }

  private wakeCoordinatorIfReady(): void {
    if (this.hasPendingCoordinatorUpdate()) {
      this.options.onCoordinatorWake();
    }
  }

  private async flushToWorker(worker: WorkerRecord): Promise<void> {
    if (this.closed || !isLiveWorker(worker) || this.peerWakePaused) return;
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
      while (!this.closed && isLiveWorker(worker) && worker.handle && !this.peerWakePaused) {
        worker.pendingWake = false;
        const unseen = this.posts.filter((post) => this.isUnreadForWorker(worker, post));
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
      this.wakeCoordinatorIfReady();
    }
  }
}

export function formatStatusReport(
  snapshots: readonly WorkerSnapshot[],
  posts: readonly BoardPost[],
  active = false,
): string {
  if (snapshots.length === 0 && posts.length === 0) {
    return active
      ? "Swarm mode active (no workers running). Run /swarm stop to exit."
      : "No swarm workers active.";
  }
  const sections: string[] = [];
  if (snapshots.length === 0) {
    sections.push("Workers: none active.");
  } else {
    const workerLines = snapshots.map((item) => {
      const roleTag = item.role ? `, role: ${item.role}` : "";
      return `- ${item.name} [${item.state}${roleTag}]: ${item.briefSummary}`;
    });
    sections.push(`Workers:\n${workerLines.join("\n")}`);
  }
  if (posts.length > 0) {
    const postLines = posts.map(formatPostPreview);
    sections.push(`Recent board posts:\n${postLines.join("\n")}`);
  }
  return sections.join("\n\n");
}

export function formatRosterSection(
  snapshots: readonly Pick<WorkerSnapshot, "name" | "role" | "state">[],
  rolesPrompt?: string,
): string {
  const rosterBlock =
    snapshots.length === 0
      ? "Active swarm workers: none."
      : `Active swarm workers:\n${snapshots
          .map(({ name, role, state }) => `- ${name}${role ? ` (${role})` : ""} [${state}]`)
          .join("\n")}`;
  return [rosterBlock, ...(rolesPrompt ? [rolesPrompt] : [])].join("\n\n");
}

export function formatWorkerSection(workerName: string): string {
  return [
    `You are swarm worker "@${workerName}" collaborating with @coordinator and peer workers on a shared board.`,
    "Finish focused assignments, including verification, in one cycle. For larger assignments, deliver one meaningful, verifiable milestone at a time.",
    "Coordinate shared interfaces directly with peers via swarm_post. If you need input, ask the relevant member and continue independent work instead of polling.",
    "When you finish a task or milestone, or cannot proceed, use swarm_post to report results, verification, and any remaining work or blockers to @coordinator. In the same post, address any peers who need to act.",
    "After the handoff, end your turn without repeating it in assistant text. You keep your assignment and context while waiting for the next post addressed to you.",
  ].join("\n");
}
