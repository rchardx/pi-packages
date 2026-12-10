import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createAgentSessionServices,
  ModelRuntime,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const skillsRoot = join(packageRoot, "skills");
const ENV_KEYS = ["HOME", "USERPROFILE", "PI_OFFLINE", "PI_CODING_AGENT_DIR"] as const;

async function listSkillDirs(): Promise<string[]> {
  if (!existsSync(skillsRoot)) return [];
  const entries = await readdir(skillsRoot, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

test("package.json stays private and free of runtime dependencies", async () => {
  const manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) as {
    private?: boolean;
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };
  assert.equal(manifest.private, true);
  assert.equal(manifest.dependencies, undefined);
  assert.equal(manifest.optionalDependencies, undefined);
});

test("Pi discovers package skills cleanly without diagnostics", async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), "pi-skills-"));
  const homeDir = join(root, "home");
  const agentDir = join(root, "agent");
  const cwd = join(root, "cwd");
  await Promise.all([
    mkdir(homeDir, { recursive: true }),
    mkdir(agentDir, { recursive: true }),
    mkdir(cwd, { recursive: true }),
  ]);
  t.after(() => rm(root, { recursive: true, force: true }));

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

  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: [packageRoot] }));

  const settingsManager = SettingsManager.create(cwd, agentDir);
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
    modelsStorePath: join(agentDir, "catalog.json"),
    refreshOnCreate: false,
    allowModelNetwork: false,
  });

  const services = await createAgentSessionServices({
    cwd,
    agentDir,
    settingsManager,
    modelRuntime,
    resourceLoaderOptions: {
      noExtensions: true,
      noThemes: true,
      noContextFiles: true,
    },
  });

  const expectedDirs = await listSkillDirs();
  assert.ok(expectedDirs.length > 0, "packages/skills must contain at least one skill");
  const loadedSkills = services.resourceLoader.getSkills();

  assert.deepEqual(loadedSkills.diagnostics, []);
  assert.deepEqual(loadedSkills.skills.map((skill) => skill.name).sort(), expectedDirs);
  for (const skill of loadedSkills.skills) {
    assert.equal(skill.name, basename(skill.baseDir));
  }

  const byName = new Map(loadedSkills.skills.map((skill) => [skill.name, skill]));
  assert.equal(byName.get("review-and-resolve")?.disableModelInvocation, true);
  assert.equal(byName.get("talk-through")?.disableModelInvocation, true);
  assert.equal(byName.get("deep-research")?.disableModelInvocation, false);
});
