import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { withAskForm } from "../../shared/ui/ask-form.ts";
import { askRenderer } from "./src/render.ts";
import { runRpcAsk } from "./src/rpc.ts";
import {
  type AskDetails,
  AskParameters,
  formatAskOutput,
  normalizeQuestions,
} from "./src/schema.ts";
import { runTuiAsk } from "./src/tui.ts";

const TOOL_NAME = "ask";

function isInteractiveHostMode(mode: ExtensionContext["mode"]): boolean {
  return mode === "tui" || mode === "rpc";
}

export default function askExtension(pi: ExtensionAPI) {
  let interactiveAvailable = false;

  pi.on("session_start", (_event, ctx) => {
    interactiveAvailable = isInteractiveHostMode(ctx.mode);
    // createAgentSession evaluates prepareLoadout before bindExtensions sets ctx.mode;
    // re-apply active tools so session.systemPrompt and before_agent_start reflect the bound mode.
    const active = pi.getActiveTools();
    if (active.includes(TOOL_NAME)) {
      pi.setActiveTools(active);
    }
  });

  pi.registerTool({
    name: TOOL_NAME,
    label: TOOL_NAME,
    exposure: "model-only",
    executionMode: "sequential",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    description:
      'Ask the user structured multiple-choice questions (with a built-in "Other…" free-text option) and return their answers.',
    promptSnippet: "Ask the user structured multiple-choice clarification questions",
    promptGuidelines: [
      "Exhaust available context before asking; use ask—rather than plain-text questions—only when genuine ambiguities, consequential trade-offs, or destructive choices depend on user intent.",
      "Frame questions as concrete, decision-ready options with clear trade-offs, leading with your recommended choice and batching related decisions together.",
    ],
    parameters: AskParameters,
    prepareLoadout() {
      return interactiveAvailable ? undefined : { hiddenDeclarations: [TOOL_NAME] };
    },
    ...askRenderer,
    async execute(
      _toolCallId,
      params,
      signal,
      _onUpdate,
      ctx,
    ): Promise<{
      content: [{ type: "text"; text: string }];
      details: AskDetails;
    }> {
      if (!isInteractiveHostMode(ctx.mode)) {
        throw new Error(
          `User clarification via ask requires tui or rpc mode (current mode: ${ctx.mode}).`,
        );
      }
      const questions = normalizeQuestions(params.questions);
      signal?.throwIfAborted();
      const details =
        ctx.mode === "tui"
          ? await withAskForm(pi.events, () => runTuiAsk(questions, ctx, signal))
          : await runRpcAsk(questions, ctx.ui, signal);
      return {
        content: [{ type: "text", text: formatAskOutput(details) }],
        details,
      };
    },
  });
}
