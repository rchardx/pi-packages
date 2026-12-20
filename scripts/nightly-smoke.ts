import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { startMockModel, waitFor } from "./mock-model.ts";
import { assetName, loadPackages } from "./nightly-pack.ts";

const workerReport = "Installed worker ready";
const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = fileURLToPath(new URL("../", import.meta.url));

// Run the installed code in a separate, bounded process: neither inherited Pi
// settings nor API-key environment variables may affect the smoke results.
async function verifyInstalled(
  root: string,
  mock: Awaited<ReturnType<typeof startMockModel>>,
): Promise<void> {
  const cwd = join(root, "work");
  const agentDir = join(root, "agent");
  const packages = await loadPackages(repoRoot);
  const sources = packages.map((pkg) => join(root, "node_modules", ...pkg.name.split("/")));
  const extensionSources = packages
    .filter(
      (pkg) =>
        typeof pkg.manifest.pi === "object" &&
        pkg.manifest.pi !== null &&
        "extensions" in pkg.manifest.pi,
    )
    .map((pkg) => join(root, "node_modules", ...pkg.name.split("/")));
  const fetch = globalThis.fetch;
  let blocked = 0;
  let allowMock = false;
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (allowMock && url === `${mock.baseUrl}/chat/completions`) {
      return fetch(input, { ...init, redirect: "error" });
    }
    blocked++;
    throw new Error("Only the loopback model is available in nightly smoke");
  };

  const {
    createAgentSessionFromServices,
    createAgentSessionRuntime,
    createAgentSessionServices,
    ModelRuntime,
    SessionManager,
    SettingsManager,
    VERSION,
  } = await import("@earendil-works/pi-coding-agent");
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: sources }));
  await writeFile(join(agentDir, "models.json"), mock.modelsJson);
  const runtime = await createAgentSessionRuntime(
    async ({ cwd: targetCwd, agentDir: targetAgentDir, sessionManager }) => {
      const settingsManager = SettingsManager.create(targetCwd, targetAgentDir);
      const modelRuntime = await ModelRuntime.create({
        authPath: join(targetAgentDir, "auth.json"),
        modelsPath: join(targetAgentDir, "models.json"),
        modelsStorePath: join(targetAgentDir, "catalog.json"),
        refreshOnCreate: false,
        allowModelNetwork: false,
      });
      const model = modelRuntime.getModel("mock", "test-model");
      assert.ok(model);
      const services = await createAgentSessionServices({
        cwd: targetCwd,
        agentDir: targetAgentDir,
        settingsManager,
        modelRuntime,
        resourceLoaderOptions: {
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
        },
      });
      const created = await createAgentSessionFromServices({ services, sessionManager, model });
      return { ...created, services, diagnostics: services.diagnostics };
    },
    { cwd, agentDir, sessionManager: SessionManager.inMemory(cwd) },
  );
  const runtimeErrors: unknown[] = [];
  let skillCount = 0;
  try {
    assert.deepEqual(runtime.diagnostics, [], "Installed runtime must initialize cleanly");
    const loader = runtime.services.resourceLoader;
    const loaded = loader.getExtensions();
    assert.deepEqual(loaded.errors, [], "Installed extensions must load without errors");
    assert.deepEqual(loaded.warnings ?? [], [], "Installed extensions must load without warnings");
    assert.deepEqual(
      loaded.extensions
        .filter((extension) => extension.sourceInfo.origin === "package")
        .map((extension) => extension.resolvedPath)
        .sort(),
      extensionSources.map((source) => join(source, "index.ts")).sort(),
      "Pi must discover all installed package entrypoints through settings.packages",
    );
    const loadedSkills = loader.getSkills();
    skillCount = loadedSkills.skills.length;
    assert.deepEqual(
      loadedSkills.diagnostics,
      [],
      "Installed skills must load without diagnostics",
    );
    assert.equal(skillCount, 2, "Installed skills package must expose two workflow skills");
    for (const skillName of ["design-review", "review-and-resolve"]) {
      const discovered = loadedSkills.skills.find((skill) => skill.name === skillName);
      assert.ok(discovered, `Pi must discover installed ${skillName} skill`);
      assert.equal(
        discovered.filePath,
        join(root, "node_modules", "@rchardx", "pi-skills", "skills", skillName, "SKILL.md"),
      );
    }

    const { session } = runtime;
    const onError = (error: unknown) => runtimeErrors.push(error);
    await session.bindExtensions({ mode: "print", onError });
    assert.deepEqual(
      session.extensionRunner.getCommandDiagnostics(),
      [],
      "Installed commands must register without conflicts",
    );
    const autocompactCommand = session.extensionRunner.getCommand("autocompact");
    assert.ok(autocompactCommand, "Missing installed command: autocompact");
    assert.equal(
      autocompactCommand.sourceInfo.path,
      join(root, "node_modules", "@rchardx", "pi-compaction", "index.ts"),
    );
    for (const [name, owner] of [
      ["ask", "ask"],
      ["bash", "background"],
      ["bash_cancel", "background"],
      ["subagent", "subagents"],
      ["subagent_cancel", "subagents"],
      ["swarm", "swarm"],
      ["web_search", "web-access"],
      ["web_fetch", "web-access"],
    ]) {
      const info = session.getAllTools().find((tool) => tool.name === name);
      assert.ok(info, `Missing installed tool: ${name}`);
      assert.equal(
        info.sourceInfo.path,
        join(root, "node_modules", "@rchardx", `pi-${owner}`, "index.ts"),
      );
    }
    const gatedTools = ["swarm", "web_search", "web_fetch"] as const;
    for (const name of gatedTools) assert.ok(!session.getActiveToolNames().includes(name));
    // Explicit activation is not consent. Both web tools must still fail closed.
    session.setActiveToolsByName([...session.getActiveToolNames(), ...gatedTools]);

    const execute = (name: string, args: Record<string, unknown>) => {
      const tool = runtime.session.getToolDefinition(name);
      assert.ok(tool, `Missing executable tool: ${name}`);
      const id = `nightly-${name}`;
      const signal = AbortSignal.timeout(10_000);
      const ctx = runtime.session.extensionRunner.createToolContext(id, signal);
      return tool.execute(id, args, signal, undefined, ctx);
    };
    const bash = await execute("bash", {
      command: "printf 'nightly-installed-bash\\n'",
      timeout: 5,
    });
    assert.deepEqual(bash.content, [{ type: "text", text: "nightly-installed-bash\n" }]);

    for (const [name, args, pattern] of [
      [
        "bash",
        { command: "exit 99", background: true, timeout: 5 },
        /Background execution is unavailable in print mode/u,
      ],
      [
        "bash_cancel",
        { job_id: "bg_00000000" },
        /Background execution is unavailable in print mode/u,
      ],
      [
        "ask",
        {
          questions: [
            { id: "smoke", question: "Choose one", options: [{ label: "A" }, { label: "B" }] },
          ],
        },
        /requires tui or rpc mode \(current mode: print\)/u,
      ],
      [
        "subagent",
        { task: "This must not launch a child." },
        /Background subagents require tui or rpc mode/u,
      ],
      [
        "subagent_cancel",
        { id: "00000000-0000-4000-8000-000000000000" },
        /No subagents belong to this session/u,
      ],
      ["swarm", { action: "status" }, /Swarm workers require tui or rpc mode/u],
      ["web_search", { query: "nightly smoke" }, /Search is disabled/u],
      ["web_fetch", { url: "https://example.invalid/nightly-smoke" }, /Fetch is disabled/u],
    ] as const) {
      await assert.rejects(execute(name, args), pattern);
    }

    // A worker loads the child entrypoint only when delegation starts.
    await runtime.newSession();
    const rpc = runtime.session;
    await rpc.bindExtensions({ mode: "rpc", onError });
    rpc.setActiveToolsByName([...rpc.getActiveToolNames(), "swarm"]);
    allowMock = true;
    await execute("swarm", { action: "add", name: "probe", brief: "Check the installed suite." });
    await waitFor(() => rpc.isIdle && !!rpc.getLastAssistantText(), "swarm coordinator reply");
    const update = rpc.sessionManager
      .getEntries()
      .find((entry) => entry.type === "custom_message" && entry.customType === "swarm:board");
    assert.ok(update?.type === "custom_message" && typeof update.content === "string");
    assert.ok(update.content.includes(workerReport), update.content);
    await execute("swarm", { action: "kill", name: "probe" });
  } finally {
    await runtime.dispose();
  }
  assert.deepEqual(runtimeErrors, [], "Installed extension lifecycle handlers must not fail");
  assert.equal(blocked, 0, "Unexpected network requests");
  console.log(
    `Installed smoke passed with Pi ${VERSION} on Node ${process.version}: ${extensionSources.length} package extensions and ${skillCount} skill(s) discovered/loaded; ` +
      "foreground bash; ask/background/subagent/swarm mode guards; empty subagent cancellation; " +
      "web search/fetch consent guards; RPC swarm worker and board delivery with a loopback model. Statusline loading only.",
  );
}

function run(
  command: string,
  args: string[],
  cwd: string,
  timeout: number,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout,
    killSignal: "SIGKILL",
    maxBuffer: 1024 * 1024,
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${command} failed (signal: ${result.signal ?? "none"})`);
}

async function main(args: string[]): Promise<void> {
  const [archivesDir] = args;
  assert.ok(
    args.length === 1 && archivesDir && isAbsolute(archivesDir),
    "Usage: node --import tsx scripts/nightly-smoke.ts <absolute-archives-directory>",
  );
  const archives = (await loadPackages(repoRoot)).map((pkg) =>
    join(archivesDir, assetName(pkg.name)),
  );
  for (const archive of archives) {
    assert.ok((await stat(archive)).isFile(), `Archive is not a regular file: ${archive}`);
  }
  const root = await mkdtemp(join(tmpdir(), "pi-nightly-smoke-"));
  try {
    const location = relative(await realpath(repoRoot), await realpath(root));
    assert.ok(
      location.startsWith(`..${sep}`) || isAbsolute(location),
      "Smoke installation must be outside the checkout; choose an external TMPDIR",
    );
    await writeFile(join(root, "package.json"), JSON.stringify({ private: true }));
    run(
      "npm",
      [
        "install",
        "--prefix",
        root,
        "--legacy-peer-deps",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        ...archives,
      ],
      root,
      120_000,
    );
    for (const directory of ["home", "agent", "work", "tmp"]) {
      await mkdir(join(root, directory));
    }
    run(
      process.execPath,
      ["--import", import.meta.resolve("tsx"), scriptPath, "--installed", root],
      join(root, "work"),
      60_000,
      {
        PATH: `${dirname(process.execPath)}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
        HOME: join(root, "home"),
        TMPDIR: join(root, "tmp"),
        PI_CODING_AGENT_DIR: join(root, "agent"),
        PI_OFFLINE: "1",
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
try {
  if (args[0] === "--installed" && args.length === 2 && args[1]) {
    const mock = await startMockModel(({ tools, results }) => {
      if (tools.includes("swarm_post") && results.length === 0) {
        return [{ name: "swarm_post", args: { to: ["coordinator"], message: workerReport } }];
      }
      return "Done";
    });
    try {
      await verifyInstalled(args[1], mock);
    } finally {
      await mock.close();
    }
  } else {
    await main(args);
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
