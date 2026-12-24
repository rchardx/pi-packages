import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { boundedUtf8, record } from "../../../shared/agents/payload.ts";
import {
  formatIncompleteReport,
  formatPartialProgress,
  MAX_REPORT_BYTES,
  type Progress,
} from "./activity.ts";
import { CHILD_ENV, type DeliveryAck, type Result, type Status } from "./bridge.ts";
import { DEADLINE_MS, type RoleThinkingLevel } from "./config.ts";
import {
  type ChildConfig,
  isModelUsage,
  isProgress,
  isResult,
  type MessageEnvelope,
  type ModelUsage,
  type ParentToChildMessage,
} from "./protocol.ts";

const STARTUP_MS = 90_000;
const DELIVERY_ACK_MS = 30_000;
const STOP_GRACE_MS = 2_000;

export interface Launch {
  role?: string;
  instructions?: string;
  cwd: string;
  provider: string;
  model: string;
  modelConfig?: { api: string; baseUrl: string };
  thinking?: RoleThinkingLevel;
  trusted: boolean;
  extensions: string[];
  /** Direct model exposure, restored after the CLI registers the allowed tools. */
  activeTools: string[];
  /** Active and indirectly callable tools that must be registered before the first prompt. */
  requiredTools: string[];
  /**
   * CLI `--tools` allowlist entries (`[]` passes `--no-tools`; `undefined` omits `--tools` so Pi
   * registers all non-excluded tools, including pending namespaces).
   */
  allowedTools?: string[];
  cliFlags?: string[];
  deadlineMs?: number;
  keepAlive?: boolean;
  managed?: boolean;
  env?: Record<string, string>;
  task: string;
}

const GROUP_POLL_MS = 20;
const POST_KILL_POLLS = 10;

let cachedPiCliPath: string | undefined;

function resolvePiCliPath(): string {
  if (!cachedPiCliPath) {
    const packageDir = getPackageDir();
    const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as {
      bin: { pi: string };
    };
    cachedPiCliPath = resolve(packageDir, manifest.bin.pi);
  }
  return cachedPiCliPath;
}

export type CancelClaim =
  { accepted: true; done: Promise<Result> } | { accepted: false; reason: "stopping" | "finished" };

export interface ExecutionBudget {
  readonly startedAt: number;
  readonly deadlineMs: number;
}

export interface Execution {
  readonly budget: ExecutionBudget;
  readonly progress: Progress | undefined;
  ready: Promise<void>;
  done: Promise<Result>;
  run(): void;
  deliver(envelope: MessageEnvelope): Promise<DeliveryAck>;
  /** Claims cancellation when the child is still running; reports why otherwise. */
  tryCancel(): CancelClaim;
  cancel(): Promise<Result>;
}

export interface RunnerOptions {
  command?: string;
  args?: string[];
  startupMs?: number;
  deadlineMs?: number;
  graceMs?: number;
  /** Hands a child's message to the root session; throws when it cannot be accepted. */
  onSend?: (message: string) => void;
  /** The execution's validated progress snapshot changed. */
  onProgress?: () => void;
  /** Records model-attributed usage emitted by the child process. */
  onUsage?: (usage: ModelUsage) => void;
  /** Invoked each time a keepAlive child finishes an active cycle and enters waiting. */
  onIdle?: (result: Result) => void;
  /** Handles structured IPC requests from managed child extensions. */
  onExtensionCall?: (payload: unknown) => Promise<unknown> | unknown;
}

export function startChild(launch: Launch, options: RunnerOptions = {}): Execution {
  const childConfig: ChildConfig = {
    ...(launch.role !== undefined ? { role: launch.role } : {}),
    ...(launch.instructions !== undefined ? { instructions: launch.instructions } : {}),
    requiredTools: launch.requiredTools,
    activeTools: launch.activeTools,
    provider: launch.provider,
    model: launch.model,
    ...(launch.modelConfig !== undefined ? { modelConfig: launch.modelConfig } : {}),
    keepAlive: launch.keepAlive === true,
    managed: launch.managed === true,
  };
  const args = options.args ?? [
    resolvePiCliPath(),
    "--mode",
    "json",
    "--no-session",
    "--no-prompt-templates",
    "--no-themes",
    launch.trusted ? "--approve" : "--no-approve",
    "--provider",
    launch.provider,
    "--model",
    launch.model,
    ...(launch.thinking !== undefined ? ["--thinking", launch.thinking] : []),
    ...(launch.allowedTools === undefined
      ? []
      : launch.allowedTools.length > 0
        ? ["--tools", launch.allowedTools.join(",")]
        : ["--no-tools"]),
    ...(launch.cliFlags ?? []),
    ...launch.extensions.flatMap((path) => ["-e", path]),
    "-e",
    fileURLToPath(new URL("./child.ts", import.meta.url)),
  ];
  const child = spawn(options.command ?? process.execPath, args, {
    cwd: launch.cwd,
    env: { ...process.env, ...launch.env, [CHILD_ENV]: "1" },
    stdio: ["pipe", "pipe", "pipe", "ipc"],
    detached: true,
  });
  let readyResolve: () => void = () => {};
  let readyReject: (error: Error) => void = () => {};
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  // Cancellation may settle startup before its caller has installed a handler.
  void ready.catch(() => {});
  let doneResolve: (result: Result) => void = () => {};
  const done = new Promise<Result>((resolve) => {
    doneResolve = resolve;
  });
  let result: Result | undefined;
  let progress: Progress | undefined;
  let reason: { status: Status; report: string } | undefined;
  let stderr = "";
  let exited = false;
  let settled = false;
  let started = false;
  let force: NodeJS.Timeout | undefined;
  let forceKilled = false;
  let groupTerminating = false;
  const pendingDeliveries = new Map<string, (ack: DeliveryAck) => void>();

  const failPendingDeliveries = () => {
    for (const resolveAck of pendingDeliveries.values()) {
      resolveAck({ accepted: false, reason: "unconfirmed" });
    }
  };

  const kill = (signal: NodeJS.Signals) => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (!record(error) || (error.code !== "ESRCH" && error.code !== "EPERM")) throw error;
    }
  };
  const isGroupAlive = (): boolean => {
    if (!child.pid) return false;
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch (error) {
      if (record(error) && (error.code === "ESRCH" || error.code === "EPERM")) return false;
      throw error;
    }
  };
  const terminateGroup = () => {
    if (groupTerminating) return;
    groupTerminating = true;
    kill("SIGTERM");
    force = setTimeout(() => {
      force = undefined;
      forceKilled = true;
      kill("SIGKILL");
    }, options.graceMs ?? STOP_GRACE_MS);
  };
  const stop = (status: Status, report: string): boolean => {
    if (settled || exited || reason) return false;
    reason = { status, report };
    failPendingDeliveries();
    readyReject(new Error(report));
    terminateGroup();
    return true;
  };
  const startup = setTimeout(
    () => stop("timed_out", "Child startup timed out."),
    options.startupMs ?? STARTUP_MS,
  );
  const budget = {
    startedAt: Date.now(),
    deadlineMs: options.deadlineMs ?? launch.deadlineMs ?? DEADLINE_MS,
  };
  let deadline: NodeJS.Timeout | undefined;
  const clearDeadline = () => {
    if (!deadline) return;
    clearTimeout(deadline);
    deadline = undefined;
  };
  const armDeadline = () => {
    clearDeadline();
    deadline = setTimeout(
      () => stop("timed_out", "Child execution deadline exceeded."),
      budget.deadlineMs,
    );
  };
  if (!launch.keepAlive) armDeadline();
  const send = (message: ParentToChildMessage) => {
    if (!child.connected) return;
    child.send(message, (error) => {
      if (error) stop("failed", "Child IPC delivery failed.");
    });
  };
  child.on("message", (message: unknown) => {
    if (!record(message) || settled) return;
    if (message.type === "usage") {
      if (isModelUsage(message.usage)) {
        try {
          options.onUsage?.(message.usage);
        } catch {
          // Caller accounting errors must not crash the parent process.
        }
      }
      return;
    }
    if (message.type === "progress") {
      if (isProgress(message.progress)) {
        progress = message.progress;
        options.onProgress?.();
      }
      return;
    }
    if (message.type === "result") {
      failPendingDeliveries();
      if (isResult(message.result)) result = message.result;
      else if (!stop("failed", "Invalid child result.")) {
        reason ??= { status: "failed", report: "Invalid child result." };
      }
      return;
    }
    if (reason || exited) return;
    switch (message.type) {
      case "hello":
        send({ type: "configure", config: childConfig });
        break;
      case "idle":
        if (launch.keepAlive && isResult(message.result)) {
          clearDeadline();
          progress = undefined;
          options.onIdle?.(message.result);
        }
        break;
      case "active":
        if (launch.keepAlive) {
          progress = undefined;
          armDeadline();
        }
        break;
      case "extension_call":
        if (typeof message.requestId === "string") {
          const requestId = message.requestId;
          void Promise.resolve()
            .then(() => {
              if (!options.onExtensionCall) {
                throw new Error("Managed extension IPC handler is unavailable.");
              }
              return options.onExtensionCall(message.payload);
            })
            .then(
              (data) => send({ type: "extension_result", requestId, data }),
              (cause: unknown) =>
                send({
                  type: "extension_result",
                  requestId,
                  error: cause instanceof Error ? cause.message : String(cause),
                }),
            );
        }
        break;
      case "ready":
        clearTimeout(startup);
        readyResolve();
        break;
      case "startup_error":
        stop(
          "failed",
          boundedUtf8(
            typeof message.error === "string" ? message.error : "Child startup failed.",
            MAX_REPORT_BYTES,
          ),
        );
        break;
      case "delivery_ack":
        if (typeof message.deliveryId === "string") {
          const resolveAck = pendingDeliveries.get(message.deliveryId);
          if (message.accepted === true) {
            resolveAck?.({ accepted: true });
          } else {
            resolveAck?.({
              accepted: false,
              reason: message.reason === "queue_full" ? "queue_full" : "finished",
            });
          }
        }
        break;
      case "send":
        if (typeof message.requestId === "string" && typeof message.message === "string") {
          let error: string | undefined;
          try {
            if (!options.onSend) throw new Error("Agent messaging is unavailable.");
            options.onSend(message.message);
          } catch (cause) {
            error = cause instanceof Error ? cause.message : String(cause);
          }
          send({
            type: "send_result",
            requestId: message.requestId,
            ...(error !== undefined ? { error } : {}),
          });
        }
        break;
    }
  });
  child.on("disconnect", failPendingDeliveries);
  // Drain JSON progress without storing transcripts. Reports use the IPC channel.
  child.stdout?.resume();
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = boundedUtf8(stderr + chunk.toString("utf8"), 4096);
  });
  child.stdin?.on("error", () => stop("failed", "Child input pipe closed."));
  child.on("error", (error) => {
    stop("failed", boundedUtf8(error.message, MAX_REPORT_BYTES));
  });
  child.on("exit", () => {
    exited = true;
    failPendingDeliveries();
    clearTimeout(startup);
    clearDeadline();
    if (isGroupAlive()) terminateGroup();
  });
  child.on("close", (code) => {
    settled = true;
    failPendingDeliveries();
    clearTimeout(startup);
    clearDeadline();
    const detail = stderr.trim();
    readyReject(
      new Error(
        reason?.report ??
          boundedUtf8(
            detail
              ? `Child exited before startup (exit ${code}).\n${detail}`
              : `Child exited before startup (exit ${code}).`,
            MAX_REPORT_BYTES,
          ),
      ),
    );
    const requests = result?.requests ?? progress?.requests ?? 0;
    const tokens = result?.tokens ?? progress?.tokens ?? 0;
    let finalResult: Result;
    if (reason) {
      // A result sent during the grace window supplies the final counts only: its report
      // carries the child's own headline, which would duplicate this one.
      finalResult = {
        status: reason.status,
        report: formatIncompleteReport(reason.report, formatPartialProgress(progress)),
        requests,
        tokens,
      };
    } else if (code === 0 && result) {
      finalResult = result;
    } else {
      const crashHeadline = detail
        ? `Child exited without successful teardown (exit ${code}).\n${detail}`
        : `Child exited without successful teardown (exit ${code}).`;
      finalResult = {
        status: "failed",
        report: formatIncompleteReport(crashHeadline, formatPartialProgress(progress)),
        requests,
        tokens,
      };
    }
    if (!isGroupAlive()) {
      clearTimeout(force);
      doneResolve(finalResult);
      return;
    }
    let postKillPolls = 0;
    const pollGroup = () => {
      if (!isGroupAlive()) {
        clearTimeout(force);
        doneResolve(finalResult);
        return;
      }
      if (forceKilled) {
        kill("SIGKILL");
        if (++postKillPolls >= POST_KILL_POLLS) {
          doneResolve(finalResult);
          return;
        }
      }
      setTimeout(pollGroup, GROUP_POLL_MS);
    };
    setTimeout(pollGroup, GROUP_POLL_MS);
  });
  const tryCancel = (): CancelClaim => {
    if (stop("cancelled", "Cancelled; existing filesystem changes were not reverted.")) {
      return { accepted: true, done };
    }
    return {
      accepted: false,
      reason: !settled && reason !== undefined ? "stopping" : "finished",
    };
  };
  child.stdin?.end(`Delegated task:\n\n${launch.task}`);
  return {
    ready,
    done,
    budget,
    get progress() {
      if (!reason && !result && !exited && !settled) return progress;
      // While teardown drains, keep ordinary inspector counts but not stale tool activity.
      if (launch.managed) return undefined;
      const usage = result ?? progress;
      return usage && { requests: usage.requests, tokens: usage.tokens };
    },
    run() {
      if (!started && !settled && !exited && !reason) {
        started = true;
        if (launch.keepAlive) armDeadline();
        send({ type: "run" });
      }
    },
    deliver(envelope: MessageEnvelope): Promise<DeliveryAck> {
      if (settled || exited || reason || result || !child.connected) {
        return Promise.resolve({ accepted: false, reason: "finished" });
      }
      const deliveryId = randomUUID();
      return new Promise<DeliveryAck>((resolve) => {
        // Waiting workers have no execution deadline. Bound receipt, not processing.
        const timer = setTimeout(() => {
          stop("failed", `Child did not acknowledge IPC delivery in ${DELIVERY_ACK_MS / 1000}s.`);
        }, DELIVERY_ACK_MS);
        pendingDeliveries.set(deliveryId, (ack) => {
          clearTimeout(timer);
          pendingDeliveries.delete(deliveryId);
          resolve(ack);
        });
        // A write error can race a terminal result. Only settle the outstanding delivery.
        child.send({ type: "deliver", deliveryId, envelope }, (error) => {
          if (error) {
            pendingDeliveries.get(deliveryId)?.({ accepted: false, reason: "unconfirmed" });
          }
        });
      });
    },
    tryCancel,
    cancel() {
      tryCancel();
      return done;
    },
  };
}
