import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createAgentSession,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  DefaultResourceLoader,
  type ExtensionUIContext,
  initTheme,
  InteractiveMode,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ProgramStatus, Terminal } from "@earendil-works/pi-tui";

const askPackagePath = fileURLToPath(new URL("../", import.meta.url));

async function createAskSession(
  t: TestContext,
  options: {
    directory?: string;
    sessionManager?: SessionManager;
    mode?: "tui" | "rpc" | "print" | "json";
    uiOverrides?: Partial<ExtensionUIContext>;
  } = {},
) {
  const directory = options.directory ?? (await mkdtemp(join(tmpdir(), "pi-ask-extension-")));
  if (!options.directory) {
    t.after(() => rm(directory, { recursive: true, force: true }));
  }

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = directory;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });

  const settingsManager = SettingsManager.inMemory();
  const loader = new DefaultResourceLoader({
    cwd: directory,
    agentDir: directory,
    settingsManager,
    additionalExtensionPaths: [askPackagePath],
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);

  const modelRuntime = await ModelRuntime.create({
    authPath: join(directory, "auth.json"),
    modelsPath: join(directory, "models.json"),
    modelsStorePath: join(directory, "catalog.json"),
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  const { session } = await createAgentSession({
    cwd: directory,
    agentDir: directory,
    resourceLoader: loader,
    modelRuntime,
    settingsManager,
    sessionManager: options.sessionManager ?? SessionManager.inMemory(directory),
  });
  t.after(async () => {
    await session.abort();
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  });

  const baseUi = session.extensionRunner.createContext().ui;
  await session.bindExtensions({
    mode: options.mode ?? "tui",
    uiContext: {
      ...baseUi,
      ...options.uiOverrides,
    },
  });

  return { session };
}

test("ask dispatches interactive UI in tui/rpc modes and reports blocked program status", async (t) => {
  initTheme("dark");
  const agentDir = await mkdtemp(join(tmpdir(), "pi-ask-tui-agent-"));
  const cwd = await mkdtemp(join(tmpdir(), "pi-ask-tui-cwd-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });

  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: [askPackagePath] }));

  const runtime = await createAgentSessionRuntime(
    async ({ cwd: targetCwd, agentDir: targetAgentDir, sessionManager }) => {
      const settingsManager = SettingsManager.create(targetCwd, targetAgentDir);
      const modelRuntime = await ModelRuntime.create({
        authPath: join(targetAgentDir, "auth.json"),
        modelsPath: join(targetAgentDir, "models.json"),
        modelsStorePath: join(targetAgentDir, "catalog.json"),
        refreshOnCreate: false,
        allowModelNetwork: false,
      });
      const services = await createAgentSessionServices({
        cwd: targetCwd,
        agentDir: targetAgentDir,
        settingsManager,
        modelRuntime,
        resourceLoaderOptions: {
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
        },
      });
      const created = await createAgentSessionFromServices({ services, sessionManager });
      return { ...created, services, diagnostics: services.diagnostics };
    },
    { cwd, agentDir, sessionManager: SessionManager.inMemory(cwd) },
  );
  t.after(() => runtime.dispose());

  let sendInput: ((data: string) => void) | undefined;
  const programStatuses: Array<ProgramStatus | undefined> = [];
  const terminal: Terminal = {
    columns: 100,
    rows: 30,
    kittyProtocolActive: false,
    start(onInput) {
      sendInput = onInput;
    },
    stop() {},
    write() {},
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus(status) {
      programStatuses.push(status);
    },
    async drainInput() {},
  };
  const interactive = new InteractiveMode(runtime, { terminal, tuiMode: "regular" });
  await interactive.init();
  t.after(() => interactive.stop());

  const tuiSession = runtime.session;
  const registered = tuiSession.resourceLoader.getExtensions().extensions[0]?.tools.get("ask");
  assert.ok(registered);
  assert.equal(registered.definition.executionMode, "sequential");
  assert.equal(registered.definition.exposure, "model-only");

  const tuiTool = tuiSession.agent.state.tools.find((candidate) => candidate.name === "ask");
  assert.ok(tuiTool);
  const pendingAsk = tuiTool.execute("call-tui", {
    questions: [
      {
        id: "auth",
        header: "Auth",
        question: "Which auth?\nDevice code works over SSH.",
        options: [{ label: "Device code" }, { label: "Localhost" }],
      },
    ],
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(
    programStatuses.some(
      (status) => status?.kind === "question" && status.message === "Which auth?",
    ),
  );
  assert.ok(sendInput);
  sendInput("\r");
  const tuiOutcome = await pendingAsk;
  assert.deepEqual(tuiOutcome.content, [{ type: "text", text: "Answer (auth): Device code" }]);

  const preAborted = new AbortController();
  preAborted.abort(new Error("pre-cancelled"));
  await assert.rejects(
    tuiTool.execute(
      "call-preaborted",
      {
        questions: [
          {
            id: "auth",
            question: "Which auth?",
            options: [{ label: "Device code" }, { label: "Localhost" }],
          },
        ],
      },
      preAborted.signal,
    ),
    /pre-cancelled/u,
  );

  const { session: rpcSession } = await createAskSession(t, {
    mode: "rpc",
    uiOverrides: {
      async select(_title, options) {
        return options[1];
      },
    },
  });
  const rpcTool = rpcSession.agent.state.tools.find((candidate) => candidate.name === "ask");
  assert.ok(rpcTool);
  const rpcOutcome = await rpcTool.execute("call-rpc", {
    questions: [
      {
        id: "auth",
        question: "Which auth?",
        options: [{ label: "Device code" }, { label: "Localhost" }],
      },
    ],
  });
  assert.deepEqual(rpcOutcome.content, [{ type: "text", text: "Answer (auth): Localhost" }]);
});

test("ask hides declarations in headless modes while preserving active selection across session resume", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-ask-resume-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const initialManager = SessionManager.create(directory, directory);
  const sessionFile = initialManager.getSessionFile();
  assert.ok(sessionFile);
  const initialId = initialManager.getSessionId();

  const tui1 = await createAskSession(t, {
    directory,
    sessionManager: initialManager,
    mode: "tui",
  });
  assert.ok(tui1.session.getActiveToolNames().includes("ask"));
  assert.match(tui1.session.systemPrompt, /- ask: Ask the user structured multiple-choice/u);
  assert.match(tui1.session.systemPrompt, /Batch related clarifications/u);

  const persistedTools = tui1.session.agent.state.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));
  initialManager.appendMessage({
    role: "system",
    content: tui1.session.systemPrompt,
    toolsAdded: persistedTools,
    timestamp: Date.now(),
  });
  initialManager.appendMessage({
    role: "user",
    content: "Clarify auth flow",
    timestamp: Date.now(),
  });
  assert.equal(initialManager.isPersisted(), true);

  for (const mode of ["print", "json"] as const) {
    const reopened = SessionManager.open(sessionFile, directory);
    assert.equal(reopened.getSessionId(), initialId);
    const headless = await createAskSession(t, {
      directory,
      sessionManager: reopened,
      mode,
    });
    assert.equal(headless.session.sessionId, initialId);
    assert.ok(headless.session.getActiveToolNames().includes("ask"));
    assert.doesNotMatch(headless.session.systemPrompt, /- ask:/u);
    assert.doesNotMatch(headless.session.systemPrompt, /Batch related clarifications/u);

    const projected = await headless.session.agent.transformContext?.(
      headless.session.sessionManager.buildSessionContext().messages,
      new AbortController().signal,
    );
    const projectedSystem = projected?.find((msg) => msg.role === "system");
    assert.ok(
      projectedSystem?.role === "system" &&
        !(projectedSystem.toolsAdded ?? []).some((tool) => tool.name === "ask"),
    );
    reopened.appendMessage({
      role: "user",
      content: `Headless step in ${mode}`,
      timestamp: Date.now(),
    });

    const tool = headless.session.agent.state.tools.find((candidate) => candidate.name === "ask");
    assert.ok(tool);
    await assert.rejects(
      tool.execute(`direct-${mode}`, {
        questions: [
          { id: "auth", question: "Which auth?", options: [{ label: "A" }, { label: "B" }] },
        ],
      }),
      new RegExp(`requires tui or rpc mode \\(current mode: ${mode}\\)`, "u"),
    );
  }

  const tui2 = await createAskSession(t, {
    directory,
    sessionManager: SessionManager.open(sessionFile, directory),
    mode: "tui",
  });
  assert.equal(tui2.session.sessionId, initialId);
  assert.match(
    JSON.stringify(tui2.session.sessionManager.buildSessionContext().messages),
    /Clarify auth flow[\s\S]*Headless step in print[\s\S]*Headless step in json/u,
  );
  assert.ok(tui2.session.getActiveToolNames().includes("ask"));
  assert.match(tui2.session.systemPrompt, /- ask: Ask the user structured multiple-choice/u);
  const registeredTui = tui2.session.resourceLoader.getExtensions().extensions[0]?.tools.get("ask");
  assert.equal(registeredTui?.definition.prepareLoadout?.({} as never), undefined);
});
