import type {
  AgentSettledEvent,
  ExtensionAPI,
  ExtensionContext,
  SessionBoundaryDraft,
} from "@earendil-works/pi-coding-agent";

export function isPersistentHostMode(mode: ExtensionContext["mode"]): boolean {
  return mode === "tui" || mode === "rpc";
}

export const SWARM_TOOL_NAME = "swarm";

type ToolSelection = {
  readonly selectedTools: readonly string[];
  readonly hiddenTools: readonly string[];
};

export function isToolReachable(
  name: string,
  options: ToolSelection,
  viaCodemode = false,
): boolean {
  if (!options.selectedTools.includes(name)) return false;
  if (!options.hiddenTools.includes(name)) return true;
  return (
    viaCodemode &&
    options.selectedTools.includes("codemode") &&
    !options.hiddenTools.includes("codemode")
  );
}

/** Only the reachable delegation tool should advertise roles, even in codemode-only sessions. */
export function rolePromptOwner(options: ToolSelection) {
  if (isToolReachable(SWARM_TOOL_NAME, options)) return SWARM_TOOL_NAME;
  return isToolReachable("subagent", options, true) ? "subagent" : undefined;
}

export interface RootSessionUpdate {
  customType: string;
  content: string;
  details: unknown;
}

/**
 * Deliver background updates to a persistent root session without placing them in Pi's
 * steering queue: wake an idle session once, attach one extra starting message in
 * `before_agent_start`, append boundary `custom_message` drafts on `turn_end` and
 * `agent_before_settle`, and record post-abort updates without starting another run.
 */
export function createRootDelivery(
  pi: Pick<ExtensionAPI, "sendMessage">,
  options: {
    isIdle: () => boolean | undefined;
    takeWakeUpdate: () => RootSessionUpdate | undefined;
    takeRunStartUpdate?: () => RootSessionUpdate | undefined;
    drainBoundaryUpdates: () => readonly RootSessionUpdate[];
  },
) {
  let closed = false;
  let wakeRequested = false;

  const wakeIdle = (): void => {
    if (closed || wakeRequested || !options.isIdle()) return;
    const update = options.takeWakeUpdate();
    if (!update) return;
    wakeRequested = true;
    pi.sendMessage({ ...update, display: true }, { triggerTurn: true });
  };

  return {
    wakeIdle,
    atBoundary(event: { entries: SessionBoundaryDraft[]; outcome?: string }) {
      if (closed || event.outcome === "aborted") return undefined;
      const updates = options.drainBoundaryUpdates();
      if (updates.length === 0) return undefined;
      return {
        entries: [
          ...event.entries,
          ...updates.map((update) => ({
            type: "custom_message" as const,
            ...update,
            display: true,
          })),
        ],
        continue: true,
      };
    },
    onSettled(event: AgentSettledEvent) {
      if (closed) return;
      if (!event.aborted) {
        wakeIdle();
        return;
      }
      for (const update of options.drainBoundaryUpdates()) {
        pi.sendMessage({ ...update, display: true });
      }
    },
    takeForRunStart() {
      wakeRequested = false;
      if (closed) return undefined;
      const update = (options.takeRunStartUpdate ?? options.takeWakeUpdate)();
      return update ? { ...update, display: true as const } : undefined;
    },
    close() {
      closed = true;
    },
  };
}
