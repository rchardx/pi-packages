import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const ENV_KEYS = ["HOME", "USERPROFILE", "PI_OFFLINE", "PI_CODING_AGENT_DIR"] as const;

test("manifest stays dependency-free and Pi discovers all package skills without diagnostics", async (t: TestContext) => {
  const manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) as {
    private?: boolean;
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };
  assert.equal(manifest.private, true);
  assert.equal(manifest.dependencies, undefined);
  assert.equal(manifest.optionalDependencies, undefined);

  const dir = await mkdtemp(join(tmpdir(), "pi-skills-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const previous = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  process.env.PI_OFFLINE = "1";
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  await writeFile(join(dir, "settings.json"), JSON.stringify({ packages: [packageRoot] }));
  const loader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager: SettingsManager.create(dir, dir),
    noExtensions: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();

  const entries = await readdir(join(packageRoot, "skills"), { withFileTypes: true });
  const expectedDirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.ok(expectedDirs.length > 0);

  const { skills, diagnostics } = loader.getSkills();
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(skills.map((skill) => skill.name).sort(), expectedDirs);
  for (const skill of skills) {
    assert.equal(skill.name, basename(skill.baseDir));
  }
  const byName = new Map(skills.map((skill) => [skill.name, skill.disableModelInvocation]));
  assert.equal(byName.get("review-and-resolve"), true);
  assert.equal(byName.get("talk-through"), true);
  assert.equal(byName.get("deep-research"), false);
});
