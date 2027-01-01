import type { EventBus, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { record } from "../../../shared/agents/payload.ts";
import {
  formatActivity,
  formatActivityLines,
  type Phase,
  type Progress,
  type ToolActivity,
} from "./activity.ts";

export { formatActivity, formatActivityLines, type Phase, type Progress, type ToolActivity };

/** The Subagents contract available to extensions that manage their own workers. */
export const CHILD_ENV = "PI_SUBAGENTS_CHILD";
export const MAX_TASK_BYTES = 32 * 1024;
export const MAX_MESSAGE_BYTES = 16 * 1024;

/** Registered in the root session only; a child can neither inherit nor be granted them. */
export const MANAGEMENT_TOOLS: ReadonlySet<string> = new Set([
  "subagent",
  "subagent_cancel",
  "subagent_list",
]);
/** Registered on both sides: the root session messages its children, a child its parent. */
export const COMMUNICATION_TOOLS: ReadonlySet<string> = new Set(["subagent_send", "subagent_wait"]);
export const SUBAGENT_TOOL_NAMES = [...MANAGEMENT_TOOLS, ...COMMUNICATION_TOOLS] as const;

export const STATUSES = ["completed", "failed", "cancelled", "timed_out", "limit_reached"] as const;
export type Status = (typeof STATUSES)[number];

export interface Result {
  status: Status;
  report: string;
  requests: number;
  tokens: number;
}

export type DeliveryAck =
  { accepted: true } | { accepted: false; reason: "finished" | "queue_full" | "unconfirmed" };

/** Runs at settlement, in IPC order with the child's idle notifications. */
export type DeliveryCallback = (ack: DeliveryAck) => void;

export interface ManagedSpawnRequest {
  task: string;
  role?: string;
  extraExtensions?: readonly string[];
  includeTools?: readonly string[];
  omitTools?: readonly string[];
  env?: Record<string, string>;
  usageKind?: string;
  usageNote?: string;
  onProgress?: () => void;
  onIdle?: (result: Result) => void;
  onExit?: (result: Result) => void;
  onExtensionCall?: (payload: unknown) => Promise<unknown> | unknown;
}

export interface ManagedChildHandle {
  readonly id: string;
  readonly role?: string;
  progress?(): Progress | undefined;
  deliver(message: string, onAck: DeliveryCallback): void;
  cancel(): Promise<Result>;
}

export interface SubagentHostBridge {
  getRolesPrompt(): Promise<string | undefined>;
  spawn(
    req: ManagedSpawnRequest,
    ctx: ExtensionToolContext,
    signal?: AbortSignal,
  ): Promise<ManagedChildHandle>;
}

export interface SubagentChildBridge {
  callParent(payload: unknown, signal?: AbortSignal): Promise<unknown>;
}

function createBridgeChannel<T>(event: string, missingMessage: string) {
  const tryAcquire = (events: EventBus): T | undefined => {
    let resolved: T | undefined;
    events.emit(event, {
      accept(bridge: T) {
        resolved = bridge;
      },
    });
    return resolved;
  };
  return {
    register(events: EventBus, bridge: T): void {
      events.on(event, (req) => {
        if (record(req) && typeof req.accept === "function") req.accept(bridge);
      });
    },
    tryAcquire,
    acquire(events: EventBus): T {
      const bridge = tryAcquire(events);
      if (!bridge) throw new Error(missingMessage);
      return bridge;
    },
  };
}

export const subagentHostBridge = createBridgeChannel<SubagentHostBridge>(
  "pi-subagents:acquire-host",
  "The Subagents extension must be loaded in this session.",
);

export const subagentChildBridge = createBridgeChannel<SubagentChildBridge>(
  "pi-subagents:acquire-child",
  "Managed subagent child IPC bridge is unavailable.",
);
