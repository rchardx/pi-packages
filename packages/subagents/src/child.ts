import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  AgentInbox,
  formatWaitOutcome,
  SubagentSendOutputSchema,
  waitTimeoutParameter,
} from "./inbox.ts";
import {
  formatMessage,
  formatPartialProgress,
  summarizeToolCall,
  type ToolActivityState,
} from "./notify.ts";
import {
  boundedUtf8,
  CHILD_ENV,
  type ChildConfig,
  childInstructions,
  type DeliveryAck,
  formatIncompleteReport,
  hasNonZeroUsage,
  isToolReachable,
  MAIN_AGENT_ID,
  MAX_ACTIVITY_ENTRIES,
  MAX_INBOX_MESSAGES,
  MAX_MESSAGE_BYTES,
  MAX_PARTIAL_TEXT_BYTES,
  MAX_WAIT_SECONDS,
  MESSAGE_TYPE,
  type MessageEnvelope,
  type ParentToChildMessage,
  type Progress,
  type Result,
  record,
  subagentChildBridge,
} from "./protocol.ts";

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
  let isWaiting = false;
  let wakeWaiting: (() => void) | undefined;

  const rejectPendingRequests = (reason: string) => {
    for (const pending of pendingRequests.values()) {
      pending.reject(new Error(reason));
    }
    pendingRequests.clear();
  };

  // Install before waiting for configuration so startup cannot outlive its owner.
  process.on("disconnect", () => {
    closing = true;
    rejectPendingRequests("Parent IPC channel disconnected.");
    inbox.clear();
    waitingDeliveries.length = 0;
    wakeWaiting?.();
    process.kill(process.pid, "SIGTERM");
  });

  const send = (message: unknown) => {
    if (process.connected) process.send?.(message, () => {});
  };

  let prepared = false;
  let closing = false;
  let session: ExtensionContext | undefined;
  let sessionManager: ExtensionContext["sessionManager"] | undefined;
  let release: (() => void) | undefined;
  const run = new Promise<void>((resolve) => {
    release = resolve;
  });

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
          if (isWaiting) {
            if (waitingDeliveries.length >= MAX_INBOX_MESSAGES) {
              replyAck({ accepted: false, reason: "queue_full" });
              break;
            }
            waitingDeliveries.push(message.envelope);
            replyAck({ accepted: true });
            wakeWaiting?.();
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
    subagentChildBridge.register(pi, {
      callParent: (payload: unknown, signal?: AbortSignal) =>
        sendIpcRequest({ type: "extension_call", payload }, signal),
    });
  } else {
    // A child runs headless, so these tools carry no renderers.
    pi.registerTool({
      name: "subagent_send",
      label: "subagent_send",
      description:
        "Send a message to the parent session that delegated this task. It is queued for the parent's next turn; this does not wait for a reply.",
      parameters: Type.Object({
        message: Type.String({
          description: `Message text (at most ${MAX_MESSAGE_BYTES / 1024} KiB).`,
        }),
      }),
      outputSchema: SubagentSendOutputSchema,
      async execute(_callId, { message }, signal) {
        await sendToParent(message, signal);
        return {
          content: [
            {
              type: "text",
              text: `Queued message for ${MAIN_AGENT_ID} (accepted into recipient queue; not yet processed).`,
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
      description:
        "Wait without polling for a message from the parent session. " +
        "Call this when you need a reply before completing your task; ending your turn without waiting completes and closes your agent.",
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

  // CLI --tools is also a registration whitelist. Restore model exposure only
  // after registration, before the first prompt and its extension hooks are built.
  pi.on("session_start", (_event, ctx) => {
    session = ctx;
    sessionManager = ctx.sessionManager;
    lastScannedLeafId = null;
    scannedEntryCount = 0;
    pi.setActiveTools(config.activeTools);
  });
  pi.on("session_shutdown", () => {
    flushSessionUsageEntries();
    session = undefined;
    closing = true;
    rejectPendingRequests("Child session shut down.");
    inbox.clear();
    waitingDeliveries.length = 0;
    wakeWaiting?.();
    process.channel?.unref();
  });

  let requests = 0;
  let tokens = 0;
  let limited = false;
  let lastStopReason: string | undefined;
  let lastAssistantText: string | undefined;
  let totalToolCalls = 0;
  const activity: { id: string; summary: string; state: ToolActivityState }[] = [];
  let lastOutcome:
    | { status: "completed"; report: string }
    | { status: "limit_reached"; headline: string }
    | { status: "failed"; headline: string }
    | undefined;

  let lastScannedLeafId: string | null = null;
  let scannedEntryCount = 0;

  const flushSessionUsageEntries = () => {
    if (!sessionManager) return;
    const leafId = sessionManager.getLeafId();
    if (leafId === lastScannedLeafId) return;
    lastScannedLeafId = leafId;
    const entries = sessionManager.getEntries();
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

  const currentProgress = (): Progress => {
    const partial = formatPartialProgress(lastAssistantText, activity, totalToolCalls);
    return partial ? { requests, tokens, partial } : { requests, tokens };
  };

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
    }
    const communication = {
      canSend: isToolReachable("subagent_send", event.systemPromptOptions, true),
      canWait: isToolReachable("subagent_wait", event.systemPromptOptions),
    };
    event.systemPromptOptions.sections.subagent_child = childInstructions(
      config.id,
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
    if (requests >= config.maxRequests) {
      limited = true;
      closing = true;
      ctx.abort();
    } else {
      requests++;
      sendProgress();
    }
  });

  pi.on("tool_execution_start", (event) => {
    totalToolCalls++;
    activity.push({
      id: event.toolCallId,
      summary: summarizeToolCall(event.toolName, event.args),
      state: "running",
    });
    if (activity.length > MAX_ACTIVITY_ENTRIES) activity.shift();
    sendProgress();
  });

  pi.on("tool_execution_end", (event) => {
    for (let index = activity.length - 1; index >= 0; index--) {
      const entry = activity[index];
      if (entry?.id === event.toolCallId) {
        entry.state = event.isError ? "error" : "ok";
        break;
      }
    }
    sendProgress();
  });

  pi.on("message_end", (event) => {
    if (event.message.role === "custom" && event.message.customType === MESSAGE_TYPE) {
      inbox.consumeMessage();
      return;
    }
    if (event.message.role !== "assistant") return;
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
    const text = message.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    const trimmedText = text.trim();
    if (trimmedText && (message.stopReason !== "aborted" || lastAssistantText === undefined)) {
      lastAssistantText = boundedUtf8(trimmedText, MAX_PARTIAL_TEXT_BYTES);
    }
    if (message.stopReason === "stop" && trimmedText.length > 0) {
      lastOutcome = { status: "completed", report: boundedUtf8(text) };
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
        limited ||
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
        isWaiting = true;
        send({
          type: "idle",
          result: { status: "completed", report, requests, tokens },
        });
        await new Promise<void>((resolve) => {
          wakeWaiting = resolve;
        });
        isWaiting = false;
        wakeWaiting = undefined;
        if (closing || waitingDeliveries.length === 0) return;
      }
      const batch = waitingDeliveries.splice(0);
      requests = 0;
      tokens = 0;
      lastStopReason = undefined;
      lastAssistantText = undefined;
      lastOutcome = undefined;
      totalToolCalls = 0;
      activity.length = 0;
      send({ type: "active" });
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
    const partial = formatPartialProgress(lastAssistantText, activity, totalToolCalls);
    let result: Result;
    if (limited) {
      result = {
        status: "limit_reached",
        report: formatIncompleteReport("Model request limit reached.", partial),
        requests,
        tokens,
      };
    } else if (event.aborted) {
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
