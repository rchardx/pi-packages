import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdir, open, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";

export interface ArtifactRegion {
  readonly label: string;
  readonly tokens: number;
  readonly originalText: string;
}

const EPHEMERAL_PREFIX = "pi-compaction-";
const ephemeralDirsBySession = new Map<string, string>();
let exitHookRegistered = false;

function ensureExitCleanupHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    for (const dir of ephemeralDirsBySession.values()) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort process-exit cleanup for ephemeral sessions.
      }
    }
    ephemeralDirsBySession.clear();
  });
}

export function resolveArtifactDirectory(options: {
  sessionFile: string | undefined;
  sessionId: string;
}): string {
  if (options.sessionFile) {
    const resolvedFile = resolve(options.sessionFile);
    const stem = basename(resolvedFile, extname(resolvedFile) || ".jsonl");
    return join(dirname(resolvedFile), `${stem}-artifacts`);
  }
  let dir = ephemeralDirsBySession.get(options.sessionId);
  if (!dir) {
    ensureExitCleanupHook();
    const safeSession = options.sessionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
    dir = join(tmpdir(), `${EPHEMERAL_PREFIX}${safeSession}-${randomUUID().slice(0, 8)}`);
    ephemeralDirsBySession.set(options.sessionId, dir);
  }
  return dir;
}

export async function cleanupEphemeralArtifacts(sessionId: string): Promise<void> {
  const dir = ephemeralDirsBySession.get(sessionId);
  if (!dir) return;
  ephemeralDirsBySession.delete(sessionId);
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}

export function formatArtifactDocument(regions: readonly ArtifactRegion[]): string {
  const parts: string[] = [];
  for (let i = 0; i < regions.length; i++) {
    const region = regions[i];
    if (!region) continue;
    parts.push(
      `### region ${i + 1} (${region.label}, ~${region.tokens} tok)`,
      "",
      region.originalText,
      "",
    );
  }
  return parts.join("\n");
}

async function writeArtifactAtomically(targetPath: string, content: string): Promise<void> {
  const expectedBytes = Buffer.byteLength(content, "utf8");
  const tempPath = `${targetPath}.tmp-${randomUUID()}`;
  try {
    await writeFile(tempPath, content, "utf8");
    const info = await stat(tempPath);
    if (info.size !== expectedBytes) {
      throw new Error(`Artifact size mismatch: expected ${expectedBytes}, got ${info.size}`);
    }
    await rename(tempPath, targetPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

export interface ReservedArtifact {
  readonly path: string;
  commit(regions: readonly ArtifactRegion[]): Promise<void>;
  discard(): Promise<void>;
}

/**
 * Claim the next sequential `<N>.log` file inside `artifactDir` exclusively so
 * concurrent or resumed passes never clobber existing spills.
 */
export async function reserveArtifactFile(artifactDir: string): Promise<ReservedArtifact> {
  await mkdir(artifactDir, { recursive: true });
  let nextId = 1;
  try {
    const existing = await readdir(artifactDir);
    for (const name of existing) {
      const match = /^([1-9]\d*)\.log$/.exec(name);
      if (match?.[1]) {
        const parsed = Number.parseInt(match[1], 10);
        if (Number.isSafeInteger(parsed) && parsed >= nextId) {
          nextId = parsed + 1;
        }
      }
    }
  } catch {
    // Directory is freshly created; start at 1.
  }

  let claimedPath: string | undefined;
  for (let attempt = 0; attempt < 1_000; attempt++) {
    const candidate = join(artifactDir, `${nextId + attempt}.log`);
    try {
      const handle = await open(candidate, "wx");
      await handle.close();
      claimedPath = candidate;
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") continue;
      throw error;
    }
  }

  if (!claimedPath) {
    throw new Error(`Could not reserve artifact path in ${artifactDir}`);
  }

  const targetPath = claimedPath;
  let committed = false;

  return {
    path: targetPath,
    async commit(regions: readonly ArtifactRegion[]) {
      await writeArtifactAtomically(targetPath, formatArtifactDocument(regions));
      committed = true;
    },
    async discard() {
      if (committed) return;
      await rm(targetPath, { force: true }).catch(() => {});
    },
  };
}

export function normalizeToolPath(rawPath: string, cwd: string): string {
  const stripped = rawPath.startsWith("@") ? rawPath.slice(1) : rawPath;
  return isAbsolute(stripped) ? resolve(stripped) : resolve(cwd, stripped);
}

/**
 * Recognizes reads of previously spilled `.log` recovery files (both in the
 * current session's artifact directory and resumed `*-artifacts/<N>.log` paths)
 * so recovery reads are never re-shaken into nested spills.
 */
export function isArtifactRecoveryPath(
  rawPath: string | undefined,
  cwd: string,
  artifactDir: string | undefined,
): boolean {
  if (!rawPath) return false;
  const normalized = normalizeToolPath(rawPath, cwd);
  if (artifactDir) {
    const rel = relative(resolve(artifactDir), normalized);
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
      return true;
    }
  }
  const file = basename(normalized);
  if (!/^[1-9]\d*\.log$/.test(file)) return false;
  const parent = basename(dirname(normalized));
  return parent.endsWith("-artifacts") || parent.startsWith(EPHEMERAL_PREFIX);
}
