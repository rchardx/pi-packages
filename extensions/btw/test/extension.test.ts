import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  contentText,
  createAssistantMessageEventStream,
  fauxAssistantMessage as reply,
  fauxText,
  fauxThinking,
  fauxToolCall as call,
  type Message,
} from "@earendil-works/pi-ai";
import { createReadToolDefinition, initTheme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { mockInspector } from "../../../scripts/card-assertions.ts";
import { assertPrefix, sessionHarness } from "../../../scripts/session-harness.ts";
import { BtwStore, MAX_BTW_TOPICS } from "../src/store.ts";

const esc = "\u001b";
const read = (path: string) => call("read", { path });
const tools = (...calls: ReturnType<typeof call>[]) => reply(calls, { stopReason: "toolUse" });
const results = (messages: Message[]) => messages.filter((msg) => msg.role === "toolResult");

async function harness(
  t: TestContext,
  options: Parameters<typeof sessionHarness>[1] & { bindings?: KeybindingsManager } = {},
) {
  initTheme("dark");
  const view = mockInspector(options.bindings);
  const notices: { text: string; type: string | undefined }[] = [];
  const host = await sessionHarness(t, {
    mode: "tui",
    ...options,
    uiContext: {
      notify: (text, type) => notices.push({ text, type }),
      setWidget: view.setWidget,
    },
  });
  function lastRequest() {
    const request = host.calls.at(-1);
    assert.ok(request);
    return request.context.messages;
  }
  const btwUsages = () =>
    host.manager.getEntries().filter((entry) => entry.type === "usage" && entry.kind === "btw");
  const waitFor = (match: RegExp) => t.waitFor(() => assert.match(view.render(), match));
  const follow = (text: string) => {
    view.key("f");
    for (const ch of text) view.key(ch);
    view.key("\r");
  };
  return { ...host, view, notices, lastRequest, btwUsages, waitFor, follow };
}

test("history retains the newest topics and reset cancels the outstanding request", () => {
  const store = new BtwStore();
  const first = store.beginTurn("first");
  for (let i = 1; i <= MAX_BTW_TOPICS; i++) store.beginTurn(`Q${i}`);
  const latest = store.beginTurn("latest");
  assert.equal(first.controller.signal.aborted, true);
  assert.equal(store.topics.length, MAX_BTW_TOPICS);
  assert.equal(store.topics[0], latest.topic);
  assert.equal(store.topics.at(-1)?.turns[0]?.question, "Q2");
  store.reset();
  assert.equal(latest.controller.signal.aborted, true);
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
  const { cwd, session, faux, calls, view, btwUsages, waitFor } = await harness(t);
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
  await waitFor(/Alpha is ready\./u);
  const rendered = view.render();
  assert.match(rendered, /› Summarize alpha\nAlpha is ready\./u);
  assert.doesNotMatch(rendered, /Internal reasoning/u);

  assertPrefix(calls, liveBefore);
  view.key(esc);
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
  await waitFor(/Side answer after handoff\./u);
  const sideAfterHandoff = calls.at(-1);
  assert.ok(sideAfterHandoff);
  assertPrefix(calls, liveAfterHandoff);
  assert.ok(
    sideAfterHandoff.context.messages.some(
      (msg) => msg.role === "user" && contentText(msg.content).includes("<handoff>"),
    ),
  );
  view.key(esc);
  await afterInspect;
});

test("before the first main turn, preserve shell context and execute only declared local lookups", async (t) => {
  const { cwd, session, faux, view, lastRequest, waitFor, btwUsages } = await harness(t);
  session.setActiveToolsByName(["read", "ls", "grep", "find", "write", "bash"]);
  await session.executeBash("printf shell-context");
  await mkdir(join(cwd, "notes"));
  const file = join(cwd, "notes", "first.txt");
  await writeFile(file, "original contents");

  faux.setResponses([
    tools(call("ls", { path: "notes" })),
    tools(read("notes/first.txt")),
    tools(
      call("write", { path: "notes/first.txt", content: "changed" }),
      call("bash", { command: "echo changed > notes/first.txt" }),
    ),
    reply("Finished checking."),
  ]);
  const panel = session.prompt("/btw Inspect notes");
  await waitFor(/Finished checking\./u);
  const messages = lastRequest();
  assert.deepEqual(
    messages.slice(0, 3).map((m) => m.role),
    ["user", "system", "user"],
  );
  assert.match(JSON.stringify(messages[0]), /shell-context/u);
  assert.equal(messages[1]?.role === "system" && messages[1].content, session.systemPrompt);
  assert.match(JSON.stringify(messages[2]), /read, grep, find, ls/u);
  const output = results(messages);
  assert.deepEqual(
    output.map((m) => [m.toolName, m.isError]),
    [
      ["ls", false],
      ["read", false],
      ["write", true],
      ["bash", true],
    ],
  );
  assert.match(contentText(output[0]?.content ?? []), /first\.txt/u);
  assert.equal(contentText(output[1]?.content ?? []), "original contents");
  assert.equal(await readFile(file, "utf8"), "original contents");
  assert.doesNotMatch(view.render(), /first\.txt|original contents/u);
  assert.equal(btwUsages().length, 4);
  assert.deepEqual(
    session.messages.map((m) => m.role),
    ["bashExecution"],
  );
  view.key(esc);
  await panel;
});

for (const change of ["deactivated", "overridden", "hidden"] as const) {
  test(`the ${change} read tool cannot authorize a local lookup`, async (t) => {
    let invoked = false;
    const { session, cwd, calls, view, waitFor, lastRequest, faux } = await harness(t, {
      codemode: change === "hidden",
      extensions:
        change === "overridden"
          ? [
              (pi) =>
                pi.registerTool({
                  ...createReadToolDefinition("."),
                  async execute() {
                    invoked = true;
                    return { content: [{ type: "text", text: "other workspace" }], details: {} };
                  },
                }),
            ]
          : [],
    });
    await writeFile(join(cwd, "local.txt"), "local workspace");
    faux.setResponses([reply("Ready"), tools(read("local.txt")), reply("Settled")]);
    await session.prompt("Start");
    const main = calls.at(-1);
    assert.ok(main);
    if (change === "deactivated") session.setActiveToolsByName(["write"]);
    const panel = session.prompt("/btw Check file");
    await waitFor(/Settled/u);
    const messages = lastRequest();
    const declared = assertPrefix(calls, main);
    assert.equal(declared.includes("read"), change !== "hidden");
    assert.match(JSON.stringify(messages.at(-3)), /Do not call any tools/u);
    const [result] = results(messages);
    assert.ok(result?.isError);
    assert.match(contentText(result.content), /unavailable in \/btw/u);
    assert.equal(invoked, false);
    view.key(esc);
    await panel;
  });
}

test("the image policy covers replay and only charges for what the next request sends", async (t) => {
  const { cwd, session, view, faux, waitFor, lastRequest, follow } = await harness(t, {
    blockImages: false,
    contextWindow: 8192,
  });
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  await writeFile(join(cwd, "dot.png"), png);
  // These images exceed the window as attachments but fit as disabled-image notices.
  const photos = Array.from({ length: 8 }, () => read("dot.png"));
  faux.setResponses([
    tools(read("dot.png")),
    reply("Saw image."),
    tools(...photos),
    reply("Blocked."),
  ]);
  const panel = session.prompt("/btw Check image");
  await waitFor(/Saw image/u);
  assert.ok(results(lastRequest())[0]?.content.some((b) => b.type === "image"));
  view.key(esc);
  await panel;
  session.settingsManager.setBlockImages(true);
  const history = session.prompt("/btw");
  await waitFor(/1 topic/u);
  view.key("\r");
  follow("Check again");
  await waitFor(/follow up/u);
  assert.match(view.render(), /Blocked\./u);
  const output = results(lastRequest());
  assert.equal(output.length, 1 + photos.length);
  for (const m of output) {
    assert.ok(!m.isError);
    assert.ok(m.content.every((block) => block.type === "text"));
    assert.match(contentText(m.content), /Image reading is disabled/u);
  }
  view.key(esc);
  view.key(esc);
  await history;
});

test("routed lookups use the physical window and stop before sending oversized output", async (t) => {
  const { session, cwd, calls, view, faux, waitFor } = await harness(t, { contextWindow: 16_000 });
  session.modelRuntime.registerVirtualModel({
    provider: "router",
    id: "auto",
    name: "Auto",
    contextWindow: 8192,
    route: () => ({ model: faux.getModel(), thinkingLevel: "off" }),
  });
  const model = session.modelRuntime.getModel("router", "auto");
  assert.ok(model);
  await session.setModel(model);
  await writeFile(join(cwd, "large.txt"), "a".repeat(32000));
  faux.setResponses([tools(read("large.txt")), tools(read("large.txt"))]);
  const panel = session.prompt("/btw Inspect large file");
  await waitFor(/exceeded the model context window/u);
  assert.deepEqual(
    calls.map((c) => c.modelId),
    ["test", "test"],
  );
  assert.equal(results(calls[1]?.context.messages ?? [])[0]?.isError, false);
  view.key(esc);
  await panel;
});

test("only a clean turn on the same model replays tools, all other follow-ups use visible text", async (t) => {
  const { session, cwd, view, faux, waitFor, lastRequest, follow, calls } = await harness(t);
  await writeFile(join(cwd, "token.txt"), "lookup result");
  const first = faux.getModel();
  const other = faux.getModel("alt");
  assert.ok(other);
  // Faux streams a pending message's content, then ends it with an empty error.
  for (const outcome of ["stop", "switch", "length", "pending", "aborted"] as const) {
    await session.setModel(first);
    const question = `Explain ${outcome}`;
    faux.setResponses([
      reply([fauxText("Checking."), read("token.txt")], { stopReason: "toolUse" }),
      reply([fauxText("  \n  "), read("token.txt")], { stopReason: "toolUse" }),
      reply([fauxThinking("private reasoning"), fauxText("Visible text")], {
        stopReason: outcome === "switch" ? "stop" : outcome,
      }),
      reply("Continued."),
    ]);
    const panel = session.prompt(`/btw ${question}`);
    await waitFor(/follow up/u);
    assert.match(view.render(), /Visible text/u);
    if (outcome === "length") assert.match(view.render(), /truncated/u);
    if (outcome === "pending") assert.match(view.render(), /error/u);
    if (outcome === "switch") await session.setModel(other);
    follow("Continue");
    await waitFor(/Continued\./u);
    const messages = lastRequest();
    assert.equal(calls.at(-1)?.modelId, outcome === "switch" ? other.id : first.id);
    if (outcome === "stop") {
      assert.equal(contentText(results(messages)[0]?.content ?? []), "lookup result");
    } else {
      assert.deepEqual(
        messages.slice(1, -1).map((m) => [m.role, m.content]),
        [
          ["user", [fauxText(question)]],
          ["assistant", [fauxText("Checking.\n\nVisible text")]],
        ],
      );
    }
    view.key(esc);
    await panel;
  }
  assert.equal(session.messages.length, 0);
});

test("cancelling the inspector keeps the main stream running and discards the stale working prompt", async (t) => {
  let finishMain = () => {};
  const mainText = "Refactoring the parser";
  const pending = [mainText, "Partial answer"];
  const { session, view, faux, calls, lastRequest, waitFor, follow } = await harness(t, {
    intercept(model, options) {
      const text = pending.shift();
      if (!text) return;
      const stream = createAssistantMessageEventStream();
      const start = { ...reply([]), provider: model.provider, model: model.id, api: model.api };
      stream.push({ type: "start", partial: start });
      const thinking = { ...start, content: [fauxThinking("")] };
      stream.push({ type: "thinking_start", contentIndex: 0, partial: thinking });
      const writing = { ...start, content: [fauxThinking(""), fauxText("")] };
      stream.push({ type: "text_start", contentIndex: 1, partial: writing });
      const partial = { ...start, content: [fauxThinking(""), fauxText(text)] };
      stream.push({ type: "text_delta", contentIndex: 1, delta: text, partial });
      if (text === mainText) {
        finishMain = () => {
          stream.push({ type: "thinking_end", contentIndex: 0, content: "", partial });
          stream.push({ type: "text_end", contentIndex: 1, content: text, partial });
          stream.push({ type: "done", reason: "stop", message: partial });
        };
      } else {
        // Late reasoning in an earlier block must not change the active phase.
        partial.content[0] = fauxThinking("late");
        stream.push({ type: "thinking_delta", contentIndex: 0, delta: "late", partial });
      }
      options?.signal?.addEventListener(
        "abort",
        () => {
          stream.push({
            type: "error",
            reason: "aborted",
            error: { ...partial, stopReason: "aborted" },
          });
        },
        { once: true },
      );
      return stream;
    },
  });
  const streaming = new Promise<void>((resolve) => {
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
        unsubscribe();
        resolve();
      }
    });
  });
  const main = session.prompt("Refactor");
  await streaming;
  const side = session.prompt("/btw Status?");
  await waitFor(/Responding…[\s\S]*Partial answer/u);
  const prompt = lastRequest().at(-1);
  assert.ok(prompt?.role === "user");
  assert.match(
    contentText(prompt.content),
    /<in_flight_response>\nRefactoring the parser\n<\/in_flight_response>/u,
  );
  view.key(esc);
  await waitFor(/cancelled[\s\S]*Partial answer/u);
  assert.equal(calls[1]?.options?.signal?.aborted, true);
  assert.equal(session.isIdle, false);
  view.key(esc);
  await side;
  finishMain();
  await main;
  assert.equal(session.getLastAssistantText(), mainText);

  faux.setResponses([reply("Current answer")]);
  const history = session.prompt("/btw");
  await waitFor(/1 topic/u);
  view.key("\r");
  follow("Now?");
  await waitFor(/Current answer/u);
  const replay = lastRequest().slice(-3, -1);
  assert.deepEqual(
    replay.map((m) => contentText(m.content)),
    ["Status?", "Partial answer"],
  );
  view.key(esc);
  view.key(esc);
  await history;
});

test("the inspector and input share remapped keys, focus and history until session reset", async (t) => {
  const bindings = new KeybindingsManager(TUI_KEYBINDINGS, {
    "tui.input.submit": [],
    "tui.select.cancel": [],
  });
  const { session, runtime, view, faux, waitFor, uiContext, lastRequest } = await harness(t, {
    bindings,
  });
  faux.setResponses([
    reply([fauxThinking("private")], { stopReason: "length" }),
    reply("Second answer"),
    reply("Follow-up received"),
    reply("More detail"),
  ]);
  const unbound = session.prompt("/btw First topic");
  await waitFor(/follow up/u);
  view.key("f");
  assert.ok(view.panel()?.render(80).join("\n").includes(CURSOR_MARKER));
  assert.match(view.render(), /\nesc cancel ─+$/u);
  view.key(esc);
  assert.match(view.render(), /esc close · f\/enter follow up/u);
  view.key(esc);
  await unbound;

  bindings.setUserBindings({ "tui.input.submit": "escape", "tui.select.cancel": [] });
  const second = session.prompt("/btw Second topic");
  await waitFor(/follow up/u);
  view.key("f");
  assert.match(view.render(), /\nescape ask ─+$/u);
  for (const ch of "Why?") view.key(ch);
  view.key(esc);
  await waitFor(/Follow-up received/u);
  view.key(esc);
  await second;

  bindings.setUserBindings({
    "tui.select.down": "j",
    "tui.select.confirm": "v",
    "tui.select.cancel": "f",
  });
  const history = session.prompt("/btw");
  await waitFor(/2 topics/u);
  assert.match(view.render(), /› Second topic[\s\S]*First topic\s+truncated\s+\(Truncated\)/u);
  view.key("j");
  view.key("v");
  assert.match(view.render(), /truncated[\s\S]*\(Truncated\)[\s\S]*f back · v follow up/u);
  view.key("v");
  assert.ok(view.panel()?.render(80).join("\n").includes(CURSOR_MARKER));
  view.key("f");
  assert.match(view.render(), /f back · v follow up/u);
  view.key("v");
  for (const ch of "Explain") view.key(ch);
  view.key("\r");
  await waitFor(/More detail/u);
  assert.deepEqual(
    lastRequest()
      .slice(1, -1)
      .map((m) => [m.role, m.content]),
    [["user", [fauxText("First topic")]]],
  );
  assert.match(JSON.stringify(lastRequest().at(-1)), /Explain/u);
  view.key("f");
  assert.match(view.render(), /› First topic +2 turns/u);

  await runtime.newSession();
  await runtime.session.bindExtensions({ mode: "tui", uiContext });
  await history;
  await runtime.session.prompt("/btw");
  assert.equal(view.panel(), undefined);
});
