import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";

export const SWARM_WORKER_ENV = "PI_SWARM_WORKER";
export const SUBAGENTS_CHILD_ENV = "PI_SUBAGENTS_CHILD";
export const HOST_BRIDGE_EVENT = "pi-subagents:acquire-host";
export const CHILD_BRIDGE_EVENT = "pi-subagents:acquire-child";

export const SWARM_TOOL_NAME = "swarm";
export const SWARM_POST_TOOL_NAME = "swarm_post";
export const SWARM_NOTIFICATION_TYPE = "swarm:board";

export const SUBAGENT_TOOL_NAMES = [
  "subagent",
  "subagent_cancel",
  "subagent_list",
  "subagent_send",
  "subagent_wait",
] as const;

export const WORKER_NAME_PATTERN = /^[a-z0-9][a-z0-9-_]{0,23}$/u;
export const RESERVED_WORKER_NAMES = new Set([
  "all",
  "coordinator",
  "system",
  "__proto__",
  "constructor",
  "prototype",
]);

export const MAX_CONCURRENT_WORKERS = 8;
export const MAX_FAILED_WORKERS = 8;
export const MAX_BRIEF_BYTES = 32 * 1024;
export const MAX_MESSAGE_BYTES = 16 * 1024;
/** Leave headroom for envelope headers inside subagents' 32 KiB task / 16 KiB message bounds. */
export const MAX_BRIEF_INPUT_BYTES = MAX_BRIEF_BYTES - 1024;
export const MAX_POST_INPUT_BYTES = MAX_MESSAGE_BYTES - 1024;
export const MAX_BOARD_POSTS = 200;
export const MAX_STATUS_POSTS = 16;
export const MAX_AUTONOMOUS_POSTS = 16;

export const SWARM_ACTIONS = ["add", "post", "status", "kill"] as const;
export type SwarmAction = (typeof SWARM_ACTIONS)[number];

export const WORKER_STATES = ["starting", "working", "waiting", "killed", "failed"] as const;
export type WorkerState = (typeof WORKER_STATES)[number];

export interface BoardPost {
  id: number;
  from: string;
  to: string[];
  kind: "brief" | "post" | "notice";
  message: string;
  timestamp: number;
}

export interface WorkerSnapshot {
  name: string;
  role?: string;
  state: WorkerState;
  elapsedMs: number;
  briefSummary: string;
  error?: string;
}

export interface BoardUpdateDetails {
  posts: BoardPost[];
  workers: Pick<WorkerSnapshot, "name" | "role" | "state">[];
}

export const SwarmParameters = Type.Object(
  {
    action: Type.Enum([...SWARM_ACTIONS], {
      description:
        "Operation to perform: 'add' spawns a persistent worker and posts its brief, 'post' posts a message on the shared board to wake/steer target workers, 'status' inspects workers and recent board posts, and 'kill' stops a worker (or 'all').",
    }),
    name: Type.Optional(
      Type.String({
        description:
          "Worker slug (lowercase a-z, 0-9, '-', '_', up to 24 chars, e.g. 'parser' or 'validator'). Required for 'add' and 'kill' ('kill' also accepts 'all').",
      }),
    ),
    role: Type.Optional(
      Type.String({
        description:
          "Optional role name listed under Configured subagent roles in <swarm_roster>; omit unless a matching role is configured.",
      }),
    ),
    brief: Type.Optional(
      Type.String({
        description: `Initial assignment for 'add' (at most ${MAX_BRIEF_INPUT_BYTES / 1024} KiB UTF-8): scope, relevant files/constraints, and expected deliverable. Posted on the shared board to @<name>.`,
      }),
    ),
    to: Type.Optional(
      Type.Array(Type.String(), {
        description:
          "Target worker names for 'post' (e.g. ['validator'] or ['all']; leading '@' is accepted). Required for 'post'.",
      }),
    ),
    message: Type.Optional(
      Type.String({
        description: `Board message for 'post' (at most ${MAX_POST_INPUT_BYTES / 1024} KiB UTF-8): wakes 'waiting' targets in their existing session or steers 'working' targets.`,
      }),
    ),
  },
  { additionalProperties: false },
);

export type SwarmInput = Static<typeof SwarmParameters>;

export const SwarmPostParameters = Type.Object(
  {
    to: Type.Array(Type.String(), {
      description:
        "Target board member names to notify/wake (e.g. ['coordinator'], ['validator'], or ['all']; leading '@' is accepted).",
    }),
    message: Type.String({
      description: `Message to post on the shared swarm board (at most ${MAX_POST_INPUT_BYTES / 1024} KiB UTF-8).`,
    }),
  },
  { additionalProperties: false },
);

export type SwarmPostInput = Static<typeof SwarmPostParameters>;

export const SwarmPostOutputSchema = Type.Object(
  {
    id: Type.Number({ minimum: 1 }),
    to: Type.Array(Type.String()),
    activeTargets: Type.Array(Type.String()),
  },
  { additionalProperties: false },
);

export interface SwarmOutput {
  action: SwarmAction;
  name?: string;
  role?: string;
  state?: WorkerState;
  postId?: number;
  to?: string[];
  killed?: string[];
  workers?: WorkerSnapshot[];
  posts?: BoardPost[];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sanitizeText(value: string): string {
  return stripTerminalSequences(value)
    .replace(/\r\n?/gu, "\n")
    .replace(/[\p{Cc}]/gu, (ch) => (ch === "\n" || ch === "\t" ? ch : ""));
}

export function singleLine(text: string, max = 96): string {
  const flat = sanitizeText(text).trim().replace(/\s+/gu, " ");
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

export function normalizeTargetName(raw: string): string {
  return raw.trim().replace(/^@+/u, "").toLowerCase();
}

export function validateWorkerName(raw: string | undefined): string {
  const name = normalizeTargetName(raw ?? "");
  if (!name) {
    throw new Error("Worker 'name' is required.");
  }
  if (RESERVED_WORKER_NAMES.has(name)) {
    throw new Error(`Worker name "${name}" is reserved; choose a descriptive task slug.`);
  }
  if (!WORKER_NAME_PATTERN.test(name)) {
    throw new Error(
      `Invalid worker name "${name}". Use 1-24 lowercase ASCII letters, digits, hyphens, or underscores, starting with a letter or digit (for example: "config-parse").`,
    );
  }
  return name;
}

export function boundedUtf8(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.byteLength <= maxBytes) return text;
  const suffix = "\n\n[truncated]";
  let end = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  while (end > 0 && ((buffer[end] ?? 0) & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString("utf8") + suffix;
}
