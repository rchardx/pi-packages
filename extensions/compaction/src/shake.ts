import { basename } from "node:path";
import type {
  Api,
  ImageContent,
  Model,
  TextContent,
  ToolCall,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
  calculateContextTokens,
  type ContextEditEntryDraft,
  estimateTokens,
  type ProjectedSessionEntry,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { record } from "../../../shared/agents/payload.ts";
import { type ArtifactRegion, isArtifactRecoveryPath, normalizeToolPath } from "./artifacts.ts";
import { computeWarmShakeFloor, estimateProjectedEntryTokens, isPromptCacheWarm } from "./cache.ts";
import {
  compactShakeText,
  isAlreadyShakenText,
  SUPERSEDED_READ_NOTICE,
  shakeCompactFooter,
  shakePlaceholder,
} from "./shake-text.ts";

/** Hysteresis band matching oh-my-pi (`0.8 * threshold`). */
export const COMPACTION_RECOVERY_BAND = 0.8;

/** Minimum fraction of current context a threshold Shake pass must reclaim (`20%`). */
export const SHAKE_MIN_SAVINGS_RATIO = 0.2;

/** Minimum absolute tokens a Shake pass must reclaim (`DEFAULT_SHAKE_CONFIG.minSavings`). */
export const MIN_SHAKE_SAVINGS_TOKENS = 4_000;

/** Recent context tail protected from full elision (`DEFAULT_SHAKE_CONFIG.protectTokens`). */
export const DEFAULT_PROTECT_TOKENS = 16_000;

/** Minimum token size for a tool result to be eligible for Shake (`fenceMinTokens`). */
export const HEAVY_TOOL_RESULT_MIN_TOKENS = 400;

export interface ShakePlanOptions {
  readonly projectedEntries: readonly ProjectedSessionEntry[];
  readonly branchEntries: readonly SessionEntry[];
  readonly model: Model<Api>;
  readonly thresholdTokens: number;
  readonly cwd: string;
  readonly artifactDir?: string;
  readonly now?: number;
}

export interface PlannedShakeDraft {
  readonly targetId: string;
  readonly images: readonly ImageContent[];
  readonly kind: "superseded" | "compact" | "elide";
  readonly regionIndex?: number;
  readonly originalTokens: number;
  readonly originalText?: string;
  readonly buildText: (artifactPath: string | undefined) => string;
}

export interface ShakePlan {
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly tokensFreed: number;
  readonly cacheWarm: boolean;
  readonly artifactRegions: readonly ArtifactRegion[];
  materialize(artifactPath: string | undefined): ContextEditEntryDraft[];
}

interface ToolCallInfo {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

/**
 * Estimate current projected context tokens using the same provenance rule as
 * Pi's `estimateProjectedContextTokens`: trust the latest valid assistant usage
 * only when no `context_edit` or `compaction` sits after it on the branch.
 */
export function estimateCurrentProjectedTokens(
  projectedEntries: readonly ProjectedSessionEntry[],
  branchEntries: readonly SessionEntry[],
): number {
  let latestInvalidatingBranchIdx = -1;
  for (let i = branchEntries.length - 1; i >= 0; i--) {
    const entry = branchEntries[i];
    if (entry && (entry.type === "context_edit" || entry.type === "compaction")) {
      latestInvalidatingBranchIdx = i;
      break;
    }
  }

  for (let i = projectedEntries.length - 1; i >= 0; i--) {
    const projected = projectedEntries[i];
    if (!projected) continue;
    for (let m = projected.messages.length - 1; m >= 0; m--) {
      const msg = projected.messages[m];
      if (
        msg &&
        msg.role === "assistant" &&
        msg.stopReason !== "aborted" &&
        msg.stopReason !== "error" &&
        msg.usage
      ) {
        const usageTokens = calculateContextTokens(msg.usage);
        if (usageTokens > 0) {
          const branchIdx = branchEntries.findIndex((e) => e.id === projected.sourceEntry.id);
          if (branchIdx > latestInvalidatingBranchIdx) {
            let trailing = 0;
            for (let k = m + 1; k < projected.messages.length; k++) {
              const afterMsg = projected.messages[k];
              if (afterMsg && afterMsg.role !== "system") trailing += estimateTokens(afterMsg);
            }
            for (let j = i + 1; j < projectedEntries.length; j++) {
              const laterEntry = projectedEntries[j];
              if (laterEntry) trailing += estimateProjectedEntryTokens(laterEntry);
            }
            return usageTokens + trailing;
          }
        }
      }
    }
  }

  let estimated = 0;
  let latestSystemTokens = 0;
  for (const entry of projectedEntries) {
    for (const msg of entry.messages) {
      if (msg.role === "system") {
        latestSystemTokens = estimateTokens(msg);
      } else {
        estimated += estimateTokens(msg);
      }
    }
  }
  return latestSystemTokens + estimated;
}

function collectToolCalls(entries: readonly ProjectedSessionEntry[]): Map<string, ToolCallInfo> {
  const map = new Map<string, ToolCallInfo>();
  for (const entry of entries) {
    for (const msg of entry.messages) {
      if (msg.role !== "assistant") continue;
      for (const block of msg.content) {
        if (block.type === "toolCall") {
          const call = block as ToolCall;
          map.set(call.id, {
            name: call.name,
            args: record(call.arguments) ? call.arguments : {},
          });
        }
      }
    }
  }
  return map;
}

function isSkillPath(rawPath: string | undefined): boolean {
  if (!rawPath) return false;
  if (rawPath.startsWith("skill://")) return true;
  return basename(rawPath).toLowerCase() === "skill.md";
}

function isProtectedResult(
  toolResult: ToolResultMessage,
  call: ToolCallInfo | undefined,
  cwd: string,
  artifactDir: string | undefined,
): boolean {
  if (toolResult.toolName === "ask" || toolResult.toolName === "skill") return true;
  if (toolResult.toolName === "read") {
    const rawPath = typeof call?.args.path === "string" ? call.args.path : undefined;
    if (isSkillPath(rawPath)) return true;
    if (isArtifactRecoveryPath(rawPath, cwd, artifactDir)) return true;
  }
  return false;
}

function extractToolResultTextAndImages(message: ToolResultMessage): {
  text: string;
  images: ImageContent[];
  textTokens: number;
} {
  const texts: string[] = [];
  const images: ImageContent[] = [];
  for (const block of message.content) {
    if (block.type === "text") {
      if (block.text.length > 0) texts.push(block.text);
    } else if (block.type === "image") {
      images.push(block);
    }
  }
  const text = texts.join("\n");
  return {
    text,
    images,
    textTokens: Math.ceil(text.length / 4),
  };
}

function isTruncatedReadNotice(text: string): boolean {
  return /\[Showing lines \d+-\d+ of \d+|Use offset=\d+ to continue/i.test(text);
}

function readRangeKey(args: Record<string, unknown>): string | undefined {
  const offset = typeof args.offset === "number" ? args.offset : undefined;
  const limit = typeof args.limit === "number" ? args.limit : undefined;
  if (offset === undefined && limit === undefined) return undefined;
  return `${offset ?? 1}:${limit ?? ""}`;
}

/**
 * Identify `read` tool-result entry IDs that are strictly superseded by a newer
 * successful `read` of the same file (either a complete full-file read, or an
 * identical offset/limit range read with no intervening edit/write after the
 * newer read).
 */
function findSupersededReadEntryIds(
  entries: readonly ProjectedSessionEntry[],
  startIndex: number,
  toolCalls: ReadonlyMap<string, ToolCallInfo>,
  cwd: string,
): Set<string> {
  interface SeenRead {
    readonly entryId: string;
    readonly range: string | undefined;
  }

  const pendingByPath = new Map<string, SeenRead[]>();
  const superseded = new Set<string>();

  for (let i = startIndex; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;

    for (const msg of entry.messages) {
      if (msg.role !== "toolResult" || msg.isError) continue;
      const call = toolCalls.get(msg.toolCallId);
      const rawPath = typeof call?.args.path === "string" ? call.args.path : undefined;
      if (!rawPath) continue;

      if (msg.toolName === "read") {
        const normalized = normalizeToolPath(rawPath, cwd);
        const { text } = extractToolResultTextAndImages(msg);
        if (isAlreadyShakenText(text)) continue;

        const range = readRangeKey(call?.args ?? {});
        const isCompleteFullRead = range === undefined && !isTruncatedReadNotice(text);
        const prior = pendingByPath.get(normalized) ?? [];

        if (isCompleteFullRead) {
          for (const item of prior) {
            superseded.add(item.entryId);
          }
          pendingByPath.set(normalized, [{ entryId: entry.sourceEntry.id, range: undefined }]);
        } else {
          const effectiveRange = range ?? "truncated_head";
          const remaining: SeenRead[] = [];
          for (const item of prior) {
            if (item.range === effectiveRange) {
              superseded.add(item.entryId);
            } else {
              remaining.push(item);
            }
          }
          remaining.push({ entryId: entry.sourceEntry.id, range: effectiveRange });
          pendingByPath.set(normalized, remaining);
        }
      }
    }
  }

  return superseded;
}

function formatToolLabel(toolName: string, call: ToolCallInfo | undefined): string {
  const args = call?.args;
  if (!args) return toolName;
  const primary = args.path ?? args.command ?? args.pattern ?? args.query ?? args.url ?? args.file;
  if (typeof primary === "string" && primary.trim().length > 0) {
    const clean = primary.replace(/\s+/g, " ").trim();
    const short = clean.length > 80 ? `${clean.slice(0, 79)}…` : clean;
    return `${toolName}: ${short}`;
  }
  return toolName;
}

interface Candidate {
  readonly entryIndex: number;
  readonly targetId: string;
  readonly label: string;
  readonly images: readonly ImageContent[];
  readonly originalText: string;
  readonly originalTokens: number;
  readonly inProtectTail: boolean;
  readonly superseded: boolean;
}

/**
 * Plan a pure-memory Shake pass over the active projected entries.
 *
 * Returns a plan ONLY when estimated savings satisfy oh-my-pi's progress gates:
 * 1. `tokensFreed >= max(4_000, ceil(0.2 * tokensBefore))`
 * 2. `tokensAfter <= floor(0.8 * thresholdTokens)`
 */
export function planShake(options: ShakePlanOptions): ShakePlan | undefined {
  const { projectedEntries, branchEntries, model, thresholdTokens, cwd, artifactDir, now } =
    options;
  if (thresholdTokens <= 0 || projectedEntries.length === 0) return undefined;

  const tokensBefore = estimateCurrentProjectedTokens(projectedEntries, branchEntries);
  if (tokensBefore <= thresholdTokens) return undefined;

  const targetTokens = Math.floor(COMPACTION_RECOVERY_BAND * thresholdTokens);
  const minRequiredSavings = Math.max(
    MIN_SHAKE_SAVINGS_TOKENS,
    Math.ceil(tokensBefore * SHAKE_MIN_SAVINGS_RATIO),
  );

  // Entries at index 0 can be the active compaction summary; never shake it.
  const firstPostCompactionIdx = projectedEntries[0]?.sourceEntry.type === "compaction" ? 1 : 0;

  const cacheWarm = isPromptCacheWarm(model, branchEntries, now);
  const eligibleStartIdx = cacheWarm
    ? computeWarmShakeFloor(projectedEntries, firstPostCompactionIdx, model)
    : firstPostCompactionIdx;

  if (eligibleStartIdx >= projectedEntries.length) return undefined;

  // Compute the 16k protected recent tail across projected entries.
  let tailTokens = 0;
  let protectTailStartIdx = projectedEntries.length;
  for (let i = projectedEntries.length - 1; i >= firstPostCompactionIdx; i--) {
    const entry = projectedEntries[i];
    if (!entry) continue;
    tailTokens += estimateProjectedEntryTokens(entry);
    protectTailStartIdx = i;
    if (tailTokens >= DEFAULT_PROTECT_TOKENS) break;
  }

  const toolCalls = collectToolCalls(projectedEntries);
  const supersededIds = findSupersededReadEntryIds(
    projectedEntries,
    firstPostCompactionIdx,
    toolCalls,
    cwd,
  );

  const candidates: Candidate[] = [];
  for (let i = eligibleStartIdx; i < projectedEntries.length; i++) {
    const entry = projectedEntries[i];
    if (entry?.sourceEntry.type !== "message") continue;
    if (entry.sourceEntry.message.role !== "toolResult") continue;
    const projectedMsg = entry.messages[0];
    if (projectedMsg?.role !== "toolResult") continue;

    const call = toolCalls.get(projectedMsg.toolCallId);
    if (isProtectedResult(projectedMsg, call, cwd, artifactDir)) continue;

    const { text, images, textTokens } = extractToolResultTextAndImages(projectedMsg);
    if (text.length === 0 || isAlreadyShakenText(text)) continue;

    const isSuperseded = supersededIds.has(entry.sourceEntry.id);
    if (!isSuperseded && textTokens < HEAVY_TOOL_RESULT_MIN_TOKENS) continue;

    candidates.push({
      entryIndex: i,
      targetId: entry.sourceEntry.id,
      label: formatToolLabel(projectedMsg.toolName, call),
      images,
      originalText: text,
      originalTokens: textTokens,
      inProtectTail: i >= protectTailStartIdx,
      superseded: isSuperseded,
    });
  }

  if (candidates.length === 0) return undefined;

  interface MutableDecision {
    readonly candidate: Candidate;
    mode: "superseded" | "compact" | "elide";
    savedTokens: number;
  }

  const placeholderPathSample = `${artifactDir ?? "/tmp/pi-compaction"}/99.log`;
  const decisions = new Map<string, MutableDecision>();
  let tokensFreed = 0;

  const estimateSaved = (candidate: Candidate, previewText: string): number => {
    const nextTokens = Math.ceil(previewText.length / 4);
    return Math.max(0, candidate.originalTokens - nextTokens);
  };

  // Stage 1: Superseded reads (even inside recent tail, since the newer read is present).
  for (const candidate of candidates) {
    if (!candidate.superseded) continue;
    const saved = estimateSaved(candidate, SUPERSEDED_READ_NOTICE);
    if (saved <= 0) continue;
    decisions.set(candidate.targetId, { candidate, mode: "superseded", savedTokens: saved });
    tokensFreed += saved;
  }

  // Stage 2: Structural compaction (head + signal anchors + tail) outside protected tail.
  for (const candidate of candidates) {
    if (tokensBefore - tokensFreed <= targetTokens && tokensFreed >= minRequiredSavings) break;
    if (candidate.superseded || candidate.inProtectTail) continue;
    const sampleCompact = compactShakeText(candidate.originalText, {
      footer: (omitted) =>
        shakeCompactFooter(omitted, candidate.originalTokens, 1, placeholderPathSample),
    });
    if (sampleCompact !== undefined) {
      const saved = estimateSaved(candidate, sampleCompact);
      if (saved >= 48) {
        decisions.set(candidate.targetId, { candidate, mode: "compact", savedTokens: saved });
        tokensFreed += saved;
        continue;
      }
    }
    const sampleElide = shakePlaceholder(candidate.originalTokens, 1, placeholderPathSample);
    const saved = estimateSaved(candidate, sampleElide);
    if (saved > 0) {
      decisions.set(candidate.targetId, { candidate, mode: "elide", savedTokens: saved });
      tokensFreed += saved;
    }
  }

  // Stage 3: Escalate non-tail compacted regions oldest-first to 1-line placeholders if still above target.
  if (tokensBefore - tokensFreed > targetTokens || tokensFreed < minRequiredSavings) {
    for (const candidate of candidates) {
      if (tokensBefore - tokensFreed <= targetTokens && tokensFreed >= minRequiredSavings) break;
      const existing = decisions.get(candidate.targetId);
      if (existing?.mode !== "compact" || candidate.inProtectTail) continue;
      const sampleElide = shakePlaceholder(candidate.originalTokens, 1, placeholderPathSample);
      const elideSaved = estimateSaved(candidate, sampleElide);
      const extra = elideSaved - existing.savedTokens;
      if (extra > 0) {
        existing.mode = "elide";
        existing.savedTokens = elideSaved;
        tokensFreed += extra;
      }
    }
  }

  // Stage 4 (Tail burst relief): When a single massive dump right at the tail pushed
  // context past threshold, allow Stage 2 structural digest (NEVER 1-line elision!)
  // on oversized tail tool results so head/tail/error lines + recovery path remain visible.
  if (tokensBefore - tokensFreed > targetTokens || tokensFreed < minRequiredSavings) {
    for (const candidate of candidates) {
      if (tokensBefore - tokensFreed <= targetTokens && tokensFreed >= minRequiredSavings) break;
      if (!candidate.inProtectTail || decisions.has(candidate.targetId)) continue;
      const sampleCompact = compactShakeText(candidate.originalText, {
        footer: (omitted) =>
          shakeCompactFooter(omitted, candidate.originalTokens, 1, placeholderPathSample),
      });
      if (sampleCompact !== undefined) {
        const saved = estimateSaved(candidate, sampleCompact);
        if (saved >= 48) {
          decisions.set(candidate.targetId, { candidate, mode: "compact", savedTokens: saved });
          tokensFreed += saved;
        }
      }
    }
  }

  const tokensAfter = Math.max(0, tokensBefore - tokensFreed);
  if (tokensFreed < minRequiredSavings || tokensAfter > targetTokens) {
    return undefined;
  }

  const ordered = candidates
    .map((candidate) => decisions.get(candidate.targetId))
    .filter((item): item is MutableDecision => item !== undefined);

  if (ordered.length === 0) return undefined;

  const artifactRegions: ArtifactRegion[] = [];
  const plannedDrafts: PlannedShakeDraft[] = [];

  for (const decision of ordered) {
    const { candidate, mode } = decision;
    if (mode === "superseded") {
      plannedDrafts.push({
        targetId: candidate.targetId,
        images: candidate.images,
        kind: "superseded",
        originalTokens: candidate.originalTokens,
        buildText: () => SUPERSEDED_READ_NOTICE,
      });
      continue;
    }

    artifactRegions.push({
      label: candidate.label,
      tokens: candidate.originalTokens,
      originalText: candidate.originalText,
    });
    const regionNumber = artifactRegions.length;

    plannedDrafts.push({
      targetId: candidate.targetId,
      images: candidate.images,
      kind: mode,
      regionIndex: regionNumber,
      originalTokens: candidate.originalTokens,
      originalText: candidate.originalText,
      buildText: (artifactPath) => {
        if (mode === "compact") {
          const compacted = compactShakeText(candidate.originalText, {
            footer: (omitted) =>
              shakeCompactFooter(omitted, candidate.originalTokens, regionNumber, artifactPath),
          });
          if (compacted !== undefined) return compacted;
        }
        return shakePlaceholder(candidate.originalTokens, regionNumber, artifactPath);
      },
    });
  }

  return {
    tokensBefore,
    tokensAfter,
    tokensFreed,
    cacheWarm,
    artifactRegions,
    materialize(artifactPath: string | undefined): ContextEditEntryDraft[] {
      return plannedDrafts.map((draft) => {
        const textBlock: TextContent = {
          type: "text",
          text: draft.buildText(artifactPath),
        };
        return {
          type: "context_edit",
          targetId: draft.targetId,
          replacement: {
            content: [...draft.images, textBlock],
          },
        };
      });
    },
  };
}
