import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type AgentSession,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  createCodemodeExtension,
  type ExtensionUIContext,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { mockInspector } from "../../../scripts/card-assertions.ts";
import { type Reply, startMockModel, type Turn, waitFor } from "../../../scripts/mock-model.ts";
import { CHILD_ENV } from "../../subagents/src/bridge.ts";
import { SWARM_NOTIFICATION_TYPE, SWARM_WORKER_ENV, type SwarmInput } from "../src/protocol.ts";

const swarmPath = fileURLToPath(new URL("../index.ts", import.meta.url));
const subagentsPath = fileURLToPath(new URL("../../subagents/index.ts", import.meta.url));
const explorer = {
  description: "Read-only codebase explorer",
  tools: ["read", "subagent_send", "subagent_wait"],
  instructions: "Cite exact source locations.",
};

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

function swarm(args: SwarmInput) {
  return { name: "swarm", args };
}

function post(target: string, message: string) {
  return [{ name: "swarm_post", args: { to: [target], message } }];
}

interface HostOptions {
  mode?: "rpc" | "print" | "tui";
  setWidget?: ExtensionUIContext["setWidget"];
  codemode?: boolean;
  subagents?: boolean;
  excludeTools?: string[];
}

async function setup(t: TestContext, respond: (turn: Turn) => Reply) {
  const dir = await mkdtemp(join(tmpdir(), "pi-swarm-int-"));
  const env = process.env;
  process.env = { ...env, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1" };
  delete process.env[SWARM_WORKER_ENV];
  delete process.env[CHILD_ENV];
  const argv = process.argv;
  process.argv = [process.execPath, "pi"];
  t.after(async () => {
    process.argv = argv;
    process.env = env;
    await rm(dir, { recursive: true, force: true });
  });

  const mock = await startMockModel(respond);
  t.after(mock.close);
  await writeFile(join(dir, "models.json"), mock.modelsJson);

  async function host({
    mode = "rpc",
    codemode = false,
    subagents = true,
    excludeTools,
    setWidget,
  }: HostOptions = {}) {
    const runtime = await createAgentSessionRuntime(
      async ({ cwd, agentDir, sessionManager }) => {
        const modelRuntime = await ModelRuntime.create({
          authPath: join(agentDir, "auth.json"),
          modelsPath: join(agentDir, "models.json"),
          modelsStorePath: join(agentDir, "catalog.json"),
          refreshOnCreate: false,
          allowModelNetwork: false,
        });
        const model = modelRuntime.getModel("mock", "test-model");
        assert.ok(model);
        const services = await createAgentSessionServices({
          cwd,
          agentDir,
          settingsManager: SettingsManager.inMemory(),
          modelRuntime,
          resourceLoaderOptions: {
            noExtensions: true,
            noSkills: true,
            noPromptTemplates: true,
            noThemes: true,
            noContextFiles: true,
            extensionFactories: codemode ? [createCodemodeExtension({ mode: "only" })] : [],
            additionalExtensionPaths: subagents ? [subagentsPath, swarmPath] : [swarmPath],
          },
        });
        const created = await createAgentSessionFromServices({
          services,
          sessionManager,
          model,
          ...(excludeTools ? { excludeTools } : {}),
        });
        return { ...created, services, diagnostics: services.diagnostics };
      },
      { cwd: dir, agentDir: dir, sessionManager: SessionManager.inMemory(dir) },
    );
    t.after(() => runtime.dispose());
    assert.deepEqual(runtime.services.resourceLoader.getExtensions().errors, []);
    const { session } = runtime;
    const statuses = new Map<string, string | undefined>();
    const notices: string[] = [];
    const errors: string[] = [];
    await session.bindExtensions({
      mode,
      onError: ({ error }) => errors.push(error),
      uiContext: {
        ...session.extensionRunner.getUIContext(),
        ...(setWidget && { setWidget }),
        notify: (message) => notices.push(message),
        setStatus: (key, text) => statuses.set(key, text),
      },
    });
    return { runtime, session, statuses, notices, errors };
  }
  return { dir, host };
}

function execute(session: AgentSession, args: SwarmInput, signal?: AbortSignal) {
  const tool = session.getToolDefinition("swarm");
  assert.ok(tool);
  const ctx = session.extensionRunner.createToolContext("call", signal);
  return tool.execute("call", args, signal, undefined, ctx);
}

function boardUpdates(session: AgentSession): string[] {
  return session.sessionManager
    .getEntries()
    .flatMap((entry) =>
      entry.type === "custom_message" &&
      entry.customType === SWARM_NOTIFICATION_TYPE &&
      typeof entry.content === "string"
        ? [entry.content]
        : [],
    );
}

test("TUI /swarm stays read-only and releases the panel on stop and shutdown", async (t) => {
  const { host } = await setup(t, () => assert.fail("inspection must not start a model turn"));
  const view = mockInspector();
  const { session, runtime, notices, statuses } = await host({
    mode: "tui",
    setWidget: view.setWidget,
  });
  const inactive = session.prompt("/swarm");
  await waitFor(() => !!view.panel(), "inactive swarm inspector");
  assert.match(view.render(), /Workers[\s\S]*inactive[\s\S]*No swarm workers active/u);
  assert.ok(!session.getActiveToolNames().includes("swarm"));
  assert.deepEqual(notices, []);
  view.key("\u001b");
  await inactive;

  session.setActiveToolsByName([...session.getActiveToolNames(), "swarm"]);
  const active = session.prompt("/swarm");
  await waitFor(() => !!view.panel(), "active swarm inspector");
  assert.match(view.render(), /idle/u);
  view.key("\t");
  view.key("\r");
  assert.match(view.render(), /\[Board\][\s\S]*No recent posts/u);
  await session.prompt("/swarm stop");
  await active;
  assert.equal(statuses.get("swarm"), undefined);
  assert.equal(view.counts().closed, 2);
  const inspecting = session.prompt("/swarm");
  await waitFor(() => !!view.panel(), "reopened swarm inspector");
  assert.deepEqual(session.messages, []);
  await runtime.dispose();
  await inspecting;
  assert.equal(view.counts().closed, 3);
});

test("swarm lifecycle covers idle start, native chat follow-ups, single-worker stop, full exit, and clean restart", async (t) => {
  let firstCoordinator: Turn | undefined;
  let latestRoot: Turn | undefined;
  let parser: Turn | undefined;
  let validator: Turn | undefined;
  let secondWaveAuditor: Turn | undefined;

  const { dir, host } = await setup(t, (turn) => {
    const { text, results } = turn;
    if (text.includes("<swarm_roster>")) {
      firstCoordinator ??= turn;
      latestRoot = turn;
      if (text.includes("/swarm Coordinate parser and validator") && !results.length) {
        return [
          swarm({
            action: "add",
            name: "parser",
            role: "explorer",
            brief: "Inspect Span and hand off to @validator.",
          }),
          swarm({
            action: "add",
            name: "validator",
            role: "focused",
            brief: "Verify the @parser handoff.",
          }),
        ];
      }
      if (text.includes("/swarm Audit fresh board") && results.length === 3) {
        return [
          swarm({
            action: "add",
            name: "auditor",
            role: "explorer",
            brief: "Verify fresh board numbering.",
          }),
        ];
      }
      if (text.includes("Ask parser to confirm clamping") && results.length === 2) {
        return [swarm({ action: "post", to: ["@parser"], message: "Confirm negative offsets." })];
      }
    } else if (text.includes('You are swarm worker "@parser"')) {
      parser = turn;
      if (!results.length) return post("validatr", "Span is { start, end }.");
      if (results.length === 1) return post("@validator", "HANDOFF: Span is `{ start, end }`.");
      if (results.length === 2 && text.includes("Confirm negative offsets.")) {
        return post("coordinator", "Clamped negative offsets using prior Span context.");
      }
    } else if (text.includes('You are swarm worker "@validator"')) {
      validator = turn;
      if (
        text.includes("HANDOFF:") &&
        !results.some((result) => result.includes("to @coordinator"))
      ) {
        return post("@coordinator", "Validator aligned with Span.");
      }
      if (!results.length) return post("parser", "Validator ready for Span contract.");
    } else if (text.includes('You are swarm worker "@auditor"')) {
      secondWaveAuditor = turn;
      if (!results.length) return post("coordinator", "Fresh board ready.");
    } else {
      latestRoot = turn;
    }
    return "Done.";
  });

  const shutdownLog = join(dir, "worker-shutdown.log");
  const shutdownProbeExt = join(dir, "shutdown-probe.ts");
  await writeFile(
    shutdownProbeExt,
    `import { appendFileSync } from "node:fs";
     export default function(pi) {
       pi.on("session_shutdown", () => {
         appendFileSync(${JSON.stringify(shutdownLog)}, process.env.${SWARM_WORKER_ENV} + "\\n");
       });
     }`,
  );
  process.argv.push("-e", shutdownProbeExt);

  await writeFile(
    join(dir, "subagents.json"),
    JSON.stringify({
      roles: {
        explorer,
        focused: { description: "Restricted role", tools: ["-write", "-swarm_post"] },
      },
    }),
  );

  const { session, statuses, notices } = await host();
  assert.ok(session.getActiveToolNames().includes("subagent"));
  await session.prompt("/swarm");
  assert.deepEqual(notices, ["No swarm workers active."]);
  await session.prompt("/swarm stop");
  assert.equal(notices.at(-1), "Swarm mode is not active.");
  assert.ok(!session.getActiveToolNames().includes("swarm"));
  assert.equal(statuses.get("swarm"), undefined);

  // Activation doesn't require a board. Stop and restart even if the model never calls swarm.
  await session.prompt("/swarm Plan only");
  await waitFor(() => firstCoordinator !== undefined && session.isIdle, "no-tool coordinator turn");
  assert.equal(statuses.get("swarm"), "swarm: idle");
  await session.prompt("/swarm stop");
  assert.equal(notices.at(-1), "Exited swarm mode.");
  assert.equal(statuses.get("swarm"), undefined);
  await session.prompt("/swarm");
  assert.equal(notices.at(-1), "No swarm workers active.");

  // 1. Start from idle and decline /swarm <prompt> while a run is active.
  let busyStartPromise: Promise<void> | undefined;
  const unsubBusy = session.subscribe((event) => {
    if (event.type === "message_start" && event.message.role === "assistant" && !busyStartPromise) {
      busyStartPromise = session.prompt("/swarm Do not queue while busy");
    }
  });
  await session.prompt("/swarm Coordinate parser and validator");
  await waitFor(
    () =>
      boardUpdates(session).some((content) => content.includes("Validator aligned with Span.")) &&
      statuses.get("swarm") === "swarm: 2 waiting" &&
      !session.isStreaming,
    "validator handoff and idle workers",
  );
  unsubBusy();
  await busyStartPromise;
  assert.match(notices.at(-1) ?? "", /send follow-up instructions directly in chat/u);
  assert.ok(firstCoordinator && parser && validator);
  assert.ok(firstCoordinator.tools.includes("swarm"));
  assert.ok(!firstCoordinator.tools.some((name) => name.startsWith("subagent")));
  assert.match(firstCoordinator.text, /Configured subagent roles:\n- explorer/u);
  assert.doesNotMatch(firstCoordinator.text, /<subagent_roles>/u);
  assert.deepEqual(parser.tools, ["read", "swarm_post"]);
  assert.ok(parser.text.includes(explorer.instructions));
  assert.match(parser.text, /- swarm_post: Post a message on the shared swarm board/u);
  assert.match(parser.text, /<subagent_child>[\s\S]*Operate strictly within your assigned scope/u);
  assert.doesNotMatch(parser.text, /You are a subagent executing|Finish with a concise report/u);
  assert.ok(validator.tools.includes("swarm_post"));
  assert.ok(!validator.tools.some((name) => name === "swarm" || name.startsWith("subagent")));
  assert.ok(!validator.tools.includes("write"));
  assert.equal(statuses.get("subagents"), undefined);

  // 2. Inspect and stop a single worker without leaving swarm mode.
  await session.prompt("/swarm");
  assert.match(notices.at(-1) ?? "", /parser \[waiting, role: explorer\][\s\S]*HANDOFF:/u);
  await session.prompt("/swarm stop extra arg");
  assert.equal(notices.at(-1), "Usage: /swarm stop [<worker>|all]");
  await session.prompt("/swarm stop ghost");
  assert.equal(notices.at(-1), 'No active swarm worker "@ghost" in this session.');
  await session.prompt("/swarm stop @Validator");
  assert.equal(notices.at(-1), "Stopped swarm worker @validator.");
  assert.equal(statuses.get("swarm"), "swarm: 1 waiting");
  assert.ok(session.getActiveToolNames().includes("swarm"));

  // 3. Continue via native chat turn in Pi without repeating /swarm.
  await session.prompt("Ask parser to confirm clamping");
  await waitFor(
    () =>
      boardUpdates(session).some((content) => content.includes("Clamped negative offsets")) &&
      statuses.get("swarm") === "swarm: 1 waiting" &&
      !session.isStreaming,
    "warm parser follow-up",
  );
  assert.match(parser.results[0] ?? "", /Unknown or inactive target "validatr"/u);
  assert.match(parser.results[1] ?? "", /Posted #\d+ to @validator/u);
  assert.match(
    parser.results[2] ?? "",
    /Posted #\d+ to @coordinator\. Active targets: @coordinator \(or "all"\)\./u,
  );

  // 4. Full /swarm stop exits swarm mode, clears status, and restores standalone subagent tools.
  await session.prompt("/swarm stop");
  assert.equal(notices.at(-1), "Exited swarm mode (stopped @parser).");
  assert.equal(statuses.get("swarm"), undefined);
  assert.ok(!session.getActiveToolNames().includes("swarm"));
  await session.prompt("/swarm");
  assert.equal(notices.at(-1), "No swarm workers active.");

  await session.prompt("Ordinary chat after exiting swarm");
  assert.ok(latestRoot?.tools.includes("subagent"));
  assert.ok(!latestRoot?.tools.includes("swarm"));
  assert.doesNotMatch(latestRoot?.text ?? "", /<swarm_roster>/u);
  assert.match(latestRoot?.text ?? "", /<subagent_roles>/u);

  // 5. Restarting /swarm opens a fresh board starting at post #1 with no stale history.
  await session.prompt("/swarm Audit fresh board");
  await waitFor(
    () =>
      boardUpdates(session).some((content) => content.includes("Fresh board ready.")) &&
      statuses.get("swarm") === "swarm: 1 waiting" &&
      !session.isStreaming,
    "restarted swarm wave",
  );
  assert.match(secondWaveAuditor?.text ?? "", /#1 \[coordinator -> @auditor\]/u);
  assert.doesNotMatch(secondWaveAuditor?.text ?? "", /HANDOFF:|Clamped negative offsets/u);
  await session.prompt("/swarm stop all");
  assert.equal(notices.at(-1), "Exited swarm mode (stopped @auditor).");
  assert.equal(statuses.get("swarm"), undefined);
  assert.deepEqual(
    (await readFile(shutdownLog, "utf8")).trim().split("\n").sort(),
    ["auditor", "parser", "validator"],
    "waiting workers stopped via SIGTERM must run graceful session_shutdown",
  );

  const usage = session.sessionManager.getEntries().filter((entry) => entry.type === "usage");
  assert.ok(usage.length >= 5);
  assert.deepEqual(
    new Set(usage.map((entry) => entry.note)),
    new Set(["parser (explorer)", "validator (focused)", "auditor (explorer)"]),
  );
  assert.ok(
    usage.every(
      (entry) =>
        entry.kind === "swarm" &&
        entry.provider === "mock" &&
        entry.model === "test-model" &&
        entry.usage.cost.total > 0,
    ),
  );
  assert.ok(session.getSessionStats().cost > 0);
});

test("non-reentrant shutdown shares one close result, blocks new starts until workers exit, and fails closed", async (t) => {
  const { dir, host } = await setup(t, () => [
    {
      name: "bash",
      args: {
        // Pi launches the tool shell separately; its parent is the managed worker.
        command: 'echo "$PPID" > worker.pid.tmp && mv worker.pid.tmp worker.pid; sleep 60',
      },
    },
  ]);
  await writeFile(join(dir, "subagents.json"), JSON.stringify({ maxConcurrent: 1 }));
  const { session, statuses, notices } = await host();
  await assert.rejects(execute(session, { action: "status" }), /Swarm mode is not active/u);

  session.setActiveToolsByName([...session.getActiveToolNames(), "swarm"]);
  const invalid: [SwarmInput, RegExp][] = [
    [{ action: "add", name: "w1", message: "wrong" }, /pass 'brief' instead of 'message'/u],
    [{ action: "add", name: "w1", to: ["w2"], brief: "x" }, /Parameter 'to' is not used/u],
    [
      { action: "post", name: "@Sleeper", message: "hi" },
      /pass to: \["sleeper"\] instead of 'name'/u,
    ],
    [{ action: "post", to: ["sleeper"], brief: "hi" }, /pass 'message' instead of 'brief'/u],
    [{ action: "kill", to: ["@Sleeper"] }, /pass name: "sleeper" instead of 'to'/u],
  ];
  for (const [args, pattern] of invalid) await assert.rejects(execute(session, args), pattern);

  const sleeper = { action: "add", name: "sleeper", brief: "Run a long bash task." } as const;
  await assert.rejects(execute(session, sleeper, AbortSignal.abort()), /abort|cancel/iu);
  await execute(session, sleeper);
  await assert.rejects(
    execute(session, { ...sleeper, name: "second" }),
    /At most 1 child agents may run in this session/u,
  );

  async function workerPid() {
    const pidFile = join(dir, "worker.pid");
    await waitFor(() => existsSync(pidFile), "managed worker PID");
    const pid = Number(await readFile(pidFile, "utf8"));
    await rm(pidFile);
    assert.ok(isPidAlive(pid));
    return pid;
  }
  const pid = await workerPid();

  // Model-side kill("all") reaps workers while keeping swarm mode active (`swarm: idle`).
  await execute(session, { action: "kill", name: "all" });
  assert.ok(!isPidAlive(pid));
  assert.equal(statuses.get("swarm"), "swarm: idle");
  await session.prompt("/swarm");
  assert.match(notices.at(-1) ?? "", /Workers: none active\./u);

  await execute(session, sleeper);
  const secondPid = await workerPid();

  notices.length = 0;
  const firstStop = session.prompt("/swarm stop");
  const secondStop = session.prompt("/swarm stop all");
  // Starts and tool calls are blocked while the concurrent stops await worker cleanup.
  await session.prompt("/swarm Premature restart during teardown");
  await assert.rejects(execute(session, { action: "status" }), /Swarm mode is not active/u);
  await Promise.all([firstStop, secondStop]);

  assert.ok(!isPidAlive(secondPid));
  assert.equal(statuses.get("swarm"), undefined);
  assert.ok(!session.getActiveToolNames().includes("swarm"));
  assert.ok(session.isIdle);
  assert.deepEqual(notices, [
    "Swarm is stopping; wait for cleanup to finish before restarting.",
    "Exited swarm mode (stopped @sleeper).",
    "Exited swarm mode (stopped @sleeper).",
  ]);
});

test("swarm requires the Subagents host and an available tool before starting a turn", async (t) => {
  const { host } = await setup(t, () => assert.fail("blocked starts must not reach the model"));
  const missing = await host({ subagents: false });
  const excluded = await host({ excludeTools: ["swarm"] });
  for (const { session, statuses } of [missing, excluded]) {
    await session.prompt("/swarm Do not start");
    assert.ok(session.isIdle);
    assert.deepEqual(session.messages, []);
    assert.ok(!session.getActiveToolNames().includes("swarm"));
    assert.equal(statuses.get("swarm"), undefined);
  }
  assert.match(missing.errors.at(-1) ?? "", /Subagents extension must be loaded/u);
  assert.match(excluded.notices.at(-1) ?? "", /swarm tool is unavailable/u);
});

test("role prompts follow the reachable delegation tool in direct and codemode loadouts", async (t) => {
  let latest: Turn | undefined;
  const { dir, host } = await setup(t, (turn) => {
    latest = turn;
    return "ok";
  });
  await writeFile(join(dir, "subagents.json"), JSON.stringify({ roles: { explorer } }));

  const { session: print } = await host({ mode: "print" });
  print.setActiveToolsByName(["read", "subagent", "swarm"]);
  await print.prompt("Print mode");
  assert.ok(latest);
  assert.deepEqual(latest.tools, ["read"]);
  assert.doesNotMatch(latest.text, /<swarm_roster>|<subagent_roles>/u);
  await assert.rejects(
    execute(print, { action: "status" }),
    /Swarm workers require tui or rpc mode/u,
  );

  const { session, statuses } = await host({ codemode: true });
  session.setActiveToolsByName(["read", "subagent", "codemode", "swarm"]);
  await session.prompt("Codemode swarm turn");
  assert.equal(statuses.get("swarm"), "swarm: idle");
  assert.deepEqual(latest.tools, ["codemode", "swarm"]);
  assert.match(latest.text, /<swarm_roster>[\s\S]*- explorer .*Read-only codebase explorer/u);
  assert.doesNotMatch(latest.text, /<subagent_roles>/u);
  await assert.rejects(
    execute(session, { action: "add", name: "parser", role: "missing", brief: "Inspect Span." }),
    /Unknown subagent role "missing".*explorer/u,
  );

  for (const codemode of [true, false]) {
    session.setActiveToolsByName(["read", "subagent", ...(codemode ? ["codemode"] : [])]);
    await session.prompt("Non-swarm turn");
    assert.equal(statuses.get("swarm"), undefined);
    assert.deepEqual(latest.tools, codemode ? ["codemode"] : ["read", "subagent"]);
    assert.doesNotMatch(latest.text, /<swarm_roster>/u);
    assert.match(latest.text, /<subagent_roles>[\s\S]*- explorer .*Read-only codebase explorer/u);
  }
  session.setActiveToolsByName(["read", "codemode"]);
  await session.prompt("No delegation tools");
  assert.doesNotMatch(latest.text, /<swarm_roster>|<subagent_roles>/u);
});

test("an ordinary explorer keeps parent messaging instead of the worker board", async (t) => {
  let child: Turn | undefined;
  const { dir, host } = await setup(t, (turn) => {
    if (turn.text.includes("<subagent_child>")) child = turn;
    else if (!turn.results.length) {
      return [{ name: "subagent", args: { role: "explorer", task: "Inspect Span." } }];
    }
    return "Done.";
  });
  process.env[CHILD_ENV] = "1";
  const { session: ordinary } = await host();
  delete process.env[CHILD_ENV];
  assert.equal(ordinary.getToolDefinition("swarm"), undefined);
  assert.equal(ordinary.getToolDefinition("swarm_post"), undefined);

  process.argv.push("-e", swarmPath);
  await writeFile(join(dir, "subagents.json"), JSON.stringify({ roles: { explorer } }));
  const { session, statuses } = await host();
  await session.prompt("Delegate a code review");
  await waitFor(() => !!child && !statuses.get("subagents") && session.isIdle, "explorer report");
  assert.ok(child);
  assert.deepEqual(child.tools, ["read", "subagent_send", "subagent_wait"]);
  assert.ok(child.text.includes(explorer.instructions));
  assert.doesNotMatch(child.text, /<swarm_worker>|<swarm_roster>/u);
});
