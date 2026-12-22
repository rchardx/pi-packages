import {
  type AgentActivityOutcome,
  type AgentToolResult,
  type BashOperations,
  type BashToolDetails,
  type BashToolOptions,
  type CustomMessageEntryDraft,
  createBashToolDefinition,
  createLocalBashOperations,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionToolContext,
  type SessionBoundaryDraft,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type AutocompleteItem, Container } from "@earendil-works/pi-tui";
import { conversationMessage } from "@rchardx/pi-ui/compact";
import { Type } from "typebox";
import { type JobRecord, SessionJobs } from "./src/jobs.ts";
import {
  buildNotification,
  type CancelDetails,
  formatDuration,
  isStartDetails,
  NOTIFICATION_TYPE,
  type NotificationDetails,
  oneLine,
  cancelRenderer,
  renderNotification,
  renderStartResult,
  type StartDetails,
  tailText,
} from "./src/notify.ts";
import { showInspector } from "./src/snapshot.ts";

const CANCEL_TOOL_NAME = "bash_cancel";

const parameters = Type.Object({
  command: Type.String({ description: "Shell command to execute" }),
  timeout: Type.Optional(
    Type.Number({
      description: "Timeout in seconds; kills the command when it expires",
    }),
  ),
  background: Type.Optional(
    Type.Boolean({
      description: "Run the command in the background and return immediately (tui/rpc modes only).",
    }),
  ),
});

const cancelParameters = Type.Object({
  job_id: Type.String({
    description: "Background job ID returned by bash (bg_<8 hex chars>)",
  }),
});

const backgroundOutputSchema = Type.Object({ job_id: Type.String() });

const bashCancelOutputSchema = Type.Object({
  job_id: Type.String(),
  command: Type.String(),
  output: Type.String({
    description: "Recent output tail captured before the job was cancelled",
  }),
});

/** Background execution needs a long-lived session that outlives the turn. */
function backgroundAllowed(ctx: ExtensionContext): boolean {
  return ctx.mode === "tui" || ctx.mode === "rpc";
}

function backgroundRunner(
  toolCallId: string,
  command: string,
  local: BashOperations,
  options: BashToolOptions,
  ctx: ExtensionToolContext,
) {
  return async (signal: AbortSignal, onData: (chunk: Buffer) => void) => {
    // Let Pi resolve the prefix, cwd and session environment, but route output
    // only to our bounded tail instead of the foreground temp-file accumulator.
    const bash = createBashToolDefinition(ctx.cwd, {
      ...options,
      operations: {
        exec: (cmd, cwd, opts) => local.exec(cmd, cwd, { ...opts, onData }),
      },
    });
    const { structuredContent } = await bash.execute(
      toolCallId,
      { command },
      signal,
      undefined,
      ctx,
    );
    // Pi returns structured output even for non-zero exits.
    return (structuredContent as { exit_code: number }).exit_code;
  };
}

function completeBackgroundArgs(
  prefix: string,
  jobs: readonly JobRecord[],
): AutocompleteItem[] | null {
  if (jobs.length === 0) return null;
  const [subcommand, jobId, ...rest] = prefix.trimStart().split(/\s+/u);
  if (rest.length > 0) return null;
  if (jobId === undefined) {
    const items = [
      { label: "stop", description: "Stop a running background job" },
      { label: "tail", description: "Follow a background job's output" },
    ]
      .filter(({ label }) => label.startsWith(subcommand ?? ""))
      .map(({ label, description }) => ({
        value: `${label} `,
        label,
        description: `${description} (${jobs.length} running)`,
      }));
    return items.length > 0 ? items : null;
  }
  if (subcommand !== "stop" && subcommand !== "tail") return null;
  const now = Date.now();
  const items = jobs
    .filter((job) => job.id.startsWith(jobId))
    .map((job) => ({
      value: `${subcommand} ${job.id}`,
      label: job.id,
      description: `${formatDuration(now - job.startedAtMs)} · ${oneLine(job.command)}`,
    }));
  return items.length > 0 ? items : null;
}

export default function background(pi: ExtensionAPI) {
  // Pi creates a new extension instance for each replacement session.
  const session = new SessionJobs();
  let currentCtx: ExtensionContext | undefined;
  function updateStatus() {
    const count = session.runningJobs().length;
    currentCtx?.ui.setStatus("background", count > 0 ? `background: ${count} running` : undefined);
  }
  const builtin = createBashToolDefinition(process.cwd(), {});
  type BashRenderState =
    typeof builtin extends ToolDefinition<infer _P, infer _D, infer S> ? S : unknown;
  type BashDetails = BashToolDetails | StartDetails | undefined;
  const builtinRenderResult = builtin.renderResult;
  const renderResult:
    | ToolDefinition<typeof parameters, BashDetails, BashRenderState>["renderResult"]
    | undefined = builtinRenderResult
    ? (result, options, theme, context) => {
        if (!context.isError && !options.isPartial && isStartDetails(result.details)) {
          builtinRenderResult({ content: [], details: undefined }, options, theme, {
            ...context,
            lastComponent: undefined,
          });
          return renderStartResult(result.details, options, theme, context);
        }
        return builtinRenderResult(
          result as AgentToolResult<BashToolDetails | undefined>,
          options,
          theme,
          context.lastComponent instanceof Container
            ? context
            : { ...context, lastComponent: undefined },
        );
      }
    : undefined;

  type NotificationDraft = CustomMessageEntryDraft & { details: NotificationDetails };
  const pending: NotificationDraft[] = [];
  let wakeRequested = false;

  function updatePreview() {
    if (currentCtx?.mode !== "tui") return;
    if (!pending.length) return currentCtx.ui.setWidget(NOTIFICATION_TYPE, undefined);
    currentCtx.ui.setWidget(NOTIFICATION_TYPE, (_tui, theme) => {
      const rows = new Container();
      // The preview isn't expandable. Only the transcript message owns the output tail.
      const options = {
        expanded: false,
        outputPad: pi.getSettings().outputPad ?? 1,
        keyHint: () => "",
        keyText: () => "",
      };
      for (const draft of pending) {
        const row = renderNotification(draft, options, theme);
        if (row) rows.addChild(row);
      }
      return rows;
    });
  }

  function takePending(count = pending.length) {
    const notes = pending.splice(0, count);
    if (notes.length) updatePreview();
    return notes;
  }

  const wakeIdleSession = () => {
    if (!pending.length) return;
    if (wakeRequested || !currentCtx?.isIdle()) return updatePreview();
    const [next] = takePending(1);
    if (!next) return;
    wakeRequested = true;
    pi.sendMessage(next, { triggerTurn: true });
  };

  // Reuse one local operations instance per configured shellPath so Pi's Windows
  // shell lookup cache survives across foreground and background calls.
  let cachedShellPath: string | undefined;
  let cachedOperations: BashOperations | undefined;
  function getLocalOperations(shellPath: string | undefined): BashOperations {
    if (!cachedOperations || cachedShellPath !== shellPath) {
      cachedShellPath = shellPath;
      cachedOperations = createLocalBashOperations(
        shellPath !== undefined ? { shellPath } : undefined,
      );
    }
    return cachedOperations;
  }

  pi.on("session_start", (_event, ctx) => {
    currentCtx = ctx;
    // Re-register bash and restore active tools once ctx.mode is bound so promptGuidelines and
    // bash_cancel's prepareLoadout reflect the active session mode without re-enabling allowlisted tools.
    const active = pi.getActiveTools();
    pi.registerTool(bashTool);
    pi.setActiveTools(active);
    updateStatus();
    if (pending.length) updatePreview();
  });

  pi.on("before_agent_start", () => {
    wakeRequested = false;
    const [message] = takePending(1);
    return message ? { message } : undefined;
  });

  const deliverAtBoundary = (event: {
    entries: SessionBoundaryDraft[];
    outcome: AgentActivityOutcome;
  }) =>
    event.outcome === "aborted" || pending.length === 0
      ? undefined
      : { entries: [...event.entries, ...takePending()], continue: true };
  pi.on("turn_end", deliverAtBoundary);
  pi.on("agent_before_settle", deliverAtBoundary);

  pi.on("agent_settled", (event) => {
    if (!event.aborted) wakeIdleSession();
    else for (const note of takePending()) pi.sendMessage(note);
  });

  pi.on("session_shutdown", () => {
    takePending();
    const stopped = session.shutdown();
    updateStatus();
    currentCtx = undefined;
    return stopped;
  });

  pi.registerMessageRenderer<NotificationDetails>(
    NOTIFICATION_TYPE,
    conversationMessage(pi, renderNotification, ({ outcome }) => [
      {
        name: "background",
        completion: true,
        status: outcome === "completed" ? "ok" : outcome === "aborted" ? "cancelled" : "error",
      },
    ]),
  );

  pi.registerCommand("background", {
    description: "Show running background jobs, tail <id> to follow output, or stop <id>",
    getArgumentCompletions: (prefix) => completeBackgroundArgs(prefix, session.runningJobs()),
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (!trimmed) return showInspector(ctx, session);

      const [subcommand, jobId, ...rest] = trimmed.split(/\s+/u);
      if (subcommand !== "stop" && subcommand !== "tail") {
        ctx.ui.notify(
          `Unknown /background subcommand "${oneLine(subcommand ?? "", 64)}". Usage: /background [tail <job-id> | stop <job-id>]`,
          "error",
        );
        return;
      }
      if (!jobId || rest.length > 0) {
        ctx.ui.notify(`Usage: /background ${subcommand} <job-id>`, "error");
        return;
      }
      const job =
        subcommand === "stop"
          ? await session.stopJob(jobId)
          : session.runningJobs().find(({ id }) => id === jobId);
      if (!job) {
        ctx.ui.notify(`No running background job ${oneLine(jobId, 64)} in this session.`, "error");
        return;
      }
      if (subcommand === "tail") return showInspector(ctx, session, job);
      updateStatus();
      ctx.ui.notify(`Stopped background job ${job.id}: ${oneLine(job.command)}`, "info");
    },
  });

  const bashTool: ToolDefinition<typeof parameters, BashDetails, BashRenderState> = {
    name: "bash",
    label: builtin.label,
    description:
      "Execute a bash command in the current working directory.\n\n" +
      "Foreground execution returns stdout and stderr, truncated to the last " +
      `${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). If truncated, full output ` +
      "is saved to a temp file.\n\n" +
      "With background: true (tui/rpc modes only), returns a job_id immediately while the command keeps running, " +
      "then notifies automatically with the exit status and a bounded output tail on completion (no temp file; redirect stdout/stderr to a file when you need live logs or full output).",
    ...(builtin.promptSnippet ? { promptSnippet: builtin.promptSnippet } : {}),
    get promptGuidelines() {
      return [
        ...(builtin.promptGuidelines ?? []),
        ...(currentCtx && backgroundAllowed(currentCtx)
          ? [
              "Use background: true for long-running commands or servers instead of blocking the turn or detaching with shell '&'.",
              "While background jobs run, continue independent work or end your turn and wait for notification. Do not poll or launch duplicates.",
            ]
          : [
              "Background bash execution is unavailable in this session; run commands in the foreground with timeout.",
            ]),
      ];
    },
    parameters,
    ...(builtin.outputSchema
      ? { outputSchema: Type.Union([builtin.outputSchema, backgroundOutputSchema]) }
      : {}),
    ...(builtin.constrainedSampling ? { constrainedSampling: builtin.constrainedSampling } : {}),
    ...(builtin.renderCall ? { renderCall: builtin.renderCall } : {}),
    ...(renderResult ? { renderResult } : {}),
    async execute(
      toolCallId,
      { command, timeout, background: inBackground },
      signal,
      onUpdate,
      ctx,
    ) {
      const { shellPath, shellCommandPrefix: commandPrefix } = pi.getSettings();
      const local = getLocalOperations(shellPath);
      const bashOptions: BashToolOptions = {
        ...(shellPath !== undefined ? { shellPath } : {}),
        ...(commandPrefix !== undefined ? { commandPrefix } : {}),
      };
      if (inBackground !== true) {
        return createBashToolDefinition(ctx.cwd, {
          ...bashOptions,
          operations: local,
        }).execute(
          toolCallId,
          { command, ...(timeout === undefined ? {} : { timeout }) },
          signal,
          onUpdate,
          ctx,
        );
      }

      if (!backgroundAllowed(ctx)) {
        throw new Error(
          `Background execution is unavailable in ${ctx.mode} mode (requires tui or rpc); run the command in the foreground with timeout.`,
        );
      }
      signal?.throwIfAborted();
      const job = session.startJob(
        command,
        timeout,
        backgroundRunner(toolCallId, command, local, bashOptions, ctx),
        (finished, outcome, durationMs) => {
          updateStatus();
          pending.push({
            type: "custom_message",
            customType: NOTIFICATION_TYPE,
            display: true,
            ...buildNotification(finished, outcome, durationMs),
          });
          wakeIdleSession();
        },
      );
      updateStatus();

      return {
        content: [{ type: "text", text: `Started background job ${job.id}.` }],
        details: { jobId: job.id },
        structuredContent: { job_id: job.id },
      };
    },
  };
  pi.registerTool(bashTool);

  pi.registerTool({
    name: CANCEL_TOOL_NAME,
    label: CANCEL_TOOL_NAME,
    description:
      "Stop a running background bash job (tui/rpc modes only) and return its captured output tail without emitting a completion notification.",
    promptSnippet: "Stop a running background bash job",
    promptGuidelines: ["Stop temporary background servers with bash_cancel when no longer needed."],
    parameters: cancelParameters,
    outputSchema: bashCancelOutputSchema,
    prepareLoadout: () =>
      currentCtx && backgroundAllowed(currentCtx)
        ? undefined
        : { hiddenDeclarations: [CANCEL_TOOL_NAME] },
    ...cancelRenderer,
    async execute(_toolCallId, { job_id }, signal, _onUpdate, ctx) {
      if (!backgroundAllowed(ctx)) {
        throw new Error(
          `Background execution is unavailable in ${ctx.mode} mode (requires tui or rpc).`,
        );
      }
      signal?.throwIfAborted();
      const stopped = await session.stopJob(job_id.trim());
      if (!stopped) {
        throw new Error(
          `No running background job ${oneLine(job_id, 64) || "(empty)"} in this session.`,
        );
      }
      updateStatus();
      const command = oneLine(stopped.command);
      const tail = tailText(stopped.tail.text());
      const details: CancelDetails = { jobId: stopped.id, command, tail };
      const text =
        `Cancelled background job ${stopped.id}: ${command}` +
        (tail ? `\n\nLast output:\n${tail}` : "");
      return {
        content: [{ type: "text", text }],
        details,
        structuredContent: { job_id: stopped.id, command, output: tail },
      };
    },
  });
}
