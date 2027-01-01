import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  createBashToolDefinition,
  createCodemodeExtension,
  type ExtensionContext,
  type ExtensionToolContext,
  type ExtensionUIContext,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { TUI_KEYBINDINGS, KeybindingsManager as TuiBindings } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { mockInspector } from "../../../scripts/card-assertions.ts";
import { MAX_JOBS, SessionJobs, TAIL_BYTES } from "../src/jobs.ts";
import { showInspector } from "../src/snapshot.ts";

const backgroundPath = fileURLToPath(new URL("../index.ts", import.meta.url));
const ENV_KEYS = ["HOME", "USERPROFILE", "PI_OFFLINE", "PI_CODING_AGENT_DIR"] as const;

const nodeScript = (script: string) =>
  `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;

const offlineModelsJson = (baseUrl = "http://127.0.0.1:9/v1") =>
  JSON.stringify({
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

async function createTestSession(
  t: TestContext,
  options: {
    baseUrl?: string;
    bindings?: TuiBindings;
    codemode?: "on" | "only";
    directory?: string;
    extensionPaths?: string[];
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
  const previous = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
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
  await writeFile(join(directory, "models.json"), offlineModelsJson(options.baseUrl));

  let boundCtx: ExtensionContext | undefined;
  let codemodeSection: string | undefined;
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
          additionalExtensionPaths: [...(options.extensionPaths ?? []), backgroundPath],
          extensionFactories: [
            ...(options.codemode ? [createCodemodeExtension({ mode: options.codemode })] : []),
            (pi) => {
              pi.on("before_agent_start", (event) => {
                codemodeSection = event.systemPromptOptions.sections.codemode;
              });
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
      const tools =
        options.tools ?? (options.codemode ? ["bash", "bash_cancel", "codemode"] : undefined);
      const created = await createAgentSessionFromServices({
        services,
        sessionManager,
        model,
        ...(sessionStartEvent ? { sessionStartEvent } : {}),
        ...(tools ? { tools } : {}),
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

  const { session } = runtime;
  const notifications: Array<{
    message: string;
    type: "info" | "warning" | "error" | undefined;
  }> = [];
  const statuses = new Map<string, string>();
  const view = mockInspector(options.bindings);
  const uiContext = {
    setWidget: view.setWidget,
    notify: (message: string, type?: "info" | "warning" | "error") => {
      notifications.push({ message, type });
    },
    setStatus: (key: string, text: string | undefined) => {
      if (text === undefined) statuses.delete(key);
      else statuses.set(key, text);
      options.onStatus?.(key, text);
    },
  } as unknown as ExtensionUIContext;
  await session.bindExtensions({ mode: options.mode ?? "tui", uiContext });

  const toolCtx = (cwdOverride?: string): ExtensionToolContext => {
    assert.ok(boundCtx);
    return {
      ...(cwdOverride ? { ...boundCtx, cwd: cwdOverride } : boundCtx),
      tools: [],
      executeTool: async () => {
        throw new Error("Nested tool execution unused");
      },
    };
  };
  const bashDef = session.getToolDefinition("bash");
  const cancelDef = session.getToolDefinition("bash_cancel");
  assert.ok(bashDef && cancelDef);

  return {
    dispose,
    session,
    getCodemodeSection: () => codemodeSection,
    directory,
    uiContext,
    executeBash: (
      id: string,
      params: { command: string; timeout?: number; background?: boolean },
      signal?: AbortSignal,
      cwdOverride?: string,
    ) => bashDef.execute(id, params, signal, undefined, toolCtx(cwdOverride)),
    executeCancel: (id: string, params: { job_id: string }, signal?: AbortSignal) =>
      cancelDef.execute(id, params, signal, undefined, toolCtx()),
    notifications,
    statuses,
    waitForStatus: (expected: string | undefined) =>
      waitFor(() => (statuses.get("background") === expected ? true : undefined)),
    view,
  };
}

const textOf = (result: { content: unknown }) =>
  (result.content as Array<{ type: string; text?: string }>)
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n");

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

async function openInspector(
  { session, view }: Awaited<ReturnType<typeof createTestSession>>,
  command = "/background",
) {
  const closed = session.prompt(command);
  const panel = await waitFor(view.panel);
  return { ...view, panel, closed };
}

const notificationContents = (session: { messages: unknown }) =>
  (session.messages as Array<{ role: string; content?: unknown }>)
    .filter((message) => message.role === "custom")
    .map((message) => (typeof message.content === "string" ? message.content : ""));

const sseChunk = (id: string, choice: object, extra?: object) =>
  `data: ${JSON.stringify({ id, object: "chat.completion.chunk", choices: [{ index: 0, ...choice }], ...extra })}\n\n`;

function writeSseReply(res: http.ServerResponse, id: string, content: string): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(
    sseChunk(id, { delta: { role: "assistant", content }, finish_reason: null }) +
      sseChunk(
        id,
        { delta: {}, finish_reason: "stop" },
        { usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
      ) +
      "data: [DONE]\n\n",
  );
}

async function checkPortFree(port: number): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(port, "127.0.0.1", resolve);
  });
  const bound = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((resolve, reject) => srv.close((err) => (err ? reject(err) : resolve())));
  return bound;
}

test("foreground and background bash share Pi spawn context while enforcing outcomes, MAX_JOBS, and shutdown", async (t) => {
  const shellDir = await mkdtemp(join(tmpdir(), "pi-bg-shell-"));
  t.after(() => rm(shellDir, { recursive: true, force: true }));
  const customShell = join(shellDir, "custom.sh");
  await writeFile(customShell, '#!/bin/sh\nexport PI_CUSTOM_SHELL=1\nexec /bin/sh "$@"\n', {
    mode: 0o755,
  });

  let statusTouches = 0;
  let onShutdownStatusClear: (() => void) | undefined;
  const { directory, dispose, session, executeBash, statuses } = await createTestSession(t, {
    onStatus: (key, text) => {
      if (key === "background") {
        statusTouches++;
        if (text === undefined) onShutdownStatusClear?.();
      }
    },
    settings: { shellCommandPrefix: "export PI_BG_ENV=bg-ok", shellPath: customShell },
  });
  const bashInfo = session.getAllTools().find((tool) => tool.name === "bash");
  assert.ok(bashInfo?.outputSchema);
  const builtin = createBashToolDefinition(directory);
  assert.ok(Type.IsObject(bashInfo.parameters));
  const { background, ...foreground } = bashInfo.parameters.properties;
  assert.deepEqual(foreground, builtin.parameters.properties);
  assert.ok(Type.IsBoolean(background));
  assert.ok(bashInfo.description.includes(builtin.description));
  assert.match(
    bashInfo.description,
    /With background: true \(tui\/rpc modes only\), returns a job_id immediately/u,
  );
  assert.match(session.systemPrompt, /Do not poll or launch duplicates/u);

  const touchesBefore = statusTouches;
  const probe =
    'printf "%s:%s:%s:%s:%s" "$PI_BG_ENV" "$PI_CUSTOM_SHELL" "$PI_PROVIDER" "$PI_MODEL" "$PI_SESSION_ID"';
  const fg = await executeBash("fg-1", { command: probe });
  assert.equal(textOf(fg), `bg-ok:1:offline:probe:${session.sessionId}`);
  assert.ok(Check(bashInfo.outputSchema, fg.structuredContent));
  assert.equal(statusTouches, touchesBefore);

  for (const badTimeout of [-1, 0, Number.NaN, 2_147_484]) {
    await assert.rejects(
      executeBash("bg-bad-timeout", { command: "true", background: true, timeout: badTimeout }),
      /Invalid timeout/u,
    );
  }
  assert.equal(statuses.has("background"), false);

  const turnSignal = new AbortController();
  const started = await executeBash(
    "bg-1",
    {
      command: `${nodeScript('process.stdout.write("x".repeat(131072) + "\\n")')}; ${probe}`,
      background: true,
    },
    turnSignal.signal,
  );
  assert.equal(statuses.get("background"), "background: 1 running");
  turnSignal.abort();
  const jobId = (started.structuredContent as { job_id: string }).job_id;
  assert.ok(Check(bashInfo.outputSchema, started.structuredContent));
  const note = await waitFor(() => notificationContents(session).find((c) => c.includes(jobId)));
  assert.ok(note.endsWith(`\n${textOf(fg)}`));
  assert.match(note, /completed \(exit 0,/u);
  assert.equal(statuses.has("background"), false);

  for (const [id, params, cwdOverride, pattern] of [
    [
      "bg-exit-7",
      { command: "echo fatal-detail >&2; exit 7", background: true },
      undefined,
      /failed \(exit 7,[\s\S]*Last output:\nfatal-detail/u,
    ],
    [
      "bg-bad-cwd",
      { command: "true", background: true },
      join(directory, "missing-subdir"),
      /Error: Working directory does not exist/u,
    ],
    [
      "bg-timeout",
      {
        command: "echo before-deadline; sleep 30",
        background: true,
        timeout: 0.113,
      },
      undefined,
      /timed out after 0\.113s[\s\S]*Last output:\nbefore-deadline/u,
    ],
  ] as const) {
    const res = await executeBash(id, params, undefined, cwdOverride);
    const outcomeId = (res.structuredContent as { job_id: string }).job_id;
    assert.match(
      await waitFor(() => notificationContents(session).find((c) => c.includes(outcomeId))),
      pattern,
    );
  }

  await Promise.all(
    Array.from({ length: MAX_JOBS }, (_, idx) =>
      executeBash(`bg-cap-${idx}`, {
        command: "sleep 30",
        background: true,
      }),
    ),
  );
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

test("the footer counts pending results until handoff at a boundary or abort, even during inspection", async (t) => {
  const providerRequests: string[] = [];
  let holdNextRequest: ((res: http.ServerResponse) => void) | undefined;

  let jobStream: http.ServerResponse | undefined;
  const llmServer = http.createServer((req, res) => {
    if (req.url === "/busy-job") {
      jobStream = res;
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      providerRequests.push(Buffer.concat(chunks).toString("utf8"));
      const handler = holdNextRequest;
      holdNextRequest = undefined;
      if (handler) handler(res);
      else writeSseReply(res, `cmpl_${providerRequests.length}`, "Acknowledged.");
    });
  });
  await new Promise<void>((resolve) => llmServer.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    llmServer.closeAllConnections();
    llmServer.close();
  });
  const llmPort = (llmServer.address() as net.AddressInfo).port;

  const statusChanges: (string | undefined)[] = [];
  const runtime = await createTestSession(t, {
    baseUrl: `http://127.0.0.1:${llmPort}/v1`,
    onStatus: (key, text) => {
      if (key === "background") statusChanges.push(text);
    },
  });
  const { session, executeBash, executeCancel, statuses, waitForStatus } = runtime;

  const idleJob = await executeBash("bg-idle", {
    command: nodeScript('setTimeout(() => console.log("idle-wake-marker"), 30)'),
    background: true,
  });
  const idleId = (idleJob.structuredContent as { job_id: string }).job_id;
  await waitFor(() =>
    providerRequests.find((body) => body.includes(idleId) && body.includes("idle-wake-marker")),
  );
  await waitFor(() => (session.isIdle ? true : undefined));

  assert.deepEqual(statusChanges.slice(-2), ["background: 1 running", undefined]);
  const requestsBeforeBusy = providerRequests.length;
  let releaseBusyTurn: (() => void) | undefined;
  holdNextRequest = (res) => {
    releaseBusyTurn = () => writeSseReply(res, "cmpl_busy_1", "First turn done.");
  };
  const busyPrompt = session.prompt("Run a busy turn");
  await waitFor(() => releaseBusyTurn);
  const busyJob = await executeBash("bg-busy", {
    command: nodeScript(
      `require("node:http").get("http://127.0.0.1:${llmPort}/busy-job", r => r.pipe(process.stdout))`,
    ),
    background: true,
  });
  const busyId = (busyJob.structuredContent as { job_id: string }).job_id;
  const stream = await waitFor(() => jobStream);
  const view = await openInspector(runtime);
  assert.match(view.render(), /› .+… +\S+\n {4}bg_/u);
  assert.ok(view.render().includes(busyId));
  view.panel.handleInput?.("\r");
  assert.match(view.render(24), /No output yet\.\nFollowing · esc back/u);
  const beforeOutput = view.renders();
  stream.write("streamed while busy\n");
  await waitFor(() => (view.renders() > beforeOutput ? true : undefined));
  assert.match(view.render(), /streamed while busy\nFollowing/u);

  const failedJob = await executeBash("bg-failed", {
    command: "echo fatal >&2; exit 7",
    background: true,
  });
  const failedId = (failedJob.structuredContent as { job_id: string }).job_id;
  await waitForStatus("background: 1 running · 1 failed");
  stream.end("busy-boundary-marker");
  await waitForStatus("background: 1 done · 1 failed");
  assert.match(
    view.render(),
    /exit 0[\s\S]*streamed while busy\nbusy-boundary-marker\nEnd of output/u,
  );
  assert.equal(providerRequests.length, requestsBeforeBusy + 1);
  assert.equal(session.isIdle, false);
  assert.equal(notificationContents(session).length, 1);
  view.panel.handleInput?.("\u001b");
  assert.match(view.render(), /No background jobs running\./u);
  view.panel.dispose?.();
  await view.closed;
  const running = await executeBash("bg-running", { command: "sleep 30", background: true });
  const runningId = (running.structuredContent as { job_id: string }).job_id;
  session.clearQueue();
  assert.equal(statuses.get("background"), "background: 1 running · 1 done · 1 failed");
  let releaseContinuation: (() => void) | undefined;
  holdNextRequest = (res) => {
    releaseContinuation = () => writeSseReply(res, "cmpl_busy_2", "Acknowledged.");
  };
  releaseBusyTurn?.();
  const finishContinuation = await waitFor(() => releaseContinuation);
  assert.equal(statuses.get("background"), "background: 1 running");
  finishContinuation();
  await busyPrompt;
  assert.equal(providerRequests.length, requestsBeforeBusy + 2);
  await executeCancel("cancel-running", { job_id: runningId });
  assert.equal(statuses.has("background"), false);
  const continued = providerRequests.at(-1);
  assert.ok(continued);
  assert.ok(continued.includes(failedId) && continued.includes(busyId));
  assert.ok(continued.indexOf(failedId) < continued.indexOf(busyId));
  assert.ok(continued.includes("busy-boundary-marker"));
  const notes = notificationContents(session);
  assert.equal(notes.length, 3);
  assert.ok(notes[1]?.includes(failedId) && notes[1].endsWith("Last output:\nfatal"));
  assert.ok(
    notes[2]?.includes(busyId) &&
      notes[2].endsWith("Last output:\nstreamed while busy\nbusy-boundary-marker"),
  );

  const requestsBeforeAbort = providerRequests.length;
  let abortStreamReady = false;
  holdNextRequest = (res) => {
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
  await waitForStatus("background: 1 done");
  assert.deepEqual(notificationContents(session), notes);
  assert.equal(session.isIdle, false);
  await session.abort();
  await abortedPrompt.catch(() => {});
  await waitFor(() => notificationContents(session).find((c) => c.includes(escId)));
  await waitFor(() => (session.isIdle ? true : undefined));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(providerRequests.length, requestsBeforeAbort + 1);
  assert.equal(statuses.has("background"), false);
  assert.equal(notificationContents(session).length, 4);
});

test("shutdown clears pending counts in the TUI; RPC reports only running jobs", async (t) => {
  for (const mode of ["tui", "rpc"] as const) {
    const { directory, dispose, session, executeBash, statuses, waitForStatus } =
      await createTestSession(t, { mode });
    // As during manual compaction, no active agent turn owns the next boundary.
    const idle = t.mock.getter(session, "isIdle", () => false);
    try {
      await executeBash("bg-held", { command: "echo held", background: true });
      await waitForStatus(mode === "tui" ? "background: 1 done" : undefined);
      await executeBash("bg-timeout", { command: "sleep 30", background: true, timeout: 0.1 });
      await waitForStatus(mode === "tui" ? "background: 1 done · 1 failed" : undefined);
      await executeBash(
        "bg-error",
        { command: "true", background: true },
        undefined,
        join(directory, "missing-subdir"),
      );
      await waitForStatus(mode === "tui" ? "background: 1 done · 2 failed" : undefined);
    } finally {
      idle.mock.restore();
    }
    assert.equal(notificationContents(session).length, 0);
    await dispose();
    assert.equal(statuses.has("background"), false);
  }
});

test("/background list, RPC snapshots and explicit cancellation share the running jobs across modes", async (t) => {
  const runtime = await createTestSession(t);
  const { session, uiContext, executeBash, executeCancel, notifications, statuses } = runtime;
  const cancelInfo = session.getAllTools().find((tool) => tool.name === "bash_cancel");
  assert.ok(cancelInfo?.outputSchema);
  const messages = session.messages.length;
  await session.prompt("/background");
  assert.equal(notifications.at(-1)?.message, "No background jobs running.");

  const commandDef = session.resourceLoader
    .getExtensions()
    .extensions.flatMap((ext) => [...ext.commands.values()])
    .find((cmd) => cmd.name === "background");
  assert.ok(commandDef?.getArgumentCompletions);
  const { getArgumentCompletions } = commandDef;
  assert.equal(await getArgumentCompletions(""), null);

  const port = await checkPortFree(0);
  const srv = await executeBash("srv", {
    command: nodeScript(
      `const http = require("node:http"); let logged = false; http.createServer((_q, r) => { if (!logged) { logged = true; process.stdout.write("warmup\\r\\u001b[32mlistening:${port}\\u001b[0m\\n \\t\\n", () => setTimeout(() => r.end("ok"), 20)); return; } r.end("ok"); }).listen(${port}, "127.0.0.1");`,
    ),
    background: true,
  });
  const keep = await executeBash("keep", {
    command: `${nodeScript("console.log(42); setTimeout(() => {}, 30000)")} > redirected.txt # \u001B[31mstyled-note\u001B[0m`,
    background: true,
  });
  const srvId = (srv.structuredContent as { job_id: string }).job_id;
  const keepId = (keep.structuredContent as { job_id: string }).job_id;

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

  const complete = async (prefix: string) =>
    (await getArgumentCompletions(prefix))?.map(({ value }) => value);
  assert.deepEqual(await complete(""), ["stop ", "tail "]);
  for (const action of ["stop", "tail"]) {
    assert.deepEqual(await complete(action.slice(0, 1)), [`${action} `]);
    assert.deepEqual(await complete(`${action} bg_`), [
      `${action} ${srvId}`,
      `${action} ${keepId}`,
    ]);
    assert.equal(await complete(`${action} ${srvId} extra`), undefined);
  }

  const list = await openInspector(runtime);
  const frame = list.render(256);
  assert.match(frame, /^Background ─+ 2 running ──\n› /u);
  assert.ok(frame.includes(`\n    ${srvId} · listening:${port}\n\n  `));
  assert.match(frame, /# styled-note +\S+\n/u);
  assert.ok(frame.includes(`\n    ${keepId} · No output yet.\nesc close`));
  list.panel.handleInput?.("\u001b[B");
  list.panel.handleInput?.("\r");
  assert.match(list.render(256), /# styled-note\nNo output yet\.\nFollowing · esc back/u);
  list.panel.handleInput?.("\u001b");
  assert.match(list.render(256), /› .*# styled-note/u);
  list.panel.handleInput?.("\u001b");
  await list.closed;
  assert.equal(notifications.length, 1);
  assert.equal(statuses.get("background"), "background: 2 running");

  statuses.clear();
  await session.bindExtensions({ mode: "rpc", uiContext });
  assert.equal(statuses.get("background"), "background: 2 running");

  await session.prompt("/background");
  const snapshot = notifications.at(-1)?.message ?? "";
  assert.ok(snapshot.startsWith(`Background jobs · 2 running\n\n${srvId}  running`));
  assert.match(snapshot, /# styled-note/u);
  assert.equal(snapshot.includes("\u001B"), false);

  await session.prompt(`/background tail ${srvId}`);
  const rpc = notifications.at(-1)?.message ?? "";
  assert.ok(rpc.startsWith(`Snapshot · ${srvId} · running · `));
  assert.ok(rpc.endsWith(`\nlistening:${port}`));
  const cancelled = await executeCancel("c-srv", { job_id: ` ${srvId} ` });
  assert.ok(Check(cancelInfo.outputSchema, cancelled.structuredContent));
  assert.equal(
    (cancelled.structuredContent as { output: string }).output,
    `warmup\nlistening:${port}`,
  );
  assert.match(textOf(cancelled), new RegExp(`Last output:\\nwarmup\\nlistening:${port}$`, "u"));
  assert.equal(statuses.get("background"), "background: 1 running");
  await checkPortFree(port);

  assert.deepEqual(await complete("tail "), [`tail ${keepId}`]);
  for (const badCmd of [
    "/background list",
    "/background stop",
    `/background stop ${srvId}`,
    "/background tail",
    `/background tail ${keepId} extra`,
    `/background tail ${keepId.slice(0, -1)}`,
    `/background tail ${srvId}`,
  ]) {
    await session.prompt(badCmd);
    assert.equal(notifications.at(-1)?.type, "error");
  }
  await assert.rejects(executeCancel("c-blank", { job_id: "  " }), /No running background job/u);

  await session.prompt(`/background stop ${keepId}`);
  assert.equal(statuses.has("background"), false);
  assert.equal(session.messages.length, messages);
});

test("The picker keeps job identity across resize, remapped navigation and exits", async (t) => {
  const runtime = await createTestSession(t, {
    bindings: new TuiBindings(TUI_KEYBINDINGS, {
      "tui.select.up": "k",
      "tui.select.down": "j",
      "tui.select.pageUp": "u",
      "tui.select.pageDown": "d",
      "tui.select.confirm": "v",
      "tui.select.cancel": "q",
    }),
  });
  const { executeBash, executeCancel, session, statuses } = runtime;
  async function start(name: string) {
    const result = await executeBash(name, {
      command: `sleep 30 # ${name}`,
      background: true,
    });
    return (result.structuredContent as { job_id: string }).job_id;
  }
  const first = await start("first");
  const middle = await start("测试 e\u0301\u001b]0;hidden\u0007");
  const last = await start("last");
  const { panel, render, closed, terminal } = await openInspector(runtime);
  assert.match(render(), /q close · v view · k\/j select ─/u);
  terminal.rows = 18;
  assert.match(render(), /k\/j select · 1\/3/u);
  panel.handleInput?.("d");
  assert.match(render(), /› sleep 30 # last[\s\S]*k\/j select · 3\/3/u);
  panel.handleInput?.("u");
  assert.ok(render().includes("› sleep 30 # first"));
  terminal.rows = 12;
  panel.handleInput?.("j");
  panel.handleInput?.("j");
  assert.ok(render().includes("› sleep 30 # last"));
  panel.handleInput?.("k");
  for (const width of [1, 20, 80, 160]) render(width);
  assert.match(render(), /› sleep 30 # 测试 e\u0301 +\S+\n/u);

  await executeCancel("cancel-first", { job_id: first });
  panel.handleInput?.("v");
  assert.ok(render().startsWith(`Background · ${middle}`));
  assert.match(render(), /q back/u);
  panel.handleInput?.("q");
  assert.ok(render().includes("› sleep 30 # 测试"));

  await executeCancel("cancel-middle", { job_id: middle });
  panel.handleInput?.("v");
  assert.ok(render().includes(`${middle} no longer running.`));
  assert.match(render(), /1 running[\s\S]*q close · k\/j select/u);
  assert.doesNotMatch(render(), /› sleep 30 # last|v view/u);
  panel.handleInput?.("j");
  panel.handleInput?.("v");
  assert.ok(render().startsWith(`Background · ${last}`));
  assert.match(render(), /─ running · /u);
  assert.equal(statuses.get("background"), "background: 1 running");
  await executeCancel("cancel-last", { job_id: last });
  panel.invalidate();
  assert.ok(render().startsWith(`Background · ${last}`));
  assert.match(render(), /─ stopped · /u);
  panel.handleInput?.("q");
  assert.match(render(), /No background jobs running\./u);
  panel.handleInput?.("q");
  await closed;
  assert.equal(session.messages.length, 0);
});

test("RPC snapshots and live TUI tails expose the same overflow and preserve remapped keys", async (t) => {
  const runtime = await createTestSession(t, {
    mode: "rpc",
    bindings: new TuiBindings(TUI_KEYBINDINGS, { "tui.select.up": "k", "tui.select.cancel": "q" }),
  });
  const { session, uiContext, executeBash, notifications, statuses } = runtime;
  const job = await executeBash("overflow", {
    command: nodeScript(
      `console.error("discard me" + "a".repeat(${TAIL_BYTES}) + "\\n" + Array.from({ length: 40 }, (_, i) => "行" + i + " é").join("\\n")); setTimeout(() => {}, 30000)`,
    ),
    background: true,
  });
  const { job_id: id } = job.structuredContent as { job_id: string };
  const rpc = await waitFor(async () => {
    await session.prompt(`/background tail ${id}`);
    const message = notifications.at(-1)?.message;
    return message?.endsWith("行39 é") ? message : undefined;
  });
  const [, output = ""] = rpc.split("Earlier output discarded\n");
  assert.ok(output.startsWith("aaa"));
  assert.equal(Buffer.byteLength(output), TAIL_BYTES - 1);

  await session.bindExtensions({ mode: "tui", uiContext });
  const view = await openInspector(runtime, `/background tail ${id}`);
  const frame = view.render();
  assert.match(frame, /Earlier output discarded/u);
  assert.match(frame, /行39 é\nFollowing · q close · k\/down scroll/u);
  view.panel.handleInput?.("k");
  assert.ok(!view.render().includes("行39"));
  view.panel.handleInput?.("\u001b[5~");
  assert.ok(!view.render().includes("行38"));
  view.terminal.rows = 18;
  for (const width of [1, 20, 120]) view.render(width);
  view.panel.handleInput?.("\u001b[F");
  assert.ok(view.render(40).includes("行39"));
  assert.equal(statuses.get("background"), "background: 1 running");
  await session.prompt(`/background stop ${id}`);
  assert.match(view.render(), /stopped[\s\S]*行39 é\nEnd of output/u);
  view.panel.handleInput?.("q");
  await view.closed;
  assert.equal(session.messages.length, 0);
});

test("Live output coalesces bursts, anchors to retained bytes and freezes at actual exit", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"] });
  const session = new SessionJobs();
  let write!: (data: Buffer) => void;
  let finish!: (code: number) => void;
  const complete = t.mock.fn();
  const job = session.startJob(
    "build",
    undefined,
    (_, onData) => {
      write = onData;
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
    complete,
  );
  const view = mockInspector();
  const closed = showInspector(
    { mode: "tui", ui: view } as unknown as ExtensionContext,
    session,
    job,
  );
  const panel = view.panel();
  assert.ok(panel);
  const read = t.mock.method(job.tail, "text");
  assert.match(view.render(), /running · 0s[\s\S]*No output yet/u);
  t.mock.timers.tick(1000);
  assert.equal(view.renders(), 1);
  assert.match(view.render(), /running · 1s/u);
  assert.equal(read.mock.callCount(), 1);

  const block = Buffer.from(Array.from({ length: 512 }, (_, i) => `行${i} é\n`).join(""));
  for (let i = 0; i < 512; i++) write(block);
  assert.equal(job.tail.bytes, TAIL_BYTES);
  assert.equal(view.renders(), 2);
  assert.equal(read.mock.callCount(), 1);
  assert.match(view.render(), /行511 é\nFollowing/u);
  panel.handleInput?.("\u001b[A");
  assert.match(view.render(), /discarded\n行503 é[\s\S]*行510 é\nPaused/u);

  write(Buffer.from("\u001b]0;hidden\u0007"));
  assert.doesNotMatch(view.render(), /new output|hidden/u);
  write(Buffer.from("extra\n"));
  view.terminal.rows = 15;
  for (const width of [1, 20, 80, 160]) {
    const text = view.render(width);
    if (width > 1) assert.match(text, /\n行503 é\n行504 é\nPaused · new output/u);
  }
  view.terminal.rows = 70;
  assert.match(view.render(), /discarded\n行503 é[\s\S]*extra\nPaused · new output/u);
  view.terminal.rows = 30;
  assert.match(view.render(), /discarded\n行503 é[\s\S]*行510 é\nPaused · new output/u);

  // Identical text is not evidence that the anchor is still in the ring.
  for (let i = 0; i < 32; i++) write(block);
  assert.match(view.render(), /Paused output discarded[\s\S]*Paused · new output/u);
  panel.handleInput?.("\u001b[F");
  assert.match(view.render(), /行511 é\nFollowing/u);
  // Reflow around a position inside a long line without moving that position.
  view.terminal.rows = 15;
  write(Buffer.from("0123456789ABCDEFGHIJ\n"));
  assert.match(view.render(5), /\nABCDE\nFGHIJ\n/u);
  panel.handleInput?.("\u001b[A");
  assert.match(view.render(5), /\n56789\nABCDE\n/u);
  assert.match(view.render(10), /\n0123456789\nABCDEFGHIJ\n/u);
  assert.match(view.render(5), /\n56789\nABCDE\n/u);
  panel.handleInput?.("\u001b[F");
  write(Buffer.from("final "));
  write(Buffer.from([0xe2, 0x82]));
  finish(7);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(complete.mock.callCount(), 1);
  assert.equal(session.runningJobs().length, 0);
  const final = view.render();
  assert.match(final, /exit 7 · 1s[\s\S]*final �\nEnd of output/u);
  const renders = view.renders();
  t.mock.timers.tick(5000);
  assert.equal(view.renders(), renders);
  assert.equal(view.render(), final);
  panel.dispose?.();
  await closed;
  assert.equal(session.events.listenerCount("shutdown"), 0);
});

test("Only an open detail listens; session shutdown dismisses running and timed-out views", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  for (const timeout of [undefined, 0.01]) {
    const session = new SessionJobs();
    let write!: (data: Buffer) => void;
    const complete = t.mock.fn();
    const job = session.startJob(
      "listen",
      timeout,
      (signal, onData) => {
        write = onData;
        return new Promise((resolve) => signal.addEventListener("abort", () => resolve(137)));
      },
      complete,
    );
    const view = mockInspector();
    const closed = showInspector({ mode: "tui", ui: view } as unknown as ExtensionContext, session);
    const panel = view.panel();
    assert.ok(panel);
    panel.handleInput?.("\r");
    assert.match(view.render(), /Following/u);
    panel.handleInput?.("\u001b");
    const list = view.render();
    const renders = view.renders();
    write(Buffer.from("updated"));
    t.mock.timers.tick(2000);
    assert.equal(view.renders(), renders);
    assert.equal(view.render(), list);
    panel.handleInput?.("\r");
    assert.match(view.render(), /updated\nFollowing/u);
    if (timeout) {
      await waitFor(() => job.result);
      assert.match(view.render(), /timeout \(0\.01s\)/u);
    }
    await session.shutdown();
    await closed;
    assert.equal(complete.mock.callCount(), timeout ? 1 : 0);
    assert.equal(session.events.listenerCount("change"), 0);
    assert.equal(session.events.listenerCount("shutdown"), 0);
    const afterClose = view.renders();
    t.mock.timers.tick(2000);
    assert.equal(view.renders(), afterClose);
  }
});

test("Codemode exposes structured bash output and the interactive-only limit in print mode", async (t) => {
  const direct = await createTestSession(t, { mode: "print", codemode: "on" });
  assert.match(
    direct.session.state.tools.find((tool) => tool.name === "bash")?.description ?? "",
    /\(tui\/rpc modes only\)[\s\S]*Codemode: `tools\.bash\(args\)` resolves to[\s\S]*job_id/u,
  );

  const only = await createTestSession(t, { mode: "print", codemode: "only" });
  await only.session.sendCustomMessage(
    { customType: "codemode-probe", content: "probe", display: false },
    { triggerTurn: true },
  );
  assert.match(
    only.getCodemodeSection() ?? "",
    /### `bash`[\s\S]*?\(tui\/rpc modes only\)[\s\S]*?### `bash_cancel`[\s\S]*?\(tui\/rpc modes only\)/u,
  );
});

test("headless modes hide bash_cancel declarations, preserve persisted selection, and fail closed", async (t) => {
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
  assert.ok(tui1.session.getActiveToolNames().includes("bash_cancel"));
  assert.match(
    tui1.session.systemPrompt,
    /Use background: true for long-running commands or servers/u,
  );
  assert.doesNotMatch(
    tui1.session.systemPrompt,
    /Background bash execution is unavailable in this session/u,
  );
  assert.match(tui1.session.systemPrompt, /Stop temporary background servers with bash_cancel/u);
  assert.match(
    tui1.session.getAllTools().find((tool) => tool.name === "bash_cancel")?.description ?? "",
    /\(tui\/rpc modes only\)/u,
  );

  initialManager.appendMessage({
    role: "system",
    content: tui1.session.systemPrompt,
    toolsAdded: tui1.session.state.tools.map(({ name, description, parameters }) => ({
      name,
      description,
      parameters,
    })),
    timestamp: Date.now(),
  });
  initialManager.appendMessage({ role: "user", content: "Start in tui", timestamp: Date.now() });

  for (const mode of ["print", "json"] as const) {
    const reopened = SessionManager.open(sessionFile, directory);
    const headless = await createTestSession(t, { directory, mode, sessionManager: reopened });
    assert.equal(headless.session.sessionId, initialId);
    assert.ok(headless.session.getActiveToolNames().includes("bash_cancel"));
    assert.doesNotMatch(
      headless.session.systemPrompt,
      /bash_cancel|While background jobs run|Use background: true/u,
    );
    assert.match(
      headless.session.systemPrompt,
      /Background bash execution is unavailable in this session; run commands in the foreground with timeout\./u,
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

  const tui2 = await createTestSession(t, {
    directory,
    mode: "tui",
    sessionManager: SessionManager.open(sessionFile, directory),
  });
  assert.equal(tui2.session.sessionId, initialId);
  assert.ok(tui2.session.getActiveToolNames().includes("bash_cancel"));
  assert.match(tui2.session.systemPrompt, /- bash_cancel:/u);
  assert.match(tui2.session.systemPrompt, /While background jobs run/u);
  assert.doesNotMatch(
    tui2.session.systemPrompt,
    /Background bash execution is unavailable in this session/u,
  );

  const presetPath = join(directory, "preset.ts");
  await writeFile(
    presetPath,
    'export default (pi) => { pi.on("session_start", () => pi.setActiveTools(["read"])); };\n',
  );
  const narrowed = await createTestSession(t, {
    directory,
    extensionPaths: [presetPath],
    tools: ["read", "bash", "bash_cancel", "write"],
  });
  assert.deepEqual(narrowed.session.getActiveToolNames(), ["read"]);
});
