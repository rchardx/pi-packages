import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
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
import { inspectPack, loadPackages, type WorkspacePackage } from "./nightly-pack.ts";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const packagesRoot = join(repoRoot, "packages");

const ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "PI_OFFLINE",
  "PI_CODING_AGENT_DIR",
  "PI_SUBAGENTS_CHILD",
  "PI_SWARM_WORKER",
] as const;

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isSkillPackage = (pkg: WorkspacePackage) =>
  record(pkg.manifest.pi) && "skills" in pkg.manifest.pi;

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
  packageSources: string[],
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
    JSON.stringify({ packages: packageSources, retry: { enabled: false } }),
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

test("workspace manifests and tarballs satisfy suite packaging contracts", async () => {
  const packages = await loadPackages(repoRoot);
  assert.deepEqual(
    packages.map((pkg) => pkg.name),
    [
      "@rchardx/pi-ask",
      "@rchardx/pi-background",
      "@rchardx/pi-compaction",
      "@rchardx/pi-skills",
      "@rchardx/pi-statusline",
      "@rchardx/pi-subagents",
      "@rchardx/pi-swarm",
      "@rchardx/pi-web-access",
    ],
  );

  const rootManifest = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8")) as {
    engines?: { node?: string };
    devDependencies?: Record<string, string>;
  };
  assert.ok(rootManifest.engines?.node, "Expected root engines.node");
  const rootDevDeps = rootManifest.devDependencies ?? {};
  const workspaceVersions = new Map(packages.map((pkg) => [pkg.name, pkg.version]));

  for (const pkg of packages) {
    assert.deepEqual(pkg.manifest.engines, { node: rootManifest.engines.node });
    if (record(pkg.manifest.peerDependencies)) {
      for (const [dep, range] of Object.entries(pkg.manifest.peerDependencies)) {
        assert.equal(range, "*", `${pkg.name} peerDependency ${dep} must use "*"`);
        assert.ok(
          Object.hasOwn(rootDevDeps, dep),
          `${pkg.name} peerDependency ${dep} must be pinned in root devDependencies`,
        );
      }
    }
    if (record(pkg.manifest.dependencies)) {
      for (const [dep, range] of Object.entries(pkg.manifest.dependencies)) {
        assert.equal(
          range,
          workspaceVersions.get(dep),
          `${pkg.name} dependency ${dep} must match sibling workspace version`,
        );
      }
    }
    assert.deepEqual(
      pkg.manifest.pi,
      isSkillPackage(pkg) ? { skills: ["./skills"] } : { extensions: ["./index.ts"] },
    );

    const pack = spawnSync("npm", ["pack", "--workspace", pkg.name, "--dry-run", "--json"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.ifError(pack.error);
    assert.equal(pack.status, 0, pack.stderr);
    inspectPack(pack.stdout, pkg.manifest);
  }
});

test("Pi discovers local and managed workspace packages, skill tool references, and subagent role config", async (t) => {
  const skillsReadme = await readFile(join(packagesRoot, "skills", "README.md"), "utf8");
  const subagentsJson = /```json\n([\s\S]*?)\n```/u.exec(skillsReadme)?.[1];
  assert.ok(subagentsJson, "Expected subagents.json example in packages/skills/README.md");
  JSON.parse(subagentsJson);

  const packages = await loadPackages(repoRoot);
  const extensionPackages = packages.filter((pkg) => !isSkillPackage(pkg));
  const skillPackage = packages.find(isSkillPackage);
  assert.ok(skillPackage, "Expected @rchardx/pi-skills workspace package");

  let subagentRolesSection: string | undefined;
  const local = await createSuiteRuntime(
    t,
    packages.map((pkg) => pkg.directory),
    {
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
    },
  );
  assert.deepEqual(
    extensionSummary(local.runtime),
    extensionPackages.map((pkg) => ({
      resolvedPath: join(pkg.directory, "index.ts"),
      source: pkg.directory,
      baseDir: pkg.directory,
    })),
  );
  const localSkills = local.runtime.services.resourceLoader.getSkills().skills;
  assert.ok(localSkills.length > 0, "Expected discovered workspace skills");
  for (const skill of localSkills) {
    assert.equal(skill.sourceInfo.source, skillPackage.directory);
    assert.equal(skill.sourceInfo.origin, "package");
    assert.equal(skill.sourceInfo.baseDir, skillPackage.directory);
  }

  const runtimeErrors: unknown[] = [];
  await local.runtime.session.bindExtensions({
    mode: "rpc",
    onError: (error) => runtimeErrors.push(error),
  });
  assert.deepEqual(runtimeErrors, []);

  const registeredTools = new Set(local.runtime.session.getAllTools().map((tool) => tool.name));
  for (const skill of localSkills) {
    const skillMarkdown = await readFile(skill.filePath, "utf8");
    const referencedTools = new Set<string>();
    for (const match of skillMarkdown.matchAll(/`([^`\n]+)`/gu)) {
      for (const token of (match[1] ?? "").matchAll(
        /\b(?:subagent(?:_[a-z]+)?|ask|bash_cancel|swarm(?:_[a-z]+)?|web_[a-z]+)\b/gu,
      )) {
        referencedTools.add(token[0]);
      }
    }
    assert.ok(
      referencedTools.size > 0,
      `Expected ${skill.name} skill to reference workspace tools`,
    );
    for (const toolName of referencedTools) {
      assert.ok(
        registeredTools.has(toolName),
        `${skill.name} references unregistered workspace tool: ${toolName}`,
      );
    }
  }
  await local.runtime.session.sendCustomMessage(
    { customType: "roles-probe", content: "probe", display: false },
    { triggerTurn: true },
  );
  assert.deepEqual(runtimeErrors, []);
  assert.match(subagentRolesSection ?? "", /^- reviewer \(/mu);

  const specs = packages.map((pkg) => `npm:${pkg.name}@${pkg.version}`);
  const managed = await createSuiteRuntime(t, specs, {
    prepare: async (agentDir) => {
      for (const pkg of packages) {
        const target = join(agentDir, "npm", "node_modules", ...pkg.name.split("/"));
        await mkdir(target, { recursive: true });
        await cp(join(pkg.directory, "package.json"), join(target, "package.json"));
        if (isSkillPackage(pkg)) {
          await cp(join(pkg.directory, "skills"), join(target, "skills"), { recursive: true });
        } else {
          await cp(join(pkg.directory, "index.ts"), join(target, "index.ts"));
          await cp(join(pkg.directory, "src"), join(target, "src"), { recursive: true });
        }
      }
    },
  });
  assert.deepEqual(
    extensionSummary(managed.runtime),
    extensionPackages.map((pkg) => {
      const baseDir = join(managed.agentDir, "npm", "node_modules", ...pkg.name.split("/"));
      return {
        resolvedPath: join(baseDir, "index.ts"),
        source: `npm:${pkg.name}@${pkg.version}`,
        baseDir,
      };
    }),
  );
  const managedSkillBaseDir = join(
    managed.agentDir,
    "npm",
    "node_modules",
    ...skillPackage.name.split("/"),
  );
  const managedSkills = managed.runtime.services.resourceLoader.getSkills().skills;
  assert.deepEqual(
    managedSkills.map((skill) => skill.name),
    localSkills.map((skill) => skill.name),
  );
  for (const skill of managedSkills) {
    assert.equal(skill.sourceInfo.source, `npm:${skillPackage.name}@${skillPackage.version}`);
    assert.equal(skill.sourceInfo.origin, "package");
    assert.equal(skill.sourceInfo.baseDir, managedSkillBaseDir);
  }
});
