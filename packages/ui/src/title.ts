import { basename } from "node:path";
import type {
  AgentActivityOutcome,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { sanitizePlainText } from "./footer.ts";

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

export function trackSessionTitle(pi: ExtensionAPI, ctx: ExtensionContext): () => void {
  // Pi writes its native idle title after binding extensions. Take over on the first transition.
  const project = titlePart(basename(ctx.sessionManager.getCwd())) || "pi";
  let running = false;
  let outcome: AgentActivityOutcome | undefined;
  let waiting = false;

  function update() {
    const session = titlePart(ctx.sessionManager.getSessionName() ?? "");
    const prefix = waiting ? "? " : running ? "… " : outcome ? settledPrefix[outcome] : "";
    ctx.ui.setTitle(prefix + project + (session ? ` · ${session}` : ""));
  }

  const subscriptions = [
    pi.on("session_info_changed", update),
    pi.on("agent_start", () => {
      outcome = undefined;
      if (running) return;
      running = true;
      update();
    }),
    // Another extension can still request a continuation at this boundary.
    pi.on("agent_before_settle", (event) => {
      outcome = event.outcome;
    }),
    pi.on("agent_settled", (event) => {
      running = false;
      if (event.aborted) outcome = "aborted";
      update();
    }),
    pi.events.on(ASK_FORM, (open) => {
      if (typeof open !== "boolean" || waiting === open) return;
      waiting = open;
      update();
    }),
  ];
  return () => {
    for (const unsubscribe of subscriptions) unsubscribe();
  };
}
