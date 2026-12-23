import type {
  AgentSettledEvent,
  BeforeAgentStartEvent,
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

export type UpdatePosition = SessionBoundaryDraft[] | BeforeAgentStartEvent;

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
    display: (position: UpdatePosition) => boolean;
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
    // Pi can defer a wake past other turns. The TUI decides placement at run start.
    pi.sendMessage({ ...update, display: true }, { triggerTurn: true });
  };

  return {
    wakeIdle,
    atBoundary(event: { entries: SessionBoundaryDraft[]; outcome?: string }) {
      if (closed || event.outcome === "aborted") return undefined;
      const updates = options.drainBoundaryUpdates();
      if (updates.length === 0) return undefined;
      const entries = [...event.entries];
      for (const update of updates) {
        entries.push({ type: "custom_message", ...update, display: options.display(entries) });
      }
      return { entries, continue: true };
    },
    onSettled(event: AgentSettledEvent) {
      if (closed) return;
      if (!event.aborted) {
        wakeIdle();
        return;
      }
      for (const update of options.drainBoundaryUpdates()) {
        pi.sendMessage({ ...update, display: options.display([]) });
      }
    },
    beforeStart(event: BeforeAgentStartEvent) {
      wakeRequested = false;
      if (closed) return;
      const update = (options.takeRunStartUpdate ?? options.takeWakeUpdate)();
      if (update) return { message: { ...update, display: options.display(event) } };
    },
    close() {
      closed = true;
    },
  };
}
