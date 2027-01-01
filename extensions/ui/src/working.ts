import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { formatDuration } from "../../../shared/agents/text.ts";

type Phase = "Working" | "Waiting for response" | "Thinking" | "Responding" | "Running tools";

/** Use Pi's existing loader; retry, compaction and other indicators remain host-owned. */
export function trackWorkingPhase(pi: ExtensionAPI, ui: ExtensionUIContext) {
  let phase: Phase | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  function show(next: Phase | undefined) {
    if (phase === next) return;
    clearInterval(timer);
    phase = next;
    if (!next) {
      ui.setWorkingMessage();
      return;
    }

    const start = performance.now();
    function refresh() {
      ui.setWorkingMessage(`${next} · ${formatDuration(performance.now() - start)}`);
    }
    refresh();
    timer = setInterval(refresh, 1000);
    timer.unref();
  }

  const clear = () => show(undefined);
  const subscriptions = [
    pi.on("turn_start", () => show("Working")),
    pi.on("before_provider_request", () => {
      if (phase) show("Waiting for response");
    }),
    pi.on("message_update", ({ assistantMessageEvent: { type } }) => {
      if (!phase) return;
      if (type.startsWith("thinking_")) show("Thinking");
      else if (type.startsWith("text_")) show("Responding");
      else if (type.startsWith("toolcall_")) show("Working");
    }),
    // Pi finishes the entire tool batch before turn_end, including parallel and nested calls.
    pi.on("tool_execution_start", () => {
      if (phase) show("Running tools");
    }),
    pi.on("turn_end", clear),
    pi.on("agent_end", clear),
    pi.on("agent_settled", clear),
  ];
  return () => {
    for (const unsubscribe of subscriptions) unsubscribe();
    clear();
  };
}
