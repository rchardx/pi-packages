import type { EventBus } from "@earendil-works/pi-coding-agent";

export const ASK_FORM = "pi-ask:form";

/** Signal only whether a blocking TUI question is open, never its contents. */
export async function withAskForm<T>(events: EventBus, show: () => Promise<T>): Promise<T> {
  events.emit(ASK_FORM, true);
  try {
    return await show();
  } finally {
    events.emit(ASK_FORM, false);
  }
}
