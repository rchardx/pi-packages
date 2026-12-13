import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  SessionBoundaryDraft,
  Theme,
  UsageRecord,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, Text } from "@earendil-works/pi-tui";

export const CHILD_ENV = "PI_SUBAGENTS_CHILD";
export const MAIN_AGENT_ID = "main";
export const MESSAGE_TYPE = "subagent:message";

/** Registered in the root session only; a child can neither inherit nor be granted them. */
export const MANAGEMENT_TOOLS = new Set(["subagent", "subagent_cancel", "subagent_list"]);
/** Registered on both sides: the root session messages its children, a child its parent. */
export const COMMUNICATION_TOOLS = new Set(["subagent_send", "subagent_wait"]);
export const SUBAGENT_TOOL_NAMES = [...MANAGEMENT_TOOLS, ...COMMUNICATION_TOOLS] as const;
export const ROLE_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;
const RESERVED_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const MAX_TASK_BYTES = 32 * 1024;
export const MAX_REPORT_BYTES = 32 * 1024;
export const MAX_PARTIAL_TEXT_BYTES = 8 * 1024;
/** Room for the last assistant message plus the recent tool activity lines. */
export const MAX_PROGRESS_BYTES = 16 * 1024;
export const MAX_HEADLINE_BYTES = 8 * 1024;
export const MAX_ACTIVITY_ENTRIES = 8;
export const MAX_MESSAGE_BYTES = 16 * 1024;
export const MAX_ROLE_DESCRIPTION_BYTES = 512;
export const MAX_ROLE_INSTRUCTIONS_BYTES = 16 * 1024;
export const MAX_ROLE_TOOLS = 128;
export const MAX_INBOX_MESSAGES = 32;
export const MAX_CONCURRENT = 8;
export const MAX_REQUESTS = 64;
export const STARTUP_MS = 90_000;
export const DEADLINE_MS = 30 * 60_000;
export const STOP_GRACE_MS = 2_000;
export const DEFAULT_WAIT_SECONDS = 120;
export const MAX_WAIT_SECONDS = 300;
/** The root session may wait as long as Pi keeps its prompt cache warm during a run. */
export const MAX_ROOT_WAIT_SECONDS = 3600;
export const WAIT_COALESCE_MS = 25;
export const MAX_TERMINAL_RECORDS = 256;

export type ThinkingLevel = ReturnType<ExtensionAPI["getThinkingLevel"]>;
export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly ThinkingLevel[];
const THINKING_LEVEL_CHECK: Record<ThinkingLevel, true> = {
  off: true,
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
};
void THINKING_LEVEL_CHECK;

export const STATUSES = ["completed", "failed", "cancelled", "timed_out", "limit_reached"] as const;
export type Status = (typeof STATUSES)[number];
export type Usage = UsageRecord["usage"];

export interface ModelUsage {
  provider: string;
  model: string;
  usage: Usage;
}

export interface Result {
  status: Status;
  report: string;
  requests: number;
  tokens: number;
}

export interface Progress {
  requests: number;
  tokens: number;
  partial?: string;
}

export interface Launch {
  id?: string;
  role?: string;
  instructions?: string;
  cwd: string;
  provider: string;
  model: string;
  modelConfig?: { api: string; baseUrl: string };
  thinking?: ThinkingLevel;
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
  maxRequests?: number;
  deadlineMs?: number;
  keepAlive?: boolean;
  managed?: boolean;
  env?: Record<string, string>;
  task: string;
}

export interface ChildConfig {
  id: string;
  role?: string;
  instructions?: string;
  requiredTools: string[];
  activeTools: string[];
  provider: string;
  model: string;
  modelConfig?: { api: string; baseUrl: string };
  maxRequests: number;
  keepAlive: boolean;
  managed: boolean;
}

export type ParentToChildMessage =
  | { type: "configure"; config: ChildConfig }
  | { type: "run" }
  | { type: "deliver"; deliveryId: string; envelope: MessageEnvelope }
  | { type: "send_result"; requestId: string; data?: unknown; error?: string }
  | { type: "extension_result"; requestId: string; data?: unknown; error?: string };

export interface MessageEnvelope {
  id: string;
  from: string;
  to: string;
  message: string;
}

export interface RunningAgent {
  id: string;
  role?: string;
  elapsedMs: number;
  task: string;
}

export type DeliveryAck =
  | { accepted: true }
  | { accepted: false; reason: "finished" | "queue_full" };

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function isUsage(value: unknown): value is Usage {
  return (
    record(value) &&
    isNonNegativeNumber(value.input) &&
    isNonNegativeNumber(value.output) &&
    isNonNegativeNumber(value.cacheRead) &&
    isNonNegativeNumber(value.cacheWrite) &&
    isNonNegativeNumber(value.totalTokens) &&
    record(value.cost) &&
    isNonNegativeNumber(value.cost.total)
  );
}

export function hasNonZeroUsage(usage: Usage): boolean {
  return (
    usage.input > 0 ||
    usage.output > 0 ||
    usage.cacheRead > 0 ||
    usage.cacheWrite > 0 ||
    usage.totalTokens > 0 ||
    usage.cost.total > 0
  );
}

export function isModelUsage(value: unknown): value is ModelUsage {
  return (
    record(value) &&
    typeof value.provider === "string" &&
    value.provider.length > 0 &&
    typeof value.model === "string" &&
    value.model.length > 0 &&
    isUsage(value.usage) &&
    hasNonZeroUsage(value.usage)
  );
}

export function isResult(value: unknown): value is Result {
  return (
    record(value) &&
    STATUSES.some((status) => status === value.status) &&
    typeof value.report === "string" &&
    Buffer.byteLength(value.report) <= MAX_REPORT_BYTES &&
    isNonNegativeNumber(value.requests) &&
    isNonNegativeNumber(value.tokens)
  );
}

export function isProgress(value: unknown): value is Progress {
  return (
    record(value) &&
    isNonNegativeNumber(value.requests) &&
    isNonNegativeNumber(value.tokens) &&
    (value.partial === undefined ||
      (typeof value.partial === "string" &&
        value.partial.trim().length > 0 &&
        Buffer.byteLength(value.partial) <= MAX_PROGRESS_BYTES))
  );
}

export function isMessageEnvelope(value: unknown): value is MessageEnvelope {
  return (
    record(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.from === "string" &&
    value.from.length > 0 &&
    typeof value.to === "string" &&
    value.to.length > 0 &&
    typeof value.message === "string" &&
    value.message.trim().length > 0 &&
    Buffer.byteLength(value.message) <= MAX_MESSAGE_BYTES
  );
}

export function isRoleName(value: unknown): value is string {
  return (
    typeof value === "string" && ROLE_NAME_PATTERN.test(value) && !RESERVED_OBJECT_KEYS.has(value)
  );
}

export function validateMessage(message: string): void {
  if (!message.trim() || Buffer.byteLength(message) > MAX_MESSAGE_BYTES) {
    throw new Error(`Message must be nonempty and at most ${MAX_MESSAGE_BYTES} bytes.`);
  }
}

export function validateWaitTimeout(
  timeoutSeconds: number | undefined,
  maxSeconds = MAX_WAIT_SECONDS,
): number {
  const seconds = timeoutSeconds ?? DEFAULT_WAIT_SECONDS;
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > maxSeconds) {
    throw new Error(`timeoutSeconds must be greater than 0 and at most ${maxSeconds}.`);
  }
  return seconds;
}

export function isPersistentHostMode(mode: ExtensionContext["mode"]): boolean {
  return mode === "tui" || mode === "rpc";
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${minutes % 60}m`;
}

/** Strip terminal escape sequences and control characters before TUI display. */
export function sanitizeDisplayText(value: string): string {
  return stripTerminalSequences(value)
    .replace(/\r\n?/gu, "\n")
    .replace(/[\p{Cc}]/gu, (character) =>
      character === "\n" || character === "\t" ? character : "",
    );
}

/** Single-line, codepoint-safe summary for collapsed cards and listings. */
export function singleLine(text: string, max = 80): string {
  const flat = sanitizeDisplayText(text).trim().replace(/\s+/gu, " ");
  if (!Number.isFinite(max)) return flat;
  const chars = [...flat];
  return chars.length <= max ? flat : `${chars.slice(0, Math.max(0, max - 1)).join("")}…`;
}

export function errorText(result: AgentToolResult<unknown>, theme: Theme): Text {
  const text = result.content
    .flatMap((item) => (item.type === "text" ? [item.text] : []))
    .join("\n");
  return new Text(theme.fg("error", sanitizeDisplayText(text)), 0, 0);
}

export function durationPart(durationMs: number | undefined): string[] {
  return durationMs !== undefined ? [`${(durationMs / 1000).toFixed(1)}s`] : [];
}

export function boundedUtf8(
  text: string,
  maxBytes = MAX_REPORT_BYTES,
  suffix = "\n[truncated]",
): string {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.byteLength <= maxBytes) return text;
  let end = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  while (end > 0 && ((buffer[end] ?? 0) & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString("utf8") + suffix;
}

export const bounded = boundedUtf8;

export interface RootSessionUpdate {
  customType: string;
  content: string;
  details: unknown;
}

export interface RootDeliveryController {
  wakeIdle(): void;
  takeForRunStart(): (RootSessionUpdate & { display: true }) | undefined;
  close(): void;
}

/**
 * Deliver background updates to a persistent root session without placing them in Pi's
 * steering queue: wake an idle session once, attach one extra starting message in
 * `before_agent_start`, append boundary `custom_message` drafts on `turn_end` and
 * `agent_before_settle`, and record post-abort updates without starting another run.
 */
export function installRootDelivery(
  pi: ExtensionAPI,
  options: {
    getContext: () => ExtensionContext | undefined;
    takeWakeUpdate: () => RootSessionUpdate | undefined;
    takeRunStartUpdate?: () => RootSessionUpdate | undefined;
    drainBoundaryUpdates: () => readonly RootSessionUpdate[];
  },
): RootDeliveryController {
  let closed = false;
  let wakeRequested = false;

  const wakeIdle = (): void => {
    if (closed || wakeRequested || !options.getContext()?.isIdle()) return;
    const update = options.takeWakeUpdate();
    if (!update) return;
    wakeRequested = true;
    pi.sendMessage({ ...update, display: true }, { triggerTurn: true });
  };

  const deliverAtBoundary = (event: { entries: SessionBoundaryDraft[]; outcome?: string }) => {
    if (closed || event.outcome === "aborted") return undefined;
    const updates = options.drainBoundaryUpdates();
    if (updates.length === 0) return undefined;
    return {
      entries: [
        ...event.entries,
        ...updates.map((update) => ({
          type: "custom_message" as const,
          ...update,
          display: true,
        })),
      ],
      continue: true,
    };
  };

  pi.on("turn_end", deliverAtBoundary);
  pi.on("agent_before_settle", deliverAtBoundary);
  pi.on("agent_settled", (event) => {
    if (closed) return;
    if (!event.aborted) {
      wakeIdle();
      return;
    }
    for (const update of options.drainBoundaryUpdates()) {
      pi.sendMessage({ ...update, display: true });
    }
  });

  return {
    wakeIdle,
    takeForRunStart() {
      wakeRequested = false;
      if (closed) return undefined;
      const update = (options.takeRunStartUpdate ?? options.takeWakeUpdate)();
      return update ? { ...update, display: true } : undefined;
    },
    close() {
      closed = true;
    },
  };
}

/** With progress, each part has its own allowance, so a long error cannot crowd it out. */
export function formatIncompleteReport(headline: string, partial?: string): string {
  if (!partial) return bounded(headline);
  return `${bounded(headline, MAX_HEADLINE_BYTES)}\n\n${bounded(partial, MAX_PROGRESS_BYTES)}`;
}

export const CHILD_INSTRUCTIONS = `You are a child agent executing a delegated task with fresh conversation context.
Use the task and project files to understand the work. Follow applicable instructions and permission boundaries.
Complete the task with the available tools. Stay within scope and preserve unrelated changes.
The working directory is shared with the parent and other agents. Changes are not rolled back.
Do not delegate work or launch agent processes.
If a necessary decision or permission is missing and cannot be resolved, report the blocker instead of expanding your authority.
Finish with a concise report of work completed, files changed, validation actually performed, and remaining issues.`;

export function isToolReachable(
  name: string,
  options: { readonly selectedTools: readonly string[]; readonly hiddenTools: readonly string[] },
  viaCodemode = false,
): boolean {
  if (!options.selectedTools.includes(name)) return false;
  if (!options.hiddenTools.includes(name)) return true;
  return (
    viaCodemode &&
    options.selectedTools.includes("codemode") &&
    !options.hiddenTools.includes("codemode")
  );
}

export function childInstructions(
  id: string,
  communication: { canSend: boolean; canWait: boolean },
  role?: string,
  roleInstructions?: string,
  managed = false,
): string {
  const lines = [CHILD_INSTRUCTIONS];
  if (!managed) lines.push(`Your agent ID is ${id}.`);
  if (role) lines.push(`Your assigned role is ${role}.`);
  if (!managed) {
    if (communication.canSend) {
      lines.push(
        `You can message the parent session ("main") with subagent_send. Messages from main supplement or correct your task.`,
      );
    }
    if (communication.canWait) {
      lines.push(
        `Ending your turn without calling subagent_wait permanently completes your task and closes your agent; once completed, you never receive further messages. Call subagent_wait when you need a reply before finishing.`,
      );
    }
  }
  const base = lines.join("\n");
  const extra = roleInstructions?.trim();
  if (!extra) return base;
  const heading = role ? `Role instructions (${role}):` : "Role instructions:";
  return `${base}\n\n${heading}\n${extra}`;
}

export interface ManagedSpawnRequest {
  task: string;
  role?: string;
  extraExtensions?: readonly string[];
  includeTools?: readonly string[];
  omitTools?: readonly string[];
  env?: Record<string, string>;
  usageKind?: string;
  usageNote?: string;
  onIdle?: (result: Result) => void;
  onExit?: (result: Result) => void;
  onExtensionCall?: (payload: unknown) => Promise<unknown> | unknown;
}

export interface ManagedChildHandle {
  readonly id: string;
  readonly role?: string;
  deliver(message: string): Promise<DeliveryAck>;
  cancel(): Promise<Result>;
}

export interface SubagentHostBridge {
  getRolesPrompt(target?: string): Promise<string | undefined>;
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
  const tryAcquire = (pi: ExtensionAPI): T | undefined => {
    let resolved: T | undefined;
    pi.events.emit(event, {
      accept(bridge: T) {
        resolved = bridge;
      },
    });
    return resolved;
  };
  return {
    register(pi: ExtensionAPI, bridge: T): void {
      pi.events.on(event, (req) => {
        if (record(req) && typeof req.accept === "function") req.accept(bridge);
      });
    },
    tryAcquire,
    acquire(pi: ExtensionAPI): T {
      const bridge = tryAcquire(pi);
      if (!bridge) throw new Error(missingMessage);
      return bridge;
    },
  };
}

export const subagentHostBridge = createBridgeChannel<SubagentHostBridge>(
  "pi-subagents:acquire-host",
  "@rchardx/pi-subagents must be loaded in this session.",
);

export const subagentChildBridge = createBridgeChannel<SubagentChildBridge>(
  "pi-subagents:acquire-child",
  "Managed subagent child IPC bridge is unavailable.",
);
