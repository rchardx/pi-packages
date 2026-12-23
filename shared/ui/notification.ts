import type { EventBus, ExtensionAPI, MessageRenderer } from "@earendil-works/pi-coding-agent";
import type { UpdatePosition } from "../agents/session.ts";

const NOTIFICATIONS = "pi-ui:notification-renderers";

export interface NotificationActivity {
  name: "background" | "subagent" | "swarm";
  notice: "background" | "result" | "message" | "post" | "notice";
  status: "ok" | "error" | "cancelled";
}

interface NotificationRenderer<T = unknown> {
  render: MessageRenderer<T>;
  activity(details: T): NotificationActivity[];
}

interface ConversationView {
  render: MessageRenderer;
  display(position: UpdatePosition): boolean;
}

/** Each producer keeps its standalone renderer and owns delivery, with or without the TUI. */
export function createNotifications(pi: ExtensionAPI) {
  let view: ConversationView | undefined;
  return {
    register<T>(
      type: string,
      render: MessageRenderer<T>,
      activity: NotificationRenderer<T>["activity"],
    ) {
      pi.events.on(NOTIFICATIONS, (register) => {
        if (typeof register === "function") view = register(type, { render, activity });
      });
      pi.registerMessageRenderer<T>(
        type,
        (message, options, theme) =>
          view?.render(message, options, theme) ?? render(message, options, theme),
      );
    },
    display(position: UpdatePosition) {
      return view?.display(position) ?? true;
    },
  };
}

/** Connect at session start, after all extension factories have registered their renderers. */
export function notificationRenderers(events: EventBus, view: ConversationView) {
  const renderers = new Map<string, NotificationRenderer>();
  events.emit(NOTIFICATIONS, (type: string, renderer: NotificationRenderer) => {
    renderers.set(type, renderer);
    return view;
  });
  return renderers;
}
