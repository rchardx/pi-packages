import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import {
  type AgentSessionRuntime,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  type ExtensionFactory,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { loadManifest, stagePackage } from "./nightly-pack.ts";

const repoRoot = resolve(import.meta.dirname, "..");
const manifest = loadManifest(repoRoot);

const ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "PI_OFFLINE",
  "PI_CODING_AGENT_DIR",
  "PI_SUBAGENTS_CHILD",
  "PI_SWARM_WORKER",
] as const;

/** Loopback provider with no listener: suite runtimes run on this explicit model, so prompt
 * probes never reach a hosted API through ambient provider keys. */
const OFFLINE_MODELS = JSON.stringify({
  providers: {
    offline: {
      baseUrl: "http://127.0.0.1:9/v1",
      api: "openai-completions",
      apiKey: "offline",
      models: [
        {
          id: "probe",
          name: "Probe",
          reasoning: false,
          input: ["text"],
          contextWindow: 8192,
          maxTokens: 256,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
      ],
    },
  },
});

async function createSuiteRuntime(
  t: TestContext,
  source: string,
  options?: {
    extensionFactories?: ExtensionFactory[];
    prepare?: (agentDir: string) => Promise<void>;
  },
): Promise<{ runtime: AgentSessionRuntime; agentDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "pi-packages-suite-"));
  const homeDir = join(root, "home");
  const agentDir = join(root, "agent");
  const cwd = join(root, "cwd");
  await Promise.all([homeDir, agentDir, cwd].map((dir) => mkdir(dir, { recursive: true })));
  t.after(() => rm(root, { recursive: true, force: true }));

  const previous = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  process.env.PI_OFFLINE = "1";
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.PI_SUBAGENTS_CHILD;
  delete process.env.PI_SWARM_WORKER;
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  await options?.prepare?.(agentDir);
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ packages: [source], retry: { enabled: false } }),
  );
  await writeFile(join(agentDir, "models.json"), OFFLINE_MODELS);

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
      const model = modelRuntime.getModel("offline", "probe");
      assert.ok(model);
      const services = await createAgentSessionServices({
        cwd: targetCwd,
        agentDir: targetAgentDir,
        settingsManager,
        modelRuntime,
        resourceLoaderOptions: {
          ...(options?.extensionFactories
            ? { extensionFactories: options.extensionFactories }
            : {}),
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
  t.after(() => runtime.dispose());

  assert.deepEqual(runtime.diagnostics, []);
  const loadedExtensions = runtime.services.resourceLoader.getExtensions();
  assert.deepEqual(loadedExtensions.errors, []);
  assert.deepEqual(loadedExtensions.warnings ?? [], []);
  assert.deepEqual(runtime.services.resourceLoader.getSkills().diagnostics, []);

  return { runtime, agentDir };
}

const extensionSummary = (runtime: AgentSessionRuntime) =>
  runtime.services.resourceLoader
    .getExtensions()
    .extensions.filter((ext) => !ext.hidden && ext.sourceInfo.origin === "package")
    .map((ext) => ({
      resolvedPath: ext.resolvedPath,
      source: ext.sourceInfo.source,
      baseDir: ext.sourceInfo.baseDir,
    }));

async function directories(path: string) {
  const entries = await readdir(join(repoRoot, path), { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

test("the private package declares each extension separately and relies on Pi's host libraries", async () => {
  assert.ok(!("workspaces" in manifest));
  assert.ok(!("dependencies" in manifest));
  assert.ok(!("optionalDependencies" in manifest));
  const extensions = await directories("extensions");
  assert.deepEqual(manifest.pi, {
    extensions: extensions.map((name) => `./extensions/${name}/index.ts`),
    skills: ["./skills"],
  });
  for (const [name, range] of Object.entries(manifest.peerDependencies)) {
    assert.equal(range, "*", `${name} must use the host version`);
    assert.match(
      manifest.devDependencies[name] ?? "",
      /^\d+\.\d+\.\d+$/u,
      `${name} must be pinned for development`,
    );
  }
});

async function checkDiscovery(runtime: AgentSessionRuntime, source: string, baseDir: string) {
  assert.deepEqual(
    extensionSummary(runtime),
    manifest.pi.extensions.map((entry) => ({
      resolvedPath: join(baseDir, entry),
      source,
      baseDir,
    })),
  );
  const { skills } = runtime.services.resourceLoader.getSkills();
  assert.deepEqual(skills.map((skill) => skill.name).sort(), await directories("skills"));
  for (const skill of skills) {
    assert.equal(skill.sourceInfo.source, source);
    assert.equal(skill.sourceInfo.origin, "package");
    assert.equal(skill.sourceInfo.baseDir, baseDir);
    assert.equal(skill.baseDir, join(baseDir, "skills", skill.name));
    assert.equal(skill.disableModelInvocation, true);
  }
  return skills;
}

test("one local source exposes the suite, workflow tool references and documented role config", async (t) => {
  const skillsReadme = await readFile(join(repoRoot, "skills", "README.md"), "utf8");
  const subagentsJson = /```json\n([\s\S]*?)\n```/u.exec(skillsReadme)?.[1];
  assert.ok(subagentsJson, "Expected subagents.json example in skills/README.md");
  JSON.parse(subagentsJson);

  let subagentRolesSection: string | undefined;
  const { runtime } = await createSuiteRuntime(t, repoRoot, {
    extensionFactories: [
      (pi) => {
        pi.on("before_agent_start", (event) => {
          subagentRolesSection = event.systemPromptOptions.sections.subagent_roles;
        });
      },
    ],
    prepare: async (agentDir) => {
      await writeFile(join(agentDir, "subagents.json"), subagentsJson);
    },
  });
  const skills = await checkDiscovery(runtime, repoRoot, repoRoot);
  const runtimeErrors: unknown[] = [];
  await runtime.session.bindExtensions({
    mode: "rpc",
    onError: (error) => runtimeErrors.push(error),
  });
  assert.deepEqual(runtimeErrors, []);

  const registeredTools = new Set(runtime.session.getAllTools().map((tool) => tool.name));
  for (const skill of skills) {
    const skillMarkdown = await readFile(skill.filePath, "utf8");
    const referencedTools = new Set<string>();
    for (const match of skillMarkdown.matchAll(/`([^`\n]+)`/gu)) {
      for (const token of (match[1] ?? "").matchAll(
        /\b(?:subagent(?:_[a-z]+)?|ask|bash_cancel|swarm(?:_[a-z]+)?|web_[a-z]+)\b/gu,
      )) {
        referencedTools.add(token[0]);
      }
    }
    assert.ok(referencedTools.size > 0, `Expected ${skill.name} skill to reference suite tools`);
    for (const toolName of referencedTools) {
      assert.ok(
        registeredTools.has(toolName),
        `${skill.name} references unregistered suite tool: ${toolName}`,
      );
    }
  }
  await runtime.session.sendCustomMessage(
    { customType: "roles-probe", content: "probe", display: false },
    { triggerTurn: true },
  );
  assert.deepEqual(runtimeErrors, []);
  assert.match(subagentRolesSection ?? "", /^- reviewer \(/mu);
});

test("one simulated managed install discovers the same entrypoints and explicit skills", async (t) => {
  const source = `npm:${manifest.name}@${manifest.version}`;
  const packageDir = (agentDir: string) => join(agentDir, "npm", "node_modules", manifest.name);
  const { runtime, agentDir } = await createSuiteRuntime(t, source, {
    prepare: (dir) => stagePackage(repoRoot, packageDir(dir), manifest),
  });
  await checkDiscovery(runtime, source, packageDir(agentDir));
});
