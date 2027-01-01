import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type Session = ExtensionContext["sessionManager"];
const temporary = new Map<string, string>();
const prefix = "pi-compaction-";

export function isRecoveryPath(path: string): boolean {
  const parent = basename(dirname(path));
  return path.endsWith(".log") && (parent.endsWith("-artifacts") || parent.startsWith(prefix));
}

async function directory(session: Session): Promise<string> {
  const file = session.getSessionFile();
  if (file) return join(dirname(file), `${basename(file, extname(file))}-artifacts`);

  const id = session.getSessionId();
  const existing = temporary.get(id);
  if (existing) return existing;
  const dir = await mkdtemp(join(tmpdir(), prefix));
  temporary.set(id, dir);
  if (temporary.size === 1) process.once("exit", cleanupOnExit);
  return dir;
}

function cleanupOnExit() {
  for (const dir of temporary.values()) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort during process exit.
    }
  }
}

export async function cleanupArtifacts(session: Session) {
  const id = session.getSessionId();
  const dir = temporary.get(id);
  if (!dir) return;
  temporary.delete(id);
  if (temporary.size === 0) process.off("exit", cleanupOnExit);
  await rm(dir, { recursive: true, force: true });
}

export interface Region {
  tool: string;
  text: string;
}

/** Plan against the real recovery path. Only publish replacements after the exclusive write closes. */
export async function spill<T>(
  session: Session,
  plan: (path: string, regions: Region[]) => T | undefined,
): Promise<{ path: string; value: T } | undefined> {
  const dir = await directory(session).catch(() => undefined);
  if (!dir) return;
  const path = join(dir, `${randomUUID()}.log`);
  const regions: Region[] = [];
  const value = plan(path, regions);
  if (value === undefined || !regions.length) return;

  const document = regions
    .map(({ tool, text }, i) => `### region ${i + 1} (${tool})\n\n${text}\n`)
    .join("\n");
  try {
    if (session.getSessionFile()) await mkdir(dir, { recursive: true, mode: 0o700 });
    const handle = await open(path, "wx", 0o600);
    try {
      await handle.writeFile(document, "utf8").finally(() => handle.close());
    } catch (error) {
      await rm(path, { force: true });
      throw error;
    }
    return { path, value };
  } catch {
    // An unavailable recovery file disqualifies the whole pass.
    return;
  }
}
