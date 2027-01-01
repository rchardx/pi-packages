import { randomUUID } from "node:crypto";
import { mkdir, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse } from "node:path";

const prefix = "pi-compaction-";

export function isRecoveryPath(path: string): boolean {
  return (
    path.endsWith(".log") &&
    (basename(path).startsWith(prefix) || basename(dirname(path)).endsWith("-artifacts"))
  );
}

export function recoveryPath(sessionFile: string | undefined): string {
  const file = `${randomUUID()}.log`;
  if (!sessionFile) return join(tmpdir(), prefix + file);
  const { dir, name } = parse(sessionFile);
  return join(dir, `${name}-artifacts`, file);
}

/** Publish edits only after the exclusive write closes. Never remove a file we couldn't open. */
export async function saveLog(path: string, regions: string[]): Promise<boolean> {
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const handle = await open(path, "wx", 0o600);
    try {
      await handle.writeFile(regions.join("\n"), "utf8").finally(() => handle.close());
      return true;
    } catch {
      await rm(path, { force: true });
    }
  } catch {
    // Keep the original projection if the recovery log is unavailable.
  }
  return false;
}
