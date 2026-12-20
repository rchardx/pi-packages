import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  type ExtensionAPI,
  type ExtensionContext,
  InteractiveMode,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { COMPACTION_CONFIG_CHANGED_EVENT } from "@rchardx/pi-compaction/config";
import type { Terminal } from "@earendil-works/pi-tui";

const statuslineRoot = fileURLToPath(new URL("../", import.meta.url));
const ENV_KEYS = ["HOME", "USERPROFILE", "PI_OFFLINE", "PI_CODING_AGENT_DIR"] as const;

function createCaptureTerminal(initialColumns = 140) {
  let columns = initialColumns;
  const chunks: string[] = [];
  const noop = () => {};
  const terminal: Terminal = {
    start: noop,
    stop: noop,
    async drainInput() {},
    write: (data) => void chunks.push(data),
    get columns() {
      return columns;
    },
    rows: 40,
    kittyProtocolActive: false,
    moveBy: noop,
    hideCursor: noop,
    showCursor: noop,
    clearLine: noop,
    clearFromCursor: noop,
    clearScreen: noop,
    setTitle: noop,
    setProgress: noop,
    setProgramStatus: noop,
  };
  return {
    terminal,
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

test("statusline skips non-tui modes, renders prioritized inline statuses, caches stats in O(1), and invalidates on session_tree", async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), "pi-statusline-"));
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

  await writeFile(join(root, "settings.json"), JSON.stringify({ packages: [statuslineRoot] }));

  let capturedPi: ExtensionAPI | undefined;
  let capturedCtx: ExtensionContext | undefined;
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
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          extensionFactories: [
            (pi) => {
              capturedPi = pi;
              pi.on("session_start", (_event, ctx) => {
                capturedCtx = ctx;
              });
            },
          ],
        },
      });
      const created = await createAgentSessionFromServices({
        services,
        sessionManager,
        tools: [],
        ...(sessionStartEvent ? { sessionStartEvent } : {}),
      });
      return { ...created, services, diagnostics: services.diagnostics };
    },
    { cwd, agentDir: root, sessionManager: SessionManager.inMemory(cwd) },
  );
  t.after(() => runtime.dispose());
  assert.deepEqual(runtime.diagnostics, []);
  assert.deepEqual(runtime.services.resourceLoader.getExtensions().errors, []);

  const onError = t.mock.fn();
  await runtime.session.bindExtensions({ mode: "print", onError });
  assert.ok(capturedCtx);
  const setFooter = t.mock.fn();
  const uiContext = { ...capturedCtx.ui, setFooter };
  for (const mode of ["rpc", "print", "json"] as const) {
    await runtime.session.bindExtensions({ mode, uiContext, onError });
    assert.deepEqual(onError.mock.calls, []);
    assert.equal(capturedCtx.hasUI, true);
    assert.equal(setFooter.mock.callCount(), 0, `No footer in ${mode} mode`);
  }

  const getEntriesSpy = t.mock.method(runtime.session.sessionManager, "getEntries");

  initTheme();
  const { terminal, setColumns, clear, rawOutput, output } = createCaptureTerminal();
  const waitForOutput = async (predicate: (rendered: string) => boolean, timeoutMs = 2_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate(output())) {
      if (Date.now() >= deadline)
        assert.fail(`Timed out waiting for statusline output:\n${output()}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return output();
  };

  const mode = new InteractiveMode(runtime, { terminal, tuiMode: "regular", verbose: false });
  await mode.init();
  t.after(() => mode.stop());
  await waitForOutput((text) => text.includes("~/projects/pi-packages"));

  assert.ok(capturedCtx);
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

  // Full TUI visual/theme invalidations (ui.invalidate()) and narrow-width resizes keep O(1) CachedStats.
  assert.deepEqual(capturedCtx.ui.setTheme("light"), { success: true });
  assert.deepEqual(capturedCtx.ui.setTheme("dark"), { success: true });
  setColumns(76);
  clear();
  capturedCtx.ui.setStatus("subagents", "subagents: 3 running");
  await waitForOutput((text) =>
    text.includes("... · swarm: 1 working · subagents: 3 running · background: 1 running"),
  );
  assert.equal(getEntriesSpy.mock.callCount(), 0);

  // Side-branch entries followed by navigateTree back to initialLeafId refresh stats via session_tree.
  setColumns(140);
  const sm = runtime.session.sessionManager;
  const initialLeafId = sm.getLeafId();
  const userId = sm.appendMessage({ role: "user", content: "Check tree cache", timestamp: 1 });
  sm.appendUsage("subagent", "openai-codex", "gpt-6.3-astra", {
    input: 1_000,
    output: 200,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 1_200,
    cost: { input: 0.02, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.04 },
  });
  getEntriesSpy.mock.resetCalls();
  clear();
  await runtime.session.navigateTree(userId);
  assert.equal(sm.getLeafId(), initialLeafId);
  capturedCtx.ui.setStatus("swarm", "swarm: 2 working");
  await waitForOutput((text) => text.includes("$0.040") && text.includes("swarm: 2 working"));
  assert.ok(getEntriesSpy.mock.callCount() >= 1);

  getEntriesSpy.mock.resetCalls();
  clear();
  capturedCtx.ui.setStatus("swarm", "swarm: 1 working");
  await waitForOutput((text) => text.includes("swarm: 1 working"));
  assert.equal(getEntriesSpy.mock.callCount(), 0);

  // Live compaction config events update `(auto <threshold>)` without rescanning session entries.
  const testModel = {
    id: "test-1m",
    name: "Test 1M",
    api: "openai-completions",
    provider: "mock",
    baseUrl: "http://127.0.0.1:9/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_000_000,
    maxTokens: 4096,
  } as const;
  assert.ok(capturedPi);
  runtime.session.agent.state.model =
    testModel as unknown as typeof runtime.session.agent.state.model;
  clear();
  capturedCtx.ui.setStatus("swarm", "swarm: 1 working");
  await waitForOutput((text) => text.includes("1.0M (auto)"));

  getEntriesSpy.mock.resetCalls();
  clear();
  capturedPi.events.emit(COMPACTION_CONFIG_CHANGED_EVENT, {
    thresholdTokens: 400_000,
  });
  await waitForOutput((text) => text.includes("(auto 400k)"));
  assert.equal(getEntriesSpy.mock.callCount(), 0);
});
