import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import {
  type BoundaryState,
  type compact,
  estimateTokens,
  type FileOperations,
  findCutPoint,
  type ProjectedSessionEntry,
  type SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import { isRecord, type ResolvedCompactionSettings } from "./config.ts";

export type CompactionPreparation = Parameters<typeof compact>[0];
type ProjectedMessage = ProjectedSessionEntry["messages"][number];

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
  previousDetails: unknown,
): FileOperations {
  const fileOps: FileOperations = {
    read: new Set<string>(),
    written: new Set<string>(),
    edited: new Set<string>(),
  };
  if (isRecord(previousDetails)) {
    const { readFiles, modifiedFiles } = previousDetails;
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
  for (const message of messages) extractFileOpsFromMessage(message, fileOps);
  return fileOps;
}

/** A draft edit invalidates provider usage. Replay system patches just as Pi does. */
export function estimateProjectedTokens(
  event: BoundaryState,
  persistedTokens: number | null,
): number {
  const { contextEntries, contextMessages } = event.context;
  if (persistedTokens !== null && !event.entries.some((draft) => draft.type === "context_edit")) {
    let tokens = persistedTokens;
    for (const entry of contextEntries.slice(contextEntries.length - event.entries.length)) {
      for (const message of entry.messages) tokens += estimateTokens(message);
    }
    return tokens;
  }

  const system = getCurrentSystemMessage(
    contextMessages.filter((message) => message.role === "system"),
  );
  let tokens = system ? estimateTokens(system) : 0;
  for (const message of contextMessages) {
    if (message.role !== "system") tokens += estimateTokens(message);
  }
  return tokens;
}

/**
 * Use only edited, model-visible messages. Preview-only drafts are retained:
 * their temporary IDs cannot serve as a committed firstKeptEntryId.
 */
export function prepareBranchCompaction(
  event: BoundaryState,
  settings: ResolvedCompactionSettings,
  tokensBefore: number,
): CompactionPreparation | undefined {
  const { contextEntries } = event.context;
  const persisted = contextEntries.slice(0, contextEntries.length - event.entries.length);
  const checkpoint = persisted[0];
  const previous =
    checkpoint?.sourceEntry.type === "compaction" && checkpoint.messages.length
      ? checkpoint.sourceEntry
      : undefined;
  const entries: SessionMessageEntry[] = [];
  for (const { sourceEntry, messages } of persisted) {
    if (sourceEntry.type === "compaction") continue;
    for (const message of messages) {
      entries.push({
        type: "message",
        id: sourceEntry.id,
        parentId: sourceEntry.parentId,
        timestamp: sourceEntry.timestamp,
        message,
      });
    }
  }
  const { firstKeptEntryIndex, isSplitTurn, turnStartIndex } = findCutPoint(
    entries,
    0,
    entries.length,
    settings.keepRecentTokens,
  );
  const firstKept = entries[firstKeptEntryIndex];
  if (!firstKept) return undefined;

  const prefix = entries.slice(0, firstKeptEntryIndex);
  const messages = (items: SessionMessageEntry[]) =>
    items.map((entry) => entry.message).filter((message) => message.role !== "system");
  const messagesToSummarize = messages(isSplitTurn ? prefix.slice(0, turnStartIndex) : prefix);
  const turnPrefixMessages = isSplitTurn ? messages(prefix.slice(turnStartIndex)) : [];
  if (!messagesToSummarize.length && !turnPrefixMessages.length) return undefined;

  return {
    firstKeptEntryId: firstKept.id,
    messagesToSummarize,
    turnPrefixMessages,
    isSplitTurn,
    tokensBefore,
    ...(previous ? { previousSummary: previous.summary } : {}),
    fileOps: extractFileOperations(
      [...messagesToSummarize, ...turnPrefixMessages],
      previous?.details,
    ),
    settings,
  };
}
