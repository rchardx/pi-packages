import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { inspectContext } from "./src/context.ts";
import { createStatuslineFooter } from "./src/footer.ts";
import { trackSessionTitle } from "./src/title.ts";
import { resolveCompactToolRenderer } from "./src/tools.ts";
import { inspectTrace, type StreamTiming, trackTimings } from "./src/trace.ts";
import { trackWorkingPhase } from "./src/working.ts";

export { withAskForm } from "./src/title.ts";

export default function ui(pi: ExtensionAPI) {
  pi.registerToolRenderer(resolveCompactToolRenderer);
  pi.registerCommand("context", {
    description: "Inspect context window usage and estimated composition",
    async handler(_args, ctx) {
      if (ctx.mode === "tui")
        await inspectContext(ctx, pi.getSettings().compaction?.enabled !== false);
    },
  });

  const timings = new Map<string, StreamTiming>();
  pi.registerCommand("trace", {
    description: "Inspect recent model requests, latency and output speed",
    async handler(_args, ctx) {
      if (ctx.mode === "tui") await inspectTrace(ctx, timings);
    },
  });

  let treeVersion = 0;
  pi.on("session_tree", () => {
    treeVersion++;
  });
  let stopTracking: (() => void) | undefined;
  function reset() {
    stopTracking?.();
    stopTracking = undefined;
  }
  pi.on("session_shutdown", reset);
  pi.on("session_start", (_event, ctx) => {
    reset();
    if (ctx.mode !== "tui") return;
    const title = trackSessionTitle(pi, ctx);
    const stopWorking = trackWorkingPhase(pi, ctx.ui);
    const stopTiming = trackTimings(pi, timings);
    stopTracking = () => {
      title.dispose();
      stopWorking();
      stopTiming();
    };
    ctx.ui.setHiddenThinkingLabel("");
    ctx.ui.setFooter((tui, theme, footerData) => {
      title.setTerminal(tui.terminal);
      return createStatuslineFooter(pi, ctx, tui, theme, footerData, () => treeVersion);
    });
  });
}
