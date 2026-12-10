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
  type ExtensionFactory,
  type ExtensionUIContext,
  InteractiveMode,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import type { Terminal } from "@earendil-works/pi-tui";

const statuslineRoot = fileURLToPath(new URL("../", import.meta.url));
const ENV_KEYS = ["HOME", "USERPROFILE", "PI_OFFLINE", "PI_CODING_AGENT_DIR"] as const;

function isolatePiEnv(t: TestContext, agentDir: string, homeDir: string): void {
  const previous = new Map<string, string | undefined>(
    ENV_KEYS.map((key) => [key, process.env[key]]),
  );
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  process.env.PI_OFFLINE = "1";
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function createUIContext(overrides: Partial<ExtensionUIContext> = {}): ExtensionUIContext {
  return {
    select: async () => undefined,
    confirm: async () => false,
    input: async () => undefined,
    notify: () => {},
    onTerminalInput: () => () => {},
    setStatus: () => {},
    setWorkingMessage: () => {},
    setWorkingVisible: () => {},
    setWorkingIndicator: () => {},
    setHiddenThinkingLabel: () => {},
    setWidget: () => {},
    setFooter: () => {},
    setHeader: () => {},
    setTitle: () => {},
    custom: async () => undefined as never,
    pasteToEditor: () => {},
    setEditorText: () => {},
    getEditorText: () => "",
    editor: async () => undefined,
    addAutocompleteProvider: () => {},
    setEditorComponent: () => {},
    getEditorComponent: () => undefined,
    theme: {} as Theme,
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "UI not available" }),
    getToolsExpanded: () => false,
    setToolsExpanded: () => {},
    ...overrides,
  };
}

function createCaptureTerminal(initialColumns = 140): {
  terminal: Terminal;
  setColumns: (columns: number) => void;
  clear: () => void;
  rawOutput: () => string;
  output: () => string;
} {
  let currentColumns = initialColumns;
  const chunks: string[] = [];
  const terminal: Terminal = {
    start() {},
    stop() {},
    async drainInput() {},
    write(data) {
      chunks.push(data);
    },
    get columns() {
      return currentColumns;
    },
    get rows() {
      return 40;
    },
    get kittyProtocolActive() {
      return false;
    },
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus() {},
  };
  return {
    terminal,
    setColumns: (columns: number) => {
      currentColumns = columns;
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

async function createStatuslineRuntime(
  t: TestContext,
  options: {
    extensionFactories?: ExtensionFactory[];
    tools?: string[];
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "pi-statusline-"));
  const homeDir = join(root, "home");
  const agentDir = join(root, "agent");
  const cwd = join(root, "cwd");
  await Promise.all([
    mkdir(homeDir, { recursive: true }),
    mkdir(agentDir, { recursive: true }),
    mkdir(cwd, { recursive: true }),
  ]);
  t.after(() => rm(root, { recursive: true, force: true }));
  isolatePiEnv(t, agentDir, homeDir);

  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: [statuslineRoot] }));

  const runtime = await createAgentSessionRuntime(
    async ({ cwd: targetCwd, agentDir: targetAgentDir, sessionManager, sessionStartEvent }) => {
      const settingsManager = SettingsManager.create(targetCwd, targetAgentDir);
      const modelRuntime = await ModelRuntime.create({
        authPath: join(targetAgentDir, "auth.json"),
        modelsPath: join(targetAgentDir, "models.json"),
        modelsStorePath: join(targetAgentDir, "catalog.json"),
        refreshOnCreate: false,
        allowModelNetwork: false,
      });
      const services = await createAgentSessionServices({
        cwd: targetCwd,
        agentDir: targetAgentDir,
        settingsManager,
        modelRuntime,
        resourceLoaderOptions: {
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          ...(options.extensionFactories ? { extensionFactories: options.extensionFactories } : {}),
        },
      });
      const created = await createAgentSessionFromServices({
        services,
        sessionManager,
        ...(sessionStartEvent ? { sessionStartEvent } : {}),
        ...(options.tools ? { tools: options.tools } : {}),
      });
      return { ...created, services, diagnostics: services.diagnostics };
    },
    {
      cwd,
      agentDir,
      sessionManager: SessionManager.inMemory(cwd),
    },
  );
  t.after(() => runtime.dispose());

  assert.deepEqual(runtime.diagnostics, []);
  assert.deepEqual(runtime.services.resourceLoader.getExtensions().errors, []);

  return { runtime, cwd };
}

test("statusline renders prioritized inline statuses, adapts to narrow widths, and strips non-SGR sequences in TUI mode", async (t: TestContext) => {
  let capturedCtx: ExtensionContext | undefined;
  const { runtime, cwd } = await createStatuslineRuntime(t, {
    extensionFactories: [
      (pi) => {
        pi.on("session_start", (_event, ctx) => {
          capturedCtx = ctx;
        });
      },
    ],
  });

  initTheme();
  const { terminal, setColumns, clear, rawOutput, output } = createCaptureTerminal();
  const mode = new InteractiveMode(runtime, {
    terminal,
    tuiMode: "regular",
    verbose: false,
  });
  await mode.init();
  t.after(() => mode.stop());

  assert.ok(capturedCtx);
  clear();
  capturedCtx.ui.setStatus("background", "background: 1 running\u001b]52;c;YQ==\u0007");
  capturedCtx.ui.setStatus("subagents", "subagents: 2 running");
  capturedCtx.ui.setStatus("swarm", "swarm: 1 working");
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(rawOutput().includes("\u001b]52;"), false);
  const rendered = output();
  assert.ok(
    rendered.includes(`${cwd} · swarm: 1 working · subagents: 2 running · background: 1 running`),
    `Expected inline statusline in output:\n${rendered}`,
  );
  assert.ok(
    !rendered.includes("\nswarm: 1 working"),
    "extension statuses must not render on a separate third footer row",
  );
  assert.equal(rendered.includes("(sub)"), false);

  // Shrink terminal width in the same session to verify narrow widths propagate to the footer.
  setColumns(76);
  clear();
  capturedCtx.ui.setStatus("subagents", "subagents: 3 running");
  await new Promise((resolve) => setTimeout(resolve, 50));

  const narrowRendered = output();
  assert.ok(
    narrowRendered.includes(
      "... · swarm: 1 working · subagents: 3 running · background: 1 running",
    ),
    `Expected elided cwd and intact statuses in narrow output:\n${narrowRendered}`,
  );
});

test("statusline is a no-op outside interactive tui mode", async (t: TestContext) => {
  for (const hostMode of ["rpc", "print", "json"] as const) {
    const { runtime } = await createStatuslineRuntime(t, { tools: [] });
    let footerCalls = 0;
    await runtime.session.bindExtensions({
      mode: hostMode,
      uiContext: createUIContext({
        setFooter: () => {
          footerCalls++;
        },
      }),
    });
    assert.equal(footerCalls, 0);
  }
});
