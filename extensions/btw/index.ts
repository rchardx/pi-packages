import { contentText } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { inspectBtw } from "./src/panel.ts";
import { BtwStore } from "./src/store.ts";
import { createBtwRunner } from "./src/turn.ts";

export default function btwExtension(pi: ExtensionAPI) {
  const store = new BtwStore();
  let inFlightText = "";
  let sessionClosed = false;

  const runner = createBtwRunner(
    pi,
    store,
    () => inFlightText,
    () => sessionClosed,
  );

  pi.on("session_start", () => {
    sessionClosed = false;
    inFlightText = "";
    store.reset();
  });

  pi.on("session_shutdown", () => {
    sessionClosed = true;
    inFlightText = "";
    store.reset();
  });

  pi.on("message_start", (event) => {
    if (event.message.role === "assistant") {
      inFlightText = contentText(event.message.content);
    }
  });

  pi.on("message_update", (event) => {
    if (event.message.role === "assistant") {
      inFlightText = contentText(event.message.content);
    }
  });

  pi.on("message_end", (event) => {
    if (event.message.role === "assistant") {
      inFlightText = "";
    }
  });

  pi.on("agent_settled", () => {
    inFlightText = "";
  });

  pi.registerCommand("btw", {
    description: "Ask an ephemeral side question without modifying the session",
    handler: async (args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/btw is only available in interactive TUI mode.", "warning");
        return;
      }
      const question = args.trim();
      if (!question) {
        if (store.topics.length === 0) {
          ctx.ui.notify("Usage: /btw <question>", "info");
          return;
        }
        await inspectBtw(ctx, store, runner);
        return;
      }
      if (!ctx.model) {
        ctx.ui.notify("Select a model before running /btw.", "error");
        return;
      }
      await inspectBtw(ctx, store, runner, question);
    },
  });
}
