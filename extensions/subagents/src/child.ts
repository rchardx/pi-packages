import { randomUUID } from "node:crypto";
import { contentText } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolExecutionEndEvent,
  ToolExecutionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { boundedUtf8, record } from "../../../shared/agents/payload.ts";
import { isToolReachable } from "../../../shared/agents/session.ts";
import {
  ActivityWindow,
  formatIncompleteReport,
  formatPartialProgress,
  MAX_REPORT_BYTES,
  type Phase,
  type Progress,
  partialText,
} from "./activity.ts";
import { CHILD_ENV, type DeliveryAck, type Result, subagentChildBridge } from "./bridge.ts";
import {
  AgentInbox,
  formatWaitOutcome,
  MAX_INBOX_MESSAGES,
  MAX_WAIT_SECONDS,
  messageParameter,
  SubagentSendOutputSchema,
  waitTimeoutParameter,
} from "./inbox.ts";
import { formatMessage, MESSAGE_TYPE } from "./notify.ts";
import {
  type ChildConfig,
  hasNonZeroUsage,
  MAIN_AGENT_ID,
  type MessageEnvelope,
  type ParentToChildMessage,
} from "./protocol.ts";

const SHARED_CHILD_INSTRUCTIONS = [
  "Operate strictly within your assigned scope; the working directory is shared with other agents and changes are not rolled back, so preserve unrelated work.",
  "Report blockers or out-of-scope decisions rather than guessing beyond your assignment.",
];

const CHILD_INSTRUCTIONS = [
  "You are a subagent executing a delegated responsibility.",
  ...SHARED_CHILD_INSTRUCTIONS,
  'Messages from the parent ("main") refine or redirect your assignment.',
  "Finish with a concise report covering work completed, files changed, verification results, and remaining risks.",
].join("\n");

export function childInstructions(
  communication: { canSend: boolean; canWait: boolean },
  role?: string,
  roleInstructions?: string,
  managed = false,
): string {
  const lines = managed ? [...SHARED_CHILD_INSTRUCTIONS] : [CHILD_INSTRUCTIONS];
  if (role) lines.push(`Your assigned role is ${role}.`);
  if (!managed) {
    if (communication.canSend) {
      lines.push("Use subagent_send to message the parent.");
    }
    if (communication.canWait) {
      lines.push(
        "If you need a reply from the parent, call subagent_wait instead of giving a final answer. A final answer ends your task unless a message is already queued.",
      );
    }
  }
  const base = lines.join("\n");
  const extra = roleInstructions?.trim();
  if (!extra) return base;
  const heading = role ? `Role instructions (${role}):` : "Role instructions:";
  return `${base}\n\n${heading}\n${extra}`;
}

/** Loaded only in the managed CLI process; IPC is separate from extension stdout. */
export default async function child(pi: ExtensionAPI) {
  if (process.env[CHILD_ENV] !== "1" || !process.send) {
    throw new Error("The subagent child extension requires a managed IPC process.");
  }
  const inbox = new AgentInbox();
  const pendingRequests = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  const waitingDeliveries: MessageEnvelope[] = [];
  let wakeWaiting: (() => void) | undefined;

  const rejectPendingRequests = (reason: string) => {
    for (const pending of pendingRequests.values()) {
      pending.reject(new Error(reason));
    }
    pendingRequests.clear();
  };

  let prepared = false;
  let closing = false;
  let session: ExtensionContext | undefined;
  let release: (() => void) | undefined;
  const run = new Promise<void>((resolve) => {
    release = resolve;
  });

  const releaseChildWaits = (reason: string) => {
    closing = true;
    rejectPendingRequests(reason);
    inbox.clear();
    waitingDeliveries.length = 0;
    release?.();
    wakeWaiting?.();
  };

  // Install before waiting for configuration so startup cannot outlive its owner.
  process.on("disconnect", () => {
    releaseChildWaits("Parent IPC channel disconnected.");
    process.kill(process.pid, "SIGTERM");
  });

  const send = (message: unknown) => {
    if (process.connected) process.send?.(message, () => {});
  };

  const config = await new Promise<ChildConfig>((resolve) => {
    process.on("message", (raw: unknown) => {
      if (!record(raw) || typeof raw.type !== "string") return;
      const message = raw as ParentToChildMessage;
      switch (message.type) {
        case "run":
          release?.();
          break;
        case "configure":
          resolve(message.config);
          break;
        case "deliver": {
          const replyAck = (ack: DeliveryAck) => {
            send({ type: "delivery_ack", deliveryId: message.deliveryId, ...ack });
          };
          if (!prepared || closing || !session) {
            replyAck({ accepted: false, reason: "finished" });
            break;
          }
          if (wakeWaiting !== undefined) {
            if (waitingDeliveries.length >= MAX_INBOX_MESSAGES) {
              replyAck({ accepted: false, reason: "queue_full" });
              break;
            }
            waitingDeliveries.push(message.envelope);
            replyAck({ accepted: true });
            wakeWaiting();
            break;
          }
          // Pi owns the settlement decision: a message steered into an active run is
          // processed before that run settles, including continuations requested by
          // other extensions. Once the run is idle, accepting would start a new run
          // after the terminal result, so the sender gets an explicit rejection.
          if (session.isIdle()) {
            replyAck({ accepted: false, reason: "finished" });
            break;
          }
          if (!inbox.acceptMessage()) {
            replyAck({ accepted: false, reason: "queue_full" });
            break;
          }
          try {
            pi.sendMessage(
              {
                customType: MESSAGE_TYPE,
                content: config.managed
                  ? message.envelope.message
                  : formatMessage(message.envelope),
                display: true,
                details: message.envelope,
              },
              { deliverAs: "steer", triggerTurn: true },
            );
            replyAck({ accepted: true });
          } catch {
            inbox.consumeMessage();
            replyAck({ accepted: false, reason: "finished" });
          }
          break;
        }
        case "send_result":
        case "extension_result": {
          const pending = pendingRequests.get(message.requestId);
          if (pending) {
            pendingRequests.delete(message.requestId);
            if (message.error !== undefined) pending.reject(new Error(message.error));
            else pending.resolve(message.data);
          }
          break;
        }
      }
    });
    send({ type: "hello" });
  });

  const sendIpcRequest = (
    ipcPayload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    if (signal?.aborted) return Promise.reject(new Error("Operation cancelled."));
    if (!process.connected || closing) {
      return Promise.reject(new Error("Parent IPC channel disconnected."));
    }
    const requestId = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = () => {
        if (pendingRequests.delete(requestId)) {
          reject(new Error("Operation cancelled."));
        }
      };
      pendingRequests.set(requestId, {
        resolve: (value) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      process.send?.({ ...ipcPayload, requestId }, (error) => {
        if (error && pendingRequests.delete(requestId)) {
          signal?.removeEventListener("abort", onAbort);
          reject(new Error("Child IPC request failed."));
        }
      });
    });
  };

  /** Resolves once the root session has accepted the message for its next turn. */
  const sendToParent = async (message: string, signal?: AbortSignal): Promise<void> => {
    await sendIpcRequest({ type: "send", message }, signal);
  };

  if (config.managed) {
    subagentChildBridge.register(pi.events, {
      callParent: (payload, signal) => sendIpcRequest({ type: "extension_call", payload }, signal),
    });
  } else {
    // A child runs headless, so these tools carry no renderers.
    pi.registerTool({
      name: "subagent_send",
      label: "subagent_send",
      promptSnippet: "Queue a message for the parent session's next turn",
      description:
        "Send a message to the parent session that delegated this task. It is queued for the parent's next turn; this does not wait for a reply.",
      parameters: Type.Object({ message: messageParameter }),
      outputSchema: SubagentSendOutputSchema,
      async execute(_callId, { message }, signal) {
        await sendToParent(message, signal);
        return {
          content: [
            {
              type: "text",
              text: `Queued message for ${MAIN_AGENT_ID}'s next turn.`,
            },
          ],
          details: { to: MAIN_AGENT_ID },
          structuredContent: { to: MAIN_AGENT_ID },
        };
      },
    });

    pi.registerTool({
      name: "subagent_wait",
      label: "subagent_wait",
      exposure: "model-only",
      promptSnippet: "Wait for a message from the parent session",
      description:
        "Wait without polling for a message from the parent session; returns immediately if one is already queued.",
      parameters: Type.Object({ timeoutSeconds: waitTimeoutParameter(MAX_WAIT_SECONDS) }),
      async execute(_callId, { timeoutSeconds }, signal, _onUpdate, ctx) {
        const outcome = await inbox.wait(
          timeoutSeconds,
          signal,
          undefined,
          () => ctx.hasPendingMessages() || inbox.hasQueued(),
        );
        return {
          content: [{ type: "text", text: formatWaitOutcome(outcome) }],
          details: outcome,
        };
      },
    });
  }

  const onStopSignal = () => {
    releaseChildWaits("Child process received stop signal.");
  };

  // CLI --tools is also a registration whitelist. Restore model exposure only
  // after registration, before the first prompt and its extension hooks are built.
  pi.on("session_start", (_event, ctx) => {
    session = ctx;
    lastScannedLeafId = null;
    scannedEntryCount = 0;
    pi.setActiveTools(config.activeTools);
    // Install after Pi's print-mode signal handlers so SIGTERM/SIGHUP unblocks
    // child-owned waits while Pi's runtime.dispose() drains session_shutdown and credentials.
    process.on("SIGTERM", onStopSignal);
    process.on("SIGHUP", onStopSignal);
  });
  pi.on("session_shutdown", () => {
    flushSessionUsageEntries();
    session = undefined;
    releaseChildWaits("Child session shut down.");
    process.off("SIGTERM", onStopSignal);
    process.off("SIGHUP", onStopSignal);
    process.channel?.unref();
  });

  let requests = 0;
  let tokens = 0;
  let phase: Phase | undefined;
  let lastStopReason: string | undefined;
  let lastAssistantText: string | undefined;
  let activity = new ActivityWindow();
  let lastOutcome:
    | { status: "completed"; report: string }
    | { status: "limit_reached"; headline: string }
    | { status: "failed"; headline: string }
    | undefined;

  let lastScannedLeafId: string | null = null;
  let scannedEntryCount = 0;

  const flushSessionUsageEntries = () => {
    const manager = session?.sessionManager;
    if (!manager) return;
    const leafId = manager.getLeafId();
    if (leafId === lastScannedLeafId) return;
    lastScannedLeafId = leafId;
    const entries = manager.getEntries();
    if (entries.length < scannedEntryCount) scannedEntryCount = 0;
    for (let i = scannedEntryCount; i < entries.length; i++) {
      const entry = entries[i];
      if (entry?.type !== "usage") continue;
      if (entry.provider && entry.model && hasNonZeroUsage(entry.usage)) {
        send({
          type: "usage",
          usage: { provider: entry.provider, model: entry.model, usage: entry.usage },
        });
      }
    }
    scannedEntryCount = entries.length;
  };

  const currentProgress = (): Progress => ({
    requests,
    tokens,
    ...(phase ? { phase } : {}),
    ...(lastAssistantText ? { partial: lastAssistantText } : {}),
    activity: activity.snapshot(),
  });

  const sendProgress = () => {
    flushSessionUsageEntries();
    send({ type: "progress", progress: currentProgress() });
  };

  pi.on("before_agent_start", async (event, ctx) => {
    if (!prepared) {
      const active = new Set(pi.getActiveTools());
      const available = new Set(
        pi
          .getAllTools()
          .filter(
            (tool) =>
              tool.exposure === "codemode" ||
              tool.exposure === "deferred" ||
              (tool.exposure !== "hidden" && active.has(tool.name)),
          )
          .map((tool) => tool.name),
      );
      const pendingPrefixes = pi
        .getPendingNamespaces()
        .map(({ namespace }) => `${namespace.name}__`);
      const missing = config.requiredTools.filter(
        (tool) =>
          !available.has(tool) && !pendingPrefixes.some((prefix) => tool.startsWith(prefix)),
      );
      if (
        ctx.model?.provider !== config.provider ||
        ctx.model.id !== config.model ||
        (config.modelConfig &&
          (ctx.model.api !== config.modelConfig.api ||
            ctx.model.baseUrl !== config.modelConfig.baseUrl)) ||
        missing.length
      ) {
        closing = true;
        send({
          type: "startup_error",
          error: `Child environment unavailable: model ${config.provider}/${config.model}; missing tools: ${missing.join(", ") || "none"}.`,
        });
        ctx.abort();
        throw new Error("Child model or required tools are unavailable; no fallback is allowed.");
      }
      prepared = true;
      send({ type: "ready" });
      await run;
      if (closing) {
        ctx.abort();
        return;
      }
    }
    const communication = {
      canSend: isToolReachable("subagent_send", event.systemPromptOptions, true),
      canWait: isToolReachable("subagent_wait", event.systemPromptOptions),
    };
    event.systemPromptOptions.sections.subagent_child = childInstructions(
      communication,
      config.role,
      config.instructions,
      config.managed,
    );
  });

  pi.on("turn_start", (_event, ctx) => {
    // Pi still announces the turn that follows a tool interrupted by an abort; that turn
    // never reaches the model.
    if (ctx.signal?.aborted) return;
    phase = undefined;
    requests++;
    sendProgress();
  });

  pi.on("message_update", ({ assistantMessageEvent: { type } }) => {
    // Providers can interleave deltas and close earlier blocks at the end of the stream.
    if (type !== "thinking_start" && type !== "text_start" && type !== "toolcall_start") return;
    const next =
      type === "thinking_start" ? "thinking" : type === "text_start" ? "responding" : undefined;
    if (next === phase) return;
    phase = next;
    sendProgress();
  });

  const onToolExecution = (event: ToolExecutionStartEvent | ToolExecutionEndEvent) => {
    phase = undefined;
    activity.record(event);
    sendProgress();
  };
  pi.on("tool_execution_start", onToolExecution);
  pi.on("tool_execution_end", onToolExecution);

  pi.on("message_end", (event) => {
    if (event.message.role === "custom" && event.message.customType === MESSAGE_TYPE) {
      inbox.consumeMessage();
      return;
    }
    if (event.message.role !== "assistant") return;
    phase = undefined;
    const message = event.message;
    lastStopReason = message.stopReason;
    tokens += message.usage.totalTokens;
    const model = message.responseModel ?? message.model;
    if (message.provider && model && hasNonZeroUsage(message.usage)) {
      send({
        type: "usage",
        usage: {
          provider: message.provider,
          model,
          usage: message.usage,
        },
      });
    }
    const text = contentText(message.content);
    const trimmedText = text.trim();
    if (trimmedText && (message.stopReason !== "aborted" || lastAssistantText === undefined)) {
      lastAssistantText = partialText(trimmedText);
    }
    if (message.stopReason === "stop" && trimmedText.length > 0) {
      lastOutcome = { status: "completed", report: boundedUtf8(text, MAX_REPORT_BYTES) };
    } else if (message.stopReason === "length") {
      lastOutcome = {
        status: "limit_reached",
        headline: "Response token limit reached (stop reason: length).",
      };
    } else {
      lastOutcome = {
        status: "failed",
        headline: message.errorMessage || `No final answer (stop reason: ${message.stopReason}).`,
      };
    }
    sendProgress();
  });

  if (config.keepAlive) {
    pi.on("agent_before_settle", async (event, ctx) => {
      if (
        event.continue ||
        inbox.hasQueued() ||
        ctx.hasPendingMessages() ||
        closing ||
        lastStopReason === "error" ||
        lastOutcome?.status === "limit_reached"
      ) {
        return;
      }
      flushSessionUsageEntries();
      if (waitingDeliveries.length === 0) {
        const report =
          lastOutcome?.status === "completed"
            ? lastOutcome.report
            : (lastAssistantText ?? "(Completed turn without text output.)");
        const waitForWake = new Promise<void>((resolve) => {
          wakeWaiting = resolve;
        });
        send({
          type: "idle",
          result: { status: "completed", report, requests, tokens },
        });
        await waitForWake;
        wakeWaiting = undefined;
        if (closing || waitingDeliveries.length === 0) return;
      }
      const batch = waitingDeliveries.splice(0);
      requests = 0;
      tokens = 0;
      phase = undefined;
      lastStopReason = undefined;
      lastAssistantText = undefined;
      lastOutcome = undefined;
      activity = new ActivityWindow();
      return {
        entries: [
          ...event.entries,
          ...batch.map((envelope) => ({
            type: "custom_message" as const,
            customType: MESSAGE_TYPE,
            content: config.managed ? envelope.message : formatMessage(envelope),
            display: true,
            details: envelope,
          })),
        ],
        continue: true,
      };
    });
  }

  pi.on("agent_settled", (event) => {
    closing = true;
    inbox.clear();
    flushSessionUsageEntries();
    const partial = formatPartialProgress(currentProgress());
    let result: Result;
    if (event.aborted) {
      result = {
        status: "cancelled",
        report: formatIncompleteReport("Child run aborted.", partial),
        requests,
        tokens,
      };
    } else if (lastOutcome?.status === "completed") {
      result = {
        status: "completed",
        report: lastOutcome.report,
        requests,
        tokens,
      };
    } else {
      result = {
        status: lastOutcome?.status ?? "failed",
        report: formatIncompleteReport(
          lastOutcome?.headline ?? "No final assistant response.",
          partial,
        ),
        requests,
        tokens,
      };
    }
    send({ type: "result", result });
  });
}
