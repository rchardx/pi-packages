import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const NIGHTLY_ASSET = "pi-packages-nightly.tgz";

interface Manifest {
  name: string;
  version: string;
  private: boolean;
  engines: { node: string };
  peerDependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  pi: { extensions: string[]; skills: string[] };
}

export function loadManifest(root: string): Manifest {
  const manifest: Manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  if (
    manifest.name !== "@rchardx/pi-packages" ||
    manifest.private !== true ||
    typeof manifest.version !== "string"
  ) {
    throw new Error("Expected a private, versioned @rchardx/pi-packages manifest");
  }
  return manifest;
}

export function nightlyVersion(base: string, run: string, sha: string): string {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(base)) {
    throw new Error(`Expected a stable package base version, got ${base}`);
  }
  if (!/^[1-9]\d*$/u.test(run)) throw new Error("Expected a positive GitHub run number");
  if (!/^[a-f0-9]{40}$/u.test(sha)) throw new Error("Expected a full lowercase commit SHA");
  return `${base}-nightly.${run}.g${sha}`;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function inspectPack(output: string, pi: Manifest["pi"]) {
  const parsed: unknown = JSON.parse(output);
  const results = Array.isArray(parsed) ? parsed : record(parsed) ? Object.values(parsed) : [];
  if (results.length !== 1) throw new Error("Expected one npm tarball");
  const result: unknown = results[0];
  if (!record(result) || typeof result.filename !== "string" || !Array.isArray(result.files)) {
    throw new Error("Invalid npm pack result");
  }
  if (basename(result.filename) !== result.filename || !result.filename.endsWith(".tgz")) {
    throw new Error("Invalid npm tarball filename");
  }

  const entries = pi.extensions.map((entry) => entry.replace(/^\.\//u, ""));
  if (!entries.length) throw new Error("Expected extension entrypoints");
  const metadata = ["package.json", "README.md", "LICENSE"];
  const paths: string[] = [];
  for (const file of result.files) {
    if (!record(file) || typeof file.path !== "string") throw new Error("Invalid npm pack file");
    const { path } = file;
    const extension =
      /^(extensions\/[a-z0-9-]+)\/(?:README\.md|index\.ts|src\/(?:[\w-]+\/)*[\w-]+\.ts)$/u.exec(
        path,
      );
    if (
      !metadata.includes(path) &&
      path !== "extensions/README.md" &&
      !/^shared\/(?:agents|ui)\/[\w-]+\.ts$/u.test(path) &&
      path !== "skills/README.md" &&
      !/^skills\/[a-z0-9]+(?:-[a-z0-9]+)*\/SKILL\.md$/u.test(path) &&
      !(extension && entries.includes(`${extension[1]}/index.ts`))
    ) {
      throw new Error(`Unexpected tarball file: ${path}`);
    }
    paths.push(path);
  }
  for (const required of [...metadata, ...entries]) {
    if (!paths.includes(required)) throw new Error(`Tarball missing ${required}`);
  }
  for (const entry of entries) {
    if (!paths.some((file) => file.startsWith(`${dirname(entry)}/src/`))) {
      throw new Error(`Tarball missing runtime modules for ${entry}`);
    }
  }
  for (const directory of ["shared/agents/", "shared/ui/"]) {
    if (!paths.some((path) => path.startsWith(directory))) {
      throw new Error(`Tarball missing runtime modules for ${directory}`);
    }
  }
  if (!pi.skills.includes("./skills") || !paths.some((path) => path.endsWith("/SKILL.md"))) {
    throw new Error("Tarball missing skills");
  }
  return { filename: result.filename, paths };
}

function pack(directory: string, pi: Manifest["pi"], args: string[]) {
  const output = execFileSync("npm", ["pack", "--ignore-scripts", "--json", ...args], {
    cwd: directory,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  return inspectPack(output, pi);
}

// Use npm's actual file selection, never a recursive copy of the checkout.
export async function stagePackage(root: string, directory: string, manifest: Manifest) {
  const { paths } = pack(root, manifest.pi, ["--dry-run"]);
  await mkdir(directory, { recursive: true });
  for (const path of paths) {
    if (path === "package.json") continue;
    const target = join(directory, path);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(root, path), target);
  }
  await writeFile(join(directory, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

export async function packNightly(root: string, destination: string, run: string, sha: string) {
  const manifest = loadManifest(root);
  const version = nightlyVersion(manifest.version, run, sha);
  await mkdir(destination, { recursive: true });
  if ((await readdir(destination)).length !== 0) throw new Error("Archive directory must be empty");
  const staging = await mkdtemp(join(tmpdir(), "pi-nightly-pack-"));
  try {
    await stagePackage(root, staging, { ...manifest, version });
    const { filename, paths } = pack(staging, manifest.pi, ["--pack-destination", destination]);
    console.log(`Inspected tarball files:\n${paths.join("\n")}`);
    await rename(join(destination, filename), join(destination, NIGHTLY_ASSET));
    console.log(`${manifest.name}@${version} -> ${NIGHTLY_ASSET}`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const destination = process.argv[2];
  if (!destination) throw new Error("Usage: nightly-pack.ts <empty-archives-directory>");
  await packNightly(
    process.cwd(),
    resolve(destination),
    process.env.GITHUB_RUN_NUMBER ?? "",
    process.env.NIGHTLY_SHA ?? "",
  );
}
