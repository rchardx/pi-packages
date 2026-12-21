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
  type ExtensionContext,
  InteractiveMode,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { Terminal } from "@earendil-works/pi-tui";

const uiRoot = fileURLToPath(new URL("../", import.meta.url));
const ENV_KEYS = ["HOME", "USERPROFILE", "PI_OFFLINE", "PI_CODING_AGENT_DIR"] as const;

function createCaptureTerminal(initialColumns = 140) {
  let columns = initialColumns;
  let onInput: ((data: string) => void) | undefined;
  const chunks: string[] = [];
  const noop = () => {};
  const terminal: Terminal = {
    start: (inputHandler) => {
      onInput = inputHandler;
    },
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
    sendInput: (data: string) => {
      onInput?.(data);
    },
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

test("ui skips non-tui chrome, renders single-line tool rows until expanded, and embeds O(1) statusline in editor borders", async (t: TestContext) => {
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

  await writeFile(join(root, "settings.json"), JSON.stringify({ packages: [uiRoot] }));

  const initialSession = SessionManager.inMemory(cwd);
  initialSession.appendMessage({ role: "user", content: "Update config", timestamp: 1 });
  initialSession.appendMessage({
    role: "assistant",
    content: [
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
    { cwd, agentDir: root, sessionManager: initialSession },
  );
  t.after(() => runtime.dispose());
  assert.deepEqual(runtime.diagnostics, []);
  assert.deepEqual(runtime.services.resourceLoader.getExtensions().errors, []);

  const onError = t.mock.fn();
  await runtime.session.bindExtensions({ mode: "print", onError });
  assert.ok(capturedCtx);
  const setFooter = t.mock.fn();
  const setEditorComponent = t.mock.fn();
  const uiContext = { ...capturedCtx.ui, setFooter, setEditorComponent };
  for (const mode of ["rpc", "print", "json"] as const) {
    await runtime.session.bindExtensions({ mode, uiContext, onError });
    assert.deepEqual(onError.mock.calls, []);
    assert.equal(capturedCtx.hasUI, true);
    assert.equal(setFooter.mock.callCount(), 0, `No footer in ${mode} mode`);
    assert.equal(setEditorComponent.mock.callCount(), 0, `No custom editor in ${mode} mode`);
  }

  const getEntriesSpy = t.mock.method(runtime.session.sessionManager, "getEntries");
  const getSessionNameSpy = t.mock.method(runtime.session.sessionManager, "getSessionName");

  initTheme("dark");
  const { terminal, sendInput, setColumns, clear, rawOutput, output } = createCaptureTerminal();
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
    (text) =>
      text.includes("── ~/projects/pi-packages ") &&
      text.includes("✓ edit src/config.ts · +1 / -1"),
  );
  // Collapsed by default on one self-rendered line: no diff lines and no expand-shortcut clutter.
  assert.equal(initialRendered.includes("const port = 8080;"), false);
  assert.equal(initialRendered.includes("to expand"), false);
  // Bottom status row sits directly in the editor's bottom border with no trailing footer lines below it.
  assert.match(initialRendered, /── [^\n]*↑100 ↓20[^\n]* ──+\s*$/u);

  assert.ok(capturedCtx);
  // Editor text stays editable between the top and bottom status borders.
  clear();
  capturedCtx.ui.setEditorText("draft prompt");
  assert.equal(capturedCtx.ui.getEditorText(), "draft prompt");
  await waitForOutput((text) => text.includes("draft prompt"));
  capturedCtx.ui.setEditorText("");

  // Toggling setToolsExpanded(true) reveals the full diff, and false collapses it again.
  clear();
  capturedCtx.ui.setToolsExpanded(true);
  await waitForOutput((text) => text.includes("const port = 8080;"));
  capturedCtx.ui.setToolsExpanded(false);

  getEntriesSpy.mock.resetCalls();
  getSessionNameSpy.mock.resetCalls();
  clear();
  capturedCtx.ui.setStatus("background", "background: 1 running\u001b]52;c;YQ==\u0007");
  capturedCtx.ui.setStatus("subagents", "subagents: 2 running");
  capturedCtx.ui.setStatus("swarm", "swarm: 1 working");
  const rendered = await waitForOutput((text) =>
    text.includes(
      "── ~/projects/pi-packages · swarm: 1 working · subagents: 2 running · background: 1 running ",
    ),
  );
  assert.equal(getEntriesSpy.mock.callCount(), 0);
  assert.equal(getSessionNameSpy.mock.callCount(), 0);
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
    text.includes("... · swarm: 1 working · subagents: 3 running · background: 1 running ──"),
  );
  assert.equal(getEntriesSpy.mock.callCount(), 0);
  assert.equal(getSessionNameSpy.mock.callCount(), 0);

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
  getEntriesSpy.mock.resetCalls();
  clear();
  assert.ok(previousLeafId);
  await runtime.session.navigateTree(previousLeafId);
  assert.equal(sm.getLeafId(), previousLeafId);
  clear();
  capturedCtx.ui.setStatus("swarm", "swarm: 2 working");
  await waitForOutput(
    (text) => text.includes("swarm: 2 working") && text.includes("$0.040 · ↑1.1k ↓220"),
  );

  getEntriesSpy.mock.resetCalls();
  getSessionNameSpy.mock.resetCalls();
  clear();
  capturedCtx.ui.setStatus("swarm", "swarm: 1 working");
  await waitForOutput((text) => text.includes("swarm: 1 working"));
  assert.equal(getEntriesSpy.mock.callCount(), 0);
  assert.equal(getSessionNameSpy.mock.callCount(), 0);

  // In-session reload/rebind seeds active-branch user prompts into the recreated StatuslineEditor.
  await runtime.session.reload();
  assert.ok(capturedCtx);
  assert.equal(capturedCtx.ui.getEditorText(), "");
  sendInput("\u001b[A");
  assert.equal(capturedCtx.ui.getEditorText(), "Update config");
  capturedCtx.ui.setEditorText("");
});
