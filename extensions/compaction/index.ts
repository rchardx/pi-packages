import {
  DEFAULT_COMPACTION_SETTINGS,
  type ExtensionAPI,
  getLatestCompactionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  cleanupEphemeralArtifacts,
  reserveArtifactFile,
  resolveArtifactDirectory,
} from "./src/artifacts.ts";
import {
  applyHandoffReplayFraming,
  type ExtensionSettings,
  runOverflowTrimmedSummary,
  runWarmPrefixHandoff,
} from "./src/handoff.ts";
import { planShake } from "./src/shake.ts";

function resolveReserveTokens(
  settings: ExtensionSettings,
  model: { provider: string; id: string },
): number {
  const compaction = settings.compaction;
  const override = compaction?.modelOverrides?.[`${model.provider}/${model.id}`]?.reserveTokens;
  return override ?? compaction?.reserveTokens ?? DEFAULT_COMPACTION_SETTINGS.reserveTokens;
}

export default function compactionExtension(pi: ExtensionAPI) {
  pi.on("turn_end", async (event, ctx) => {
    if (event.outcome !== "completed") return undefined;
    const model = ctx.model;
    if (!model || model.contextWindow <= 0) return undefined;

    const settings = pi.getSettings();
    const enabled = settings.compaction?.enabled ?? DEFAULT_COMPACTION_SETTINGS.enabled;
    if (!enabled) return undefined;

    const reserveTokens = resolveReserveTokens(settings, model);
    const thresholdTokens = model.contextWindow - reserveTokens;
    if (thresholdTokens <= 0) return undefined;

    const artifactDir = resolveArtifactDirectory({
      sessionFile: ctx.sessionManager.getSessionFile(),
      sessionId: ctx.sessionManager.getSessionId(),
    });

    const branchEntries = ctx.sessionManager.getBranch();
    const plan = planShake({
      projectedEntries: event.context.contextEntries,
      branchEntries,
      model,
      thresholdTokens,
      cwd: ctx.cwd,
      artifactDir,
    });

    if (!plan) return undefined;

    let artifactPath: string | undefined;
    if (plan.artifactRegions.length > 0) {
      let reserved: Awaited<ReturnType<typeof reserveArtifactFile>> | undefined;
      try {
        reserved = await reserveArtifactFile(artifactDir);
        await reserved.commit(plan.artifactRegions);
        artifactPath = reserved.path;
      } catch {
        await reserved?.discard();
        artifactPath = undefined;
      }
    }

    const drafts = plan.materialize(artifactPath);
    if (drafts.length === 0) return undefined;

    return {
      entries: [...event.entries, ...drafts],
    };
  });

  pi.on("session_before_compact", async (event, ctx) => {
    const settings = pi.getSettings();

    if (event.reason === "overflow") {
      const result = await runOverflowTrimmedSummary(event, ctx, settings);
      return result ? { compaction: result } : undefined;
    }

    const handoffResult = await runWarmPrefixHandoff(event, ctx, {
      settings,
      activeTools: pi.getActiveTools(),
      allTools: pi.getAllTools(),
    });
    if (handoffResult) {
      return { compaction: handoffResult };
    }

    // If warm-prefix handoff could not fit or failed validation, try trimmed summary
    // when heavy tool results exist before falling back to Pi's raw summarizer.
    const trimmedFallback = await runOverflowTrimmedSummary(event, ctx, settings);
    return trimmedFallback ? { compaction: trimmedFallback } : undefined;
  });

  pi.on("context", (event, ctx) => {
    const latestCompaction = getLatestCompactionEntry(ctx.sessionManager.getBranch());
    const framed = applyHandoffReplayFraming(event.messages, latestCompaction);
    return framed.changed ? { messages: framed.messages } : undefined;
  });

  pi.on("session_shutdown", async (event, ctx) => {
    if (event.reason !== "reload" && !ctx.sessionManager.getSessionFile()) {
      await cleanupEphemeralArtifacts(ctx.sessionManager.getSessionId());
    }
  });
}
