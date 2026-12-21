import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";

/** Concurrent background jobs allowed per session. */
export const MAX_JOBS = 16;
/** Sanitized UTF-8 bytes retained in memory per background job. */
export const TAIL_BYTES = 64 * 1024;

type VtState = "ground" | "esc" | "esc_int" | "csi" | "osc" | "osc_esc" | "dcs" | "dcs_esc";

export interface VtSanitizer {
  isGround(): boolean;
  push(chunk: string): string;
  reset(): void;
}

/**
 * Stateful DEC VT500 / ECMA-48 sanitizer for decoded UTF-8 text that strips
 * 7-bit escape/control sequences and Unicode C0/C1 controls across arbitrary
 * stream chunk boundaries while preserving tabs/newlines and normalizing CR/CRLF.
 */
export function createVtSanitizer(): VtSanitizer {
  let state: VtState = "ground";
  let pendingCr = false;

  return {
    isGround() {
      return state === "ground" && !pendingCr;
    },
    reset() {
      state = "ground";
      pendingCr = false;
    },
    push(chunk: string): string {
      let out = "";
      const emitWhitespace = (code: number) => {
        if (code === 0x0d) {
          pendingCr = true;
          out += "\n";
        } else if (code === 0x0a) {
          if (pendingCr) pendingCr = false;
          else out += "\n";
        } else if (code === 0x09) {
          pendingCr = false;
          out += "\t";
        }
      };
      const emitChar = (ch: string) => {
        pendingCr = false;
        out += ch;
      };

      for (let i = 0; i < chunk.length; ) {
        if (state === "ground" && !pendingCr) {
          let end = i;
          while (end < chunk.length) {
            const unit = chunk.charCodeAt(end);
            if ((unit >= 0x20 && unit <= 0x7e) || unit === 0x09 || unit === 0x0a || unit >= 0xa0) {
              end++;
            } else {
              break;
            }
          }
          if (end > i) {
            out += i === 0 && end === chunk.length ? chunk : chunk.slice(i, end);
            i = end;
            continue;
          }
        }
        const code = chunk.codePointAt(i) ?? 0;
        const step = code > 0xffff ? 2 : 1;
        const ch = chunk.slice(i, i + step);
        i += step;

        if (state === "osc_esc" || state === "dcs_esc") {
          if (code === 0x5c) {
            state = "ground";
            continue;
          }
          state = "esc";
        }
        // VT500 "Anywhere" transitions: CAN/SUB abort to ground; ESC and C1 preempt open sequences.
        if (code === 0x18 || code === 0x1a) {
          state = "ground";
          continue;
        }
        if (code === 0x1b) {
          state = state === "osc" ? "osc_esc" : state === "dcs" ? "dcs_esc" : "esc";
          continue;
        }
        if (code >= 0x80 && code <= 0x9f) {
          if (code === 0x9b) state = "csi";
          else if (code === 0x9d || code === 0x9f) state = "osc";
          else if (code === 0x90 || code === 0x98 || code === 0x9e) state = "dcs";
          else state = "ground";
          continue;
        }
        if (state === "osc") {
          if (code === 0x07) state = "ground";
          continue;
        }
        if (state === "dcs") {
          continue;
        }
        if (state === "esc") {
          if (code >= 0x20 && code <= 0x2f) state = "esc_int";
          else if (code === 0x5b) state = "csi";
          else if (code === 0x5d || code === 0x5f) state = "osc";
          else if (code === 0x50 || code === 0x58 || code === 0x5e) state = "dcs";
          else if (code >= 0x30 && code <= 0x7e) state = "ground";
          else if (code === 0x09 || code === 0x0a || code === 0x0d) emitWhitespace(code);
          else if (code >= 0xa0) {
            state = "ground";
            emitChar(ch);
          }
          continue;
        }
        if (state === "esc_int") {
          if (code >= 0x30 && code <= 0x7e) state = "ground";
          else if (code === 0x09 || code === 0x0a || code === 0x0d) emitWhitespace(code);
          else if (code >= 0xa0) {
            state = "ground";
            emitChar(ch);
          }
          continue;
        }
        if (state === "csi") {
          if (code >= 0x40 && code <= 0x7e) state = "ground";
          else if (code === 0x09 || code === 0x0a || code === 0x0d) emitWhitespace(code);
          else if (code >= 0xa0) {
            state = "ground";
            emitChar(ch);
          }
          continue;
        }
        if (code === 0x09 || code === 0x0a || code === 0x0d) {
          emitWhitespace(code);
        } else if (code >= 0x20 && code !== 0x7f) {
          emitChar(ch);
        }
      }
      return out;
    },
  };
}

/** Strip DEC VT500 / ECMA-48 escape and control strings from a complete string. */
export function sanitizeDisplay(text: string): string {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if ((unit < 0x20 && unit !== 0x09 && unit !== 0x0a) || (unit >= 0x7f && unit <= 0x9f)) {
      return createVtSanitizer().push(text);
    }
  }
  return text;
}

export type JobOutcome =
  | { kind: "exit"; exitCode: number }
  | { kind: "timeout"; seconds: number }
  | { kind: "error"; message: string };

export interface JobRecord {
  readonly id: string;
  readonly command: string;
  readonly startedAtMs: number;
  /** Bounded in-memory ring buffer of sanitized visible output. */
  readonly tail: TailBuffer;
  result?: { outcome: JobOutcome | { kind: "stopped" }; durationMs: number };
}

const encoder = new TextEncoder();
const ENCODE_SCRATCH = new Uint8Array(4096);

function isCleanAscii(data: Uint8Array): boolean {
  for (let i = 0; i < data.length; i++) {
    const byte = data[i] ?? 0;
    if ((byte < 0x20 && byte !== 0x09 && byte !== 0x0a) || byte > 0x7e) return false;
  }
  return true;
}

/**
 * Fixed-allocation circular byte buffer of a job's sanitized UTF-8 output.
 * Clean ASCII chunks copy directly into the ring; mixed UTF-8/VT500 chunks
 * decode and strip sequences across chunk boundaries without retaining objects.
 */
export class TailBuffer {
  private readonly ring: Uint8Array;
  private readonly capacity: number;
  private readonly decoder = new StringDecoder("utf8");
  private readonly sanitizer = createVtSanitizer();
  private hasPendingUtf8 = false;
  private start = 0;
  private size = 0;
  private written = 0;

  constructor(capacity: number = TAIL_BYTES) {
    this.capacity = capacity;
    this.ring = new Uint8Array(capacity);
  }

  append(data: Buffer): void {
    if (data.length === 0) return;
    if (!this.hasPendingUtf8 && this.sanitizer.isGround() && isCleanAscii(data)) {
      this.writeBytes(data);
      return;
    }
    const decoded = this.decoder.write(data);
    this.hasPendingUtf8 = (data[data.length - 1] ?? 0) >= 0x80;
    const clean = this.sanitizer.push(decoded);
    if (clean.length > 0) this.encodeAndWrite(clean);
  }

  /** Flush any trailing incomplete multi-byte UTF-8 sequence once the process exits. */
  flush(): void {
    if (!this.hasPendingUtf8) return;
    this.hasPendingUtf8 = false;
    const rest = this.sanitizer.push(this.decoder.end());
    if (rest.length > 0) this.encodeAndWrite(rest);
  }

  private encodeAndWrite(clean: string): void {
    if (clean.length * 3 <= ENCODE_SCRATCH.length) {
      const { written } = encoder.encodeInto(clean, ENCODE_SCRATCH);
      this.writeBytes(ENCODE_SCRATCH.subarray(0, written));
    } else {
      this.writeBytes(encoder.encode(clean));
    }
  }

  private writeBytes(src: Uint8Array): void {
    const { capacity, ring } = this;
    if (capacity <= 0 || src.length === 0) return;
    this.written += src.length;
    if (src.length >= capacity) {
      ring.set(src.subarray(src.length - capacity), 0);
      this.start = 0;
      this.size = capacity;
      return;
    }
    const writePos = (this.start + this.size) % capacity;
    const firstPart = Math.min(src.length, capacity - writePos);
    ring.set(src.subarray(0, firstPart), writePos);
    if (firstPart < src.length) {
      ring.set(src.subarray(firstPart), 0);
    }
    if (this.size + src.length <= capacity) {
      this.size += src.length;
    } else {
      const overflow = this.size + src.length - capacity;
      this.start = (this.start + overflow) % capacity;
      this.size = capacity;
    }
  }

  get bytes(): number {
    return this.size;
  }

  /** Absolute byte position in the sanitized stream, independent of ring wrap. */
  get endOffset(): number {
    return this.written;
  }

  get truncated(): boolean {
    return this.written > this.size;
  }

  clear(): void {
    this.start = 0;
    this.size = 0;
    this.written = 0;
    this.hasPendingUtf8 = false;
    this.decoder.end();
    this.sanitizer.reset();
  }

  text(): string {
    if (this.size === 0) return "";
    let view: Uint8Array;
    if (this.start + this.size <= this.capacity) {
      view = this.ring.subarray(this.start, this.start + this.size);
    } else {
      const merged = Buffer.allocUnsafe(this.size);
      const firstLen = this.capacity - this.start;
      merged.set(this.ring.subarray(this.start), 0);
      merged.set(this.ring.subarray(0, this.size - firstLen), firstLen);
      view = merged;
    }
    let offset = 0;
    if (this.truncated) {
      while (offset < 3 && offset < view.length && ((view[offset] ?? 0) & 0xc0) === 0x80) {
        offset++;
      }
    }
    return Buffer.from(view.buffer, view.byteOffset + offset, view.byteLength - offset).toString(
      "utf8",
    );
  }
}

const MAX_TIMEOUT_MS = 2_147_483_647;

function jobSignal(signal: AbortSignal, timeout: number | undefined): AbortSignal {
  if (timeout === undefined) return signal;
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new Error("Invalid timeout: must be a finite positive number of seconds");
  }
  const ms = Math.ceil(timeout * 1000);
  if (ms > MAX_TIMEOUT_MS) {
    throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_MS / 1000} seconds`);
  }
  return AbortSignal.any([signal, AbortSignal.timeout(ms)]);
}

interface ActiveJob {
  job: JobRecord;
  controller: AbortController;
  settled: Promise<void>;
}

export class SessionJobs {
  readonly events = new EventEmitter<{ change: [JobRecord]; shutdown: [] }>();
  // Stopping jobs still occupy a slot until Pi finishes process-tree cleanup.
  private readonly jobs = new Map<string, ActiveJob>();
  private shuttingDown = false;

  runningJobs(): JobRecord[] {
    return Array.from(this.jobs.values())
      .filter(({ controller }) => !controller.signal.aborted)
      .map(({ job }) => job);
  }

  startJob(
    command: string,
    timeout: number | undefined,
    run: (signal: AbortSignal, onData: (chunk: Buffer) => void) => Promise<number>,
    onComplete: (job: JobRecord, outcome: JobOutcome, durationMs: number) => void,
  ): JobRecord {
    if (this.shuttingDown) {
      throw new Error("Background execution is unavailable because the session is shutting down.");
    }
    if (this.jobs.size >= MAX_JOBS) {
      throw new Error(
        `${this.jobs.size} background jobs are already active (max ${MAX_JOBS}). ` +
          "Wait for a job to finish or stop an unneeded job.",
      );
    }
    const controller = new AbortController();
    const signal = jobSignal(controller.signal, timeout);
    let id: string;
    do {
      id = `bg_${randomBytes(4).toString("hex")}`;
    } while (this.jobs.has(id));
    const job: JobRecord = { id, command, startedAtMs: Date.now(), tail: new TailBuffer() };
    const settled = run(signal, (chunk) => {
      if (controller.signal.aborted) return;
      const before = job.tail.endOffset;
      job.tail.append(chunk);
      if (job.tail.endOffset !== before) this.events.emit("change", job);
    })
      .then(
        (exitCode): JobOutcome => ({ kind: "exit", exitCode }),
        (error): JobOutcome => ({
          kind: "error",
          message: error instanceof Error ? error.message : String(error),
        }),
      )
      .then((outcome) => {
        this.jobs.delete(id);
        job.tail.flush();
        // The open detail sees the same settlement as the notification, plus
        // explicit stops, which never wake the session.
        job.result = {
          durationMs: Date.now() - job.startedAtMs,
          outcome: controller.signal.aborted
            ? { kind: "stopped" }
            : timeout !== undefined && signal.aborted
              ? { kind: "timeout", seconds: timeout }
              : outcome,
        };
        if (job.result.outcome.kind !== "stopped") {
          onComplete(job, job.result.outcome, job.result.durationMs);
        }
        this.events.emit("change", job);
      });
    this.jobs.set(id, { job, controller, settled });
    return job;
  }

  async stopJob(id: string): Promise<JobRecord | undefined> {
    const active = this.jobs.get(id);
    if (!active || active.controller.signal.aborted) return undefined;
    active.controller.abort();
    await active.settled;
    return active.job;
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.events.emit("shutdown");
    const active = Array.from(this.jobs.values());
    for (const { controller } of active) controller.abort();
    await Promise.allSettled(active.map(({ settled }) => settled));
  }
}
