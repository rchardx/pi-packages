import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  createEventBus,
  type ExtensionFactory,
  InteractiveMode,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { Terminal } from "@earendil-works/pi-tui";
import { Text } from "@earendil-works/pi-tui";
import { mockInspector } from "../../../scripts/card-assertions.ts";
import { createRootDelivery, type RootSessionUpdate } from "../../../shared/agents/session.ts";
import { ASK_FORM } from "../../../shared/ui/ask-form.ts";
import { createNotifications } from "../../../shared/ui/notification.ts";
import { notificationFormatter } from "../src/notifications.ts";

const extensionsRoot = fileURLToPath(new URL("../../", import.meta.url));
const ENV_KEYS = ["HOME", "USERPROFILE", "PI_OFFLINE", "PI_CODING_AGENT_DIR"] as const;

function createCaptureTerminal(initialColumns = 140, rows = 40) {
  let columns = initialColumns;
  const chunks: string[] = [];
  const titles: string[] = [];
  let input: (data: string) => void;
  const noop = () => {};
  const terminal: Terminal = {
    start(onInput) {
      input = onInput;
    },
    stop: noop,
    async drainInput() {},
    write: (data) => void chunks.push(data),
    get columns() {
      return columns;
    },
    rows,
    kittyProtocolActive: false,
    moveBy: noop,
    hideCursor: noop,
    showCursor: noop,
    clearLine: noop,
    clearFromCursor: noop,
    clearScreen: noop,
    setTitle: (title) => void titles.push(title),
    setProgress: noop,
    setProgramStatus: noop,
  };
  return {
    terminal,
    titles,
    input: (data: string) => input(data),
    notifications: () =>
      chunks.filter((data) => data.startsWith("\u001b]777;") || data.startsWith("\u001b]99;")),
    setColumns: (next: number) => {
      columns = next;
    },
    clear: () => {
      chunks.length = 0;
    },
    rawOutput: () => chunks.join(""),
    output: () =>
      stripVTControlCharacters(chunks.join(""))
        .replaceAll("\r\n", "\n")
        .split("\n")
        .map((line) => line.trimEnd())
        .join("\n"),
  };
}

function useRecordingTTY(t: TestContext) {
  const env = process.env;
  const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  process.env = { ...env, TERM_PROGRAM: "WezTerm", TERM: "xterm-256color" };
  for (const key of ["TMUX", "STY", "ZELLIJ", "WT_SESSION"]) delete process.env[key];
  process.stdout.isTTY = true;
  t.after(() => {
    process.env = env;
    if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
    else Reflect.deleteProperty(process.stdout, "isTTY");
  });
}

async function createUiRuntime(
  t: TestContext,
  eventBus = createEventBus(),
  bindings?: Record<string, string>,
  siblings: string[] = [],
  extensionFactories: ExtensionFactory[] = [],
) {
  const root = await mkdtemp(join(tmpdir(), "pi-ui-"));
  const cwd = join(root, "projects", "pi-packages");
  await mkdir(cwd, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const previous = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.PI_OFFLINE = "1";
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  await writeFile(
    join(root, "settings.json"),
    JSON.stringify({
      extensions: [...siblings, "ui"].map((name) => join(extensionsRoot, name, "index.ts")),
      hideThinkingBlock: true,
    }),
  );

  if (bindings) await writeFile(join(root, "keybindings.json"), JSON.stringify(bindings));
  const initialSession = SessionManager.inMemory(cwd);
  initialSession.appendMessage({ role: "user", content: "Update config", timestamp: 1 });
  initialSession.appendMessage({
    role: "assistant",
    content: [
      { type: "thinking", thinking: "Check the current port." },
      {
        type: "toolCall",
        id: "call-edit-1",
        name: "edit",
        arguments: {
          path: "src/config.ts",
          edits: [{ oldText: "const port = 3000;", newText: "const port = 8080;" }],
        },
      },
    ],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-opus-4-6",
    usage: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: 2,
  });
  initialSession.appendMessage({
    role: "toolResult",
    toolCallId: "call-edit-1",
    toolName: "edit",
    content: [{ type: "text", text: "Successfully replaced 1 block(s) in src/config.ts." }],
    details: {
      diff: "-1 const port = 3000;\n+1 const port = 8080;",
      firstChangedLine: 1,
    },
    isError: false,
    timestamp: 3,
  });

  const runtime = await createAgentSessionRuntime(
    async ({ cwd: targetCwd, agentDir, sessionManager, sessionStartEvent }) => {
      const settingsManager = SettingsManager.create(targetCwd, agentDir);
      const modelRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
        modelsStorePath: join(agentDir, "catalog.json"),
        refreshOnCreate: false,
        allowModelNetwork: false,
      });
      const services = await createAgentSessionServices({
        cwd: targetCwd,
        agentDir,
        settingsManager,
        modelRuntime,
        resourceLoaderOptions: {
          eventBus,
          extensionFactories,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
        },
      });
      const created = await createAgentSessionFromServices({
        services,
        sessionManager,
        ...(!siblings.length ? { tools: [] } : {}),
        ...(sessionStartEvent ? { sessionStartEvent } : {}),
      });
      return { ...created, services, diagnostics: services.diagnostics };
    },
    { cwd, agentDir: root, sessionManager: initialSession },
  );
  t.after(() => runtime.dispose());
  assert.deepEqual(runtime.diagnostics, []);
  assert.deepEqual(runtime.services.resourceLoader.getExtensions().errors, []);

  return runtime;
}

for (const tuiMode of ["regular", "fullscreen"] as const) {
  test(`suite updates share two adjacent rows without breaking on Ask in ${tuiMode}`, async (t) => {
    const runtime = await createUiRuntime(t, createEventBus(), undefined, [
      "background",
      "ask",
      "subagents",
      "swarm",
      "web-access",
    ]);
    const { session } = runtime;
    const sm = session.sessionManager;
    const background = {
      jobId: "unit-123",
      command: "echo command",
      outcome: "completed",
      exitCode: 0,
      durationMs: 13,
      tail: "job-detail",
    };
    sm.appendCustomMessageEntry("bash-job:notification", "background", false, background);
    sm.appendCustomMessageEntry("subagent:result", "report", false, {
      id: "child-123",
      task: "run",
      status: "completed",
      durationMs: 123,
      requests: 2,
      tokens: 7,
      report: "agent-detail",
    });
    sm.appendCustomMessageEntry("subagent:message", "message", false, {
      from: "child",
      to: "main",
      message: "message-detail",
    });
    sm.appendCustomMessageEntry("swarm:board", "board", false, {
      posts: [1, 2].map((id) => ({ id, from: "peer", to: ["all"], message: `board-detail-${id}` })),
    });
    const question = { id: "choice", question: "question-detail" };
    for (const [id, name, args, details] of [
      ["ask-1", "ask", { questions: [question] }, { cancelled: true }],
      ["list", "subagent_list", {}, { agents: [] }],
      [
        "ask-2",
        "ask",
        { questions: [question] },
        { answers: [{ ...question, selected: ["answer-detail"] }] },
      ],
      ["search", "web_search", { query: "fixture" }, null],
    ] as const) {
      sm.appendMessage(
        fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: "toolUse" }),
      );
      sm.appendMessage({
        role: "toolResult",
        toolName: name,
        toolCallId: id,
        timestamp: 1,
        isError: name === "web_search",
        content: [{ type: "text", text: "web-detail" }],
        details,
      });
    }
    sm.appendCustomMessageEntry("bash-job:notification", "failed", false, {
      ...background,
      outcome: "failed",
      exitCode: 1,
      tail: "second-detail",
    });
    sm.appendMessage(fauxAssistantMessage("Work finished"));
    const { terminal, output, clear } = createCaptureTerminal(144, 80);
    initTheme("dark");
    const mode = new InteractiveMode(runtime, { terminal, tuiMode, verbose: false });
    await mode.init();
    t.after(() => mode.stop());
    const ui = session.extensionRunner.getUIContext();
    const folded = () => {
      const basic = "├ edit · web_search failed";
      const updates =
        "└ background ×2 (1 failed) · subagent (1 result · 1 message) · swarm (2 posts) · subagent_list";
      // Fullscreen positions rows with cursor moves rather than newlines.
      if (tuiMode === "fullscreen") {
        assert.ok(output().includes(basic) && output().includes(updates), output());
      } else {
        const rows = output()
          .split("\n")
          .map((row) => row.trim());
        const start = rows.indexOf(basic);
        assert.deepEqual(rows.slice(start, start + 4), [basic, updates, "", "Work finished"]);
      }
      assert.doesNotMatch(output(), /-detail|ask cancelled|unit-123/u);
    };
    await t.waitFor(folded);
    clear();
    await session.sendCustomMessage(
      {
        customType: "bash-job:notification",
        content: "timeout",
        display: true,
        details: { ...background, outcome: "timeout", tail: "late-detail" },
      },
      { triggerTurn: false },
    );
    const leaf = sm.getLeafId();
    await t.waitFor(() => assert.match(output(), /└ background failed/u));
    const toggle = async (ctx: typeof ui) => {
      clear();
      ctx.setToolsExpanded(true);
      await t.waitFor(() => assert.match(output(), /late-detail/u));
      for (const detail of [
        "job-detail",
        "agent-detail",
        "message-detail",
        "board-detail-1",
        "board-detail-2",
        "question-detail",
        "answer-detail",
        "web-detail",
        "no subagents running",
        "second-detail",
      ])
        assert.ok(output().includes(detail), `${detail}: ${output()}`);
      clear();
      ctx.setToolsExpanded(false);
      await t.waitFor(folded);
      assert.match(output(), /└ background failed/u);
    };
    await toggle(ui);
    await session.extensionRunner.createCommandContext().reload();
    await toggle(session.extensionRunner.getUIContext());
    assert.equal(sm.getLeafId(), leaf);
  });
}

test("live background batches share a tool or a single notification row without losing delivery", async (t) => {
  const runtime = await createUiRuntime(t, undefined, undefined, ["background"]);
  const { session } = runtime;
  const faux = fauxProvider();
  session.modelRuntime.registerNativeProvider(faux.provider);
  await session.setModel(faux.getModel());
  const { terminal, output, clear } = createCaptureTerminal(140, 60);
  initTheme("dark");
  const mode = new InteractiveMode(runtime, { terminal, tuiMode: "regular", verbose: false });
  await mode.init();
  t.after(() => mode.stop());
  const tool = session.getToolDefinition("bash");
  assert.ok(tool);
  const launch = async (batch: string, exit: number) => {
    const id = `${batch}-${exit}`;
    const signal = AbortSignal.timeout(10_000);
    const ctx = session.extensionRunner.createToolContext(id, signal);
    await tool.execute(
      id,
      { command: `echo detail-${id}; exit ${exit}`, background: true },
      signal,
      undefined,
      ctx,
    );
  };
  const finishBatch = async (batch: string) => {
    clear();
    for (const exit of [0, 1]) await launch(batch, exit);
    await t.waitFor(() => assert.match(output(), /background: 1 done · 1 failed/u), {
      timeout: 5000,
    });
  };
  const requests: string[] = [];
  faux.setResponses([
    async () => {
      await finishBatch("tool");
      return fauxAssistantMessage(fauxToolCall("bash", { command: "echo foreground" }), {
        stopReason: "toolUse",
      });
    },
    async (context) => {
      requests.push(JSON.stringify(context.messages));
      await t.waitFor(() => assert.match(output(), /├ bash\s+└ background ×2 \(1 failed\)/u));
      await finishBatch("prose");
      return fauxAssistantMessage("Progress report");
    },
    (context) => {
      requests.push(JSON.stringify(context.messages));
      return fauxAssistantMessage("All done");
    },
  ]);
  await session.prompt("Run two batches");
  const displays = () =>
    session.sessionManager
      .getBranch()
      .filter((entry) => entry.type === "custom_message")
      .map((entry) => entry.display);
  assert.deepEqual(displays(), [false, false, true, false], output());
  for (const exit of [0, 1]) {
    assert.ok(requests[0]?.includes(`detail-tool-${exit}`));
    assert.ok(requests[1]?.includes(`detail-prose-${exit}`));
  }
  const ui = session.extensionRunner.getUIContext();
  clear();
  ui.setToolsExpanded(true);
  await t.waitFor(() => assert.match(output(), /detail-tool-[01][\s\S]*detail-prose-[01]/u));
  clear();
  ui.setToolsExpanded(false);
  await t.waitFor(() =>
    assert.match(
      output(),
      /├ bash\s+└ background ×2 \(1 failed\)\s+Progress report\s+└ background ×2 \(1 failed\)\s+All done/u,
    ),
  );
  assert.doesNotMatch(output(), /detail-|bg_/u);

  // An idle wake after prose needs a row; thinking alone keeps that row open.
  faux.setResponses([0, 1].map(() => fauxAssistantMessage([fauxThinking("waiting")])));
  clear();
  for (const exit of [0, 1]) {
    await launch("idle", exit);
    await t.waitFor(
      () => {
        assert.equal(session.isIdle, true);
        assert.equal(displays().length, 5 + exit);
      },
      { timeout: 5000 },
    );
  }
  assert.deepEqual(displays().slice(-2), [true, false]);
  await t.waitFor(() => assert.match(output(), /└ background ×2 \(1 failed\)/u));
  clear();
  ui.setToolsExpanded(true);
  await t.waitFor(() => assert.match(output(), /detail-idle-0[\s\S]*detail-idle-1/u));
});

test("independent producers share a starting row and place deferred wakes at delivery", async (t) => {
  const producers: ExtensionFactory = (pi) => {
    const pending: (() => void)[] = [];
    for (const name of ["background", "subagent"] as const) {
      const queue: RootSessionUpdate[] = [];
      const enqueue = (content: string) => queue.push({ customType: name, content, details: {} });
      enqueue(`start-${name}`);
      pending.push(() => enqueue(`wake-${name}`));
      const notifications = createNotifications(pi);
      notifications.register(
        name,
        (message) => new Text(String(message.content), 0, 0),
        () => [
          {
            name,
            notice: name === "background" ? "background" : "result",
            status: "error",
          },
        ],
      );
      const delivery = createRootDelivery(pi, {
        display: notifications.display,
        isIdle: () => true,
        takeWakeUpdate: () => queue.shift(),
        drainBoundaryUpdates: () => queue.splice(0),
      });
      pi.on("before_agent_start", delivery.beforeStart);
      pi.on("agent_settled", delivery.onSettled);
    }
    pi.on("agent_before_settle", () => {
      for (const finish of pending.splice(0)) finish();
    });
  };
  const runtime = await createUiRuntime(t, undefined, undefined, ["background"], [producers]);
  const { session } = runtime;
  const faux = fauxProvider();
  session.modelRuntime.registerNativeProvider(faux.provider);
  await session.setModel(faux.getModel());
  const { terminal, output, clear } = createCaptureTerminal(140, 60);
  initTheme("dark");
  const mode = new InteractiveMode(runtime, { terminal, tuiMode: "regular", verbose: false });
  await mode.init();
  t.after(() => mode.stop());
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("bash", { command: "true" }), { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxThinking("waiting")]),
    fauxAssistantMessage("First wake complete"),
    fauxAssistantMessage("Second wake complete"),
  ]);
  await session.prompt("Run");
  await t.waitFor(() => assert.match(output(), /Second wake complete/u));
  assert.deepEqual(
    session.sessionManager
      .getBranch()
      .filter((entry) => entry.type === "custom_message")
      .map((entry) => entry.display),
    [true, false, false, true],
  );
  const ui = session.extensionRunner.getUIContext();
  clear();
  ui.setToolsExpanded(true);
  await t.waitFor(() =>
    assert.match(
      output(),
      /start-background[\s\S]*start-subagent[\s\S]*wake-background[\s\S]*wake-subagent/u,
    ),
  );
  clear();
  ui.setToolsExpanded(false);
  await t.waitFor(() =>
    assert.match(
      output(),
      /├ bash\s+└ background ×2 \(2 failed\) · subagent \(1 result · 1 failed\)\s+First wake complete\s+└ subagent \(1 result · 1 failed\)/u,
    ),
  );
});

test("session UI stays TUI-only even with an available UI", async (t) => {
  useRecordingTTY(t);
  const { session } = await createUiRuntime(t);
  const onError = t.mock.fn();
  const setTitle = t.mock.fn();
  const onTerminalInput = t.mock.fn(() => () => {});
  const setWorkingMessage = t.mock.fn();
  const setFooter = t.mock.fn();
  const setHiddenThinkingLabel = t.mock.fn();
  const uiContext = {
    ...session.extensionRunner.getUIContext(),
    setTitle,
    onTerminalInput,
    setWorkingMessage,
    setFooter,
    setHiddenThinkingLabel,
  };
  for (const mode of ["rpc", "print", "json"] as const) {
    await session.bindExtensions({ mode, uiContext, onError });
    await session.extensionRunner.emit({ type: "agent_start" });
    await session.extensionRunner.emit({ type: "turn_start", turnIndex: 0, timestamp: Date.now() });
    await session.extensionRunner.emitBoundary(
      { type: "agent_before_settle", outcome: "error" },
      emptyBoundary,
    );
    await session.extensionRunner.emit({ type: "agent_settled", aborted: false });
    assert.equal(onTerminalInput.mock.callCount(), 0, `No focus listener in ${mode} mode`);
    assert.deepEqual(onError.mock.calls, []);
    assert.equal(setTitle.mock.callCount(), 0, `No title in ${mode} mode`);
    assert.equal(setWorkingMessage.mock.callCount(), 0, `No phase in ${mode} mode`);
    assert.equal(setFooter.mock.callCount(), 0, `No footer in ${mode} mode`);
    assert.equal(setHiddenThinkingLabel.mock.callCount(), 0, `No label override in ${mode} mode`);
  }
});

test("/context snapshots the active window without sending a prompt or consuming the draft", async (t) => {
  const runtime = await createUiRuntime(t);
  const { session } = runtime;
  const sm = session.sessionManager;
  const before = sm.getLeafId();
  assert.ok(before);
  sm.appendCompaction("inactive", null, 1000);
  sm.branch(before);
  sm.appendCompaction("retained", null, 800);
  sm.appendCompaction("latest", null, 500);
  sm.appendMessage({ role: "user", content: "user".repeat(50), timestamp: 0 });
  for (const [toolName, tokens] of [
    ["read", 110],
    ["bash", 40],
    ["grep", 20],
    ["read", 10],
    ["edit", 10],
    ["write", 8],
  ] as const) {
    sm.appendMessage({
      role: "toolResult",
      toolName,
      toolCallId: `${toolName}-${tokens}`,
      content: [{ type: "text", text: "body".repeat(tokens) }],
      isError: false,
      timestamp: 1,
    });
  }
  const leaf = sm.getLeafId();

  let usage: ReturnType<typeof session.getContextUsage> = {
    tokens: null,
    contextWindow: 200_000,
    percent: null,
  };
  t.mock.method(session, "getContextUsage", () => usage);
  const model = fauxProvider().getModel();
  t.mock.getter(session, "model", () => model);
  const settings = session.settingsManager.getSettings();
  t.mock.method(session.settingsManager, "getSettings", () => ({
    ...settings,
    compaction: {
      reserveTokens: 10_000,
      modelOverrides: { [`${model.provider}/${model.id}`]: { reserveTokens: 20_000 } },
    },
  }));
  initTheme("dark");
  const { terminal, setColumns, clear, rawOutput, output, input } = createCaptureTerminal(80);
  const mode = new InteractiveMode(runtime, { terminal, tuiMode: "regular", verbose: false });
  await mode.init();
  t.after(() => mode.stop());
  const ui = session.extensionRunner.getUIContext();
  ui.setEditorText("preserve me");
  const messages = session.messages.length;
  const projection = t.mock.method(sm, "buildSessionProjection");
  const view = session.prompt("/context");
  await t.waitFor(() => assert.match(output(), /Estimated composition/u));
  assert.match(output(), /^── Context ─{69}$/mu);
  assert.match(
    output(),
    /Used unknown \/ 200k · \? · 2 compactions\nEstimated composition · ~250/u,
  );
  assert.match(
    output(),
    /Tool results\s+█{25}░{7}\s+~198\s+79%\nConversation\s+█{6}░{26}\s+~50\s+20%\nOther\s+░{32}\s+~2\s+<1%/u,
  );
  assert.match(output(), /── tab tools · escape close .*──\s+─+\s+preserve me/u);
  assert.doesNotMatch(output(), /inactive|latest/u);
  const reads = projection.mock.callCount();
  usage = { tokens: 84_000, contextWindow: 200_000, percent: 42 };
  clear();
  input("\t");
  await t.waitFor(() => assert.match(output(), /Tool results by type · ~198/u));
  assert.match(output(), /read\s+×2 █{19}░{13}\s+~120\s+61%/u);
  assert.match(output(), /Other tools ×1 █░{31}\s+~8\s+4%/u);
  assert.match(output(), /~110\s+read\s+~40\s+bash\s+~20\s+grep\s+~10\s+read\s+~10\s+edit/u);
  assert.match(output(), /tab back · escape close/u);
  assert.doesNotMatch(output(), /~8\s+write/u);
  clear();
  setColumns(30);
  input("\t");
  await t.waitFor(() => assert.match(output(), /Used unknown/u));
  assert.match(output(), /Tool results █{6}░ ~198\s+79%/u);
  assert.doesNotMatch(output(), /~84k/u);
  clear();
  setColumns(22);
  input("\t");
  await t.waitFor(() => assert.match(output(), /tab back/u));
  assert.match(output(), /Other to… ×1\s+~8\s+4%/u);
  setColumns(80);
  input("\u001b");
  await view;
  assert.equal(projection.mock.callCount(), reads);
  assert.equal(ui.getEditorText(), "preserve me");
  clear();
  const next = session.prompt("/context");
  await t.waitFor(() => assert.match(output(), /Used ~84k \/ 200k · 42\.0% · 2 compactions/u));
  assert.match(output(), /^█{34}░{38}▒{8}$/mu);
  assert.match(output(), /~96k available before auto-compaction · 20k reserved/u);
  assert.match(output(), /Largest retained tool results\s+~110\s+read\s+~40\s+bash\s+~20\s+grep/u);
  assert.doesNotMatch(output(), /~10\s+(read|edit)/u);

  const bar = () =>
    rawOutput()
      .split("\n")
      .find((line) => line.includes("░"));
  const darkBar = bar();
  assert.ok(darkBar);
  const uiCtx = session.extensionRunner.createContext().ui;
  clear();
  assert.deepEqual(uiCtx.setTheme("light"), { success: true });
  await t.waitFor(() => {
    const lightBar = bar();
    assert.ok(lightBar && lightBar !== darkBar, "Waiting for the light theme to repaint the bar");
  });
  assert.deepEqual(uiCtx.setTheme("dark"), { success: true });
  clear();
  setColumns(30);
  input("\u001b[H");
  await t.waitFor(() => assert.match(output(), /^█{13}░{14}▒{3}$/mu));
  input("\u001b");
  await next;
  assert.equal(sm.getLeafId(), leaf);
  assert.equal(session.messages.length, messages);
  assert.equal(session.isIdle, true);
});

test("conversation hides live calls until execution but keeps unfinished history visible", async (t) => {
  const { session } = await createUiRuntime(t);
  const runner = session.extensionRunner;
  initTheme("dark");
  const uiContext = runner.getUIContext();
  await session.bindExtensions({ mode: "tui", uiContext });
  const renderCall = runner.resolveToolRenderers("bash", () => undefined)?.renderCall;
  assert.ok(renderCall);
  const args = { command: "echo waiting" };
  const ctx: Parameters<typeof renderCall>[2] = {
    args,
    toolCallId: "delayed",
    state: {},
    cwd: session.sessionManager.getCwd(),
    executionStarted: false,
    argsComplete: false,
    isPartial: true,
    expanded: false,
    showImages: false,
    isError: false,
    durationMs: undefined,
    outputPad: 0,
    lastComponent: undefined,
    invalidate() {},
    keyText: () => "",
    keyHint: () => "",
  };
  const render = (row: typeof ctx) =>
    stripVTControlCharacters(renderCall(args, uiContext.theme, row).render(80).join(""));
  assert.equal(render(ctx), "");
  const call = fauxToolCall("bash", args, { id: ctx.toolCallId });
  session.sessionManager.appendMessage(fauxAssistantMessage(call, { stopReason: "toolUse" }));
  const waiting = { ...ctx, argsComplete: true };
  assert.equal(render(waiting), "");
  assert.match(render({ ...waiting, expanded: true }), /echo waiting/u);
  assert.equal(render(waiting), "");
  const running = { ...waiting, executionStarted: true };
  assert.match(render(running), /└ bash/u);

  // Replay and HTML export each mount a fresh row for the same retained call.
  assert.match(render({ ...ctx, state: {} }), /echo waiting/u);
  assert.match(render({ ...running, state: {} }), /echo waiting/u);
});

for (const tuiMode of ["regular", "fullscreen"] as const) {
  test(`conversation replay separates prose from activity and restores every result in ${tuiMode}`, async (t) => {
    const runtime = await createUiRuntime(t);
    const { session } = runtime;
    const sm = session.sessionManager;
    for (const [id, name, failed] of [
      ["a", "read", true],
      ["b", "read", false],
      ["c", "bash", false],
    ] as const) {
      sm.appendMessage(
        fauxAssistantMessage(
          [
            id === "c" ? fauxText("Progress update") : fauxThinking("hidden"),
            fauxToolCall(name, {}, { id }),
          ],
          { stopReason: "toolUse" },
        ),
      );
      sm.appendMessage({
        role: "toolResult",
        toolCallId: id,
        toolName: name,
        isError: failed,
        content: [{ type: "text", text: `Details-${id}` }],
        timestamp: 1,
      });
    }
    const leaf = sm.getLeafId();
    const { terminal, clear, output } = createCaptureTerminal();
    initTheme("dark");
    const mode = new InteractiveMode(runtime, { terminal, tuiMode, verbose: false });
    await mode.init();
    t.after(() => mode.stop());
    const ui = session.extensionRunner.getUIContext();
    const folded = /└ edit · read ×2 \(1 failed\)[\s\S]*Progress update[\s\S]*└ bash/u;
    await t.waitFor(() => assert.match(output(), folded));
    assert.doesNotMatch(output(), /Details-|src\/config/u);
    clear();
    ui.setToolsExpanded(true);
    await t.waitFor(() => assert.match(output(), /Details-a[\s\S]*Details-b[\s\S]*Details-c/u));
    clear();
    ui.setToolsExpanded(false);
    await t.waitFor(() => assert.match(output(), folded));
    clear();
    await session.extensionRunner.createCommandContext().reload();
    const reloaded = session.extensionRunner.getUIContext();
    clear();
    reloaded.setToolsExpanded(true);
    await t.waitFor(() => assert.match(output(), /Details-c/u));
    clear();
    reloaded.setToolsExpanded(false);
    await t.waitFor(() => assert.match(output(), folded));
    assert.equal(sm.getLeafId(), leaf);
  });

  test(`inline inspectors yield to questions and restore editor focus in ${tuiMode}`, async (t) => {
    // InteractiveMode installs the profile's shortcuts globally, even after stop().
    const { getKeybindings, setKeybindings } = await import("@earendil-works/pi-tui");
    const previous = getKeybindings();
    t.after(() => setKeybindings(previous));
    const runtime = await createUiRuntime(t, undefined, {
      "tui.input.tab": "t",
      "tui.select.pageDown": "j",
      "tui.select.cancel": "q",
    });
    const { session } = runtime;
    // A four-line viewport must scroll even without a model's capacity rows.
    const { terminal, input, clear, output } = createCaptureTerminal(72, 15);
    initTheme("dark");
    const mode = new InteractiveMode(runtime, { terminal, tuiMode, verbose: false });
    await mode.init();
    t.after(() => mode.stop());
    const ui = session.extensionRunner.getUIContext();
    ui.setEditorText("draft");
    const view = session.prompt("/context");
    await t.waitFor(() => assert.match(output(), /── Context ─/u));
    input("\r");
    assert.equal(ui.getEditorText(), "draft");

    clear();
    const question = ui.select("Pick a branch", ["stable", "preview"]);
    await t.waitFor(() => assert.match(output(), /Pick a branch/u));
    input("\u001b[B");
    clear();
    input("\r");
    input("\r"); // A repeated Enter can arrive before the next redraw.
    assert.equal(ui.getEditorText(), "draft");
    assert.equal(await question, "preview");
    await t.waitFor(() => assert.match(output(), /── Context ─/u));
    clear();
    input("j");
    await t.waitFor(() => assert.match(output(), /Largest retained tool results/u));
    assert.match(output(), /t tools · q close/u);
    clear();
    input("t");
    await t.waitFor(() => assert.match(output(), /Tool results by type/u));
    assert.match(output(), /edit ×1 █{32}\s+~\d+\s+100%/u);
    clear();
    input("t");
    await t.waitFor(() => assert.match(output(), /Used /u));
    input("q");
    await view;
    input("x");
    assert.equal(ui.getEditorText(), "draftx");
  });
}

const emptyBoundary = () => ({
  contextEntries: [],
  contextMessages: [],
  llmMessages: [],
  pendingMessages: [],
  canContinue: true,
});

test("/trace times the first nonempty delta per response and clears observations on rebind", async (t) => {
  const { session } = await createUiRuntime(t);
  const runner = session.extensionRunner;
  const panel = mockInspector(undefined, 50);
  const bind = () =>
    session.bindExtensions({
      mode: "tui",
      uiContext: { ...runner.getUIContext(), setWidget: panel.setWidget },
    });
  await bind();
  const template = session.messages.find((m) => m.role === "assistant");
  assert.ok(template);
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  for (const [index, type] of (
    ["text_delta", "toolcall_delta", "thinking_delta"] as const
  ).entries()) {
    const message = {
      ...template,
      timestamp: Date.now(),
      usage: { ...template.usage, reasoning: 0 },
      durationMs: 2500,
    };
    await runner.emit({ type: "turn_start", turnIndex: index, timestamp: message.timestamp });
    const shared = { contentIndex: 0, partial: message };
    await runner.emit({
      type: "message_update",
      message,
      assistantMessageEvent: { ...shared, type: "text_start" },
    });
    const update = (delta: string) =>
      runner.emit({
        type: "message_update",
        message,
        assistantMessageEvent: { ...shared, type, delta },
      });
    await update("");
    await update("\n\n");
    t.mock.timers.tick(500 + 100 * index);
    await update("a");
    t.mock.timers.tick(100);
    await update("b");
    const messageEntryId = session.sessionManager.appendMessage(message);
    await runner.emitBoundary(
      {
        type: "turn_end",
        turnIndex: index,
        outcome: "completed",
        message,
        messageEntryId,
        toolResults: [],
        toolResultEntryIds: [],
      },
      emptyBoundary,
    );
  }
  t.mock.timers.reset();
  const leaf = session.sessionManager.getLeafId();
  async function snapshot() {
    const prompt = session.prompt("/trace");
    await t.waitFor(() => assert.ok(panel.panel(), "Waiting for the trace panel to open"));
    const text = panel.render();
    panel.key("\u001b");
    await prompt;
    return text;
  }
  assert.match(await snapshot(), /~500ms[\s\S]*~600ms[\s\S]*~700ms/u);
  await bind();
  assert.doesNotMatch(await snapshot(), /~\d+ms|[▒█]/u);
  assert.equal(leaf, session.sessionManager.getLeafId());
});

test("the working clock follows stream phases and tool batches, not individual events", async (t) => {
  const { session } = await createUiRuntime(t);
  const runner = session.extensionRunner;
  const message = session.messages.find((entry) => entry.role === "assistant");
  assert.ok(message);
  const labels: (string | undefined)[] = [];
  const uiContext = {
    ...runner.getUIContext(),
    setWorkingMessage: (label?: string) => void labels.push(label),
  };
  const bind = () => session.bindExtensions({ mode: "tui", uiContext });
  await bind();
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  t.mock.method(performance, "now", () => Date.now());
  const start = () => runner.emit({ type: "turn_start", turnIndex: 0, timestamp: Date.now() });
  const stream = (type: "thinking_start" | "text_start" | "toolcall_start") =>
    runner.emit({
      type: "message_update",
      message,
      assistantMessageEvent: { type, contentIndex: 0, partial: message },
    });
  const tool = (id: string) =>
    runner.emit({ type: "tool_execution_start", toolCallId: id, toolName: id, args: {} });

  await start();
  const payload = {};
  assert.equal(await runner.emitBeforeProviderRequest(payload), payload);
  t.mock.timers.tick(1000);
  await stream("thinking_start");
  t.mock.timers.tick(750);
  await stream("thinking_start");
  t.mock.timers.tick(250);
  assert.deepEqual(labels, [
    "Working · 0s",
    "Waiting for response · 0s",
    "Waiting for response · 1s",
    "Thinking · 0s",
    "Thinking · 1s",
  ]);
  t.mock.timers.tick(82_000);
  assert.equal(labels.at(-1), "Thinking · 1m 23s");
  labels.length = 0;
  await stream("text_start");
  await stream("toolcall_start");
  await tool("first");
  t.mock.timers.tick(500);
  await tool("second");
  await runner.emit({
    type: "tool_execution_end",
    toolCallId: "first",
    toolName: "first",
    result: {},
    isError: false,
  });
  t.mock.timers.tick(500);
  assert.deepEqual(labels, [
    "Responding · 0s",
    "Working · 0s",
    "Running tools · 0s",
    "Running tools · 1s",
  ]);
  labels.length = 0;
  await runner.emitBoundary(
    {
      type: "turn_end",
      turnIndex: 0,
      outcome: "completed",
      message,
      messageEntryId: "assistant",
      toolResults: [],
      toolResultEntryIds: [],
    },
    emptyBoundary,
  );
  await runner.emitBeforeProviderRequest({});
  await tool("outside-turn");
  t.mock.timers.tick(2000);
  assert.deepEqual(labels, [undefined]);

  labels.length = 0;
  await start();
  await runner.emit({ type: "agent_end", messages: [] });
  t.mock.timers.tick(2000);
  await start();
  await runner.emit({ type: "agent_settled", aborted: true });
  t.mock.timers.tick(2000);
  assert.deepEqual(labels, ["Working · 0s", undefined, "Working · 0s", undefined]);

  labels.length = 0;
  await start();
  await bind();
  await start();
  await runner.emit({ type: "session_shutdown", reason: "quit" });
  await start();
  t.mock.timers.tick(2000);
  assert.deepEqual(labels, ["Working · 0s", undefined, "Working · 0s", undefined]);
});

test("terminal notifications use known direct transports and defer to Kitty focus policy", () => {
  const kitty = notificationFormatter("project", { KITTY_WINDOW_ID: "1" }, true);
  assert.equal(
    kitty?.("Ready for input"),
    "\u001b]99;i=pi:d=0:o=unfocused;project\u001b\\\u001b]99;i=pi:p=body;Ready for input\u001b\\",
  );
  for (const TERM_PROGRAM of ["WezTerm", "ghostty", "iTerm.app"]) {
    const format = notificationFormatter("a; b", { TERM_PROGRAM }, true);
    assert.equal(format?.("Run failed"), "\u001b]777;notify;a b;Run failed\u0007");
  }
  const supported = { TERM_PROGRAM: "ghostty" };
  assert.equal(notificationFormatter("p", supported, false), undefined);
  for (const env of [
    {},
    { TERM: "xterm-256color" },
    { TERM_PROGRAM: "vscode", KITTY_WINDOW_ID: "1" },
    { ...supported, TERM: "dumb" },
    { ...supported, TERM: "screen-256color" },
    { ...supported, TERM: "tmux" },
    { ...supported, TMUX: "1" },
    { ...supported, STY: "1" },
    { ...supported, ZELLIJ: "1" },
    { ...supported, WT_SESSION: "1" },
  ]) {
    assert.equal(notificationFormatter("p", env, true), undefined);
  }
});

test("title and notifications follow one main run across retries and continuations", async (t) => {
  useRecordingTTY(t);
  const runtime = await createUiRuntime(t);
  initTheme("dark");
  const { terminal, titles, notifications } = createCaptureTerminal();
  const status = t.mock.method(terminal, "setProgramStatus");
  const mode = new InteractiveMode(runtime, { terminal, tuiMode: "regular", verbose: false });
  await mode.init();
  t.after(() => mode.stop());
  assert.ok(titles.at(-1)?.includes("pi-packages"));
  assert.ok(status.mock.callCount() > 0);
  status.mock.resetCalls();
  t.mock.timers.enable({ apis: ["Date"] });
  t.mock.method(performance, "now", () => Date.now());
  const ready = "\u001b]777;notify;pi-packages;Ready for input\u0007";
  const failed = "\u001b]777;notify;pi-packages;Run failed\u0007";

  const runner = runtime.session.extensionRunner;
  const boundary = (outcome: "completed" | "error") =>
    runner.emitBoundary({ type: "agent_before_settle", outcome }, emptyBoundary);
  const start = () => runner.emit({ type: "agent_start" });
  const settle = (aborted = false) => runner.emit({ type: "agent_settled", aborted });

  runtime.session.setSessionName("UI\t\u001b[31m一致\u001b[0m\u009d0;payload\u009c\u202e e\u0301");
  const label = "pi-packages · UI 一致 e\u0301";
  assert.equal(titles.at(-1), label);
  titles.length = 0;
  await start();
  t.mock.timers.tick(29_999);
  await runner.emit({
    type: "tool_execution_end",
    toolCallId: "failure",
    toolName: "edit",
    result: {},
    isError: true,
  });
  await runner.emit({ type: "agent_end", messages: [] });
  await start();
  await boundary("error");
  await start();
  t.mock.timers.tick(1);
  await boundary("completed");
  assert.deepEqual(notifications(), []);
  assert.deepEqual(titles, [`… ${label}`]);
  await settle();
  assert.equal(titles.at(-1), `✓ ${label}`);
  assert.deepEqual(notifications(), [ready]);

  await start();
  t.mock.timers.tick(29_999);
  await boundary("completed");
  await settle();
  assert.deepEqual(notifications(), [ready]);

  await start();
  runtime.session.setSessionName("Next");
  assert.equal(titles.at(-1), "… pi-packages · Next");
  await boundary("error");
  await settle();
  assert.equal(titles.at(-1), "! pi-packages · Next");
  assert.deepEqual(notifications(), [ready, failed]);
  await start();
  t.mock.timers.tick(30_000);
  await boundary("error");
  await settle(true);
  assert.equal(titles.at(-1), "pi-packages · Next");
  assert.deepEqual(notifications(), [ready, failed]);
  assert.equal(status.mock.callCount(), 0);
  t.mock.timers.reset();

  await runtime.newSession();
  assert.ok(!titles.at(-1)?.includes("Next"));
  const replacement = runtime.session.extensionRunner;
  await replacement.emit({ type: "agent_start" });
  assert.equal(titles.at(-1), "… pi-packages");
  // Use the TUI reload path so the old footer is detached before its context expires.
  await replacement.createCommandContext().reload();
  const current = runtime.session.extensionRunner;
  assert.notEqual(current, replacement);
  titles.length = 0;
  // Rebinding the same runner must replace, not accumulate, subscriptions.
  await runtime.session.bindExtensions({ mode: "tui" });
  await current.emit({ type: "agent_start" });
  await current.emit({ type: "agent_settled", aborted: true });
  await current.emit({ type: "session_shutdown", reason: "quit" });
  await current.emit({ type: "agent_start" });
  assert.deepEqual(titles, ["… pi-packages", "pi-packages"]);
});

test("ask reminders respect focus, form lifetime and session teardown", async (t) => {
  useRecordingTTY(t);
  const bus = createEventBus();
  const runtime = await createUiRuntime(t, bus);
  initTheme("dark");
  const { terminal, input, notifications } = createCaptureTerminal();
  const mode = new InteractiveMode(runtime, { terminal, tuiMode: "regular", verbose: false });
  await mode.init();
  t.after(() => mode.stop());
  const { session } = runtime;
  const runner = session.extensionRunner;
  t.mock.method(session.sessionManager, "getCwd", () =>
    join("private", "例;\u001b]52;c;payload\u0007\u202e子"),
  );
  await session.bindExtensions({ mode: "tui" });
  session.setSessionName("private session");
  await runner.emit({ type: "agent_start" });
  const ask = (open: boolean) => bus.emit(ASK_FORM, open);
  t.mock.timers.enable({ apis: ["setTimeout"] });

  ask(true);
  t.mock.timers.tick(4_999);
  ask(false);
  t.mock.timers.tick(10_000);
  assert.deepEqual(notifications(), []);

  ask(true);
  t.mock.timers.tick(4_999);
  ask(true);
  assert.deepEqual(notifications(), []);
  t.mock.timers.tick(1);
  const waiting = "\u001b]777;notify;例 子;Question waiting\u0007";
  assert.deepEqual(notifications(), [waiting]);
  t.mock.timers.tick(10_000);
  ask(false);

  ask(true);
  input("\u001b[I");
  t.mock.timers.tick(5_000);
  ask(false);
  await runner.emitBoundary({ type: "agent_before_settle", outcome: "error" }, emptyBoundary);
  await runner.emit({ type: "agent_settled", aborted: false });
  assert.deepEqual(notifications(), [waiting]);

  input("\u001b[O");
  await runner.emit({ type: "agent_start" });
  ask(true);
  t.mock.timers.tick(5_000);
  ask(false);
  ask(true);
  await runner.emit({ type: "session_shutdown", reason: "new" });
  t.mock.timers.tick(10_000);
  assert.deepEqual(notifications(), [waiting, waiting]);
});

test("conversation counts nested and direct operations once and preserves the scripts on expansion", async (t) => {
  const runtime = await createUiRuntime(t);
  const sm = runtime.session.sessionManager;
  for (const [id, names] of [
    ["empty", []],
    ["failed", []],
    ["nested", ["edit", "ask", "bash"]],
  ] as const) {
    sm.appendMessage(
      fauxAssistantMessage(fauxToolCall("codemode", { code: `store("${id}", 42)` }, { id }), {
        stopReason: "toolUse",
      }),
    );
    sm.appendMessage({
      role: "toolResult",
      toolName: "codemode",
      toolCallId: id,
      timestamp: 1,
      content: [{ type: "text", text: "private output" }],
      isError: id === "failed",
      details: {
        calls: names.map((name, index) => ({
          id: `${id}/${index}`,
          name,
          args: "{}",
          status: name === "bash" ? "error" : "ok",
        })),
        fullOutputPath: "private-path",
      },
    });
  }
  const { terminal, output, clear } = createCaptureTerminal();
  initTheme("dark");
  const mode = new InteractiveMode(runtime, { terminal, tuiMode: "regular", verbose: false });
  await mode.init();
  t.after(() => mode.stop());
  await t.waitFor(() => assert.match(output(), /└ edit ×2 · codemode failed · bash failed/u));
  assert.doesNotMatch(output(), /store\(|private output|truncated|script failed|· ask/u);
  clear();
  runtime.session.extensionRunner.getUIContext().setToolsExpanded(true);
  await t.waitFor(() =>
    assert.match(output(), /store\("empty"[\s\S]*store\("failed"[\s\S]*store\("nested"/u),
  );
});

test("an interrupted response contributes one outcome, not executions of unfinished tools", async (t) => {
  const runtime = await createUiRuntime(t);
  const { session } = runtime;
  const faux = fauxProvider();
  session.modelRuntime.registerNativeProvider(faux.provider);
  await session.setModel(faux.getModel());
  const { terminal, output, clear } = createCaptureTerminal();
  initTheme("dark");
  const mode = new InteractiveMode(runtime, { terminal, tuiMode: "regular", verbose: false });
  await mode.init();
  t.after(() => mode.stop());
  for (const reason of ["aborted", "error"] as const) {
    const code = `const neverRan = "${reason}";`;
    const reply = fauxAssistantMessage(
      [
        fauxToolCall("codemode", { code }, { id: `${reason}-script` }),
        fauxToolCall("read", { path: "never-read" }, { id: `${reason}-read` }),
      ],
      { stopReason: reason, errorMessage: "Interrupted generation" },
    );
    faux.setResponses([reply]);
    clear();
    await session.prompt(`Simulate ${reason}`);
    const label = reason === "aborted" ? "response cancelled" : "response failed";
    await t.waitFor(() => assert.ok(output().includes(`└ ${label}`), output()));
    assert.doesNotMatch(output(), /neverRan|never-read|Script failed|codemode failed|read failed/u);
  }
  clear();
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("codemode", { code: "truncatedCall()" }), {
      stopReason: "length",
    }),
    fauxAssistantMessage("Recovered"),
  ]);
  await session.prompt("Stop at the token limit");
  await t.waitFor(() => assert.match(output(), /Response was truncated[\s\S]*Recovered/u));
  assert.doesNotMatch(output(), /truncatedCall|codemode failed|Script failed/u);

  await session.extensionRunner.createCommandContext().reload();
  const ui = session.extensionRunner.getUIContext();
  clear();
  ui.setToolsExpanded(true);
  await t.waitFor(() =>
    assert.match(output(), /neverRan[\s\S]*never-read[\s\S]*Interrupted generation/u),
  );
  clear();
  ui.setToolsExpanded(false);
  await t.waitFor(() => assert.match(output(), /└ response cancelled[\s\S]*└ response failed/u));
  assert.doesNotMatch(output(), /neverRan|never-read|truncatedCall|Script failed|codemode failed/u);
});

test("ui groups tool activity, hides thinking and reuses statusline stats", async (t) => {
  const runtime = await createUiRuntime(t);
  const getEntriesSpy = t.mock.method(runtime.session.sessionManager, "getEntries");

  initTheme("dark");
  const { terminal, setColumns, clear, rawOutput, output } = createCaptureTerminal();
  const waitForOutput = async (predicate: (rendered: string) => boolean, timeoutMs = 2_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate(output())) {
      if (Date.now() >= deadline) assert.fail(`Timed out waiting for ui output:\n${output()}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return output();
  };

  const mode = new InteractiveMode(runtime, { terminal, tuiMode: "regular", verbose: false });
  await mode.init();
  t.after(() => mode.stop());
  const initialRendered = await waitForOutput(
    (text) => text.includes("~/projects/pi-packages") && text.includes("└ edit"),
  );
  assert.doesNotMatch(initialRendered, /Thinking\.\.\.|Check the current port\./u);
  // Collapsed by default on one self-rendered line: no diff lines and no expand-shortcut clutter.
  assert.equal(initialRendered.includes("const port = 8080;"), false);
  assert.equal(initialRendered.includes("to expand"), false);

  const capturedCtx = runtime.session.extensionRunner.createContext();
  // Toggling setToolsExpanded(true) reveals the full diff, and false collapses it again.
  clear();
  capturedCtx.ui.setToolsExpanded(true);
  await waitForOutput((text) => text.includes("const port = 8080;"));
  capturedCtx.ui.setToolsExpanded(false);

  getEntriesSpy.mock.resetCalls();
  clear();
  capturedCtx.ui.setStatus("background", "background: 1 running\u001b]52;c;YQ==\u0007");
  capturedCtx.ui.setStatus("subagents", "subagents: 2 running");
  capturedCtx.ui.setStatus("swarm", "swarm: 1 working");
  const rendered = await waitForOutput((text) =>
    text.includes(
      "~/projects/pi-packages · swarm: 1 working · subagents: 2 running · background: 1 running",
    ),
  );
  assert.equal(getEntriesSpy.mock.callCount(), 0);
  assert.equal(rawOutput().includes("\u001b]52;"), false);
  assert.ok(!rendered.includes("\nswarm: 1 working"));
  assert.equal(rendered.includes("(sub)"), false);

  // Full TUI visual/theme invalidations (ui.invalidate()), session renames, and narrow-width resizes keep O(1) CachedStats.
  runtime.session.sessionManager.appendSessionInfo("live-rename");
  clear();
  capturedCtx.ui.setStatus("subagents", "subagents: 2 active");
  await waitForOutput((text) => text.includes("• live-rename"));
  runtime.session.sessionManager.appendSessionInfo("");
  clear();
  capturedCtx.ui.setStatus("subagents", "subagents: 2 running");
  await waitForOutput(
    (text) => text.includes("subagents: 2 running") && !text.includes("• live-rename"),
  );
  // appendSessionInfo advances the session leaf, so reset getEntriesSpy after the first render at the new leaf.
  getEntriesSpy.mock.resetCalls();
  assert.deepEqual(capturedCtx.ui.setTheme("light"), { success: true });
  assert.deepEqual(capturedCtx.ui.setTheme("dark"), { success: true });
  setColumns(76);
  clear();
  capturedCtx.ui.setStatus("subagents", "subagents: 3 running");
  await waitForOutput((text) =>
    text.includes("…-packages · swarm: 1 working · subagents: 3 running · background: 1 running"),
  );
  assert.equal(getEntriesSpy.mock.callCount(), 0);

  // Side-branch entries followed by navigateTree back to current leaf refresh stats via session_tree.
  setColumns(140);
  const sm = runtime.session.sessionManager;
  const previousLeafId = sm.getLeafId();
  sm.appendMessage({ role: "user", content: "Check tree cache", timestamp: 4 });
  sm.appendUsage("subagent", "openai-codex", "gpt-6.3-astra", {
    input: 1_000,
    output: 200,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 1_200,
    cost: { input: 0.02, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.04 },
  });
  // Both manual and automatic compaction persist the same entry type.
  const first = sm.appendCompaction("Manual summary", null, 1_200);
  const second = sm.appendCompaction("Automatic summary", null, 1_500);
  assert.ok(previousLeafId);
  await runtime.session.navigateTree(previousLeafId);
  assert.equal(sm.getLeafId(), previousLeafId);
  clear();
  capturedCtx.ui.setStatus("swarm", "swarm: 2 working");
  const earlier = await waitForOutput(
    (text) => text.includes("swarm: 2 working") && text.includes("$0.040 · ↑1.1k ↓220"),
  );
  assert.doesNotMatch(earlier, /×/u);

  getEntriesSpy.mock.resetCalls();
  clear();
  capturedCtx.ui.setStatus("swarm", "swarm: 1 working");
  await waitForOutput((text) => text.includes("swarm: 1 working"));
  assert.equal(getEntriesSpy.mock.callCount(), 0);

  clear();
  await runtime.session.navigateTree(second);
  capturedCtx.ui.setStatus("swarm", "swarm: 2 working");
  await waitForOutput((text) => text.includes("(auto) ×2 · $0.040"));

  clear();
  sm.branchWithSummary(first, "Summary of the abandoned branch");
  capturedCtx.ui.setStatus("swarm", "swarm: 1 working");
  await waitForOutput((text) => text.includes("(auto) ×1 · $0.040"));

  clear();
  await runtime.session.extensionRunner.createCommandContext().reload();
  await waitForOutput((text) => text.includes("(auto) ×1 · $0.040"));
});
