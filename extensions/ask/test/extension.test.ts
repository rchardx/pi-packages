import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  type ExtensionContext,
  type ExtensionUIContext,
  InteractiveMode,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ProgramStatus, Terminal } from "@earendil-works/pi-tui";
import { ASK_FORM } from "../../../shared/ui/ask-form.ts";
import type { AskInput } from "../src/schema.ts";

const askPath = fileURLToPath(new URL("../index.ts", import.meta.url));
const uiPath = fileURLToPath(new URL("../../ui/index.ts", import.meta.url));
const ENV_KEYS = ["HOME", "USERPROFILE", "PI_OFFLINE", "PI_CODING_AGENT_DIR"] as const;

async function createAskRuntime(
  t: TestContext,
  options: {
    loadUi?: boolean;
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

  const formEvents: unknown[] = [];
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
          additionalExtensionPaths: options.loadUi ? [askPath, uiPath] : [askPath],
          extensionFactories: [
            (pi) => {
              pi.events.on(ASK_FORM, (open) => formEvents.push(open));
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

  // InteractiveMode binds its own UI; other tests supply the mode directly.
  if (options.mode) {
    const mode = options.mode;
    await runtime.session.bindExtensions({ mode });
    if (options.uiOverrides && boundCtx) {
      await runtime.session.bindExtensions({
        mode,
        uiContext: { ...boundCtx.ui, ...options.uiOverrides },
      });
    }
  }

  const executeAsk = (toolCallId: string, params: AskInput, signal?: AbortSignal) => {
    const definition = runtime.session.getToolDefinition("ask");
    assert.ok(definition && boundCtx);
    return definition.execute(toolCallId, params, signal, undefined, {
      ...boundCtx,
      tools: [],
      executeTool: async () => {
        throw new Error("Nested tool execution unused");
      },
    });
  };

  return { runtime, session: runtime.session, executeAsk, formEvents };
}

const sampleQuestion = {
  id: "auth",
  header: "Auth",
  question: "Which auth?\nDevice code works over SSH.",
  options: [{ label: "Device code" }, { label: "Localhost" }],
};

for (const tuiMode of ["regular", "fullscreen"] as const) {
  test(`only the ${tuiMode} ask form signals a waiting title and blocked question status`, async (t) => {
    initTheme("dark");
    const tui = await createAskRuntime(t, { loadUi: true });

    let sendInput: ((data: string) => void) | undefined;
    const programStatuses: Array<ProgramStatus | undefined> = [];
    const titles: string[] = [];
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
      setTitle(title) {
        titles.push(title);
      },
      setProgress() {},
      setProgramStatus(status) {
        programStatuses.push(status);
      },
      async drainInput() {},
    };
    const interactive = new InteractiveMode(tui.runtime, { terminal, tuiMode });
    await interactive.init();
    t.after(() => interactive.stop());

    const registered = tui.session.getToolDefinition("ask");
    assert.equal(registered?.renderShell, "self");
    assert.equal(registered?.executionMode, "sequential");
    assert.equal(registered?.exposure, "model-only");

    const project = basename(tui.runtime.cwd);
    const runner = tui.session.extensionRunner;
    titles.length = 0;
    await runner.emit({ type: "agent_start" });
    await runner.getUIContext().custom<void>((_tui, _theme, _keys, done) => {
      done();
      return { render: () => [], invalidate() {} };
    });
    assert.deepEqual(titles, [`… ${project}`]);

    const pendingAsk = tui.executeAsk("call-tui", { questions: [sampleQuestion] });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(programStatuses.some((s) => s?.kind === "question" && s.message === "Which auth?"));
    assert.equal(titles.at(-1), `? ${project}`);
    assert.ok(sendInput);
    sendInput("\r");
    assert.deepEqual((await pendingAsk).content, [
      { type: "text", text: "Answer (auth): Device code" },
    ]);

    assert.equal(titles.at(-1), `… ${project}`);
    const cancel = tui.executeAsk("call-cancel", { questions: [sampleQuestion] });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(titles.at(-1), `? ${project}`);
    sendInput("\u001b");
    await cancel;
    assert.equal(titles.at(-1), `… ${project}`);

    const controller = new AbortController();
    const interrupted = tui.executeAsk(
      "call-aborted",
      { questions: [sampleQuestion] },
      controller.signal,
    );
    await new Promise((resolve) => setImmediate(resolve));
    tui.session.setSessionName("Renamed");
    assert.equal(titles.at(-1), `? ${project} · Renamed`);
    controller.abort(new Error("interrupted"));
    await assert.rejects(interrupted, /interrupted/u);
    assert.equal(titles.at(-1), `… ${project} · Renamed`);

    titles.length = 0;
    const preAborted = new AbortController();
    preAborted.abort(new Error("pre-cancelled"));
    await assert.rejects(
      tui.executeAsk("call-preaborted", { questions: [sampleQuestion] }, preAborted.signal),
      /pre-cancelled/u,
    );
    assert.deepEqual(titles, []);
  });
}

test("standalone Ask closes a failed form without taking over the title or footer", async (t) => {
  const setTitle = t.mock.fn();
  const setFooter = t.mock.fn();
  const tui = await createAskRuntime(t, {
    mode: "tui",
    uiOverrides: {
      setTitle,
      setFooter,
      async custom() {
        throw new Error("form failed");
      },
    },
  });
  await assert.rejects(tui.executeAsk("failed", { questions: [sampleQuestion] }), /form failed/u);
  assert.deepEqual(tui.formEvents, [true, false]);
  assert.equal(setTitle.mock.callCount(), 0);
  assert.equal(setFooter.mock.callCount(), 0);
});

test("ask dispatches RPC dialogs without the TUI", async (t) => {
  const rpc = await createAskRuntime(t, {
    mode: "rpc",
    uiOverrides: { select: async (_title, options) => options[1] },
  });
  const rpcOutcome = await rpc.executeAsk("call-rpc", { questions: [sampleQuestion] });
  assert.deepEqual(rpcOutcome.content, [{ type: "text", text: "Answer (auth): Localhost" }]);
  assert.deepEqual(rpc.formEvents, []);
});

test("ask hides declarations in headless modes while preserving active selection across session resume", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-ask-resume-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const initialManager = SessionManager.create(directory, directory);
  const sessionFile = initialManager.getSessionFile();
  assert.ok(sessionFile);

  const tui1 = await createAskRuntime(t, {
    directory,
    sessionManager: initialManager,
    mode: "tui",
  });
  const tui1Active = new Set(tui1.session.getActiveToolNames());
  assert.ok(tui1Active.has("ask"));
  assert.match(tui1.session.systemPrompt, /- ask: Ask the user structured multiple-choice/u);
  assert.match(tui1.session.systemPrompt, /Exhaust available context before asking/u);

  initialManager.appendMessage({
    role: "system",
    content: tui1.session.systemPrompt,
    toolsAdded: tui1.session
      .getAllTools()
      .filter((tool) => tui1Active.has(tool.name))
      .map(({ name, description, parameters }) => ({ name, description, parameters })),
    timestamp: Date.now(),
  });
  initialManager.appendMessage({
    role: "user",
    content: "Clarify auth flow",
    timestamp: Date.now(),
  });

  for (const mode of ["print", "json"] as const) {
    const reopened = SessionManager.open(sessionFile, directory);
    const headless = await createAskRuntime(t, { directory, sessionManager: reopened, mode });
    assert.equal(headless.session.sessionId, tui1.session.sessionId);
    assert.ok(headless.session.getActiveToolNames().includes("ask"));
    assert.doesNotMatch(
      headless.session.systemPrompt,
      /- ask:|Exhaust available context before asking/u,
    );
    assert.deepEqual(headless.session.getToolDefinition("ask")?.prepareLoadout?.({} as never), {
      hiddenDeclarations: ["ask"],
    });
    headless.session.sessionManager.appendMessage({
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
  assert.equal(tui2.session.sessionId, tui1.session.sessionId);
  assert.deepEqual(
    tui2.session.messages
      .filter((message) => message.role === "user")
      .map((message) => message.content),
    ["Clarify auth flow", "Headless step in print", "Headless step in json"],
  );
  assert.ok(tui2.session.getActiveToolNames().includes("ask"));
  assert.match(tui2.session.systemPrompt, /- ask: Ask the user structured multiple-choice/u);
  assert.equal(tui2.session.getToolDefinition("ask")?.prepareLoadout?.({} as never), undefined);
});
