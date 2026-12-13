import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type BeforeAgentStartEvent,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  createCodemodeExtension,
  type ExtensionContext,
  type ExtensionFactory,
  type ExtensionToolContext,
  type ExtensionUIContext,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { MAX_JOBS } from "../src/jobs.ts";

const packagePath = fileURLToPath(new URL("../", import.meta.url));
const ENV_KEYS = ["HOME", "USERPROFILE", "PI_OFFLINE", "PI_CODING_AGENT_DIR"] as const;

function nodeScript(script: string): string {
  return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
}

function offlineModelsJson(baseUrl = "http://127.0.0.1:9/v1"): string {
  return JSON.stringify({
    providers: {
      offline: {
        baseUrl,
        api: "openai-completions",
        apiKey: "offline",
        models: [
          {
            id: "probe",
            name: "Probe",
            reasoning: false,
            input: ["text"],
            contextWindow: 8192,
            maxTokens: 256,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      },
    },
  });
}

function isolatePiEnv(t: TestContext, directory: string): void {
  const previous = new Map<string, string | undefined>(
    ENV_KEYS.map((key) => [key, process.env[key]]),
  );
  process.env.HOME = directory;
  process.env.USERPROFILE = directory;
  process.env.PI_OFFLINE = "1";
  process.env.PI_CODING_AGENT_DIR = directory;
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function createUIContext(overrides: Partial<ExtensionUIContext> = {}): ExtensionUIContext {
  const noop = () => {};
  return {
    select: async () => undefined,
    confirm: async () => false,
    input: async () => undefined,
    notify: noop,
    onTerminalInput: () => noop,
    setStatus: noop,
    setWorkingMessage: noop,
    setWorkingVisible: noop,
    setWorkingIndicator: noop,
    setHiddenThinkingLabel: noop,
    setWidget: noop,
    setFooter: noop,
    setHeader: noop,
    setTitle: noop,
    custom: async () => undefined as never,
    pasteToEditor: noop,
    setEditorText: noop,
    getEditorText: () => "",
    editor: async () => undefined,
    addAutocompleteProvider: noop,
    setEditorComponent: noop,
    getEditorComponent: () => undefined,
    theme: {} as Theme,
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "UI not available" }),
    getToolsExpanded: () => false,
    setToolsExpanded: noop,
    ...overrides,
  };
}

async function createTestSession(
  t: TestContext,
  options: {
    baseUrl?: string;
    directory?: string;
    extensionFactories?: ExtensionFactory[];
    mode?: "tui" | "rpc" | "print" | "json";
    onStatus?: (key: string, text: string | undefined) => void;
    sessionManager?: SessionManager;
    settings?: { shellCommandPrefix?: string; shellPath?: string };
    tools?: string[];
  } = {},
) {
  const directory =
    options.directory ?? (await mkdtemp(join(tmpdir(), "pi-background-extension-")));
  if (!options.directory) t.after(() => rm(directory, { recursive: true, force: true }));
  isolatePiEnv(t, directory);
  await writeFile(join(directory, "models.json"), offlineModelsJson(options.baseUrl));

  let boundCtx: ExtensionContext | undefined;
  const runtime = await createAgentSessionRuntime(
    async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
      const settingsManager = SettingsManager.inMemory({
        retry: { enabled: false },
        ...options.settings,
      });
      const modelRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
        modelsStorePath: join(agentDir, "catalog.json"),
        refreshOnCreate: false,
        allowModelNetwork: false,
      });
      const model = modelRuntime.getModel("offline", "probe");
      assert.ok(model);
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        settingsManager,
        modelRuntime,
        resourceLoaderOptions: {
          additionalExtensionPaths: [packagePath],
          extensionFactories: [
            ...(options.extensionFactories ?? []),
            (pi) => {
              pi.on("session_start", (_event, ctx) => {
                boundCtx = ctx;
              });
            },
          ],
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
        },
      });
      const created = await createAgentSessionFromServices({
        services,
        sessionManager,
        model,
        ...(sessionStartEvent ? { sessionStartEvent } : {}),
        ...(options.tools ? { tools: options.tools } : {}),
      });
      return { ...created, services, diagnostics: services.diagnostics };
    },
    {
      cwd: directory,
      agentDir: directory,
      sessionManager: options.sessionManager ?? SessionManager.inMemory(directory),
    },
  );
  let disposing: Promise<void> | undefined;
  const dispose = () => {
    disposing ??= runtime.dispose();
    return disposing;
  };
  t.after(dispose);

  assert.deepEqual(runtime.diagnostics, []);
  assert.deepEqual(runtime.services.resourceLoader.getExtensions().errors, []);

  const session = runtime.session;
  const notices: string[] = [];
  const notifications: Array<{
    message: string;
    type: "info" | "warning" | "error" | undefined;
  }> = [];
  const statuses = new Map<string, string>();
  const statusUpdates: Array<{ key: string; text: string | undefined }> = [];
  const uiContext = createUIContext({
    notify: (message, type) => {
      notices.push(message);
      notifications.push({ message, type });
    },
    setStatus: (key, text) => {
      statusUpdates.push({ key, text });
      if (text === undefined) statuses.delete(key);
      else statuses.set(key, text);
      options.onStatus?.(key, text);
    },
  });
  await session.bindExtensions({ mode: options.mode ?? "tui", uiContext });

  const toolCtx = (cwdOverride?: string): ExtensionToolContext => {
    assert.ok(boundCtx, "Expected bound ExtensionContext");
    return {
      ...(cwdOverride ? { ...boundCtx, cwd: cwdOverride } : boundCtx),
      tools: [],
      executeTool: async () => {
        throw new Error("Nested tool execution unused in direct tool harness");
      },
    };
  };
  const bashDefinition = session.getToolDefinition("bash");
  assert.ok(bashDefinition);
  const cancelDefinition = session.getToolDefinition("bash_cancel");

  return {
    dispose,
    session,
    directory,
    uiContext,
    executeBash: (
      id: string,
      params: { command: string; timeout?: number; background?: boolean },
      signal?: AbortSignal,
      cwdOverride?: string,
    ) => bashDefinition.execute(id, params, signal, undefined, toolCtx(cwdOverride)),
    executeCancel: (id: string, params: { job_id: string }, signal?: AbortSignal) => {
      assert.ok(cancelDefinition);
      return cancelDefinition.execute(id, params, signal, undefined, toolCtx());
    },
    notices,
    notifications,
    statuses,
    statusUpdates,
  };
}

function textOf(result: { content: unknown }): string {
  return (result.content as Array<{ type: string; text?: string }>)
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n");
}

async function waitFor<T>(
  predicate: () => T | undefined | Promise<T | undefined>,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function notificationMessages(session: { messages: unknown }) {
  return (
    session.messages as Array<{
      role: string;
      customType?: string;
      content?: string;
      details?: unknown;
    }>
  )
    .filter((message) => message.role === "custom")
    .map((message) => ({
      customType: message.customType ?? "",
      content: typeof message.content === "string" ? message.content : "",
      details: message.details,
    }));
}

function writeSseReply(res: http.ServerResponse, id: string, text: string): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    })}\n\n` +
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      })}\n\n` +
      "data: [DONE]\n\n",
  );
}

test("foreground delegation and direct background execution preserve shell settings, PI_* env, outcomes, MAX_JOBS, and shutdown", async (t) => {
  const shellDir = await mkdtemp(join(tmpdir(), "pi-bg-shell-"));
  t.after(() => rm(shellDir, { recursive: true, force: true }));
  const customShell = join(shellDir, "custom.sh");
  await writeFile(customShell, '#!/bin/sh\nexport PI_CUSTOM_SHELL=1\nexec /bin/sh "$@"\n');
  await chmod(customShell, 0o755);

  let onShutdownStatusClear: (() => void) | undefined;
  const { directory, dispose, session, executeBash, statuses, statusUpdates } =
    await createTestSession(t, {
      onStatus: (key, text) => {
        if (key === "background" && text === undefined) onShutdownStatusClear?.();
      },
      settings: { shellCommandPrefix: "export PI_BG_ENV=bg-ok", shellPath: customShell },
    });
  const bashInfo = session.getAllTools().find((tool) => tool.name === "bash");
  assert.ok(bashInfo?.outputSchema);
  assert.match(
    bashInfo.description,
    /With background: true \(tui\/rpc modes only\), returns a job_id immediately/u,
  );
  assert.match(session.systemPrompt, /Do not poll background jobs or launch duplicate copies/u);

  // 1. Foreground execution delegates directly to built-in bash without touching background state.
  const updatesBefore = statusUpdates.length;
  const fg = await executeBash("fg-1", {
    command: 'printf "%s:%s" "$PI_BG_ENV" "$PI_CUSTOM_SHELL"',
  });
  assert.equal(textOf(fg), "bg-ok:1");
  assert.ok(Check(bashInfo.outputSchema, fg.structuredContent));
  assert.equal(statusUpdates.length, updatesBefore);
  assert.equal(statuses.has("background"), false);

  // 2. Invalid background timeout rejects synchronously without registering a job.
  for (const badTimeout of [-1, 0, Number.NaN, 2_147_484]) {
    await assert.rejects(
      executeBash("bg-bad-timeout", { command: "true", background: true, timeout: badTimeout }),
      /Invalid timeout/u,
    );
  }
  assert.equal(statuses.has("background"), false);

  // 3. Direct localOps.exec background job receives shellPath + shellCommandPrefix + POSIX PATH + PI_* env, survives turn Esc, and retains >64 KiB tail.
  const turnSignal = new AbortController();
  const savedPath = process.env.PATH;
  process.env.PATH = `:${savedPath ?? ""}`;
  let started: Awaited<ReturnType<typeof executeBash>>;
  try {
    started = await executeBash(
      "bg-1",
      {
        command: nodeScript(
          'const chunk = Buffer.alloc(16384, 120); setTimeout(() => { for (let i = 0; i < 8; i++) process.stdout.write(chunk); console.log("\\n" + [process.env.PI_BG_ENV, process.env.PI_CUSTOM_SHELL, process.env.PI_PROVIDER, process.env.PI_MODEL, Boolean(process.env.PI_SESSION_ID), (process.env.PATH ?? "").includes("::")].join(":")); }, 120)',
        ),
        background: true,
      },
      turnSignal.signal,
    );
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  }
  assert.equal(statuses.get("background"), "background: 1 running");
  turnSignal.abort();
  const jobId = (started.structuredContent as { job_id: string }).job_id;
  assert.ok(Check(bashInfo.outputSchema, started.structuredContent));
  const note = await waitFor(() =>
    notificationMessages(session).find((msg) => msg.content.includes(jobId)),
  );
  assert.match(note.content, /bg-ok:1:offline:probe:true:true/u);
  assert.equal(statuses.has("background"), false);

  // 4. Non-zero exit code, missing working directory error, and AbortSignal.timeout deadline report distinct outcomes.
  const nonZero = await executeBash("bg-exit-7", {
    command: nodeScript('console.error("fatal-detail"); process.exit(7)'),
    background: true,
  });
  const nonZeroId = (nonZero.structuredContent as { job_id: string }).job_id;
  const nonZeroNote = await waitFor(() =>
    notificationMessages(session).find((msg) => msg.content.includes(nonZeroId)),
  );
  assert.match(nonZeroNote.content, /failed \(exit 7,[\s\S]*fatal-detail/u);

  const badCwd = await executeBash(
    "bg-bad-cwd",
    { command: "true", background: true },
    undefined,
    join(directory, "missing-subdir"),
  );
  const badCwdId = (badCwd.structuredContent as { job_id: string }).job_id;
  const badCwdNote = await waitFor(() =>
    notificationMessages(session).find((msg) => msg.content.includes(badCwdId)),
  );
  assert.match(badCwdNote.content, /Error: Working directory does not exist/u);

  const timed = await executeBash("bg-timeout", {
    command: nodeScript('console.log("before-deadline"); setTimeout(() => {}, 30000)'),
    background: true,
    timeout: 0.113,
  });
  const timedId = (timed.structuredContent as { job_id: string }).job_id;
  const timedNote = await waitFor(() =>
    notificationMessages(session).find((msg) => msg.content.includes(timedId)),
  );
  assert.match(timedNote.content, /timed out after 0\.113s[\s\S]*before-deadline/u);

  // 5. MAX_JOBS cap (16) enforced; runtime.dispose() clears status immediately, blocks new jobs, and reaps all process trees.
  const batch = await Promise.all(
    Array.from({ length: MAX_JOBS }, (_, idx) =>
      executeBash(`bg-cap-${idx}`, {
        command: nodeScript("setTimeout(() => {}, 30000)"),
        background: true,
      }),
    ),
  );
  assert.equal(batch.length, MAX_JOBS);
  assert.equal(statuses.get("background"), `background: ${MAX_JOBS} running`);
  await assert.rejects(
    executeBash("bg-over", { command: "true", background: true }),
    new RegExp(`max ${MAX_JOBS}`, "u"),
  );
  const statusCleared = new Promise<void>((resolve) => {
    onShutdownStatusClear = resolve;
  });
  const shuttingDown = dispose();
  await statusCleared;
  await assert.rejects(
    executeBash("bg-during-shutdown", { command: "true", background: true }),
    /session is shutting down/u,
  );
  await shuttingDown;
  assert.equal(statuses.has("background"), false);
});

test("SessionBoundaryDraft notifications, /background command, session rebinds, and bash_cancel uphold interactive lifecycle contracts", async (t) => {
  const providerRequests: string[] = [];
  let holdNextRequest:
    | ((req: http.IncomingMessage, res: http.ServerResponse, body: string) => void)
    | undefined;

  const llmServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      providerRequests.push(body);
      const handler = holdNextRequest;
      holdNextRequest = undefined;
      if (handler) {
        handler(req, res, body);
        return;
      }
      writeSseReply(res, `cmpl_${providerRequests.length}`, "Acknowledged.");
    });
  });
  await new Promise<void>((resolve) => llmServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => llmServer.close(() => resolve())));
  const llmPort = (llmServer.address() as net.AddressInfo).port;

  const { session, uiContext, executeBash, executeCancel, notices, notifications, statuses } =
    await createTestSession(t, {
      baseUrl: `http://127.0.0.1:${llmPort}/v1`,
      mode: "tui",
    });
  const cancelInfo = session.getAllTools().find((tool) => tool.name === "bash_cancel");
  assert.ok(cancelInfo?.outputSchema);

  // 1. Idle wake: background completion triggers a turn and reaches the provider request.
  const idleJob = await executeBash("bg-idle", {
    command: nodeScript('setTimeout(() => console.log("idle-wake-marker"), 30)'),
    background: true,
  });
  const idleId = (idleJob.structuredContent as { job_id: string }).job_id;
  await waitFor(() =>
    providerRequests.find((body) => body.includes(idleId) && body.includes("idle-wake-marker")),
  );
  await waitFor(() => (session.isIdle ? true : undefined));

  // 2. Busy mid-turn boundary delivery: survives clearQueue() and continues via SessionBoundaryDraft.
  const requestsBeforeBusy = providerRequests.length;
  let releaseBusyTurn: (() => void) | undefined;
  holdNextRequest = (_req, res) => {
    releaseBusyTurn = () => writeSseReply(res, "cmpl_busy_1", "First turn done.");
  };
  const busyPrompt = session.prompt("Run a busy turn");
  await waitFor(() => releaseBusyTurn);
  const busyJob = await executeBash("bg-busy", {
    command: nodeScript('console.log("busy-boundary-marker")'),
    background: true,
  });
  const busyId = (busyJob.structuredContent as { job_id: string }).job_id;
  assert.equal(statuses.get("background"), "background: 1 running");
  await waitFor(() =>
    providerRequests.length === requestsBeforeBusy + 1 &&
    !session.isIdle &&
    !statuses.has("background")
      ? true
      : undefined,
  );
  await Promise.resolve();
  session.clearQueue();
  releaseBusyTurn?.();
  await busyPrompt;
  assert.equal(providerRequests.length, requestsBeforeBusy + 2);
  assert.ok(providerRequests.at(-1)?.includes(busyId));
  assert.ok(providerRequests.at(-1)?.includes("busy-boundary-marker"));

  // 3. Esc-aborted turn: completion arriving during an aborted run is recorded without starting a post-Esc turn.
  const requestsBeforeAbort = providerRequests.length;
  let abortStreamReady = false;
  holdNextRequest = (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": stream-open\n\n");
    abortStreamReady = true;
    res.on("close", () => {
      if (!res.writableEnded) res.end();
    });
  };
  const abortedPrompt = session.prompt("Turn that user interrupts with Esc");
  await waitFor(() => (abortStreamReady ? true : undefined));
  const escJob = await executeBash("bg-esc", {
    command: nodeScript('console.log("post-esc-recorded-only")'),
    background: true,
  });
  const escId = (escJob.structuredContent as { job_id: string }).job_id;
  assert.equal(statuses.get("background"), "background: 1 running");
  await waitFor(() => (!statuses.has("background") ? true : undefined));
  await Promise.resolve();
  assert.equal(session.isIdle, false);
  await session.abort();
  await abortedPrompt.catch(() => {});
  await waitFor(() => notificationMessages(session).find((msg) => msg.content.includes(escId)));
  await waitFor(() => (session.isIdle ? true : undefined));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(providerRequests.length, requestsBeforeAbort + 1);

  // 4. /background slash command, completions, session rebinds, and bash_cancel port cleanup (zero extra notifications).
  const notesBeforeCancelFlow = notificationMessages(session).length;
  await session.prompt("/background");
  assert.equal(notices.at(-1), "No background jobs running.");

  const commandDef = session.resourceLoader
    .getExtensions()
    .extensions.flatMap((ext) => [...ext.commands.values()])
    .find((cmd) => cmd.name === "background");
  assert.ok(commandDef?.getArgumentCompletions);
  assert.equal(await commandDef.getArgumentCompletions("s"), null);

  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((resolve, reject) =>
    probe.close((err) => (err ? reject(err) : resolve())),
  );

  const srv = await executeBash("srv", {
    command: nodeScript(
      `const http = require("node:http"); let logged = false; http.createServer((_q, r) => { if (!logged) { logged = true; process.stdout.write("listening:${port}\\n", () => setTimeout(() => r.end("ok"), 20)); return; } r.end("ok"); }).listen(${port}, "127.0.0.1");`,
    ),
    background: true,
  });
  const keep = await executeBash("keep", {
    command: `${nodeScript("setTimeout(() => {}, 30000)")} # \u001B[31mstyled-note\u001B[0m`,
    background: true,
  });
  const srvId = (srv.structuredContent as { job_id: string }).job_id;
  const keepId = (keep.structuredContent as { job_id: string }).job_id;

  await session.prompt("/background");
  assert.match(notices.at(-1) ?? "", /# styled-note/u);
  assert.equal((notices.at(-1) ?? "").includes("\u001B"), false);

  await waitFor(
    () =>
      new Promise<true | undefined>((resolve) => {
        const req = http.get({ host: "127.0.0.1", port, path: "/" }, (res) => {
          res.resume();
          res.once("end", () => resolve(res.statusCode === 200 ? true : undefined));
        });
        req.once("error", () => resolve(undefined));
      }),
  );

  assert.deepEqual(await commandDef.getArgumentCompletions("s"), [
    { value: "stop ", label: "stop", description: "Stop a running background job (2 running)" },
  ]);
  assert.equal((await commandDef.getArgumentCompletions("stop "))?.length, 2);

  statuses.clear();
  await session.bindExtensions({ mode: "rpc", uiContext });
  assert.equal(statuses.get("background"), "background: 2 running");

  const cancelled = await executeCancel("c-srv", { job_id: ` ${srvId} ` });
  assert.ok(Check(cancelInfo.outputSchema, cancelled.structuredContent));
  assert.equal((cancelled.structuredContent as { output: string }).output, `listening:${port}`);
  assert.match(textOf(cancelled), new RegExp(`Last output:\\nlistening:${port}$`, "u"));
  assert.equal(statuses.get("background"), "background: 1 running");

  const rebound = net.createServer();
  await new Promise<void>((resolve, reject) => {
    rebound.once("error", reject);
    rebound.listen(port, "127.0.0.1", resolve);
  });
  await new Promise<void>((resolve, reject) =>
    rebound.close((err) => (err ? reject(err) : resolve())),
  );

  for (const badCmd of ["/background list", "/background stop", "/background stop bg_00000000"]) {
    await session.prompt(badCmd);
    assert.equal(notifications.at(-1)?.type, "error");
  }
  await assert.rejects(executeCancel("c-blank", { job_id: "  " }), /No running background job/u);

  await session.prompt(`/background stop ${keepId}`);
  assert.equal(statuses.has("background"), false);
  assert.equal(notificationMessages(session).length, notesBeforeCancelFlow);
});

test("headless modes hide bash_cancel, preserve persisted selection, and qualify backgrounding under codemode", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-background-modes-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const initialManager = SessionManager.create(directory, directory);
  const sessionFile = initialManager.getSessionFile();
  assert.ok(sessionFile);
  const initialId = initialManager.getSessionId();

  const tui1 = await createTestSession(t, {
    directory,
    mode: "tui",
    sessionManager: initialManager,
  });
  const tui1Active = new Set(tui1.session.getActiveToolNames());
  assert.ok(tui1Active.has("bash_cancel"));
  assert.match(tui1.session.systemPrompt, /- bash_cancel:/u);

  initialManager.appendMessage({
    role: "system",
    content: tui1.session.systemPrompt,
    toolsAdded: tui1.session
      .getAllTools()
      .filter((tool) => tui1Active.has(tool.name))
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })),
    timestamp: Date.now(),
  });
  initialManager.appendMessage({ role: "user", content: "Start in tui", timestamp: Date.now() });

  for (const mode of ["print", "json"] as const) {
    const reopened = SessionManager.open(sessionFile, directory);
    const headless = await createTestSession(t, { directory, mode, sessionManager: reopened });
    assert.equal(headless.session.sessionId, initialId);
    assert.ok(headless.session.getActiveToolNames().includes("bash_cancel"));
    assert.doesNotMatch(headless.session.systemPrompt, /- bash_cancel:/u);
    assert.match(
      headless.session.systemPrompt,
      /in print\/json modes, run commands in the foreground with timeout/u,
    );
    await assert.rejects(
      headless.executeBash(`bg-${mode}`, { command: "true", background: true }),
      new RegExp(`unavailable in ${mode} mode`, "u"),
    );
    await assert.rejects(
      headless.executeCancel(`cancel-${mode}`, { job_id: "bg_00000000" }),
      new RegExp(`unavailable in ${mode} mode`, "u"),
    );
    reopened.appendMessage({ role: "user", content: `Step in ${mode}`, timestamp: Date.now() });
  }

  const codemodeOn = await createTestSession(t, {
    mode: "print",
    extensionFactories: [createCodemodeExtension({ mode: "on" })],
    tools: ["bash", "codemode"],
  });
  assert.match(
    codemodeOn.session.state.tools.find((tool) => tool.name === "bash")?.description ?? "",
    /With background: true \(tui\/rpc modes only\), returns a job_id immediately[\s\S]*Codemode: `tools\.bash\(args\)` resolves to/u,
  );

  let codemodeSection: string | undefined;
  const codemodeOnly = await createTestSession(t, {
    mode: "print",
    extensionFactories: [
      createCodemodeExtension({ mode: "only" }),
      (pi) => {
        pi.on("before_agent_start", (event: BeforeAgentStartEvent) => {
          codemodeSection = event.systemPromptOptions.sections.codemode;
        });
      },
    ],
    tools: ["bash", "bash_cancel", "codemode"],
  });
  await codemodeOnly.session.sendCustomMessage(
    { customType: "codemode-probe", content: "probe", display: false },
    { triggerTurn: true },
  );
  assert.match(
    codemodeSection ?? "",
    /### `bash`[\s\S]*?\(tui\/rpc modes only\)[\s\S]*?### `bash_cancel`[\s\S]*?\(tui\/rpc modes only\)/u,
  );

  const tui2 = await createTestSession(t, {
    directory,
    mode: "tui",
    sessionManager: SessionManager.open(sessionFile, directory),
  });
  assert.equal(tui2.session.sessionId, initialId);
  assert.ok(tui2.session.getActiveToolNames().includes("bash_cancel"));
  assert.match(tui2.session.systemPrompt, /- bash_cancel:/u);
});
