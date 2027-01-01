import {
  DEFAULT_COMPACTION_SETTINGS,
  type ExtensionAPI,
  getLatestCompactionEntry,
  type NormalizedBuildSystemPromptOptions,
} from "@earendil-works/pi-coding-agent";
import { cleanupArtifacts } from "./src/artifacts.ts";
import { carryFiles, handoff, overflow, replay } from "./src/handoff.ts";
import { shake } from "./src/shake.ts";

function sameTools(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((tool, i) => tool === b[i]);
}

export default function compactionExtension(pi: ExtensionAPI) {
  let prompt: NormalizedBuildSystemPromptOptions | undefined;

  pi.on("before_agent_start", (event) => {
    prompt = event.systemPromptOptions;
  });
  pi.on("turn_start", () => {
    if (prompt && !sameTools(pi.getActiveTools(), prompt.selectedTools)) prompt = undefined;
  });
  pi.on("session_tree", () => {
    prompt = undefined;
  });

  pi.on("turn_end", (event, ctx) => {
    const model = ctx.model;
    if (!model || event.outcome !== "completed") return;
    const { compaction } = pi.getSettings();
    if (compaction?.enabled === false) return;
    const override = compaction?.modelOverrides?.[`${model.provider}/${model.id}`];
    const reserve =
      override?.reserveTokens ??
      compaction?.reserveTokens ??
      DEFAULT_COMPACTION_SETTINGS.reserveTokens;
    return shake(event, ctx, model.contextWindow - reserve);
  });

  pi.on("session_before_compact", async (event, ctx) => {
    const previous = getLatestCompactionEntry(event.branchEntries);
    carryFiles(event.preparation.fileOps, previous);
    if (event.signal.aborted) return { cancel: true };
    try {
      const compaction =
        event.reason === "overflow"
          ? await overflow(event, ctx, pi.getSettings())
          : prompt && (await handoff(event, ctx, previous, prompt, pi.getSettings()));
      if (compaction) return { compaction };
    } catch {
      // A failed optimization leaves Pi's original summary input available.
    }
    return event.signal.aborted ? { cancel: true } : undefined;
  });

  pi.on("context_with_system", (event, ctx) => {
    const messages = replay(
      event.messages,
      getLatestCompactionEntry(ctx.sessionManager.getBranch()),
    );
    if (messages !== event.messages) return { messages };
  });

  pi.on("session_shutdown", async (event, ctx) => {
    prompt = undefined;
    if (event.reason !== "reload") await cleanupArtifacts(ctx.sessionManager);
  });
}
