import {
  type AgentToolResult,
  type BashToolDetails,
  createBashToolDefinition,
  createLocalBashOperations,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type ExtensionAPI,
  type ExtensionContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type AutocompleteItem, Container } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  createSessionJobs,
  type JobOutcome,
  type JobRecord,
  MAX_JOBS,
  type SessionJobs,
  TailBuffer,
} from "./src/jobs.ts";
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
  sanitizeDisplay,
  type StartDetails,
  tailText,
} from "./src/notify.ts";

const CANCEL_TOOL_NAME = "bash_cancel";
const MAX_TIMEOUT_MS = 2_147_483_647;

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

/** Structured result of starting a background job. */
const backgroundOutputSchema = Type.Object({
  job_id: Type.String(),
});

/** Structured result of cancelling a running background job. */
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

function updateStatus(ctx: ExtensionContext, session: SessionJobs): void {
  const count = session.shuttingDown ? 0 : session.runningCount();
  ctx.ui.setStatus("background", count > 0 ? `background: ${count} running` : undefined);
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
  const session = createSessionJobs();
  let currentCtx: ExtensionContext | undefined;
  let persistentModeAvailable = false;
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
        const nextContext =
          context.lastComponent instanceof Container
            ? context
            : { ...context, lastComponent: undefined };
        return builtinRenderResult(
          result as AgentToolResult<BashToolDetails | undefined>,
          options,
          theme,
          nextContext,
        );
      }
    : undefined;

  pi.on("session_start", (_event, ctx) => {
    currentCtx = ctx;
    persistentModeAvailable = backgroundAllowed(ctx);
    // createAgentSession evaluates prepareLoadout before bindExtensions sets ctx.mode;
    // re-apply active tools so session.systemPrompt and before_agent_start reflect the bound mode.
    const active = pi.getActiveTools();
    if (active.includes(CANCEL_TOOL_NAME)) {
      pi.setActiveTools(active);
    }
    updateStatus(ctx, session);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    session.shuttingDown = true;
    updateStatus(currentCtx ?? ctx, session);
    await session.killAll();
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
      if (!session.shuttingDown) {
        updateStatus(currentCtx ?? ctx, session);
      }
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
      const settings = pi.getSettings();
      if (inBackground !== true) {
        return createBashToolDefinition(ctx.cwd, {
          ...(settings.shellPath
            ? { operations: createLocalBashOperations({ shellPath: settings.shellPath }) }
            : {}),
          ...(settings.shellCommandPrefix ? { commandPrefix: settings.shellCommandPrefix } : {}),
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
          `Background execution is unavailable in ${ctx.mode} mode: the session ` +
            "ends when the turn ends, which would kill the job. Run the command in the " +
            "foreground; use timeout to bound it.",
        );
      }
      signal?.throwIfAborted();
      if (timeout !== undefined) {
        if (!Number.isFinite(timeout) || timeout <= 0) {
          throw new Error("Invalid timeout: must be a finite number of seconds");
        }
        if (timeout * 1000 > MAX_TIMEOUT_MS) {
          throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_MS / 1000} seconds`);
        }
      }

      if (session.shuttingDown) {
        throw new Error(
          "Background execution is unavailable because the session is shutting down.",
        );
      }
      if (session.jobs.size >= MAX_JOBS) {
        throw new Error(
          `${session.jobs.size} background jobs are already active (max ${MAX_JOBS}). ` +
            "Wait for a running or stopping job to finish before starting more.",
        );
      }

      const localOps = createLocalBashOperations(
        settings.shellPath ? { shellPath: settings.shellPath } : undefined,
      );
      const job: JobRecord = {
        id: session.newJobId(),
        command,
        controller: new AbortController(),
        startedAtMs: Date.now(),
        tail: new TailBuffer(),
        settled: Promise.resolve(),
      };

      session.jobs.set(job.id, job);

      let outcome: JobOutcome | undefined;
      const execPromise = createBashToolDefinition(ctx.cwd, {
        ...(settings.shellCommandPrefix ? { commandPrefix: settings.shellCommandPrefix } : {}),
        operations: {
          exec: async (resolvedCommand, cwd, opts) => {
            try {
              const res = await localOps.exec(resolvedCommand, cwd, {
                ...opts,
                onData: (chunk) => {
                  if (session.isActive(job)) job.tail.append(chunk);
                },
              });
              outcome =
                res.exitCode === null
                  ? { kind: "error", message: "Command terminated without an exit code" }
                  : { kind: "exit", exitCode: res.exitCode };
              return res;
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              if (message === "aborted") {
                outcome = { kind: "aborted" };
              } else if (message.startsWith("timeout:")) {
                outcome = {
                  kind: "timeout",
                  seconds: Number(message.slice("timeout:".length)),
                };
              } else {
                outcome = { kind: "error", message };
              }
              throw error;
            }
          },
        },
      }).execute(
        toolCallId,
        { command, ...(timeout === undefined ? {} : { timeout }) },
        job.controller.signal,
        undefined,
        ctx,
      );
      job.settled = execPromise.then(
        () => {},
        () => {},
      );
      updateStatus(currentCtx ?? ctx, session);
      execPromise.then(
        () =>
          finalizeJob(
            pi,
            () => currentCtx ?? ctx,
            session,
            job,
            outcome ?? { kind: "error", message: "bash tool returned no result" },
          ),
        (error: unknown) =>
          finalizeJob(
            pi,
            () => currentCtx ?? ctx,
            session,
            job,
            outcome ?? {
              kind: "error",
              message: error instanceof Error ? error.message : String(error),
            },
          ),
      );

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
      persistentModeAvailable ? undefined : { hiddenDeclarations: [CANCEL_TOOL_NAME] },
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
      const trimmedId = job_id.trim();
      const displayId = oneLine(trimmedId, 64) || "(empty)";
      if (!trimmedId) {
        throw new Error(`No running background job ${displayId} in this session.`);
      }
      const stopped = await session.stopJob(trimmedId);
      if (!stopped) {
        throw new Error(`No running background job ${displayId} in this session.`);
      }
      if (!session.shuttingDown) {
        updateStatus(currentCtx ?? ctx, session);
      }
      const command = oneLine(stopped.command);
      const tail = tailText(stopped.tail.text());
      const details: CancelDetails = {
        jobId: stopped.id,
        command,
        tail,
      };
      const text =
        `Cancelled background job ${stopped.id}: ${command}` +
        (tail ? `\n\nLast output:\n${tail}` : "");
      return {
        content: [{ type: "text", text }],
        details,
        structuredContent: {
          job_id: stopped.id,
          command,
          output: tail,
        },
      };
    },
  });
}

function finalizeJob(
  pi: ExtensionAPI,
  getCtx: () => ExtensionContext,
  session: SessionJobs,
  job: JobRecord,
  outcome: JobOutcome,
): void {
  if (!session.finishJob(job, () => updateStatus(getCtx(), session))) return;
  if (session.shuttingDown || outcome.kind === "aborted") return;
  const durationMs = Date.now() - job.startedAtMs;
  const { content, details } = buildNotification(job, outcome, durationMs);
  try {
    pi.sendMessage(
      { customType: NOTIFICATION_TYPE, content, display: true, details },
      { triggerTurn: true, deliverAs: "steer" },
    );
  } catch {
    // The session already closed.
  }
}
