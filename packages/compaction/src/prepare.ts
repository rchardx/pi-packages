import {
  buildSessionProjection,
  calculateContextTokens,
  type compact,
  estimateTokens,
  type FileOperations,
  type ProjectedSessionEntry,
  type SessionEntry,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import { isRecord, type ResolvedCompactionSettings } from "./config.ts";

export type CompactionPreparation = Parameters<typeof compact>[0];
type ProjectedMessage = ProjectedSessionEntry["messages"][number];

/** Shared env marker set by `@rchardx/pi-subagents` in managed child processes. */
export const SUBAGENT_CHILD_ENV = "PI_SUBAGENT_CHILD";
/** Shared env marker set by `@rchardx/pi-swarm` in persistent worker processes. */
export const SWARM_WORKER_ENV = "PI_SWARM_WORKER";

function isCutPointMessage(message: ProjectedMessage): boolean {
  switch (message.role) {
    case "user":
    case "assistant":
    case "bashExecution":
    case "custom":
    case "branchSummary":
    case "compactionSummary":
      return true;
    case "toolResult":
      return false;
    default:
      return false;
  }
}

function isTurnStartMessage(message: ProjectedMessage): boolean {
  switch (message.role) {
    case "user":
    case "bashExecution":
    case "custom":
    case "branchSummary":
    case "compactionSummary":
      return true;
    case "assistant":
    case "toolResult":
      return false;
    default:
      return false;
  }
}

function isProjectedTurnStart(entry: ProjectedSessionEntry | undefined): boolean {
  if (!entry || entry.sourceEntry.type === "compaction") return false;
  return entry.messages.some(isTurnStartMessage);
}

function findProjectedTurnStartIndex(
  entries: readonly ProjectedSessionEntry[],
  entryIndex: number,
  startIndex: number,
): number {
  for (let i = entryIndex; i >= startIndex; i--) {
    if (isProjectedTurnStart(entries[i])) return i;
  }
  return -1;
}

function addFileOp(toolName: unknown, args: unknown, fileOps: FileOperations): void {
  if (typeof toolName !== "string" || !isRecord(args) || typeof args.path !== "string") return;
  if (!args.path) return;
  switch (toolName) {
    case "read":
      fileOps.read.add(args.path);
      break;
    case "write":
      fileOps.written.add(args.path);
      break;
    case "edit":
      fileOps.edited.add(args.path);
      break;
  }
}

function extractFileOpsFromMessage(message: ProjectedMessage, fileOps: FileOperations): void {
  if (message.role === "toolResult") {
    const nested =
      "nestedCalls" in message && isRecord(message.nestedCalls)
        ? message.nestedCalls.calls
        : undefined;
    if (Array.isArray(nested)) {
      for (const call of nested) {
        if (isRecord(call)) addFileOp(call.name, call.arguments, fileOps);
      }
    }
    return;
  }
  if (message.role !== "assistant" || !Array.isArray(message.content)) return;
  for (const block of message.content) {
    if (isRecord(block) && block.type === "toolCall") {
      addFileOp(block.name, block.arguments, fileOps);
    }
  }
}

function extractFileOperations(
  messages: readonly ProjectedMessage[],
  entries: readonly SessionEntry[],
  prevCompactionIndex: number,
): FileOperations {
  const fileOps: FileOperations = {
    read: new Set<string>(),
    written: new Set<string>(),
    edited: new Set<string>(),
  };
  if (prevCompactionIndex >= 0) {
    const prevCompaction = entries[prevCompactionIndex];
    if (prevCompaction?.type === "compaction" && isRecord(prevCompaction.details)) {
      const { readFiles, modifiedFiles } = prevCompaction.details;
      if (Array.isArray(readFiles)) {
        for (const file of readFiles) {
          if (typeof file === "string") fileOps.read.add(file);
        }
      }
      if (Array.isArray(modifiedFiles)) {
        for (const file of modifiedFiles) {
          if (typeof file === "string") fileOps.edited.add(file);
        }
      }
    }
  }
  for (const message of messages) {
    extractFileOpsFromMessage(message, fileOps);
  }
  return fileOps;
}

function getAssistantUsageTokens(message: ProjectedMessage): number | undefined {
  if (
    message.role !== "assistant" ||
    message.stopReason === "aborted" ||
    message.stopReason === "error" ||
    !message.usage
  ) {
    return undefined;
  }
  const total = calculateContextTokens(message.usage);
  return total > 0 ? total : undefined;
}

/**
 * Estimate projected context tokens matching Pi's `estimateProjectedContextTokens`:
 * anchors on the latest valid post-compaction/post-edit assistant usage plus trailing
 * message estimates, falling back to full message estimation when invalidated.
 */
export function estimateProjectedTokens(
  projectedEntries: readonly ProjectedSessionEntry[],
  projectedMessages: readonly ProjectedMessage[],
  branchEntries: readonly SessionEntry[],
  invalidateUsage = false,
): number {
  let lastUsageIndex: number | null = null;
  let usageTokens = 0;
  if (!invalidateUsage) {
    for (let i = projectedMessages.length - 1; i >= 0; i--) {
      const msg = projectedMessages[i];
      if (!msg) continue;
      const total = getAssistantUsageTokens(msg);
      if (total !== undefined) {
        lastUsageIndex = i;
        usageTokens = total;
        break;
      }
    }
  }

  if (lastUsageIndex !== null) {
    let projectedMessageIndex = 0;
    let usageEntryId: string | undefined;
    for (const entry of projectedEntries) {
      const nextIndex = projectedMessageIndex + entry.messages.length;
      if (lastUsageIndex < nextIndex) {
        usageEntryId = entry.sourceEntry.id;
        break;
      }
      projectedMessageIndex = nextIndex;
    }
    const usageEntryIndex = usageEntryId
      ? branchEntries.findIndex((entry) => entry.id === usageEntryId)
      : -1;
    let latestInvalidatingIndex = -1;
    for (let i = branchEntries.length - 1; i >= 0; i--) {
      const entry = branchEntries[i];
      if (entry?.type === "context_edit" || entry?.type === "compaction") {
        latestInvalidatingIndex = i;
        break;
      }
    }
    if (usageEntryIndex > latestInvalidatingIndex) {
      let trailingTokens = 0;
      for (let i = lastUsageIndex + 1; i < projectedMessages.length; i++) {
        const msg = projectedMessages[i];
        if (msg) trailingTokens += estimateTokens(msg);
      }
      return usageTokens + trailingTokens;
    }
  }

  let latestSystem: ProjectedMessage | undefined;
  let nonSystemTokens = 0;
  for (const msg of projectedMessages) {
    if (msg.role === "system") latestSystem = msg;
    else nonSystemTokens += estimateTokens(msg);
  }
  return (latestSystem ? estimateTokens(latestSystem) : 0) + nonSystemTokens;
}

function findProjectedCutPoint(
  entries: readonly ProjectedSessionEntry[],
  startIndex: number,
  endIndex: number,
  keepRecentTokens: number,
): { firstKeptEntryIndex: number; turnStartIndex: number; isSplitTurn: boolean } {
  const cutPoints: number[] = [];
  for (let i = startIndex; i < endIndex; i++) {
    const entry = entries[i];
    if (
      entry &&
      entry.sourceEntry.type !== "compaction" &&
      entry.messages.some(isCutPointMessage)
    ) {
      cutPoints.push(i);
    }
  }
  const firstCutPoint = cutPoints[0];
  if (firstCutPoint === undefined) {
    return { firstKeptEntryIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };
  }

  let accumulatedTokens = 0;
  let exceededBudget = false;
  let cutIndex = firstCutPoint;
  for (let i = endIndex - 1; i >= startIndex; i--) {
    const entry = entries[i];
    if (!entry) continue;
    const messageTokens = entry.messages.reduce((sum, message) => sum + estimateTokens(message), 0);
    if (messageTokens === 0) continue;
    accumulatedTokens += messageTokens;
    if (accumulatedTokens >= keepRecentTokens) {
      exceededBudget = true;
      cutIndex =
        cutPoints.find((candidate) => candidate >= i) ??
        cutPoints[cutPoints.length - 1] ??
        firstCutPoint;
      break;
    }
  }

  const suffix = entries.slice(cutIndex + 1, endIndex);
  const isIntrinsicallyVisible = (entry: ProjectedSessionEntry): boolean =>
    entry.sourceEntry.type !== "context_edit" &&
    sessionEntryToContextMessages(entry.sourceEntry).length > 0;
  const isOmitted = (entry: ProjectedSessionEntry): boolean =>
    isIntrinsicallyVisible(entry) && entry.messages.length === 0;
  const omittedSuffixIds = new Set(suffix.filter(isOmitted).map((entry) => entry.sourceEntry.id));
  const hasExternalReplacement = suffix.some(
    (entry) =>
      entry.sourceEntry.type === "context_edit" &&
      entry.sourceEntry.replacement !== null &&
      !omittedSuffixIds.has(entry.sourceEntry.targetId),
  );
  const isRecoveryOmissionSuffix =
    exceededBudget &&
    !hasExternalReplacement &&
    suffix.some(
      (entry) =>
        entry.sourceEntry.type === "message" &&
        entry.sourceEntry.message.role === "assistant" &&
        isOmitted(entry),
    ) &&
    suffix.every(
      (entry) =>
        entry.sourceEntry.type !== "compaction" &&
        (!isIntrinsicallyVisible(entry) || isOmitted(entry)),
    );
  if (isRecoveryOmissionSuffix) cutIndex++;

  while (cutIndex > startIndex) {
    const previous = entries[cutIndex - 1];
    if (!previous || previous.sourceEntry.type === "compaction" || previous.messages.length > 0) {
      break;
    }
    cutIndex--;
  }
  const startsTurn = isProjectedTurnStart(entries[cutIndex]);
  const turnStartIndex = startsTurn
    ? -1
    : findProjectedTurnStartIndex(entries, cutIndex, startIndex);
  return {
    firstKeptEntryIndex: cutIndex,
    turnStartIndex,
    isSplitTurn: !startsTurn && turnStartIndex !== -1,
  };
}

function getMessagesForCompaction(entry: ProjectedSessionEntry): ProjectedMessage[] {
  if (entry.sourceEntry.type === "compaction") return [];
  return entry.messages.filter((message) => message.role !== "system");
}

/**
 * Prepare a branch for compaction using Pi's cut-point and split-turn invariants.
 * Returns undefined when the branch is already compacted or has no summarizable prefix.
 */
export function prepareBranchCompaction(
  pathEntries: readonly SessionEntry[],
  settings: ResolvedCompactionSettings,
): CompactionPreparation | undefined {
  const lastEntry = pathEntries[pathEntries.length - 1];
  if (!lastEntry || lastEntry.type === "compaction") {
    return undefined;
  }

  const mutableEntries = [...pathEntries];
  const projection = buildSessionProjection(mutableEntries);
  const projectedEntries = projection.entries;
  const sourceEntries = projectedEntries.map((entry) => entry.sourceEntry);
  const prevCompactionIndex = projectedEntries.findIndex(
    (entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
  );

  let previousSummary: string | undefined;
  let boundaryStart = 0;
  if (prevCompactionIndex >= 0) {
    const prevSource = projectedEntries[prevCompactionIndex]?.sourceEntry;
    if (prevSource?.type === "compaction") {
      previousSummary = prevSource.summary;
    }
    boundaryStart = prevCompactionIndex + 1;
  }
  const boundaryEnd = projectedEntries.length;
  const tokensBefore = estimateProjectedTokens(
    projectedEntries,
    projection.messages,
    mutableEntries,
  );
  const cutPoint = findProjectedCutPoint(
    projectedEntries,
    boundaryStart,
    boundaryEnd,
    settings.keepRecentTokens,
  );
  const firstKeptEntry = projectedEntries[cutPoint.firstKeptEntryIndex]?.sourceEntry;
  if (!firstKeptEntry?.id) return undefined;

  const historyEnd = cutPoint.isSplitTurn ? cutPoint.turnStartIndex : cutPoint.firstKeptEntryIndex;
  const messagesToSummarize = projectedEntries
    .slice(boundaryStart, historyEnd)
    .flatMap(getMessagesForCompaction);
  const turnPrefixMessages = cutPoint.isSplitTurn
    ? projectedEntries
        .slice(cutPoint.turnStartIndex, cutPoint.firstKeptEntryIndex)
        .flatMap(getMessagesForCompaction)
    : [];

  if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) {
    return undefined;
  }

  const fileOps = extractFileOperations(messagesToSummarize, sourceEntries, prevCompactionIndex);
  if (cutPoint.isSplitTurn) {
    for (const message of turnPrefixMessages) {
      extractFileOpsFromMessage(message, fileOps);
    }
  }

  return {
    firstKeptEntryId: firstKeptEntry.id,
    messagesToSummarize,
    turnPrefixMessages,
    isSplitTurn: cutPoint.isSplitTurn,
    tokensBefore,
    ...(previousSummary !== undefined ? { previousSummary } : {}),
    fileOps,
    settings,
  };
}

export function hasNonZeroUsage(usage: {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: { total: number };
}): boolean {
  return (
    usage.input > 0 ||
    usage.output > 0 ||
    usage.cacheRead > 0 ||
    usage.cacheWrite > 0 ||
    usage.totalTokens > 0 ||
    usage.cost.total > 0
  );
}

export function findLastAssistantStopReason(
  branchEntries: readonly SessionEntry[],
): string | undefined {
  for (let i = branchEntries.length - 1; i >= 0; i--) {
    const entry = branchEntries[i];
    if (entry?.type === "message" && entry.message.role === "assistant") {
      return entry.message.stopReason;
    }
  }
  return undefined;
}
