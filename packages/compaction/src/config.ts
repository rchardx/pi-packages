import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  DEFAULT_COMPACTION_SETTINGS,
  type ExtensionAPI,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";

export const COMPACTION_CONFIG_CHANGED_EVENT = "pi-compaction:config-changed";
export const AUTOCOMPACT_USAGE =
  "Usage: /autocompact [<tokens>|off] (for example: /autocompact 400k or /autocompact off)";

const ALLOWED_KEYS = new Set(["thresholdTokens"]);

export interface CompactionConfig {
  /** Global context token threshold above which compaction runs, or null for native model ceiling. */
  thresholdTokens: number | null;
}

export interface ModelIdentity {
  provider: string;
  id: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isCompactionConfig(value: unknown): value is CompactionConfig {
  if (!isRecord(value)) return false;
  const threshold = value.thresholdTokens;
  return (
    threshold === null ||
    (typeof threshold === "number" && Number.isSafeInteger(threshold) && threshold >= 1)
  );
}

export function getCompactionConfigPath(agentDir = getAgentDir()): string {
  return join(agentDir, "compaction.json");
}

export function parseConfig(value: unknown): CompactionConfig {
  if (!isRecord(value)) {
    throw new Error("Expected a JSON object.");
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new Error(`Unknown configuration field "${key}"; only thresholdTokens is supported.`);
    }
  }
  const raw = Object.hasOwn(value, "thresholdTokens") ? value.thresholdTokens : null;
  if (raw === null) {
    return { thresholdTokens: null };
  }
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1) {
    throw new Error("thresholdTokens must be a positive safe integer or null.");
  }
  return { thresholdTokens: raw };
}

export async function loadConfig(path = getCompactionConfigPath()): Promise<CompactionConfig> {
  let source: string;
  try {
    source = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { thresholdTokens: null };
    }
    throw new Error(`Cannot read compaction configuration: ${path}`, { cause: error });
  }
  try {
    const value: unknown = JSON.parse(source);
    return parseConfig(value);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid compaction configuration (${path}): ${message}`, { cause: error });
  }
}

export async function saveConfig(
  config: CompactionConfig,
  path = getCompactionConfigPath(),
): Promise<CompactionConfig> {
  const validated = parseConfig(config);
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const tempPath = join(directory, `.compaction.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, `${JSON.stringify(validated, null, 2)}\n`, "utf8");
    await rename(tempPath, path);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw new Error(`Cannot write compaction configuration: ${path}`, { cause: error });
  }
  return validated;
}

/**
 * Parse `/autocompact` argument (`off`, positive integer, or `k`/`m` token shorthand).
 */
export function parseThresholdInput(raw: string): CompactionConfig {
  const trimmed = raw.trim();
  if (!trimmed || /\s/u.test(trimmed)) {
    throw new Error(AUTOCOMPACT_USAGE);
  }
  if (trimmed.toLowerCase() === "off") {
    return { thresholdTokens: null };
  }
  const match = /^(\d+(?:\.\d+)?)([kKmM])?$/u.exec(trimmed);
  if (!match) {
    throw new Error(AUTOCOMPACT_USAGE);
  }
  const numericText = match[1];
  const unit = match[2]?.toLowerCase();
  if (!numericText) {
    throw new Error(AUTOCOMPACT_USAGE);
  }
  if (!unit && numericText.includes(".")) {
    throw new Error("Token count without a k/m unit must be a positive integer.");
  }
  const multiplier = unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1;
  const scaled = Math.round(Number(numericText) * multiplier);
  if (
    !Number.isFinite(scaled) ||
    !Number.isSafeInteger(scaled) ||
    scaled < 1 ||
    Math.abs(Number(numericText) * multiplier - scaled) > 1e-6
  ) {
    throw new Error("Token threshold must resolve to a positive safe integer.");
  }
  return { thresholdTokens: scaled };
}

export function formatTokenCount(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
  return `${Math.round(count / 1000000)}M`;
}

export interface ResolvedCompactionSettings {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
}

export function resolveModelCompactionSettings(
  settings: ReturnType<ExtensionAPI["getSettings"]>,
  model?: ModelIdentity,
): ResolvedCompactionSettings {
  const compaction = settings.compaction;
  const enabled = compaction?.enabled !== false;
  const modelKey = model ? `${model.provider}/${model.id}` : undefined;
  const override =
    modelKey && compaction?.modelOverrides ? compaction.modelOverrides[modelKey] : undefined;
  const reserveTokens =
    override?.reserveTokens ??
    compaction?.reserveTokens ??
    DEFAULT_COMPACTION_SETTINGS.reserveTokens;
  const keepRecentTokens =
    override?.keepRecentTokens ??
    compaction?.keepRecentTokens ??
    DEFAULT_COMPACTION_SETTINGS.keepRecentTokens;
  return {
    enabled,
    reserveTokens:
      typeof reserveTokens === "number" && Number.isSafeInteger(reserveTokens) && reserveTokens >= 0
        ? reserveTokens
        : DEFAULT_COMPACTION_SETTINGS.reserveTokens,
    keepRecentTokens:
      typeof keepRecentTokens === "number" &&
      Number.isSafeInteger(keepRecentTokens) &&
      keepRecentTokens >= 0
        ? keepRecentTokens
        : DEFAULT_COMPACTION_SETTINGS.keepRecentTokens,
  };
}

/**
 * Returns the configured global threshold only when it lowers the active model's
 * native auto-compaction trigger (`contextWindow - reserveTokens`); null otherwise.
 */
export function resolveCappedThresholdTokens(
  contextWindow: number,
  reserveTokens: number,
  thresholdTokens: number | null | undefined,
): number | null {
  if (
    thresholdTokens === null ||
    thresholdTokens === undefined ||
    !Number.isSafeInteger(thresholdTokens) ||
    thresholdTokens < 1 ||
    contextWindow <= 0
  ) {
    return null;
  }
  const nativeThreshold = Math.max(0, contextWindow - reserveTokens);
  return thresholdTokens < nativeThreshold ? thresholdTokens : null;
}

export function resolveEffectiveThresholdTokens(
  contextWindow: number,
  reserveTokens: number,
  thresholdTokens: number | null | undefined,
): number {
  const nativeThreshold = Math.max(0, contextWindow - reserveTokens);
  const capped = resolveCappedThresholdTokens(contextWindow, reserveTokens, thresholdTokens);
  return capped ?? nativeThreshold;
}
