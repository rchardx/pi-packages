import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { inspectPack, loadManifest, nightlyVersion, packNightly } from "./nightly-pack.ts";

const sha = "0123456789abcdef0123456789abcdef01234567";
const pi = { extensions: ["./extensions/example/index.ts"], skills: ["./skills"] };
const files = [
  "package.json",
  "README.md",
  "LICENSE",
  "extensions/example/index.ts",
  "extensions/example/src/runtime.ts",
  "shared/agents/session.ts",
  "shared/ui/ask-form.ts",
  "skills/example/SKILL.md",
];
const packEntry = (paths: string[], filename = "fixture.tgz") => ({
  filename,
  files: paths.map((path) => ({ path })),
});

async function fixture(
  t: TestContext,
  include = ["extensions", "shared/agents/*.ts", "shared/ui/*.ts", "skills"],
) {
  const root = await mkdtemp(join(tmpdir(), "pi-nightly-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifest = {
    name: "@rchardx/pi-packages",
    version: "0.1.0",
    private: true,
    type: "module",
    files: include,
    pi,
    scripts: { prepack: "node -e 'process.exit(99)'" },
  };
  const original = `${JSON.stringify(manifest, null, 2)}\n`;
  for (const file of files) {
    const path = join(root, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, file === "package.json" ? original : `fixture: ${file}\n`);
  }
  return { root, manifest, original, destination: join(root, "archives") };
}

test("nightly versions combine a stable base, run number and complete commit", () => {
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

test("pack inspection requires a single safe tarball in either npm format", () => {
  const entry = packEntry(files);
  for (const result of [[entry], { "@rchardx/pi-packages": entry }]) {
    assert.deepEqual(inspectPack(JSON.stringify(result), pi), {
      filename: entry.filename,
      paths: files,
    });
  }
  assert.throws(
    () => inspectPack(JSON.stringify([packEntry(files, "../escape.tgz")]), pi),
    /filename/u,
  );
  for (const bad of [[], {}, { a: entry, b: entry }]) {
    assert.throws(() => inspectPack(JSON.stringify(bad), pi), /one npm tarball/u);
  }
});

test("the archive contains declared entrypoints, runtime modules and skills, not development files", () => {
  const inspect = (paths: string[]) => inspectPack(JSON.stringify([packEntry(paths)]), pi);
  for (const extra of [
    ".env",
    "scripts/release.ts",
    "extensions/extra/index.ts",
    "extensions/extra/src/secret.ts",
    "extensions/example/test/unit.test.ts",
    "extensions/example/src/.secret.ts",
    "extensions/example/src/../config.ts",
    "extensions/example/src/key.json",
    "shared/other/runtime.ts",
    "shared/agents/test/unit.ts",
    "shared/agents/unit.test.ts",
    "shared/ui/test/unit.ts",
    "shared/ui/unit.test.ts",
    "skills/BadName/SKILL.md",
    "skills/example/extra.txt",
  ]) {
    assert.throws(() => inspect([...files, extra]), /Unexpected tarball file/u);
  }
  for (const required of files) {
    assert.throws(() => inspect(files.filter((path) => path !== required)), /missing/u);
  }
});

test("real npm pack changes only the staged version and produces one private archive", async (t) => {
  const { root, manifest, original, destination } = await fixture(t);
  await packNightly(root, destination, "42", sha);
  assert.deepEqual(await readdir(destination), ["pi-packages-nightly.tgz"]);
  assert.equal(await readFile(join(root, "package.json"), "utf8"), original);
  const archive = join(destination, "pi-packages-nightly.tgz");
  const read = (path: string) =>
    execFileSync("tar", ["-xOf", archive, `package/${path}`], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(read("package.json")), {
    ...manifest,
    version: `0.1.0-nightly.42.g${sha}`,
  });
  for (const path of files.filter((file) => file !== "package.json")) {
    assert.equal(read(path), `fixture: ${path}\n`);
  }
});

test("invalid inputs cannot create or overwrite a destination", async (t) => {
  const { root, destination, manifest } = await fixture(t);
  await assert.rejects(packNightly(root, destination, "0", sha), /run number/u);
  await assert.rejects(readdir(destination), { code: "ENOENT" });
  await mkdir(destination);
  await writeFile(join(destination, "keep.txt"), "existing archive");
  await assert.rejects(packNightly(root, destination, "42", sha), /must be empty/u);
  assert.equal(await readFile(join(destination, "keep.txt"), "utf8"), "existing archive");
  for (const override of [{ private: false }, { name: "@other/pi-example" }]) {
    await writeFile(join(root, "package.json"), JSON.stringify({ ...manifest, ...override }));
    assert.throws(() => loadManifest(root), /private, versioned/u);
  }
});

test("private files fail packaging before any archive is written", async (t) => {
  const { root, destination, original } = await fixture(t, ["*"]);
  await writeFile(join(root, "credentials.json"), "not-a-real-secret");
  await assert.rejects(packNightly(root, destination, "42", sha), /Unexpected tarball file/u);
  assert.deepEqual(await readdir(destination), []);
  assert.equal(await readFile(join(root, "package.json"), "utf8"), original);
});
