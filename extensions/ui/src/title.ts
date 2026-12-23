import { basename } from "node:path";
import type {
  AgentActivityOutcome,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { Terminal } from "@earendil-works/pi-tui";
import { sanitizePlainText } from "./footer.ts";
import { type NotificationBody, notificationFormatter } from "./notifications.ts";

const ASK_FORM = "pi-ask:form";

/** Only the blocking ask form, never passive custom viewers. No question or answer data. */
export async function withAskForm<T>(pi: ExtensionAPI, show: () => Promise<T>): Promise<T> {
  pi.events.emit(ASK_FORM, true);
  try {
    return await show();
  } finally {
    pi.events.emit(ASK_FORM, false);
  }
}

function titlePart(text: string): string {
  return sanitizePlainText(text)
    .replace(/\p{Bidi_Control}/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

const settledPrefix = { completed: "✓ ", error: "! ", aborted: "" };

export function trackSessionTitle(pi: ExtensionAPI, ctx: ExtensionContext) {
  // Pi writes its native idle title after binding extensions. Take over on the first transition.
  const project = titlePart(basename(ctx.sessionManager.getCwd())) || "pi";
  const format = notificationFormatter(project, process.env, process.stdout.isTTY);
  let terminal: Terminal | undefined;
  let focused = false;
  let startedAt: number | undefined;
  let outcome: AgentActivityOutcome | undefined;
  let waiting = false;
  let reminder: ReturnType<typeof setTimeout> | undefined;

  function notify(body: NotificationBody) {
    if (format && !focused) terminal?.write(format(body));
  }

  function update() {
    const session = titlePart(ctx.sessionManager.getSessionName() ?? "");
    const running = startedAt !== undefined;
    const prefix = waiting ? "? " : running ? "… " : outcome ? settledPrefix[outcome] : "";
    ctx.ui.setTitle(prefix + project + (session ? ` · ${session}` : ""));
  }

  const subscriptions = [
    pi.on("session_info_changed", update),
    pi.on("agent_start", () => {
      outcome = undefined;
      if (startedAt !== undefined) return;
      startedAt = performance.now();
      update();
    }),
    // Another extension can still request a continuation at this boundary.
    pi.on("agent_before_settle", (event) => {
      outcome = event.outcome;
    }),
    pi.on("agent_settled", (event) => {
      if (startedAt === undefined) return;
      const elapsed = performance.now() - startedAt;
      startedAt = undefined;
      clearTimeout(reminder);
      if (event.aborted) outcome = "aborted";
      update();
      if (outcome === "error") notify("Run failed");
      if (outcome === "completed" && elapsed >= 30_000) notify("Ready for input");
    }),
    pi.events.on(ASK_FORM, (open) => {
      if (typeof open !== "boolean" || waiting === open) return;
      waiting = open;
      clearTimeout(reminder);
      if (open && format) {
        reminder = setTimeout(() => notify("Question waiting"), 5_000);
        reminder.unref();
      }
      update();
    }),
  ];
  // Observe focus reports only when Pi forwards them. Never change terminal input modes.
  if (format) {
    subscriptions.push(
      ctx.ui.onTerminalInput((data) => {
        if (data === "\u001b[I") focused = true;
        if (data === "\u001b[O") focused = false;
        return undefined;
      }),
    );
  }
  return {
    setTerminal(target: Terminal) {
      terminal = target;
    },
    dispose() {
      clearTimeout(reminder);
      for (const unsubscribe of subscriptions) unsubscribe();
    },
  };
}
