import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  COMPACTION_CONFIG_CHANGED_EVENT,
  isCompactionConfig,
  loadConfig,
} from "@rchardx/pi-compaction/config";
import { createStatuslineFooter } from "./src/footer.ts";

export default function statusline(pi: ExtensionAPI) {
  let treeVersion = 0;
  let compactionThresholdTokens: number | null = null;
  let requestFooterRender: (() => void) | undefined;

  const refreshThreshold = async () => {
    let next: number | null = null;
    try {
      next = (await loadConfig()).thresholdTokens;
    } catch {
      next = null;
    }
    if (next !== compactionThresholdTokens) {
      compactionThresholdTokens = next;
      requestFooterRender?.();
    }
  };

  pi.events.on(COMPACTION_CONFIG_CHANGED_EVENT, (payload) => {
    if (isCompactionConfig(payload) && payload.thresholdTokens !== compactionThresholdTokens) {
      compactionThresholdTokens = payload.thresholdTokens;
      requestFooterRender?.();
    }
  });

  pi.on("session_tree", () => {
    treeVersion++;
  });
  pi.on("before_agent_start", () => {
    if (requestFooterRender) void refreshThreshold();
  });
  pi.on("agent_settled", () => {
    if (requestFooterRender) void refreshThreshold();
  });
  pi.on("session_shutdown", () => {
    requestFooterRender = undefined;
  });
  pi.on("session_start", (_event, ctx) => {
    requestFooterRender = undefined;
    if (ctx.mode !== "tui") return;
    void refreshThreshold();
    ctx.ui.setFooter((tui, theme, footerData) => {
      const triggerRender = () => tui.requestRender();
      requestFooterRender = triggerRender;
      const component = createStatuslineFooter(
        pi,
        ctx,
        tui,
        theme,
        footerData,
        () => treeVersion,
        () => compactionThresholdTokens,
      );
      return {
        ...component,
        dispose() {
          if (requestFooterRender === triggerRender) {
            requestFooterRender = undefined;
          }
          component.dispose();
        },
      };
    });
  });
}
