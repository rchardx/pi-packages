import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type Api, getPromptCacheTtlMs, type Model } from "@earendil-works/pi-ai";
import {
  convertToLlm,
  estimateTokens,
  type ProjectedSessionEntry,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";

/** Anthropic's automatic prompt-cache lookback limit (in wire block positions). */
export const ANTHROPIC_CACHE_LOOKBACK_POSITIONS = 20;

/**
 * Safety margin reserved for the next request's user input and request-time
 * projections (`20 - 6 = 14` positions, matching oh-my-pi's lookback budget).
 */
export const RESERVED_LOOKBACK_POSITIONS = 6;

/**
 * Maximum tokens of post-candidate messages allowed when shaking inside a warm
 * prompt cache. Anything deeper belongs to the warm cached prefix and is left
 * for Warm-Prefix Handoff compaction instead of forcing a large cacheWrite.
 */
export const WARM_CACHE_MAX_SUFFIX_TOKENS = 16_000;

function parseEntryTimestampMs(isoTimestamp: string): number | undefined {
  const parsed = Date.parse(isoTimestamp);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Determine whether the active model's prompt cache is currently warm based on
 * Pi's model `promptCache` TTL metadata and the active branch's latest
 * same-model assistant response or `cache_warm` refresh entry.
 */
export function isPromptCacheWarm(
  model: Model<Api>,
  branchEntries: readonly SessionEntry[],
  now = Date.now(),
): boolean {
  const ttlMs = getPromptCacheTtlMs(model, undefined);
  if (ttlMs === undefined || ttlMs <= 0) return false;

  let latestTouchMs: number | undefined;

  for (let i = branchEntries.length - 1; i >= 0; i--) {
    const entry = branchEntries[i];
    if (!entry) continue;

    if (entry.type === "usage" && entry.kind === "cache_warm") {
      if (entry.provider !== model.provider || entry.model !== model.id) {
        return false;
      }
      const ts = parseEntryTimestampMs(entry.timestamp);
      if (ts !== undefined && (latestTouchMs === undefined || ts > latestTouchMs)) {
        latestTouchMs = ts;
      }
      break;
    }

    if (entry.type === "message" && entry.message.role === "assistant") {
      const assistant = entry.message;
      if (assistant.stopReason === "aborted" || assistant.stopReason === "error") {
        continue;
      }
      if (assistant.provider !== model.provider || assistant.model !== model.id) {
        return false;
      }
      const ts =
        typeof assistant.timestamp === "number" && Number.isFinite(assistant.timestamp)
          ? assistant.timestamp
          : parseEntryTimestampMs(entry.timestamp);
      if (ts !== undefined && (latestTouchMs === undefined || ts > latestTouchMs)) {
        latestTouchMs = ts;
      }
      break;
    }
  }

  if (latestTouchMs === undefined) return false;
  const elapsed = now - latestTouchMs;
  return elapsed >= 0 && elapsed < ttlMs;
}

export function estimateProjectedEntryTokens(entry: ProjectedSessionEntry): number {
  let total = 0;
  for (const message of entry.messages) {
    if (message.role === "system") continue;
    total += estimateTokens(message);
  }
  return total;
}

type LookbackBlock = "tool_use" | "tool_result" | undefined;

function usesAnthropicLookback(model: Model<Api>): boolean {
  return (
    model.api === "anthropic-messages" ||
    model.api === "bedrock-converse-stream" ||
    model.provider === "anthropic"
  );
}

/**
 * Compute the earliest entry index in `entries[start..]` that sits within
 * Anthropic's 20-position cache lookback window (with 6 positions reserved for
 * the upcoming turn), mirroring oh-my-pi's `cacheLookbackFloor`.
 */
export function computeAnthropicLookbackFloor(
  entries: readonly ProjectedSessionEntry[],
  start: number,
): number {
  let positions = RESERVED_LOOKBACK_POSITIONS;
  let later: LookbackBlock;
  let runHoistsImages = false;
  let newerIsAssistant = false;

  const add = (block: LookbackBlock): void => {
    if (block === undefined || block !== later) positions++;
    later = block;
  };

  let floor = entries.length;
  for (let i = entries.length - 1; i >= start; i--) {
    const entry = entries[i];
    if (!entry) continue;
    const nonSystem: AgentMessage[] = entry.messages.filter((m) => m.role !== "system");
    const sent = nonSystem.length > 0 ? convertToLlm(nonSystem) : [];

    for (let m = sent.length - 1; m >= 0; m--) {
      const llm = sent[m];
      if (!llm) continue;

      if (llm.role === "toolResult") {
        if (later !== "tool_result") runHoistsImages = false;
        add("tool_result");
        let images = 0;
        if (llm.isError) {
          for (const block of llm.content) {
            if (block.type === "image") images++;
          }
        }
        if (images > 0) {
          positions += runHoistsImages ? images : images + 1;
          runHoistsImages = true;
        }
        newerIsAssistant = false;
      } else if (llm.role === "assistant") {
        let pad = newerIsAssistant;
        for (let b = llm.content.length - 1; b >= 0; b--) {
          const block = llm.content[b];
          if (!block) continue;
          if (block.type === "text" && block.text.trim().length === 0) continue;
          if (pad) {
            add(undefined);
            pad = false;
          }
          add(block.type === "toolCall" ? "tool_use" : undefined);
          newerIsAssistant = true;
        }
      } else if (llm.role === "user") {
        const blocks =
          typeof llm.content === "string"
            ? llm.content.trim().length > 0
              ? 1
              : 0
            : llm.content.length;
        if (blocks === 0) continue;
        for (let b = blocks; b > 0; b--) add(undefined);
        newerIsAssistant = false;
      }
    }

    if (positions >= ANTHROPIC_CACHE_LOOKBACK_POSITIONS) return floor;
    if (nonSystem.some((msg) => msg.role === "assistant")) {
      floor = i;
    }
  }
  return start;
}

/**
 * Earliest projected-entry index eligible for Shake when the prompt cache is
 * warm: bounded by both `WARM_CACHE_MAX_SUFFIX_TOKENS` (never invalidating a
 * large already-cached suffix) and Anthropic's block lookback window.
 */
export function computeWarmShakeFloor(
  entries: readonly ProjectedSessionEntry[],
  start: number,
  model: Model<Api>,
  maxSuffixTokens = WARM_CACHE_MAX_SUFFIX_TOKENS,
): number {
  let suffixTokens = 0;
  let tokenFloor = entries.length;

  for (let i = entries.length - 1; i >= start; i--) {
    const entry = entries[i];
    if (!entry) continue;
    const entryTokens = estimateProjectedEntryTokens(entry);
    // Count the suffix that follows a candidate tool result.
    if (suffixTokens <= maxSuffixTokens) {
      tokenFloor = i;
    }
    suffixTokens += entryTokens;
  }

  if (!usesAnthropicLookback(model)) {
    return Math.max(start, tokenFloor);
  }
  return Math.max(start, tokenFloor, computeAnthropicLookbackFloor(entries, start));
}
