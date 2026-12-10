import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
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

/** Loopback provider with no listener: harness turns (prompt probes, job notifications) run on
 * this explicit model and never reach a hosted API through ambient provider keys. */
const OFFLINE_MODELS = JSON.stringify({
  providers: {
    offline: {
      baseUrl: "http://127.0.0.1:9/v1",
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
  return {
    select: async () => undefined,
    confirm: async () => false,
    input: async () => undefined,
    notify: () => {},
    onTerminalInput: () => () => {},
    setStatus: () => {},
    setWorkingMessage: () => {},
    setWorkingVisible: () => {},
    setWorkingIndicator: () => {},
    setHiddenThinkingLabel: () => {},
    setWidget: () => {},
    setFooter: () => {},
    setHeader: () => {},
    setTitle: () => {},
    custom: async () => undefined as never,
    pasteToEditor: () => {},
    setEditorText: () => {},
    getEditorText: () => "",
    editor: async () => undefined,
    addAutocompleteProvider: () => {},
    setEditorComponent: () => {},
    getEditorComponent: () => undefined,
    theme: {} as Theme,
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "UI not available" }),
    getToolsExpanded: () => false,
    setToolsExpanded: () => {},
    ...overrides,
  };
}

function toToolContext(ctx: ExtensionContext): ExtensionToolContext {
  return {
    ...ctx,
    tools: [],
    executeTool: async () => {
      throw new Error("Nested tool execution unused in direct tool harness");
    },
  };
}

async function createTestSession(
  t: TestContext,
  options: {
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
  if (!options.directory) {
    t.after(() => rm(directory, { recursive: true, force: true }));
  }
  isolatePiEnv(t, directory);
  await writeFile(join(directory, "models.json"), OFFLINE_MODELS);

  let boundCtx: ExtensionContext | undefined;
  const runtime = await createAgentSessionRuntime(
    async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
      const settingsManager = SettingsManager.inMemory(options.settings ?? {});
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
  await session.bindExtensions({
    mode: options.mode ?? "tui",
    uiContext,
  });

  const requireContext = () => {
    assert.ok(boundCtx, "Expected bound ExtensionContext");
    return toToolContext(boundCtx);
  };
  const bashDefinition = session.getToolDefinition("bash");
  assert.ok(bashDefinition);
  const cancelDefinition = session.getToolDefinition("bash_cancel");

  const executeBash = (
    toolCallId: string,
    params: { command: string; timeout?: number; background?: boolean },
    signal?: AbortSignal,
  ) => bashDefinition.execute(toolCallId, params, signal, undefined, requireContext());

  const executeCancel = (toolCallId: string, params: { job_id: string }, signal?: AbortSignal) => {
    assert.ok(cancelDefinition, "Expected bash_cancel tool definition");
    return cancelDefinition.execute(toolCallId, params, signal, undefined, requireContext());
  };

  return {
    runtime,
    dispose,
    session,
    directory,
    uiContext,
    executeBash,
    executeCancel,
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

test("foreground execution delegates directly to built-in bash without touching background state", async (t) => {
  const { session, executeBash, statuses, statusUpdates } = await createTestSession(t, {
    settings: { shellCommandPrefix: "export PI_BG_PREFIX=from-prefix" },
    tools: ["bash"],
  });
  const bashInfo = session.getAllTools().find((tool) => tool.name === "bash");
  assert.ok(bashInfo?.outputSchema);
  assert.match(
    bashInfo.description,
    /With background: true \(tui\/rpc modes only\), returns a job_id immediately/u,
  );
  assert.match(session.systemPrompt, /Do not poll background jobs or launch duplicate copies/u);

  const updatesBefore = statusUpdates.length;
  const fg = await executeBash("fg-1", { command: 'printf "%s" "$PI_BG_PREFIX"' });
  assert.equal(textOf(fg), "from-prefix");
  assert.ok(Check(bashInfo.outputSchema, fg.structuredContent));
  assert.equal(statusUpdates.length, updatesBefore);
  assert.equal(statuses.has("background"), false);

  await assert.rejects(
    executeBash("fg-timeout", {
      command: nodeScript("setTimeout(() => {}, 30000)"),
      timeout: 0.15,
    }),
    /Command timed out after 0\.15 seconds/u,
  );

  // Custom shellPath applies to foreground calls as well.
  const shellDir = await mkdtemp(join(tmpdir(), "pi-bg-shell-"));
  t.after(() => rm(shellDir, { recursive: true, force: true }));
  const customShell = join(shellDir, "custom.sh");
  await writeFile(customShell, "#!/bin/sh\necho custom-shell-used\n");
  await chmod(customShell, 0o755);
  const { executeBash: customBash } = await createTestSession(t, {
    settings: { shellPath: customShell },
  });
  const customRes = await customBash("fg-shell", { command: "ignored" });
  assert.equal(textOf(customRes).trim(), "custom-shell-used");
});

test("background: true survives Esc, retains bounded output tail, honors timeout, and enforces MAX_JOBS", async (t) => {
  let onShutdownStatusClear: (() => void) | undefined;
  const { dispose, session, executeBash, statuses } = await createTestSession(t, {
    onStatus: (key, text) => {
      if (key === "background" && text === undefined) onShutdownStatusClear?.();
    },
    settings: { shellCommandPrefix: "export PI_BG_ENV=bg-ok" },
  });
  const bashInfo = session.getAllTools().find((tool) => tool.name === "bash");
  assert.ok(bashInfo?.outputSchema);

  // 1. Invalid timeout rejects synchronously without registering a job.
  await assert.rejects(
    executeBash("bg-bad-timeout", { command: "true", background: true, timeout: -1 }),
    /Invalid timeout/u,
  );
  assert.equal(statuses.has("background"), false);

  // 2. Explicit background job survives turn Esc and retains tail across > 64 KiB output.
  const turnSignal = new AbortController();
  const started = await executeBash(
    "bg-1",
    {
      command: nodeScript(
        'const chunk = Buffer.alloc(16384, 120); setTimeout(() => { for (let i = 0; i < 8; i++) process.stdout.write(chunk); console.log("\\n" + process.env.PI_BG_ENV + "-tail"); }, 200)',
      ),
      background: true,
    },
    turnSignal.signal,
  );
  assert.equal(statuses.get("background"), "background: 1 running");
  turnSignal.abort();

  const jobId = (started.structuredContent as { job_id: string }).job_id;
  assert.ok(Check(bashInfo.outputSchema, started.structuredContent));
  const note = await waitFor(() =>
    notificationMessages(session).find((msg) => msg.content.includes(jobId)),
  );
  assert.match(note.content, /bg-ok-tail/u);
  assert.equal(statuses.has("background"), false);

  // 3. Background job with explicit timeout notifies on deadline expiration.
  const timed = await executeBash("bg-timeout", {
    command: nodeScript('console.log("before-deadline"); setTimeout(() => {}, 30000)'),
    background: true,
    timeout: 0.2,
  });
  const timedId = (timed.structuredContent as { job_id: string }).job_id;
  const timedNote = await waitFor(() =>
    notificationMessages(session).find((msg) => msg.content.includes(timedId)),
  );
  assert.match(timedNote.content, /timed out after 0\.2s/u);
  assert.match(timedNote.content, /before-deadline/u);

  // 4. MAX_JOBS cap (16) enforced across concurrent background jobs; runtime.dispose() reaps all on session_shutdown.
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
    executeBash("bg-over", {
      command: nodeScript("setTimeout(() => {}, 30000)"),
      background: true,
    }),
    new RegExp(`max ${MAX_JOBS}`, "u"),
  );
  const statusCleared = new Promise<void>((resolve) => {
    onShutdownStatusClear = resolve;
  });
  const shuttingDown = dispose();
  await statusCleared;
  await assert.rejects(
    executeBash("bg-during-shutdown", {
      command: nodeScript("setTimeout(() => {}, 30000)"),
      background: true,
    }),
    /session is shutting down/u,
  );
  await shuttingDown;
  assert.equal(statuses.has("background"), false);
});

test("/background slash command, completions, session rebinds, and bash_cancel manage running jobs cleanly", async (t) => {
  const { session, uiContext, executeBash, executeCancel, notices, notifications, statuses } =
    await createTestSession(t, { mode: "tui" });
  const cancelInfo = session.getAllTools().find((tool) => tool.name === "bash_cancel");
  assert.ok(cancelInfo?.outputSchema);

  await session.prompt("/background");
  assert.deepEqual(notices, ["No background jobs running."]);

  const commandDef = session.resourceLoader
    .getExtensions()
    .extensions.flatMap((ext) => [...ext.commands.values()])
    .find((cmd) => cmd.name === "background");
  assert.ok(commandDef?.getArgumentCompletions);
  assert.equal(await commandDef.getArgumentCompletions("s"), null);

  // Start a TCP server in background to prove bash_cancel frees OS resources before returning.
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((resolve, reject) =>
    probe.close((err) => (err ? reject(err) : resolve())),
  );

  let capturedStdout = "";
  const origSpawn = childProcess.spawn;
  const spawnMock = t.mock.method(
    childProcess,
    "spawn",
    (...args: Parameters<typeof origSpawn>) => {
      const child = origSpawn(...args);
      // Register after built-in bash's synchronous child.stdout.on("data", onData)
      // so job.tail.append has already run whenever capturedStdout observes output.
      setImmediate(() => {
        child.stdout?.on("data", (chunk: Buffer) => {
          capturedStdout += chunk.toString("utf8");
        });
      });
      return child;
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    spawnMock.mock.restore();
    syncBuiltinESMExports();
  });

  const srv = await executeBash("srv", {
    command: nodeScript(
      `const http = require('node:http'); http.createServer((_q, r) => r.end('ok')).listen(${port}, '127.0.0.1', () => console.log('listening:${port}'));`,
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
  const snapshotNotice = notices.at(-1) ?? "";
  assert.match(snapshotNotice, /# styled-note/u);
  assert.equal(snapshotNotice.includes("\u001B"), false);

  await waitFor(
    () =>
      new Promise<true | undefined>((resolve) => {
        if (!capturedStdout.includes(`listening:${port}`)) {
          resolve(undefined);
          return;
        }
        const sock = net.connect(port, "127.0.0.1");
        sock.once("connect", () => {
          sock.destroy();
          resolve(true);
        });
        sock.once("error", () => resolve(undefined));
      }),
  );

  assert.deepEqual(await commandDef.getArgumentCompletions("s"), [
    { value: "stop ", label: "stop", description: "Stop a running background job (2 running)" },
  ]);
  assert.equal((await commandDef.getArgumentCompletions("stop "))?.length, 2);

  // Re-binding extensions on the same AgentSession preserves active jobs across bash_cancel and /background stop.
  statuses.clear();
  await session.bindExtensions({ mode: "rpc", uiContext });
  assert.equal(statuses.get("background"), "background: 2 running");

  // Cancel TCP server via bash_cancel, assert captured output tail, and immediately rebind the port.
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

  // Validation errors on /background and bash_cancel leave running sibling untouched.
  for (const badCmd of ["/background list", "/background stop", "/background stop bg_00000000"]) {
    await session.prompt(badCmd);
    assert.equal(notifications.at(-1)?.type, "error");
  }
  await assert.rejects(executeCancel("c-blank", { job_id: "  " }), /No running background job/u);

  await session.prompt(`/background stop ${keepId}`);
  assert.equal(statuses.has("background"), false);
  assert.equal(notificationMessages(session).length, 0);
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
  initialManager.appendMessage({
    role: "user",
    content: "Start in tui",
    timestamp: Date.now(),
  });
  assert.equal(initialManager.isPersisted(), true);

  for (const mode of ["print", "json"] as const) {
    const reopened = SessionManager.open(sessionFile, directory);
    const headless = await createTestSession(t, {
      directory,
      mode,
      sessionManager: reopened,
    });
    assert.equal(headless.session.sessionId, initialId);
    assert.ok(headless.session.getActiveToolNames().includes("bash_cancel"));
    assert.doesNotMatch(headless.session.systemPrompt, /- bash_cancel:/u);
    assert.match(
      headless.session.systemPrompt,
      /in print\/json modes, run commands in the foreground with timeout/u,
    );

    const activeBash = headless.session.getAllTools().find((tool) => tool.name === "bash");
    assert.match(
      activeBash?.description ?? "",
      /With background: true \(tui\/rpc modes only\), returns a job_id immediately/u,
    );
    const bgParam = (
      activeBash?.parameters as { properties?: { background?: { description?: string } } }
    )?.properties?.background?.description;
    assert.match(bgParam ?? "", /\(tui\/rpc modes only\)/u);

    await assert.rejects(
      headless.executeBash(`bg-${mode}`, { command: "true", background: true }),
      new RegExp(`unavailable in ${mode} mode`, "u"),
    );
    await assert.rejects(
      headless.executeCancel(`cancel-${mode}`, { job_id: "bg_00000000" }),
      new RegExp(`unavailable in ${mode} mode`, "u"),
    );
    reopened.appendMessage({
      role: "user",
      content: `Step in ${mode}`,
      timestamp: Date.now(),
    });
  }

  // Verify hook-order independence with codemode="on" ([bash, codemode]) and codemode="only" in print mode.
  const codemodeOn = await createTestSession(t, {
    mode: "print",
    extensionFactories: [createCodemodeExtension({ mode: "on" })],
    tools: ["bash", "codemode"],
  });
  const codemodeOnBash = codemodeOn.session.state.tools.find((tool) => tool.name === "bash");
  assert.match(
    codemodeOnBash?.description ?? "",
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
    /### `bash`[\s\S]*?With background: true \(tui\/rpc modes only\), returns a job_id immediately/u,
  );
  assert.match(
    codemodeSection ?? "",
    /### `bash_cancel`[\s\S]*?Stop a running background bash job owned by this session \(tui\/rpc modes only\)/u,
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
