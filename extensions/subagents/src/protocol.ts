import type { UsageRecord } from "@earendil-works/pi-coding-agent";
import { record } from "../../../shared/agents/payload.ts";
import {
  activityDiagnostic,
  activitySummary,
  MAX_ACTIVITY_ENTRIES,
  MAX_ACTIVITY_SUMMARY_BYTES,
  MAX_PROGRESS_BYTES,
  MAX_REPORT_BYTES,
  PHASES,
  type Progress,
  type ToolActivity,
} from "./activity.ts";
import { type Result, STATUSES } from "./bridge.ts";

export const MAIN_AGENT_ID = "main";

export interface ChildConfig {
  role?: string;
  instructions?: string;
  requiredTools: string[];
  activeTools: string[];
  provider: string;
  model: string;
  modelConfig?: { api: string; baseUrl: string };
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

export type Usage = UsageRecord["usage"];

export interface ModelUsage {
  provider: string;
  model: string;
  usage: Usage;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isUsage(value: unknown): value is Usage {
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

function isToolActivity(value: unknown): value is ToolActivity {
  if (
    !record(value) ||
    Object.keys(value).length !== 3 ||
    !isNonNegativeNumber(value.total) ||
    !Number.isSafeInteger(value.total) ||
    !isNonNegativeNumber(value.running) ||
    !Number.isSafeInteger(value.running) ||
    value.running > value.total ||
    !Array.isArray(value.entries) ||
    value.entries.length !== Math.min(value.total, MAX_ACTIVITY_ENTRIES)
  )
    return false;

  let running = 0;
  for (const entry of value.entries) {
    if (
      !record(entry) ||
      Object.keys(entry).length !== (entry.diagnostic === undefined ? 2 : 3) ||
      typeof entry.summary !== "string" ||
      !entry.summary ||
      Buffer.byteLength(entry.summary) > MAX_ACTIVITY_SUMMARY_BYTES ||
      entry.summary !== activitySummary(entry.summary) ||
      (entry.diagnostic !== undefined &&
        (entry.state !== "error" ||
          typeof entry.diagnostic !== "string" ||
          !entry.diagnostic ||
          entry.diagnostic !== activityDiagnostic(entry.diagnostic))) ||
      (entry.state !== "running" && entry.state !== "ok" && entry.state !== "error")
    )
      return false;
    if (entry.state === "running") running++;
  }
  return running <= value.running && value.running - running <= value.total - value.entries.length;
}

export function isProgress(value: unknown): value is Progress {
  return (
    record(value) &&
    Object.keys(value).every((key) =>
      ["requests", "tokens", "phase", "partial", "activity"].includes(key),
    ) &&
    isNonNegativeNumber(value.requests) &&
    isNonNegativeNumber(value.tokens) &&
    (value.phase === undefined || PHASES.some((phase) => phase === value.phase)) &&
    (value.partial === undefined ||
      (typeof value.partial === "string" &&
        value.partial.trim().length > 0 &&
        Buffer.byteLength(value.partial) <= MAX_PROGRESS_BYTES)) &&
    (value.activity === undefined || isToolActivity(value.activity)) &&
    Buffer.byteLength(JSON.stringify({ type: "progress", progress: value })) <= MAX_PROGRESS_BYTES
  );
}
