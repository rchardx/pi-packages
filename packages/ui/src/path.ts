import { sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";

/** Prepare a sanitized, single-line path for display, independent of the host OS. */
export function pathLabel(path: string) {
  const separator = path.match(/[\\/]/u)?.[0] ?? "/";
  const parts = path.split(/[\\/]+/u);
  if (!parts.at(-1)) parts.pop();
  const name = parts.pop() || separator;
  const parents = parts.reverse();
  const basenameWidth = visibleWidth(name);
  const gap = `…${separator}`;

  function fit(columns: number): string {
    if (columns <= 0) return "";
    if (visibleWidth(path) <= columns) return path;
    if (basenameWidth > columns) {
      const tail = columns - 1;
      return `…${sliceByColumn(name, basenameWidth - tail, tail, true)}`;
    }

    // Grow the suffix outwards, skipping generic layout directories unless
    // they fit together with a more informative ancestor.
    let result = name;
    let skipped = "";
    for (const part of parents) {
      const prefix = part + separator;
      const candidate = prefix + skipped + result;
      if (part === "src" || part === "packages") {
        skipped = visibleWidth(candidate) <= columns ? prefix + skipped : gap;
        continue;
      }
      const short = prefix + gap + result;
      if (visibleWidth(candidate) <= columns) result = candidate;
      else if (skipped && visibleWidth(short) <= columns) result = short;
      else {
        skipped = gap;
        continue;
      }
      skipped = "";
    }
    return result === name && visibleWidth(gap + name) <= columns ? gap + name : result;
  }

  return { basenameWidth, fit };
}
