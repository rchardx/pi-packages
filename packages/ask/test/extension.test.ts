import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  type ExtensionContext,
  type ExtensionToolContext,
  type ExtensionUIContext,
  InteractiveMode,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import type { ProgramStatus, Terminal } from "@earendil-works/pi-tui";
import type { AskInput } from "../src/schema.ts";

const askPackagePath = fileURLToPath(new URL("../", import.meta.url));
const ENV_KEYS = ["HOME", "USERPROFILE", "PI_OFFLINE", "PI_CODING_AGENT_DIR"] as const;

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

async function createAskRuntime(
  t: TestContext,
  options: {
    bind?: boolean;
    directory?: string;
    mode?: "tui" | "rpc" | "print" | "json";
    sessionManager?: SessionManager;
    uiOverrides?: Partial<ExtensionUIContext>;
  } = {},
) {
  const directory = options.directory ?? (await mkdtemp(join(tmpdir(), "pi-ask-extension-")));
  if (!options.directory) {
    t.after(() => rm(directory, { recursive: true, force: true }));
  }
  isolatePiEnv(t, directory);

  let boundCtx: ExtensionContext | undefined;
  const runtime = await createAgentSessionRuntime(
    async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
      const settingsManager = SettingsManager.inMemory();
      const modelRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
        modelsStorePath: join(agentDir, "catalog.json"),
        refreshOnCreate: false,
        allowModelNetwork: false,
      });
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        settingsManager,
        modelRuntime,
        resourceLoaderOptions: {
          additionalExtensionPaths: [askPackagePath],
          extensionFactories: [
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
        ...(sessionStartEvent ? { sessionStartEvent } : {}),
      });
      return { ...created, services, diagnostics: services.diagnostics };
    },
    {
      cwd: directory,
      agentDir: directory,
      sessionManager: options.sessionManager ?? SessionManager.inMemory(directory),
    },
  );
  t.after(() => runtime.dispose());

  assert.deepEqual(runtime.diagnostics, []);
  assert.deepEqual(runtime.services.resourceLoader.getExtensions().errors, []);

  if (options.bind !== false) {
    await runtime.session.bindExtensions({
      mode: options.mode ?? "tui",
      uiContext: createUIContext(options.uiOverrides),
    });
  }

  const executeAsk = (toolCallId: string, params: AskInput, signal?: AbortSignal) => {
    const definition = runtime.session.getToolDefinition("ask");
    assert.ok(definition, "Expected ask tool definition");
    assert.ok(boundCtx, "Expected bound ExtensionContext");
    return definition.execute(toolCallId, params, signal, undefined, toToolContext(boundCtx));
  };

  return { runtime, session: runtime.session, executeAsk };
}

test("ask dispatches interactive UI in tui/rpc modes and reports blocked program status", async (t) => {
  initTheme("dark");
  const tui = await createAskRuntime(t, { bind: false });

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
  const interactive = new InteractiveMode(tui.runtime, { terminal, tuiMode: "regular" });
  await interactive.init();
  t.after(() => interactive.stop());

  const registered = tui.session.getToolDefinition("ask");
  assert.ok(registered);
  assert.equal(registered.executionMode, "sequential");
  assert.equal(registered.exposure, "model-only");

  const pendingAsk = tui.executeAsk("call-tui", {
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
    tui.executeAsk(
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

  const rpc = await createAskRuntime(t, {
    mode: "rpc",
    uiOverrides: {
      async select(_title, options) {
        return options[1];
      },
    },
  });
  const rpcOutcome = await rpc.executeAsk("call-rpc", {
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

  const tui1 = await createAskRuntime(t, {
    directory,
    sessionManager: initialManager,
    mode: "tui",
  });
  const tui1Active = new Set(tui1.session.getActiveToolNames());
  assert.ok(tui1Active.has("ask"));
  assert.match(tui1.session.systemPrompt, /- ask: Ask the user structured multiple-choice/u);
  assert.match(tui1.session.systemPrompt, /Batch related clarifications/u);

  const persistedTools = tui1.session
    .getAllTools()
    .filter((tool) => tui1Active.has(tool.name))
    .map((tool) => ({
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
    const headless = await createAskRuntime(t, {
      directory,
      sessionManager: reopened,
      mode,
    });
    assert.equal(headless.session.sessionId, initialId);
    assert.ok(headless.session.getActiveToolNames().includes("ask"));
    assert.doesNotMatch(headless.session.systemPrompt, /- ask:/u);
    assert.doesNotMatch(headless.session.systemPrompt, /Batch related clarifications/u);
    assert.deepEqual(headless.session.getToolDefinition("ask")?.prepareLoadout?.({} as never), {
      hiddenDeclarations: ["ask"],
    });

    reopened.appendMessage({
      role: "user",
      content: `Headless step in ${mode}`,
      timestamp: Date.now(),
    });

    await assert.rejects(
      headless.executeAsk(`direct-${mode}`, {
        questions: [
          { id: "auth", question: "Which auth?", options: [{ label: "A" }, { label: "B" }] },
        ],
      }),
      new RegExp(`requires tui or rpc mode \\(current mode: ${mode}\\)`, "u"),
    );
  }

  const tui2 = await createAskRuntime(t, {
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
  assert.equal(tui2.session.getToolDefinition("ask")?.prepareLoadout?.({} as never), undefined);
});
