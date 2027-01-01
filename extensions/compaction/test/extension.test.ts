import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import {
  type AssistantMessage,
  contentText,
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxText,
  fauxToolCall as call,
  getCurrentTools,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  convertToLlm,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  createCodemodeExtension,
  type ExtensionContext,
  type ExtensionFactory,
  type TurnEndEvent,
  getLatestCompactionEntry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { shake } from "../src/shake.ts";

const suite = resolve(import.meta.dirname, "../../..");
const handoff = "## Goal\nFinish the migration.\n\n## Next Steps\nCheck the schema.";
const tail = reply("Recent work. ".repeat(300));
const read = (path: string) => call("read", { path });
const tools = (...calls: ReturnType<typeof call>[]) => reply(calls, { stopReason: "toolUse" });
const log = (name: string, width = 96) =>
  Array.from({ length: 400 }, (_, i) =>
    i >= 20 && i < 35
      ? `Warning: deprecated flag ${i} ${"x".repeat(width)}`
      : i === 340
        ? "Error: expected one migration"
        : `${name} ${i} ${"x".repeat(width)}`,
  ).join("\n");

async function harness(
  t: TestContext,
  options: {
    mode?: ExtensionContext["mode"];
    codemode?: boolean;
    persisted?: boolean;
    contextWindow?: number;
    extensions?: ExtensionFactory[];
  } = {},
) {
  const cwd = await mkdtemp(join(tmpdir(), "compaction-suite-"));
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
    models: [{ id: "test", reasoning: true, contextWindow: options.contextWindow ?? 50_000 }],
  });
  const calls: { context: TranscriptContext; options: SimpleStreamOptions | undefined }[] = [];
  const stream = faux.provider.streamSimple;
  assert.ok(stream);
  faux.provider.streamSimple = (model, context, opts) => {
    calls.push({ context: structuredClone(context), options: opts });
    return stream(model, context, opts);
  };
  const sessions = join(cwd, "sessions");
  const manager = options.persisted
    ? SessionManager.create(cwd, sessions)
    : SessionManager.inMemory(cwd);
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
          images: { blockImages: true, autoResize: false },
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
        model: faux.getModel(),
      });
      return { ...created, services, diagnostics: services.diagnostics };
    },
    { cwd, agentDir: cwd, sessionManager: manager },
  );
  t.after(() => runtime.dispose());
  assert.deepEqual(runtime.diagnostics, []);
  const { session } = runtime;
  await session.bindExtensions({ mode: options.mode ?? "json" });
  if (options.codemode) session.setActiveToolsByName([...session.getActiveToolNames(), "codemode"]);
  return {
    cwd,
    session,
    runtime,
    manager,
    faux,
    calls,
    latest: () => getLatestCompactionEntry(manager.getBranch()),
  };
}

type Calls = Awaited<ReturnType<typeof harness>>["calls"];

function assertPrefix(calls: Calls) {
  const live = calls.at(-2);
  const side = calls.at(-1);
  assert.ok(live && side);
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
  return getCurrentTools(side.context.messages).map((tool) => tool.name);
}

for (const mode of ["json", "print", "tui", "rpc"] as const) {
  test(`handoff reuses the package's ${mode} request prefix and cache options`, async (t) => {
    const codemode = mode === "rpc";
    const { session, faux, calls } = await harness(t, { mode, codemode });
    faux.setResponses([reply("Initial plan. ".repeat(400)), tail, reply(handoff)]);
    const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
    await session.prompt("Plan the change.", mode === "json" ? { images: [image, image] } : {});
    await session.prompt("Check assumptions.");
    const result = await session.compact("focus on constraints");
    const names = assertPrefix(calls);
    if (mode === "json")
      assert.match(JSON.stringify(calls.at(-1)?.context.messages), /Image reading is disabled/);
    assert.equal(names.includes("ask"), mode === "tui" || mode === "rpc");
    assert.equal(names.includes("read"), !codemode);
    assert.equal(names.includes("codemode"), codemode);
    assert.match(JSON.stringify(calls.at(-1)?.context.messages.at(-1)), /focus on constraints/);
    assert.equal(result.summary, handoff);
  });
}

test("successive handoffs carry file operations through replay, edits and native fallback", async (t) => {
  const { session, manager, cwd, faux, calls, latest } = await harness(t, { persisted: true });
  await writeFile(join(cwd, "a.ts"), "initial");
  await writeFile(join(cwd, "b.ts"), "unchanged");
  faux.setResponses([
    tools(read("a.ts"), read("b.ts")),
    reply("Examined both files."),
    tail,
    reply(handoff),
    tools(call("write", { path: "a.ts", content: "changed" })),
    reply("Done."),
    tail,
    reply(handoff),
    tail,
    tail,
    reply("## Goal"),
    reply("Native summary"),
    reply("Turn context"),
    reply("Continue."),
  ]);
  await session.prompt("Read both files.");
  await session.prompt("Plan.");
  const first = await session.compact();
  assert.deepEqual(first.details, {
    method: "handoff",
    readFiles: ["a.ts", "b.ts"],
    modifiedFiles: [],
  });
  await session.prompt("Change a.ts.");
  assert.match(JSON.stringify(calls.at(-2)?.context.messages), /<handoff>/);
  session.setActiveToolsByName(["read", "write"]);
  await session.prompt("Review.");
  const second = await session.compact();
  assertPrefix(calls);
  assert.deepEqual(second.details, {
    method: "handoff",
    readFiles: ["b.ts"],
    modifiedFiles: ["a.ts"],
  });
  const file = manager.getSessionFile();
  assert.ok(file);
  assert.deepEqual(
    getLatestCompactionEntry(SessionManager.open(file, cwd).getBranch())?.details,
    second.details,
  );
  await session.prompt("Next.");
  await session.prompt("Wrap up.");
  const third = await session.compact();
  assert.equal(latest()?.fromHook, false);
  assert.deepEqual(third.details, { readFiles: ["b.ts"], modifiedFiles: ["a.ts"] });
  await session.prompt("Continue.");
  assert.match(JSON.stringify(calls.at(-1)?.context.messages), /<summary>/);
});

test("mid-run tool loadout changes fall back safely until the next run refreshes hidden tools", async (t) => {
  let mutate = true;
  const { session, faux, calls, latest } = await harness(t, {
    codemode: true,
    extensions: [
      (pi) => {
        pi.on("turn_end", () => {
          if (!mutate) return;
          mutate = false;
          pi.setActiveTools(["codemode", "read", "write"]);
        });
      },
    ],
  });
  session.setActiveToolsByName(["codemode", "read"]);
  faux.setResponses([
    reply([fauxText("Plan. ".repeat(300)), read("a.ts")], { stopReason: "toolUse" }),
    tail,
    reply("Native checkpoint"),
    tail,
    tail,
    reply(handoff),
  ]);
  await session.prompt("Start.");
  await session.compact();
  assert.equal(latest()?.fromHook, false);
  await session.prompt("Next.");
  await session.prompt("Finish.");
  await session.compact();
  assert.equal(latest()?.fromHook, true);
  const names = assertPrefix(calls);
  assert.deepEqual(names, ["codemode"]);
});

test("only finished text can replace history and cancellation never requests a fallback", async (t) => {
  const { session, calls, faux, latest } = await harness(t);
  const partial = [fauxText(handoff), read("pending.ts")];
  for (const candidate of [
    reply(partial, { stopReason: "toolUse" }),
    reply(partial),
    reply(handoff, { stopReason: "length" }),
    reply("I need a tool."),
  ]) {
    faux.setResponses([tail, tail, candidate, reply("Native checkpoint"), reply("Turn context")]);
    await session.prompt("Earlier work.");
    await session.prompt("More work.");
    await session.compact();
    assert.equal(latest()?.fromHook, false);
    assert.equal(calls.at(-1)?.options?.cacheRetention, "none");
  }
  faux.setResponses([
    tail,
    tail,
    (_context, opts) =>
      new Promise<AssistantMessage>((_resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        setImmediate(() => session.abortCompaction());
      }),
  ]);
  await session.prompt("Start.");
  await session.prompt("Keep working.");
  const before = latest()?.id;
  const count = calls.length;
  await assert.rejects(session.compact(), /cancelled|aborted/i);
  assert.equal(calls.length, count + 1);
  assert.equal(latest()?.id, before);
});

test("boundary edits fit Pi's recovery band and point to private, recoverable originals after resume", async (t) => {
  const { cwd, session, manager, calls, faux } = await harness(t, {
    persisted: true,
    contextWindow: 24_000,
  });
  const files = [
    ["@x", log("one")],
    ["x", log("two")],
    ["SKILL.md", log("rule", 37)],
  ] as const;
  for (const [name, data] of files) await writeFile(join(cwd, name), data);
  let after: number | null | undefined;
  faux.setResponses([
    tools(...files.map(([name]) => read(name))),
    () => {
      after = session.getContextUsage()?.tokens;
      return reply("Reviewed.");
    },
  ]);
  await session.prompt("Review both files and instructions.");
  assert.equal(calls.length, 2);
  assert.ok(after && after <= 14_400);
  const file = manager.getSessionFile();
  assert.ok(file);
  const resumed = SessionManager.open(file, cwd);
  const results = resumed
    .buildSessionProjection()
    .messages.filter((m) => m.role === "toolResult")
    .map((m) => contentText(m.content));
  assert.equal(results[2], files[2][1]);
  assert.equal(resumed.getBranch().filter((e) => e.type === "context_edit").length, 2);
  const path = /recover: (.+\.log) \(region 1\)/.exec(results[0] ?? "")?.[1];
  assert.ok(path);
  assert.equal(dirname(path), file.replace(/\.jsonl$/, "-artifacts"));
  const stored = await readFile(path, "utf8");
  for (const [i, [, data]] of files.slice(0, 2).entries()) {
    assert.ok(stored.includes(data));
    assert.ok(results[i]?.includes(`${path} (region ${i + 1})`));
    assert.match(results[i] ?? "", /Warning: deprecated flag 20/);
    assert.match(results[i] ?? "", /Error: expected one migration/);
    assert.doesNotMatch(results[i] ?? "", / 200 /);
  }
  assert.equal((await stat(dirname(path))).mode & 0o777, 0o700);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test("unwritable storage leaves the original projection available to normal compaction", async (t) => {
  const { cwd, session, manager, calls, faux, latest } = await harness(t, {
    persisted: true,
    contextWindow: 28_000,
  });
  const file = manager.getSessionFile();
  assert.ok(file);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file.replace(/\.jsonl$/, "-artifacts"), "unavailable");
  await writeFile(join(cwd, "log"), log("record"));
  faux.setResponses([tools(read("log"), read("log")), reply(handoff), reply("done")]);
  await session.prompt("Read both logs.");
  assert.equal(
    manager.getBranch().some((e) => e.type === "context_edit"),
    false,
  );
  assert.equal(latest()?.fromHook, true);
  assert.match(JSON.stringify(calls[1]?.context.messages), /record 200/);
});

test("cached history stays intact when a later turn triggers automatic compaction", async (t) => {
  const { cwd, session, manager, faux, calls, latest } = await harness(t, {
    contextWindow: 32_000,
  });
  await writeFile(join(cwd, "old.log"), log("record"));
  faux.setResponses([
    tools(read("old.log")),
    reply("Read."),
    reply("Design. ".repeat(3800)),
    reply("Plan. ".repeat(4200)),
    reply(handoff),
  ]);
  await session.prompt("Read old log.");
  await session.prompt("Design.");
  await session.prompt("Plan.");
  assert.equal(
    manager.getBranch().some((e) => e.type === "context_edit"),
    false,
  );
  assert.equal(latest()?.fromHook, true);
  assertPrefix(calls);
  assert.ok((latest()?.usage?.cacheRead ?? 0) > 10_000);
});

test("in-memory recovery follows the routed window and survives cloning and reload", async (t) => {
  const { cwd, session, manager, runtime, calls, faux, latest } = await harness(t, {
    contextWindow: 24_000,
  });
  session.modelRuntime.registerVirtualModel({
    provider: "router",
    id: "auto",
    name: "Auto",
    contextWindow: 80_000,
    route: () => ({ model: faux.getModel(), thinkingLevel: "off" }),
  });
  const selection = session.modelRuntime.getModel("router", "auto");
  assert.ok(selection);
  await session.setModel(selection);
  process.env.TMPDIR = cwd;
  const data = log("record");
  await writeFile(join(cwd, "log"), data);
  faux.setResponses([
    tools(read("log"), read("log")),
    reply("Reviewed."),
    tail,
    reply("Native summary"),
    reply("Turn context"),
  ]);
  await session.prompt("Read twice.");
  assert.equal(calls.length, 2);
  const leaf = manager.getLeafId();
  assert.ok(leaf);
  const result = manager.buildSessionProjection().messages.find((m) => m.role === "toolResult");
  assert.ok(result);
  const path = /recover: (.+\.log) \(region 1\)/.exec(contentText(result.content))?.[1];
  assert.ok(path);
  assert.equal(dirname(path), tmpdir());
  assert.equal((await stat(path)).mode & 0o777, 0o600);

  await session.prompt("Next.");
  await session.compact();
  assert.equal(latest()?.fromHook, false);
  assert.equal(calls[3]?.options?.cacheRetention, "none");

  runtime.setRebindSession(async (next) => next.bindExtensions({ mode: "json" }));
  await runtime.fork(leaf, { position: "at" });
  await runtime.session.reload();
  const cloned = runtime.session.sessionManager.buildSessionProjection();
  assert.ok(
    cloned.messages.some((m) => m.role === "toolResult" && contentText(m.content).includes(path)),
  );
  assert.ok((await readFile(path, "utf8")).includes(data));
});

test("overflow leaves the original history and the retry budget to Pi", async (t) => {
  const { cwd, session, calls, faux, latest } = await harness(t);
  await writeFile(join(cwd, "verbose"), log("output"));
  faux.setResponses([
    tools(read("verbose")),
    reply("Done."),
    tail,
    reply("", {
      stopReason: "error",
      errorMessage: "prompt is too long: 55000 tokens > 50000 maximum",
    }),
    reply("History summary."),
    reply("", { stopReason: "error", errorMessage: "403 Forbidden" }),
  ]);
  await session.prompt("Read.");
  await session.prompt("Tail.");
  await session.prompt("Next.");
  const summaries = calls.slice(4);
  assert.equal(summaries.length, 2);
  assert.ok(summaries.every((call) => call.options?.cacheRetention === "none"));
  const history = JSON.stringify(summaries[0]?.context.messages);
  assert.match(history, /output 10 /);
  assert.doesNotMatch(history, /recover: /);
  assert.equal(latest(), null);
});

test("uncached reduction uses reported usage for triggering and the complete projection for acceptance", async (t) => {
  const { manager, session } = await harness(t, { persisted: true });
  // Seed actual session entries so the faux provider cannot replace the usage under test.
  const requests = [call("ask", {}), read("/session-artifacts/1.log"), read("log")];
  manager.appendMessage({ role: "user", content: "U".repeat(36_000), timestamp: Date.now() });
  manager.appendMessage(tools(...requests));
  const ids = requests.map((request, i) =>
    manager.appendMessage({
      role: "toolResult",
      toolCallId: request.id,
      toolName: request.name,
      isError: false,
      timestamp: Date.now(),
      content: [fauxText(log("record", i === 2 ? 96 : 17))],
    }),
  );
  const message = reply("Reviewed.");
  message.usage = { ...message.usage, input: 22_900, output: 20, totalTokens: 22_920 };
  const messageEntryId = manager.appendMessage(message);
  const { entries, messages } = manager.buildSessionProjection();
  const event: TurnEndEvent = {
    type: "turn_end",
    turnIndex: 1,
    outcome: "completed",
    message,
    messageEntryId,
    toolResults: [],
    toolResultEntryIds: [],
    entries: [],
    continue: false,
    context: {
      contextEntries: entries,
      contextMessages: messages,
      llmMessages: convertToLlm(messages),
      pendingMessages: [],
      canContinue: false,
    },
  } as const;
  const usage = session.getContextUsage();
  assert.equal(usage?.tokens, 22_920);
  const attempt = (threshold: number, response = message) =>
    shake({ ...event, message: response }, session, usage.contextWindow - threshold);
  assert.equal(await attempt(23_000), undefined);
  assert.equal(await attempt(16_000), undefined);
  const cached = { ...message, usage: { ...message.usage, cacheWrite: 1 } };
  assert.equal(await attempt(20_000, cached), undefined);
  const result = await attempt(20_000);
  assert.ok(result);
  assert.equal(result.entries.length, 1);
  const edit = result.entries[0];
  assert.ok(edit?.type === "context_edit");
  assert.equal(edit.targetId, ids[2]);
  manager.appendContextEdit(edit.targetId, edit.replacement);
  const actual = session.getContextUsage()?.tokens;
  assert.ok(actual && actual > 0.8 * 16_000 && actual <= 0.8 * 20_000);
});
