import { type Static, Type } from "typebox";
import { MAX_MESSAGE_BYTES, MAX_TASK_BYTES, type Status } from "../../subagents/src/bridge.ts";

export const SWARM_WORKER_ENV = "PI_SWARM_WORKER";

export const SWARM_POST_TOOL_NAME = "swarm_post";
export const SWARM_NOTIFICATION_TYPE = "swarm:board";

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
export const MAX_BRIEF_BYTES = MAX_TASK_BYTES;
/** Leave headroom for envelope headers inside subagents' task and message bounds. */
export const MAX_BRIEF_INPUT_BYTES = MAX_BRIEF_BYTES - 1024;
export const MAX_POST_INPUT_BYTES = MAX_MESSAGE_BYTES - 1024;
export const MAX_BOARD_POSTS = 200;
export const MAX_STATUS_POSTS = 16;
export const MAX_AUTONOMOUS_POSTS = 16;

export const SWARM_ACTIONS = ["add", "post", "status", "kill"] as const;
export type SwarmAction = (typeof SWARM_ACTIONS)[number];

export const WORKER_STATES = ["starting", "working", "waiting", "killed"] as const;
export type WorkerState = (typeof WORKER_STATES)[number];

export interface BoardPost {
  id: number;
  from: string;
  to: string[];
  kind: "brief" | "post" | "notice";
  exitStatus?: Status;
  message: string;
  timestamp: number;
}

export function isWorkerFailure({ exitStatus }: BoardPost): boolean {
  return exitStatus === "failed" || exitStatus === "timed_out" || exitStatus === "limit_reached";
}

export interface WorkerSnapshot {
  name: string;
  role?: string;
  state: WorkerState;
  elapsedMs: number;
  briefSummary: string;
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
          "Configured role from <swarm_roster> for 'add' only; omit for a general-purpose worker.",
      }),
    ),
    brief: Type.Optional(
      Type.String({
        description: `Initial assignment for 'add' (at most ${MAX_BRIEF_INPUT_BYTES / 1024} KiB UTF-8): responsibility, constraints, and expected deliverable for @<name>.`,
      }),
    ),
    to: Type.Optional(
      Type.Array(Type.String(), {
        description:
          "Target worker names for 'post' (e.g. ['validator'] or ['all']; leading '@' is accepted). Only addressed targets receive the post.",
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
        "Target board members to address (e.g. ['coordinator'], ['validator'], or ['all']; leading '@' is accepted). Only addressed workers receive the post; @coordinator sees board activity in batches.",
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

export type SwarmPostOutput = Static<typeof SwarmPostOutputSchema>;

export interface SwarmOutput {
  action: SwarmAction;
  name?: string;
  role?: string;
  state?: WorkerState;
  postId?: number;
  to?: string[];
  body?: string;
  killed?: string[];
  workers?: WorkerSnapshot[];
  posts?: BoardPost[];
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
