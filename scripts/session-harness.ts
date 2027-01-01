import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import {
  type AssistantMessageEventStream,
  fauxProvider,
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
  getLatestCompactionEntry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

const suite = resolve(import.meta.dirname, "..");

export async function sessionHarness(
  t: TestContext,
  options: {
    mode?: ExtensionContext["mode"];
    codemode?: boolean;
    persisted?: boolean;
    contextWindow?: number;
    extensions?: ExtensionFactory[];
    uiContext?: Partial<ExtensionUIContext>;
    blockImages?: boolean;
    intercept?: (
      model: Model<string>,
      options?: SimpleStreamOptions,
    ) => AssistantMessageEventStream | undefined;
  } = {},
) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-session-"));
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
    models: ["test", "alt"].map((id) => ({
      id,
      reasoning: true,
      contextWindow: options.contextWindow ?? 50_000,
    })),
  });
  const calls: Request[] = [];
  const stream = faux.provider.streamSimple;
  assert.ok(stream);
  faux.provider.streamSimple = (model, context, opts) => {
    calls.push({ modelId: model.id, context: structuredClone(context), options: opts });
    return options.intercept?.(model, opts) ?? stream(model, context, opts);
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
        model: faux.getModel(),
      });
      return { ...created, services, diagnostics: services.diagnostics };
    },
    { cwd, agentDir: cwd, sessionManager: manager },
  );
  t.after(() => runtime.dispose());
  assert.deepEqual(runtime.diagnostics, []);
  const { session } = runtime;
  const uiContext = { ...session.extensionRunner.getUIContext(), ...options.uiContext };
  await session.bindExtensions({ mode: options.mode ?? "json", uiContext });
  if (options.codemode) session.setActiveToolsByName([...session.getActiveToolNames(), "codemode"]);
  return {
    cwd,
    session,
    runtime,
    uiContext,
    manager,
    faux,
    calls,
    latest: () => getLatestCompactionEntry(manager.getBranch()),
  };
}

interface Request {
  modelId: string;
  context: TranscriptContext;
  options: SimpleStreamOptions | undefined;
}

export function assertPrefix(calls: Request[], live = calls.at(-2)) {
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
