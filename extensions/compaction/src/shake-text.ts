export const DEFAULT_COMPACT_MAX_LINES = 20;
export const DEFAULT_COMPACT_HEAD_LINES = 6;
export const DEFAULT_COMPACT_TAIL_LINES = 4;
export const DEFAULT_COMPACT_MAX_LINE_CHARS = 240;

const SIGNAL_LINE =
  /(?:^|\s)(?:error|fail(?:ed|ure)?|panic|exception|traceback|assertion|warn(?:ing)?)\b|^(?:@@\s|---\s|\+\+\+\s|#{1,3}\s|(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const|enum)\s|(?:pub\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl|mod)\s|(?:async\s+)?def\s)/i;

const EXISTING_SHAKE_MARKER =
  /^\[(?:shaken ~\d+ tokens|… \d+ lines? compacted \(~\d+ tokens\))(?: — recover: .+ \(region [1-9]\d*\))?\]$/m;

export const SUPERSEDED_READ_NOTICE = "[Superseded by a newer read of this file]";

export function isAlreadyShakenText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed === SUPERSEDED_READ_NOTICE || EXISTING_SHAKE_MARKER.test(trimmed);
}

export function shakePlaceholder(
  tokens: number,
  regionNumber: number,
  artifactPath: string | undefined,
): string {
  return artifactPath
    ? `[shaken ~${tokens} tokens — recover: ${artifactPath} (region ${regionNumber})]`
    : `[shaken ~${tokens} tokens]`;
}

export function shakeCompactFooter(
  omittedLines: number,
  originalTokens: number,
  regionNumber: number,
  artifactPath: string | undefined,
): string {
  const lineLabel = omittedLines === 1 ? "line" : "lines";
  return artifactPath
    ? `[… ${omittedLines} ${lineLabel} compacted (~${originalTokens} tokens) — recover: ${artifactPath} (region ${regionNumber})]`
    : `[… ${omittedLines} ${lineLabel} compacted (~${originalTokens} tokens)]`;
}

export interface CompactShakeTextOptions {
  footer: string | ((omittedLines: number) => string);
  maxLines?: number;
  headLines?: number;
  tailLines?: number;
  maxLineChars?: number;
}

function clampLine(line: string, maxChars: number): string {
  return line.length <= maxChars ? line : `${line.slice(0, maxChars - 1)}…`;
}

/**
 * Structurally compact a heavy tool result into a dense digest preserving head
 * context, tail outcome, and high-signal anchor lines (errors, diffs, headings,
 * declarations). Returns undefined when not meaningfully shorter (< 60%).
 */
export function compactShakeText(
  text: string,
  options: CompactShakeTextOptions,
): string | undefined {
  const maxLines = Math.max(4, options.maxLines ?? DEFAULT_COMPACT_MAX_LINES);
  const headLines = Math.min(
    options.headLines ?? DEFAULT_COMPACT_HEAD_LINES,
    Math.floor(maxLines / 2),
  );
  const tailLines = Math.min(
    options.tailLines ?? DEFAULT_COMPACT_TAIL_LINES,
    Math.floor(maxLines / 3),
  );
  const maxLineChars = Math.max(60, options.maxLineChars ?? DEFAULT_COMPACT_MAX_LINE_CHARS);

  const rawLines = text.split("\n");
  const totalLines = rawLines.length;
  const budgetForMiddle = Math.max(0, maxLines - headLines - tailLines);

  const renderFooter = (omitted: number) =>
    typeof options.footer === "function" ? options.footer(omitted) : options.footer;

  if (totalLines <= headLines + tailLines + 2) {
    if (text.length < maxLineChars * 3) return undefined;
    const shortened = rawLines.map((line) => clampLine(line, maxLineChars)).join("\n");
    const candidate = `${shortened}\n${renderFooter(0)}`;
    return candidate.length < text.length * 0.6 ? candidate : undefined;
  }

  const keep = new Set<number>();
  for (let i = 0; i < headLines && i < totalLines; i++) keep.add(i);
  for (let i = Math.max(headLines, totalLines - tailLines); i < totalLines; i++) keep.add(i);

  if (budgetForMiddle > 0) {
    const signalIndices: number[] = [];
    const midStart = headLines;
    const midEnd = totalLines - tailLines;
    for (let i = midStart; i < midEnd; i++) {
      const line = rawLines[i];
      if (line === undefined) continue;
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      if (SIGNAL_LINE.test(trimmed)) signalIndices.push(i);
    }
    if (signalIndices.length <= budgetForMiddle) {
      for (const idx of signalIndices) keep.add(idx);
    } else {
      for (let k = 0; k < budgetForMiddle; k++) {
        const idx = signalIndices[Math.floor((k * signalIndices.length) / budgetForMiddle)];
        if (idx !== undefined) keep.add(idx);
      }
    }
  }

  const keptSorted = [...keep].sort((a, b) => a - b);
  const out: string[] = [];
  let prev = -1;
  for (const idx of keptSorted) {
    const skipped = idx - prev - 1;
    if (skipped > 0) {
      out.push(`… [${skipped} ${skipped === 1 ? "line" : "lines"} omitted]`);
    }
    const line = rawLines[idx];
    if (line !== undefined) {
      out.push(clampLine(line, maxLineChars));
    }
    prev = idx;
  }

  const omittedTotal = Math.max(0, totalLines - keptSorted.length);
  if (omittedTotal === 0) {
    const joined = out.join("\n");
    const candidate = `${joined}\n${renderFooter(0)}`;
    return candidate.length < text.length * 0.6 ? candidate : undefined;
  }
  out.push(renderFooter(omittedTotal));
  const candidate = out.join("\n");
  return candidate.length < text.length * 0.6 ? candidate : undefined;
}
