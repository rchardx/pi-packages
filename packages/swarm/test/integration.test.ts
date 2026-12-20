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
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { CHILD_ENV, record } from "@rchardx/pi-subagents/protocol";
import { type Reply, startMockModel, type Turn, waitFor } from "../../../scripts/mock-model.ts";
import { SWARM_NOTIFICATION_TYPE, SWARM_WORKER_ENV, type SwarmInput } from "../src/protocol.ts";

const swarmPath = fileURLToPath(new URL("../", import.meta.url));
const subagentsPath = fileURLToPath(new URL("./", import.meta.resolve("@rchardx/pi-subagents")));

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(record(error) && error.code === "ESRCH");
  }
}

function swarm(args: SwarmInput) {
  return { name: "swarm", args };
}

function post(target: string, message: string) {
  return [{ name: "swarm_post", args: { to: [target], message } }];
}

async function setup(t: TestContext, respond: (turn: Turn) => Reply) {
  const dir = await mkdtemp(join(tmpdir(), "pi-swarm-int-"));
  const env = process.env;
  process.env = { ...env, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1" };
  delete process.env[SWARM_WORKER_ENV];
  delete process.env[CHILD_ENV];
  t.after(async () => {
    process.env = env;
    await rm(dir, { recursive: true, force: true });
  });

  const mock = await startMockModel(respond);
  t.after(mock.close);
  await writeFile(join(dir, "models.json"), mock.modelsJson);

  async function host(mode: "rpc" | "print" = "rpc", codemode = false) {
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
            additionalExtensionPaths: process.env[CHILD_ENV]
              ? [swarmPath]
              : [subagentsPath, swarmPath],
          },
        });
        const created = await createAgentSessionFromServices({ services, sessionManager, model });
        return { ...created, services, diagnostics: services.diagnostics };
      },
      { cwd: dir, agentDir: dir, sessionManager: SessionManager.inMemory(dir) },
    );
    t.after(() => runtime.dispose());
    assert.deepEqual(runtime.services.resourceLoader.getExtensions().errors, []);
    const { session } = runtime;
    const statuses = new Map<string, string | undefined>();
    const notices: string[] = [];
    await session.bindExtensions({
      mode,
      uiContext: {
        ...session.extensionRunner.getUIContext(),
        notify: (message) => notices.push(message),
        setStatus: (key, text) => statuses.set(key, text),
      },
    });
    return { session, statuses, notices };
  }
  return { dir, host };
}

function execute(session: AgentSession, args: SwarmInput, signal?: AbortSignal) {
  const tool = session.getToolDefinition("swarm");
  assert.ok(tool);
  const ctx = session.extensionRunner.createToolContext("call", signal);
  return tool.execute("call", args, signal, undefined, ctx);
}

function hasUpdate(session: AgentSession, text: string) {
  return session.sessionManager
    .getEntries()
    .some(
      (entry) =>
        entry.type === "custom_message" &&
        entry.customType === SWARM_NOTIFICATION_TYPE &&
        typeof entry.content === "string" &&
        entry.content.includes(text),
    );
}

test("coordinator and warm role workers exchange board posts and attribute child usage", async (t) => {
  let coordinator: Turn | undefined;
  let parser: Turn | undefined;
  let validator: Turn | undefined;
  const { dir, host } = await setup(t, (turn) => {
    const { text, results } = turn;
    if (text.includes("<swarm_roster>")) {
      coordinator ??= turn;
      if (!results.length) {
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
      if (text.includes("Ask parser to confirm clamping")) {
        if (results.length === 2) return [swarm({ action: "kill", name: "validator" })];
        if (results.length === 3)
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
    }
    return "Done.";
  });
  await writeFile(
    join(dir, "subagents.json"),
    JSON.stringify({
      roles: {
        explorer: { description: "Read-only codebase explorer", tools: ["read"] },
        focused: { description: "Restricted role", tools: ["-write", "-swarm_post"] },
      },
    }),
  );
  const { session, statuses, notices } = await host();
  assert.ok(session.getActiveToolNames().includes("subagent"));
  await session.prompt("/swarm");
  assert.deepEqual(notices, ["No swarm workers active."]);
  assert.ok(!session.getActiveToolNames().includes("swarm"));

  await session.prompt("/swarm Coordinate parser and validator");
  await waitFor(
    () =>
      hasUpdate(session, "Validator aligned with Span.") &&
      statuses.get("swarm") === "swarm: 2 waiting" &&
      !session.isStreaming,
    "validator handoff and idle workers",
  );
  assert.ok(coordinator && parser && validator);
  assert.ok(coordinator.tools.includes("swarm"));
  assert.ok(!coordinator.tools.includes("subagent"));
  assert.match(coordinator.text, /Configured subagent roles:\n- explorer/u);
  assert.doesNotMatch(coordinator.text, /<subagent_roles>/u);
  assert.deepEqual(parser.tools, ["read", "swarm_post"]);
  assert.match(parser.text, /- swarm_post: Post a message on the shared swarm board/u);
  assert.match(parser.text, /<subagent_child>[\s\S]*Operate strictly within your assigned scope/u);
  assert.doesNotMatch(parser.text, /You are a subagent executing|Finish with a concise report/u);
  assert.ok(validator.tools.includes("swarm_post"));
  assert.ok(!validator.tools.includes("write"));
  assert.equal(statuses.get("subagents"), undefined);

  await session.prompt("/swarm");
  assert.match(notices.at(-1) ?? "", /parser \[waiting, role: explorer\][\s\S]*HANDOFF:/u);
  await session.prompt("Ask parser to confirm clamping");
  await waitFor(
    () =>
      hasUpdate(session, "Clamped negative offsets") &&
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

  const usage = session.sessionManager.getEntries().filter((entry) => entry.type === "usage");
  assert.ok(usage.length >= 4);
  assert.deepEqual(
    new Set(usage.map((entry) => entry.note)),
    new Set(["parser (explorer)", "validator (focused)"]),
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

test("print and ordinary child sessions cannot own workers; codemode and deactivation respect the active loadout", async (t) => {
  let latest: Turn | undefined;
  const { dir, host } = await setup(t, (turn) => {
    latest = turn;
    return "ok";
  });
  await writeFile(
    join(dir, "subagents.json"),
    JSON.stringify({
      roles: { explorer: { description: "Read-only codebase explorer", tools: ["read"] } },
    }),
  );
  const { session: print } = await host("print");
  print.setActiveToolsByName(["read", "swarm"]);
  await print.prompt("Print mode");
  assert.deepEqual(latest?.tools, ["read"]);
  await assert.rejects(
    execute(print, { action: "status" }),
    /Swarm workers require tui or rpc mode/u,
  );

  process.env[CHILD_ENV] = "1";
  const { session: child } = await host();
  delete process.env[CHILD_ENV];
  assert.equal(child.getToolDefinition("swarm"), undefined);
  assert.equal(child.getToolDefinition("swarm_post"), undefined);

  const { session } = await host("rpc", true);
  session.setActiveToolsByName(["read", "subagent", "codemode", "swarm"]);
  await session.prompt("Codemode swarm turn");
  assert.match(latest?.text ?? "", /<swarm_roster>[\s\S]*Configured subagent roles:\n- explorer/u);
  assert.doesNotMatch(latest?.text ?? "", /<subagent_roles>/u);
  session.setActiveToolsByName(["read", "subagent"]);
  await session.prompt("Normal non-swarm turn");
  assert.deepEqual(latest?.tools, ["read", "subagent"]);
  assert.doesNotMatch(latest?.text ?? "", /<swarm_roster>/u);
});

test("swarm validates actions, shares the child concurrency limit and kills worker process groups", async (t) => {
  const { dir, host } = await setup(t, () => [
    {
      name: "bash",
      args: { command: "echo $$ > child.pid.tmp && mv child.pid.tmp child.pid && sleep 60" },
    },
  ]);
  await writeFile(join(dir, "subagents.json"), JSON.stringify({ maxConcurrent: 1 }));
  const { session, statuses } = await host();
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
  const sleeper = { action: "add", name: "sleeper", brief: "Hold the worker open." } as const;
  await assert.rejects(execute(session, sleeper, AbortSignal.abort()), /abort|cancel/iu);
  await execute(session, sleeper);
  await assert.rejects(
    execute(session, { ...sleeper, name: "second" }),
    /At most 1 child agents may run in this session/u,
  );
  const pidFile = join(dir, "child.pid");
  await waitFor(() => existsSync(pidFile), "worker shell PID");
  const pid = Number(await readFile(pidFile, "utf8"));
  assert.ok(isPidAlive(pid));
  await execute(session, { action: "kill", name: "all" });
  await waitFor(() => !isPidAlive(pid), "worker shell exit");
  assert.equal(statuses.get("swarm"), undefined);
});
