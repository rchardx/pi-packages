import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createStatuslineFooter } from "./src/footer.ts";
import { trackSessionTitle } from "./src/title.ts";
import { resolveCompactToolRenderer } from "./src/tools.ts";

export { withAskForm } from "./src/title.ts";

export default function ui(pi: ExtensionAPI) {
  pi.registerToolRenderer(resolveCompactToolRenderer);

  let treeVersion = 0;
  pi.on("session_tree", () => {
    treeVersion++;
  });
  let stopTitle: (() => void) | undefined;
  function clearTitleSubscriptions() {
    stopTitle?.();
    stopTitle = undefined;
  }
  pi.on("session_shutdown", clearTitleSubscriptions);
  pi.on("session_start", (_event, ctx) => {
    clearTitleSubscriptions();
    if (ctx.mode !== "tui") return;
    stopTitle = trackSessionTitle(pi, ctx);
    ctx.ui.setHiddenThinkingLabel("");
    ctx.ui.setFooter((tui, theme, footerData) =>
      createStatuslineFooter(pi, ctx, tui, theme, footerData, () => treeVersion),
    );
  });
}
