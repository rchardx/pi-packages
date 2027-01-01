const SIGNAL_LINE =
  /(?:^|\s)(?:error|fail(?:ed|ure)?|panic|exception|traceback|assertion|warn(?:ing)?)\b|^(?:@@\s|---\s|\+\+\+\s|#{1,3}\s|(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const|enum)\s|(?:pub\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl|mod)\s|(?:async\s+)?def\s)/i;

/** Keep the start, outcome and up to ten evenly sampled diagnostic or structural lines. */
export function digest(text: string, recovery: string): string | undefined {
  const lines = text.split("\n");
  const signals: number[] = [];
  for (const [i, line] of lines.entries()) {
    if (i >= 6 && i < lines.length - 4 && SIGNAL_LINE.test(line.trim())) signals.push(i);
  }
  const anchors = new Set(
    signals.length <= 10
      ? signals
      : Array.from({ length: 10 }, (_, k) => signals[Math.round((k * (signals.length - 1)) / 9)]),
  );
  const kept = [recovery];
  let omitted = 0;
  for (const [i, line] of lines.entries()) {
    if (i >= 6 && i < lines.length - 4 && !anchors.has(i)) {
      omitted++;
      continue;
    }
    if (omitted) kept.push(`… [${omitted} lines omitted]`);
    omitted = 0;
    kept.push(line.length <= 240 ? line : `${line.slice(0, 239)}…`);
  }
  const result = kept.join("\n");
  return result.length < text.length * 0.6 ? result : undefined;
}
