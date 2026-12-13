import {
  type AgentActivityOutcome,
  type AgentToolResult,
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
  renderCancelCall,
  renderCancelResult,
  renderNotification,
  renderStartResult,
  type StartDetails,
  sanitizeDisplay,
  tailText,
} from "./src/notify.ts";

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
  options: BashToolOptions,
  ctx: ExtensionToolContext,
) {
  const local = createLocalBashOperations(options);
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
    return "stop".startsWith(subcommand ?? "")
      ? [
          {
            value: "stop ",
            label: "stop",
            description: `Stop a running background job (${jobs.length} running)`,
          },
        ]
      : null;
  }
  if (subcommand !== "stop") return null;
  const now = Date.now();
  const items = jobs
    .filter((job) => job.id.startsWith(jobId))
    .map((job) => ({
      value: `stop ${job.id}`,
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

  const pending: CustomMessageEntryDraft[] = [];
  let wakeRequested = false;

  const wakeIdleSession = () => {
    if (wakeRequested || !currentCtx?.isIdle()) return;
    const next = pending.shift();
    if (!next) return;
    wakeRequested = true;
    pi.sendMessage(next, { triggerTurn: true });
  };

  pi.on("session_start", (_event, ctx) => {
    currentCtx = ctx;
    // createAgentSession evaluates prepareLoadout before bindExtensions sets ctx.mode;
    // re-apply active tools so session.systemPrompt and before_agent_start reflect the bound mode.
    const active = pi.getActiveTools();
    if (active.includes(CANCEL_TOOL_NAME)) pi.setActiveTools(active);
    updateStatus();
  });

  pi.on("before_agent_start", () => {
    wakeRequested = false;
    const message = pending.shift();
    return message ? { message } : undefined;
  });

  const deliverAtBoundary = (event: {
    entries: SessionBoundaryDraft[];
    outcome: AgentActivityOutcome;
  }) =>
    event.outcome === "aborted" || pending.length === 0
      ? undefined
      : { entries: [...event.entries, ...pending.splice(0)], continue: true };
  pi.on("turn_end", deliverAtBoundary);
  pi.on("agent_before_settle", deliverAtBoundary);

  pi.on("agent_settled", (event) => {
    if (!event.aborted) wakeIdleSession();
    else for (const note of pending.splice(0)) pi.sendMessage(note);
  });

  pi.on("session_shutdown", () => {
    pending.length = 0;
    const stopped = session.shutdown();
    updateStatus();
    currentCtx = undefined;
    return stopped;
  });

  pi.registerMessageRenderer<NotificationDetails>(NOTIFICATION_TYPE, renderNotification);

  pi.registerCommand("background", {
    description: "Show running background jobs (or stop <id>)",
    getArgumentCompletions: (prefix) => completeBackgroundArgs(prefix, session.runningJobs()),
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (trimmed === "") {
        const jobs = session.runningJobs();
        const now = Date.now();
        const rows = jobs.map(
          (job) =>
            `${job.id}  running  ${formatDuration(now - job.startedAtMs)}\n` +
            sanitizeDisplay(job.command)
              .trim()
              .split("\n")
              .map((line) => `  ${line}`)
              .join("\n"),
        );
        ctx.ui.notify(
          rows.length === 0
            ? "No background jobs running."
            : `Background jobs · ${rows.length} running\n\n${rows.join("\n\n")}`,
          "info",
        );
        return;
      }

      const [subcommand, jobId, ...rest] = trimmed.split(/\s+/u);
      if (subcommand !== "stop") {
        ctx.ui.notify(
          `Unknown /background subcommand "${oneLine(subcommand ?? "", 64)}". Usage: /background [stop <job-id>]`,
          "error",
        );
        return;
      }
      if (!jobId || rest.length > 0) {
        ctx.ui.notify("Usage: /background stop <job-id>", "error");
        return;
      }
      const stopped = await session.stopJob(jobId);
      if (!stopped) {
        ctx.ui.notify(`No running background job ${oneLine(jobId, 64)} in this session.`, "error");
        return;
      }
      updateStatus();
      ctx.ui.notify(`Stopped background job ${stopped.id}: ${oneLine(stopped.command)}`, "info");
    },
  });

  pi.registerTool({
    name: "bash",
    label: builtin.label,
    description:
      "Execute a bash command in the current working directory.\n\n" +
      "Foreground execution returns stdout and stderr, truncated to the last " +
      `${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). If truncated, full output ` +
      "is saved to a temp file.\n\n" +
      "With background: true (tui/rpc modes only), returns a job_id immediately while the command keeps running, " +
      "then notifies automatically with the exit status and output tail on completion.",
    ...(builtin.promptSnippet ? { promptSnippet: builtin.promptSnippet } : {}),
    promptGuidelines: [
      ...(builtin.promptGuidelines ?? []),
      "In tui/rpc modes, pass background: true for long-running commands or servers; in print/json modes, run commands in the foreground with timeout. Do not poll background jobs or launch duplicate copies; continue other work or end your turn and wait for the completion notification. Background notifications include only a bounded output tail—redirect stdout/stderr to a file in the command when you need live server logs or full output.",
    ],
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
      const bashOptions: BashToolOptions = {
        ...(shellPath !== undefined ? { shellPath } : {}),
        ...(commandPrefix !== undefined ? { commandPrefix } : {}),
      };
      if (inBackground !== true) {
        return createBashToolDefinition(ctx.cwd, bashOptions).execute(
          toolCallId,
          { command, ...(timeout === undefined ? {} : { timeout }) },
          signal,
          onUpdate,
          ctx,
        );
      }

      if (!backgroundAllowed(ctx)) {
        throw new Error(
          `Background execution is unavailable in ${ctx.mode} mode: the session ` +
            "ends when the turn ends, which would kill the job. Run the command in the " +
            "foreground; use timeout to bound it.",
        );
      }
      signal?.throwIfAborted();
      const job = session.startJob(
        command,
        timeout,
        backgroundRunner(toolCallId, command, bashOptions, ctx),
        (finished, outcome) => {
          updateStatus();
          pending.push({
            type: "custom_message",
            customType: NOTIFICATION_TYPE,
            display: true,
            ...buildNotification(finished, outcome, Date.now() - finished.startedAtMs),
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
  });

  pi.registerTool({
    name: CANCEL_TOOL_NAME,
    label: CANCEL_TOOL_NAME,
    description:
      "Stop a running background bash job owned by this session (tui/rpc modes only) and wait for cleanup. " +
      "Does not emit a completion notification.",
    promptSnippet: "Stop a running background bash job owned by this session",
    parameters: cancelParameters,
    outputSchema: bashCancelOutputSchema,
    prepareLoadout: () =>
      currentCtx && backgroundAllowed(currentCtx)
        ? undefined
        : { hiddenDeclarations: [CANCEL_TOOL_NAME] },
    renderCall: renderCancelCall,
    renderResult: renderCancelResult,
    async execute(_toolCallId, { job_id }, signal, _onUpdate, ctx) {
      if (!backgroundAllowed(ctx)) {
        throw new Error(
          `Background execution is unavailable in ${ctx.mode} mode: the session ` +
            "ends when the turn ends, so no background jobs run.",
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
