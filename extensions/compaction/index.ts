import {
  type ExtensionAPI,
  getLatestCompactionEntry,
  type NormalizedBuildSystemPromptOptions,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { replayHandoff } from "../../shared/agents/request.ts";
import { carryFiles, handoff } from "./src/handoff.ts";
import { shake } from "./src/shake.ts";

function sameTools(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((tool, i) => tool === b[i]);
}

export default function compactionExtension(pi: ExtensionAPI) {
  let prompt: NormalizedBuildSystemPromptOptions | undefined;
  const settings = () => SettingsManager.inMemory(pi.getSettings());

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
    if (event.outcome !== "completed") return;
    const { enabled, reserveTokens } = settings().getCompactionSettings(ctx.model);
    if (enabled) return shake(event, ctx, reserveTokens);
  });

  pi.on("session_before_compact", async (event, ctx) => {
    if (event.signal.aborted) return { cancel: true };
    const previous = getLatestCompactionEntry(event.branchEntries);
    carryFiles(event.preparation.fileOps, previous);
    if (event.reason === "overflow" || !prompt) return;
    try {
      const compaction = await handoff(event, ctx, previous, prompt, settings());
      if (compaction) return { compaction };
    } catch {
      // Leave Pi's original summary input available if the handoff fails.
    }
    return event.signal.aborted ? { cancel: true } : undefined;
  });

  pi.on("context_with_system", (event, ctx) => {
    const messages = replayHandoff(
      event.messages,
      getLatestCompactionEntry(ctx.sessionManager.getBranch()),
    );
    if (messages !== event.messages) return { messages };
  });
}
