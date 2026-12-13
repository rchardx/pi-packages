import { randomBytes } from "node:crypto";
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
  | { kind: "aborted" }
  | { kind: "timeout"; seconds: number }
  | { kind: "error"; message: string };

export interface JobRecord {
  readonly id: string;
  readonly command: string;
  /**
   * Per-job abort handle. Aborting it kills the background process tree via
   * Pi's local shell backend while keeping the job independent of turn Esc.
   */
  readonly controller: AbortController;
  readonly startedAtMs: number;
  /** Bounded in-memory ring buffer of sanitized visible output. */
  readonly tail: TailBuffer;
  /** Resolves once the underlying shell execution settles after exit or abort. */
  settled: Promise<void>;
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
  private dropped = false;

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
    if (src.length >= capacity) {
      if (this.size + src.length > capacity) this.dropped = true;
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
      this.dropped = true;
    }
  }

  get bytes(): number {
    return this.size;
  }

  get truncated(): boolean {
    return this.dropped;
  }

  clear(): void {
    this.start = 0;
    this.size = 0;
    this.dropped = false;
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
    if (this.dropped) {
      while (offset < 3 && offset < view.length && ((view[offset] ?? 0) & 0xc0) === 0x80) {
        offset++;
      }
    }
    return Buffer.from(view.buffer, view.byteOffset + offset, view.byteLength - offset).toString(
      "utf8",
    );
  }
}

export interface SessionJobs {
  readonly jobs: Map<string, JobRecord>;
  shuttingDown: boolean;
  isActive(job: JobRecord): boolean;
  runningJobs(): JobRecord[];
  runningCount(): number;
  newJobId(): string;
  /**
   * Claim a running job for natural completion and remove it from the registry.
   * Returns false when the job was already claimed by stop or shutdown.
   */
  finishJob(job: JobRecord, onClaimed?: () => void): boolean;
  /**
   * Abort a running job's process tree and wait for exit. Claims settlement
   * synchronously and resolves to undefined when unknown or already settling.
   */
  stopJob(id: string): Promise<JobRecord | undefined>;
  /** Abort every active job and await all in-flight process exits. */
  killAll(): Promise<void>;
}

export function createSessionJobs(): SessionJobs {
  const jobs = new Map<string, JobRecord>();
  const closingJobs = new Map<string, Promise<void>>();
  const settledJobs = new WeakSet<JobRecord>();

  function abortRecord(job: JobRecord): Promise<void> {
    const existing = closingJobs.get(job.id);
    if (existing) return existing;
    settledJobs.add(job);
    job.controller.abort();
    const run = job.settled
      .catch(() => {})
      .then(() => {
        job.tail.flush();
      })
      .finally(() => {
        closingJobs.delete(job.id);
        jobs.delete(job.id);
      });
    closingJobs.set(job.id, run);
    return run;
  }

  const state: SessionJobs = {
    jobs,
    shuttingDown: false,
    isActive(job) {
      return !settledJobs.has(job) && !state.shuttingDown;
    },
    runningJobs() {
      return Array.from(jobs.values()).filter((job) => state.isActive(job));
    },
    runningCount() {
      return state.runningJobs().length;
    },
    newJobId() {
      let id = "";
      do {
        id = `bg_${randomBytes(4).toString("hex")}`;
      } while (jobs.has(id));
      return id;
    },
    finishJob(job, onClaimed) {
      if (!state.isActive(job)) return false;
      settledJobs.add(job);
      job.tail.flush();
      jobs.delete(job.id);
      onClaimed?.();
      return true;
    },
    async stopJob(id) {
      const job = jobs.get(id);
      if (!job || !state.isActive(job)) return undefined;
      await abortRecord(job);
      return job;
    },
    async killAll() {
      for (const job of jobs.values()) {
        if (!closingJobs.has(job.id)) abortRecord(job);
      }
      await Promise.allSettled(closingJobs.values());
    },
  };
  return state;
}
