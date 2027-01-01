import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import {
  type AssistantMessage,
  contentText,
  createAssistantMessageEventStream,
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall as call,
  getCurrentTools,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  createCodemodeExtension,
  type ExtensionContext,
  type ExtensionFactory,
  type ExtensionUIContext,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { mockInspector } from "../../../scripts/card-assertions.ts";
import { BtwStore, MAX_BTW_TOPICS } from "../src/store.ts";

const suite = resolve(import.meta.dirname, "../../..");

function gate() {
  let release = () => {};
  const ready = new Promise<void>((resolvePromise) => {
    release = resolvePromise;
  });
  return { ready, release };
}

async function harness(
  t: TestContext,
  options: {
    mode?: ExtensionContext["mode"];
    codemode?: boolean;
    blockImages?: boolean;
    contextWindow?: number;
    bindings?: KeybindingsManager;
    extensions?: ExtensionFactory[];
    interceptStream?: (
      model: Model<string>,
      context: TranscriptContext,
      opts: SimpleStreamOptions | undefined,
      next: () => ReturnType<
        NonNullable<ReturnType<typeof fauxProvider>["provider"]["streamSimple"]>
      >,
    ) => ReturnType<NonNullable<ReturnType<typeof fauxProvider>["provider"]["streamSimple"]>>;
  } = {},
) {
  initTheme("dark");
  const cwd = await mkdtemp(join(tmpdir(), "btw-suite-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const keys = [
    "HOME",
    "TMPDIR",
    "USERPROFILE",
    "PI_OFFLINE",
    "PI_CODING_AGENT_DIR",
    "PI_SUBAGENTS_CHILD",
    "PI_SWARM_WORKER",
  ];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    HOME: cwd,
    USERPROFILE: cwd,
    PI_OFFLINE: "1",
    PI_CODING_AGENT_DIR: cwd,
  });
  delete process.env.PI_SUBAGENTS_CHILD;
  delete process.env.PI_SWARM_WORKER;
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const faux = fauxProvider({
    models: [
      { id: "test", reasoning: true, contextWindow: options.contextWindow ?? 50_000 },
      { id: "alt", reasoning: true, contextWindow: options.contextWindow ?? 50_000 },
    ],
  });
  const calls: {
    modelId: string;
    context: TranscriptContext;
    options: SimpleStreamOptions | undefined;
  }[] = [];
  const stream = faux.provider.streamSimple;
  assert.ok(stream);
  faux.provider.streamSimple = (model, context, opts) => {
    calls.push({ modelId: model.id, context: structuredClone(context), options: opts });
    const next = () => stream(model, context, opts);
    return options.interceptStream ? options.interceptStream(model, context, opts, next) : next();
  };

  const view = mockInspector(options.bindings);
  const notices: { text: string; type: string | undefined }[] = [];
  const manager = SessionManager.inMemory(cwd);

  const runtime = await createAgentSessionRuntime(
    async ({ sessionManager }) => {
      const modelRuntime = await ModelRuntime.create({
        authPath: join(cwd, "auth.json"),
        modelsPath: join(cwd, "models.json"),
        modelsStorePath: join(cwd, "catalog.json"),
        refreshOnCreate: false,
        allowModelNetwork: false,
      });
      modelRuntime.registerNativeProvider(faux.provider);
      const services = await createAgentSessionServices({
        cwd,
        agentDir: cwd,
        modelRuntime,
        settingsManager: SettingsManager.inMemory({
          compaction: { enabled: true, reserveTokens: 6000, keepRecentTokens: 800 },
          images: { blockImages: options.blockImages ?? true, autoResize: false },
          retry: {
            enabled: false,
            provider: { timeoutMs: 12_345, maxRetries: 1, maxRetryDelayMs: 6789 },
          },
        }),
        resourceLoaderOptions: {
          additionalExtensionPaths: [suite],
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          extensionFactories: [
            ...(options.codemode ? [createCodemodeExtension({ mode: "only" })] : []),
            ...(options.extensions ?? []),
          ],
        },
      });
      const created = await createAgentSessionFromServices({
        services,
        sessionManager,
        model: faux.getModel("test") ?? faux.getModel(),
      });
      return { ...created, services, diagnostics: services.diagnostics };
    },
    { cwd, agentDir: cwd, sessionManager: manager },
  );
  t.after(() => runtime.dispose());
  assert.deepEqual(runtime.diagnostics, []);

  const mode = options.mode ?? "tui";
  const uiContext = {
    notify: (text: string, type?: "info" | "warning" | "error") => {
      notices.push({ text, type });
    },
    setStatus: () => {},
    setWidget: view.setWidget,
    setWorkingMessage: () => {},
    setTitle: () => {},
    setFooter: () => {},
    setEditorText: () => {},
    getEditorText: () => "",
  } as unknown as ExtensionUIContext;

  const { session } = runtime;
  await session.bindExtensions({ mode, uiContext });
  if (options.codemode) {
    session.setActiveToolsByName([...session.getActiveToolNames(), "codemode"]);
  }

  const btwUsages = () =>
    session.sessionManager
      .getEntries()
      .filter(
        (entry): entry is Extract<typeof entry, { type: "usage" }> =>
          entry.type === "usage" && entry.kind === "btw",
      );

  return {
    cwd,
    session,
    runtime,
    faux,
    calls,
    view,
    notices,
    uiContext,
    btwUsages,
  };
}

function assertWarmPrefix(
  live: { context: TranscriptContext; options: SimpleStreamOptions | undefined },
  side: { context: TranscriptContext; options: SimpleStreamOptions | undefined },
) {
  assert.deepEqual(
    side.context.messages.slice(0, live.context.messages.length),
    live.context.messages,
  );
  assert.equal(side.options?.toolChoice, live.options?.toolChoice);
  assert.equal(side.options?.sessionId, live.options?.sessionId);
  assert.equal(side.options?.reasoning, live.options?.reasoning);
  assert.equal(side.options?.timeoutMs, live.options?.timeoutMs);
  assert.equal(side.options?.maxRetries, live.options?.maxRetries);
  assert.equal(side.options?.maxRetryDelayMs, live.options?.maxRetryDelayMs);
  assert.equal(side.options?.disableContinuation, true);
  assert.equal(side.options?.transport, "sse");
}

test("BtwStore caps topics at 32 newest-first and aborts active requests on replacement or reset", () => {
  const store = new BtwStore();
  for (let i = 1; i <= MAX_BTW_TOPICS + 5; i++) {
    store.createTopic(`Q${i}`, `<btw>Q${i}</btw>`, i);
  }
  assert.equal(store.topics.length, MAX_BTW_TOPICS);
  assert.equal(store.topics[0]?.turns[0]?.question, `Q${MAX_BTW_TOPICS + 5}`);
  assert.equal(store.topics.at(-1)?.turns[0]?.question, "Q6");

  const first = store.beginRequest();
  const second = store.beginRequest();
  assert.equal(first.signal.aborted, true);
  assert.equal(second.signal.aborted, false);
  store.reset();
  assert.equal(second.signal.aborted, true);
  assert.equal(store.topics.length, 0);
});

test("non-TUI modes notify and bare /btw prints usage when history is empty", async (t) => {
  for (const mode of ["rpc", "print", "json"] as const) {
    const { session, notices, calls } = await harness(t, { mode });
    await session.prompt("/btw Does this run?");
    assert.equal(calls.length, 0);
    assert.deepEqual(notices, [
      { text: "/btw is only available in interactive TUI mode.", type: "warning" },
    ]);
  }

  const { session, notices, calls } = await harness(t, { mode: "tui" });
  await session.prompt("/btw   ");
  assert.equal(calls.length, 0);
  assert.deepEqual(notices, [{ text: "Usage: /btw <question>", type: "info" }]);
});

test("/btw reuses the live warm prefix before and after handoff compaction without mutating conversation history", async (t) => {
  const { cwd, session, faux, calls, view, btwUsages } = await harness(t);
  await writeFile(join(cwd, "alpha.txt"), "alpha-value\n");

  faux.setResponses([
    reply([call("read", { path: "alpha.txt" })], { stopReason: "toolUse" }),
    reply("First main turn read alpha.txt. ".repeat(300)),
    reply("Recent main turn work. ".repeat(300)),
  ]);
  await session.prompt("Inspect alpha.txt");
  await session.prompt("Continue working on alpha.txt");
  const mainMessageCount = session.messages.length;
  const liveBefore = calls.at(-1);
  assert.ok(liveBefore);

  faux.setResponses([
    reply([fauxThinking("Internal reasoning hidden from body"), fauxText("**Alpha** is ready.")]),
  ]);
  const inspecting = session.prompt("/btw Summarize alpha");
  await t.waitFor(() => assert.match(view.render(), /Alpha is ready\./u));
  const rendered = view.render();
  assert.match(rendered, /› Summarize alpha\nAlpha is ready\./u);
  assert.doesNotMatch(rendered, /Internal reasoning/u);

  const sideBefore = calls.at(-1);
  assert.ok(sideBefore);
  assertWarmPrefix(liveBefore, sideBefore);
  view.key("\u001b");
  await inspecting;
  assert.equal(session.messages.length, mainMessageCount);
  assert.equal(btwUsages().length, 1);

  // Trigger handoff compaction, run a post-compaction main turn, then verify /btw replays <handoff>.
  const handoffText = "## Goal\nMaintain alpha.txt.\n\n## Next Steps\nVerify handoff replay.";
  faux.setResponses([reply(handoffText), reply("Post-handoff main reply.")]);
  await session.compact();
  await session.prompt("Continue after handoff");
  const liveAfterHandoff = calls.at(-1);
  assert.ok(liveAfterHandoff);

  faux.setResponses([reply("Side answer after handoff.")]);
  const afterInspect = session.prompt("/btw Check post-handoff prefix");
  await t.waitFor(() => assert.match(view.render(), /Side answer after handoff\./u));
  const sideAfterHandoff = calls.at(-1);
  assert.ok(sideAfterHandoff);
  assertWarmPrefix(liveAfterHandoff, sideAfterHandoff);
  assert.ok(
    sideAfterHandoff.context.messages.some(
      (msg) => msg.role === "user" && contentText(msg.content).includes("<handoff>"),
    ),
  );
  view.key("\u001b");
  await afterInspect;
});

test("/btw runs unbounded read-only tool rounds, refuses write/shell tools, respects codemode hidden tools, and works on empty sessions and virtual models", async (t) => {
  let virtualCalls = 0;
  const { cwd, session, faux, view, btwUsages } = await harness(t);
  session.modelRuntime.registerVirtualModel({
    provider: "router",
    id: "auto",
    name: "Auto",
    contextWindow: 50_000,
    route: () => {
      virtualCalls++;
      return { model: faux.getModel("test") ?? faux.getModel(), thinkingLevel: "off" };
    },
  });
  const virtualModel = session.modelRuntime.getModel("router", "auto");
  assert.ok(virtualModel);
  await session.setModel(virtualModel);

  await mkdir(join(cwd, "notes"));
  for (let i = 1; i <= 6; i++) {
    await writeFile(join(cwd, "notes", `step-${i}.txt`), `content-${i}`);
  }

  // Empty session (0 main turns): run 6 consecutive read-only rounds + 1 forbidden bash call + final answer = 8 LLM rounds.
  faux.setResponses([
    reply([fauxText("Checking files."), call("ls", { path: "notes" })], { stopReason: "toolUse" }),
    reply([call("find", { pattern: "*.txt", path: "notes" })], { stopReason: "toolUse" }),
    reply([call("grep", { pattern: "content-3", path: "notes" })], { stopReason: "toolUse" }),
    reply([call("read", { path: "notes/step-1.txt" })], { stopReason: "toolUse" }),
    reply([call("read", { path: "notes/step-5.txt" })], { stopReason: "toolUse" }),
    reply([call("read", { path: "notes/step-6.txt" })], { stopReason: "toolUse" }),
    reply([call("bash", { command: "rm -rf notes" })], { stopReason: "toolUse" }),
    (context) => {
      const refusal = context.messages.findLast((msg) => msg.role === "toolResult");
      assert.ok(refusal && refusal.role === "toolResult");
      assert.equal(refusal.isError, true);
      assert.match(contentText(refusal.content), /Tool "bash" is unavailable in \/btw/u);
      return reply("Found content-1, content-5, and content-6 safely.");
    },
  ]);

  const inspecting = session.prompt("/btw Inspect all six notes");
  await t.waitFor(() =>
    assert.match(
      view.render(),
      /Checking files\.\n\nFound content-1, content-5, and content-6 safely\./u,
    ),
  );
  // Minimalist panel body never renders tool call lines.
  assert.doesNotMatch(view.render(), /notes\/step-1\.txt|rm -rf/u);
  assert.equal(virtualCalls, 8);
  assert.equal(btwUsages().length, 8);
  assert.equal(session.messages.length, 0);
  view.key("\u001b");
  await inspecting;

  // In codemode-only sessions, read/grep/find/ls are hidden from declared tools; /btw preserves the warm prefix and refuses read.
  const codemode = await harness(t, { codemode: true });
  await writeFile(join(codemode.cwd, "secret.txt"), "top-secret");
  codemode.faux.setResponses([reply("Codemode ready.")]);
  await codemode.session.prompt("Hello");
  const liveCodemode = codemode.calls.at(-1);
  assert.ok(liveCodemode);

  codemode.faux.setResponses([
    reply([call("read", { path: "secret.txt" })], { stopReason: "toolUse" }),
    (context) => {
      const declared = getCurrentTools(context.messages).map((tool) => tool.name);
      assert.ok(declared.includes("codemode"));
      for (const hidden of ["read", "grep", "find", "ls"]) {
        assert.equal(declared.includes(hidden), false);
      }
      const refusal = context.messages.findLast((msg) => msg.role === "toolResult");
      assert.ok(refusal && refusal.role === "toolResult" && refusal.isError);
      return reply("Answered from context without hidden tools.");
    },
  ]);
  const codemodeBtw = codemode.session.prompt("/btw Try reading secret.txt");
  await t.waitFor(() =>
    assert.match(codemode.view.render(), /Answered from context without hidden tools\./u),
  );
  const sideCodemode = codemode.calls.at(-2);
  assert.ok(sideCodemode);
  assertWarmPrefix(liveCodemode, sideCodemode);
  codemode.view.key("\u001b");
  await codemodeBtw;
});

test("/btw attaches <in_flight_response> while the main turn streams and Esc does not interrupt the main turn", async (t) => {
  const mainChunked = gate();
  const finishMain = gate();
  t.after(() => finishMain.release());
  let streamCount = 0;

  const { session, faux, calls, view } = await harness(t, {
    interceptStream: (model, _context, _opts, next) => {
      streamCount++;
      if (streamCount !== 1) return next();
      const stream = createAssistantMessageEventStream();
      const partial: AssistantMessage = {
        role: "assistant",
        content: [{ type: "text", text: "Refactoring the parser module now..." }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 10,
          output: 6,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 16,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: Date.now(),
      };
      queueMicrotask(async () => {
        stream.push({ type: "start", partial: { ...partial, content: [] } });
        stream.push({ type: "text_start", contentIndex: 0, partial });
        stream.push({
          type: "text_delta",
          contentIndex: 0,
          delta: "Refactoring the parser module now...",
          partial,
        });
        await finishMain.ready;
        stream.push({
          type: "text_end",
          contentIndex: 0,
          content: contentText(partial.content),
          partial,
        });
        stream.push({ type: "done", reason: "stop", message: partial });
      });
      return stream;
    },
  });

  const unsubscribe = session.subscribe((event) => {
    if (event.type === "message_update") mainChunked.release();
  });
  t.after(unsubscribe);

  faux.setResponses([reply("Working on the parser refactor.")]);
  const mainTurn = session.prompt("Refactor parser");
  await mainChunked.ready;
  assert.equal(session.isIdle, false);

  const sideTurn = session.prompt("/btw What are you doing right now?");
  await t.waitFor(() => assert.match(view.render(), /Working on the parser refactor\./u));

  const sideCall = calls[1];
  assert.ok(sideCall);
  const lastUser = sideCall.context.messages.at(-1);
  assert.ok(lastUser && lastUser.role === "user");
  assert.match(
    contentText(lastUser.content),
    /<in_flight_response>\nRefactoring the parser module now\.\.\.\n<\/in_flight_response>/u,
  );

  // Dismissing /btw with Escape closes only the panel; the main turn finishes intact.
  view.key("\u001b");
  await sideTurn;
  assert.equal(session.isIdle, false);
  finishMain.release();
  await mainTurn;
  assert.equal(session.getLastAssistantText(), "Refactoring the parser module now...");
});

test("/btw supports follow-up full replay, post-cancel and model-switch fallback, history navigation, and session reset", async (t) => {
  const cancelGate = gate();
  const releaseCancelStream = gate();
  t.after(() => releaseCancelStream.release());
  let pauseNextBtw = false;

  const bindings = new KeybindingsManager(TUI_KEYBINDINGS, {
    "tui.select.up": "k",
    "tui.select.down": "j",
    "tui.select.confirm": "v",
    "tui.select.cancel": "q",
  });

  const { cwd, session, runtime, faux, calls, view, uiContext } = await harness(t, {
    bindings,
    interceptStream: (model, _context, opts, next) => {
      if (!pauseNextBtw) return next();
      pauseNextBtw = false;
      const stream = createAssistantMessageEventStream();
      const partial: AssistantMessage = {
        role: "assistant",
        content: [{ type: "text", text: "Partial before cancel" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 5,
          output: 3,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 8,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "aborted",
        timestamp: Date.now(),
      };
      queueMicrotask(async () => {
        stream.push({ type: "start", partial: { ...partial, content: [] } });
        stream.push({ type: "text_start", contentIndex: 0, partial });
        stream.push({
          type: "text_delta",
          contentIndex: 0,
          delta: "Partial before cancel",
          partial,
        });
        cancelGate.release();
        await Promise.race([
          releaseCancelStream.ready,
          new Promise<void>((r) =>
            opts?.signal?.addEventListener("abort", () => r(), { once: true }),
          ),
        ]);
        stream.push({ type: "error", reason: "aborted", error: partial });
      });
      return stream;
    },
  });

  await writeFile(join(cwd, "config.json"), '{"port":8080}');

  // Turn 1 uses `read` and completes cleanly.
  faux.setResponses([
    reply([call("read", { path: "config.json" })], { stopReason: "toolUse" }),
    reply("Port is 8080."),
  ]);
  const firstOpen = session.prompt("/btw What port is configured?");
  await t.waitFor(() => assert.match(view.render(), /Port is 8080\./u));

  // Follow-up 1 (`f` opens Input with IME CURSOR_MARKER; typing "q" types into Input rather than closing!).
  faux.setResponses([reply("Yes, 8080 from config.json.")]);
  view.key("f");
  const rawComposer = view.panel()?.render(80).join("\n") ?? "";
  assert.ok(rawComposer.includes(CURSOR_MARKER));
  // Escape closes composer without closing detail view.
  view.key("\u001b");
  assert.match(view.render(), /f\/v follow up/u);

  // Re-open composer with confirm key `v`, include letter `q` in the question, and submit with Enter.
  view.key("v");
  for (const ch of "Is quite 8080?") view.key(ch);
  view.key("\r");
  await t.waitFor(() => assert.match(view.render(), /Yes, 8080 from config\.json\./u));

  // Verify Follow-up 1 replayed Turn 1's full tool transcript (including toolResult for config.json).
  const followUp1Call = calls.at(-1);
  assert.ok(followUp1Call);
  assert.ok(
    followUp1Call.context.messages.some(
      (msg) => msg.role === "toolResult" && contentText(msg.content).includes("8080"),
    ),
  );

  // Follow-up 2 streams partial text and gets cancelled with `q` (remapped cancel); partial text stays visible!
  pauseNextBtw = true;
  view.key("f");
  for (const ch of "Stream and cancel") view.key(ch);
  view.key("\r");
  await cancelGate.ready;
  await t.waitFor(() =>
    assert.match(view.render(), /BTW ─+ Responding…[\s\S]*Partial before cancel/u),
  );
  view.key("q");
  releaseCancelStream.release();
  await t.waitFor(() => assert.match(view.render(), /BTW ─+ cancelled/u));
  assert.match(view.render(), /Partial before cancel/u);

  // Follow-up 3 after cancellation must fall back to visible Q/A text pairs (no toolResult replay).
  faux.setResponses([reply("Recovered after cancel.")]);
  view.key("f");
  for (const ch of "Continue after cancel") view.key(ch);
  view.key("\r");
  await t.waitFor(() => assert.match(view.render(), /Recovered after cancel\./u));
  const followUp3Call = calls.at(-1);
  assert.ok(followUp3Call);
  assert.equal(
    followUp3Call.context.messages.some((msg) => msg.role === "toolResult"),
    false,
  );
  assert.ok(
    followUp3Call.context.messages.some(
      (msg) => msg.role === "assistant" && contentText(msg.content) === "Partial before cancel",
    ),
  );

  // Switching to another model also falls back cleanly to visible Q/A pairs.
  const altModel = faux.getModel("alt");
  assert.ok(altModel);
  await session.setModel(altModel);
  faux.setResponses([
    reply([call("read", { path: "config.json" })], { stopReason: "toolUse" }),
    reply("Read on alt."),
  ]);
  view.key("f");
  for (const ch of "Read again on alt") view.key(ch);
  view.key("\r");
  await t.waitFor(() => assert.match(view.render(), /Read on alt\./u));
  await session.setModel(faux.getModel("test") ?? faux.getModel());
  faux.setResponses([reply("Back on test model.")]);
  view.key("f");
  for (const ch of "Back to test") view.key(ch);
  view.key("\r");
  await t.waitFor(() => assert.match(view.render(), /Back on test model\./u));
  const switchedCall = calls.at(-1);
  assert.ok(switchedCall);
  assert.equal(switchedCall.modelId, "test");
  assert.equal(
    switchedCall.context.messages.some((msg) => msg.role === "toolResult"),
    false,
  );

  // Close direct /btw <question> panel with single `q`.
  view.key("q");
  await firstOpen;
  assert.equal(view.counts().closed, 1);

  // Ask a second topic, close it, then open bare `/btw` history list (newest-first).
  faux.setResponses([reply("Second topic answer.")]);
  const secondOpen = session.prompt("/btw Second topic question");
  await t.waitFor(() => assert.match(view.render(), /Second topic answer\./u));
  view.key("q");
  await secondOpen;

  const historyOpen = session.prompt("/btw");
  await t.waitFor(() => assert.match(view.render(), /BTW ─+ 2 topics/u));
  assert.match(view.render(), /› Second topic question[\s\S]*What port is configured\?/u);
  view.key("j");
  assert.match(view.render(), /› What port is configured\? +6 turns/u);
  view.key("v");
  assert.match(view.render(), /q back · f\/v follow up/u);
  view.key("q");
  assert.match(view.render(), /BTW ─+ 2 topics/u);

  // Starting a new session resets in-memory BTW history and dismisses the open inspector.
  await runtime.newSession();
  await runtime.session.bindExtensions({ mode: "tui", uiContext });
  await historyOpen;
  await runtime.session.prompt("/btw");
  assert.equal(view.panel(), undefined);
});
