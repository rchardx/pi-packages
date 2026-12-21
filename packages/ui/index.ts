import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createStatuslineFooter } from "./src/footer.ts";
import { resolveCompactToolRenderer } from "./src/tools.ts";

export default function ui(pi: ExtensionAPI) {
  pi.registerToolRenderer(resolveCompactToolRenderer);

  let treeVersion = 0;
  pi.on("session_tree", () => {
    treeVersion++;
  });
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    ctx.ui.setHiddenThinkingLabel("");
    ctx.ui.setFooter((tui, theme, footerData) =>
      createStatuslineFooter(pi, ctx, tui, theme, footerData, () => treeVersion),
    );
  });
}
