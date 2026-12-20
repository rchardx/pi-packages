import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  assetName,
  inspectPack,
  loadPackages,
  nightlyVersion,
  packNightly,
} from "./nightly-pack.ts";

const sha = "0123456789abcdef0123456789abcdef01234567";
const packEntry = (paths: string[], filename = "fixture.tgz") => ({
  filename,
  files: paths.map((path) => ({ path })),
});
const packJson = (paths: string[], filename?: string) =>
  JSON.stringify([packEntry(paths, filename)]);

async function fixture(t: TestContext, files = ["index.ts", "src", "README.md"]) {
  const root = await mkdtemp(join(tmpdir(), "pi-nightly-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "packages", "example");
  await mkdir(join(directory, "src"), { recursive: true });
  const manifest = {
    name: "@rchardx/pi-example",
    version: "0.1.0",
    private: true,
    type: "module",
    files,
    dependencies: { "@rchardx/pi-example": "0.1.0", "external-dep": "1.2.3" },
    pi: { extensions: ["./index.ts"] },
    scripts: { prepack: "node -e 'process.exit(99)'" },
  };
  const original = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(join(directory, "package.json"), original);
  for (const file of ["index.ts", "src/runtime.ts", "README.md", "LICENSE"]) {
    await writeFile(join(directory, file), `fixture: ${file}\n`);
  }
  return { root, directory, original, destination: join(root, "archives") };
}

test("nightly versions combine each stable base, run number and complete commit", () => {
  assert.equal(nightlyVersion("0.1.0", "42", sha), `0.1.0-nightly.42.g${sha}`);
  assert.equal(nightlyVersion("2.3.4", "43", sha), `2.3.4-nightly.43.g${sha}`);
  for (const base of ["", "01.1.0", "0.1", "0.1.0-rc.1", "0.1.0+build"]) {
    assert.throws(() => nightlyVersion(base, "42", sha), /stable package base/u);
  }
  for (const run of ["0", "01", "-1", "1.5", "", "42\n"]) {
    assert.throws(() => nightlyVersion("0.1.0", run, sha), /run number/u);
  }
  for (const invalid of ["abc123", sha.toUpperCase(), `${sha}\n`, "a".repeat(41)]) {
    assert.throws(() => nightlyVersion("0.1.0", "42", invalid), /commit SHA/u);
  }
});

test("asset filenames stay fixed across versions and reject unexpected package names", () => {
  assert.equal(assetName("@rchardx/pi-ask"), "pi-ask-nightly.tgz");
  assert.equal(assetName("@rchardx/pi-web-access"), "pi-web-access-nightly.tgz");
  assert.throws(() => assetName("../../outside"), /Unexpected workspace/u);
  assert.throws(() => assetName("@other/pi-ask"), /Unexpected workspace/u);
});

const extFiles = ["index.ts", "src/runtime.ts", "package.json", "README.md", "LICENSE"];
const skillFiles = ["skills/review-and-resolve/SKILL.md", "package.json", "README.md", "LICENSE"];
const skillManifest = { pi: { skills: ["./skills"] } };

test("pack inspection requires a single safe tarball in either npm format", () => {
  const keyed = { "@rchardx/pi-example": packEntry(extFiles) };
  assert.equal(inspectPack(JSON.stringify(keyed)), "fixture.tgz");
  assert.throws(() => inspectPack(packJson(extFiles, "../escape.tgz")), /filename/u);
  for (const bad of [
    "[]",
    "{}",
    JSON.stringify({
      "@rchardx/pi-a": { filename: "a.tgz", files: [] },
      "@rchardx/pi-b": { filename: "b.tgz", files: [] },
    }),
  ]) {
    assert.throws(() => inspectPack(bad), /one npm tarball/u);
  }
});

for (const { kind, files, manifest, forbidden } of [
  {
    kind: "extension",
    files: extFiles,
    manifest: undefined,
    forbidden: ["src/.secret.ts", "src/../config.ts", "src/key.json"],
  },
  {
    kind: "skill",
    files: skillFiles,
    manifest: skillManifest,
    forbidden: ["skills/BadName/SKILL.md", "skills/review-and-resolve/extra.txt", "index.ts"],
  },
]) {
  test(`pack inspection enforces the ${kind} file allowlist and required files`, () => {
    const inspect = (paths: string[]) => inspectPack(packJson(paths), manifest);
    assert.equal(inspect(files), "fixture.tgz");
    for (const extra of [".env", "test/a.test.ts", ...forbidden]) {
      assert.throws(() => inspect([...files, extra]), /Unexpected tarball file/u);
    }
    for (const required of files) {
      assert.throws(() => inspect(files.filter((path) => path !== required)), /missing/u);
    }
  });
}

test("skill packs support multiple skills but never mixed extension manifests", () => {
  assert.equal(
    inspectPack(packJson([...skillFiles, "skills/design-review/SKILL.md"]), skillManifest),
    "fixture.tgz",
  );
  assert.throws(() => inspectPack(packJson(skillFiles), {}), /missing pi configuration/u);
  assert.throws(
    () =>
      inspectPack(packJson(skillFiles), {
        pi: { extensions: ["./index.ts"], skills: ["./skills"] },
      }),
    /either pi\.extensions or pi\.skills/u,
  );
});

test("real npm pack changes only staged versions and retains private package metadata", async (t) => {
  const ok = await fixture(t);
  await packNightly(ok.root, ok.destination, "42", sha);
  assert.deepEqual(await readdir(ok.destination), ["pi-example-nightly.tgz"]);
  assert.equal(await readFile(join(ok.directory, "package.json"), "utf8"), ok.original);
  const archive = join(ok.destination, "pi-example-nightly.tgz");
  const packed = JSON.parse(
    execFileSync("tar", ["-xOf", archive, "package/package.json"], { encoding: "utf8" }),
  );
  assert.equal(packed.version, `0.1.0-nightly.42.g${sha}`);
  assert.deepEqual(packed.dependencies, {
    "@rchardx/pi-example": `0.1.0-nightly.42.g${sha}`,
    "external-dep": "1.2.3",
  });
  assert.equal(packed.private, true);
  assert.deepEqual(packed.pi, { extensions: ["./index.ts"] });
  assert.equal(
    execFileSync("tar", ["-xOf", archive, "package/src/runtime.ts"], { encoding: "utf8" }),
    "fixture: src/runtime.ts\n",
  );
});

test("invalid inputs cannot create or overwrite a destination", async (t) => {
  const guarded = await fixture(t);
  await assert.rejects(packNightly(guarded.root, guarded.destination, "0", sha), /run number/u);
  await assert.rejects(readdir(guarded.destination), { code: "ENOENT" });
  await mkdir(guarded.destination);
  await writeFile(join(guarded.destination, "keep.txt"), "existing archive");
  await assert.rejects(packNightly(guarded.root, guarded.destination, "42", sha), /must be empty/u);
  assert.equal(await readFile(join(guarded.destination, "keep.txt"), "utf8"), "existing archive");
});

test("private files fail packaging without modifying sources", async (t) => {
  const leaked = await fixture(t, ["*"]);
  await writeFile(join(leaked.directory, "credentials.json"), "not-a-real-secret");
  await assert.rejects(
    packNightly(leaked.root, leaked.destination, "42", sha),
    /Unexpected tarball file/u,
  );
  assert.equal(await readFile(join(leaked.directory, "package.json"), "utf8"), leaked.original);
});

test("package discovery requires private workspaces", async (t) => {
  const { root, directory } = await fixture(t);
  assert.deepEqual(
    (await loadPackages(root)).map((pkg) => pkg.name),
    ["@rchardx/pi-example"],
  );
  await writeFile(
    join(directory, "package.json"),
    JSON.stringify({ name: "@rchardx/pi-example", version: "0.1.0" }),
  );
  await assert.rejects(loadPackages(root), /private workspace/u);
});
