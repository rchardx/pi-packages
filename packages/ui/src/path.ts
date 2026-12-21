import { sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";

/** Prepare a sanitized, single-line path for display, independent of the host OS. */
export function pathLabel(path: string) {
  const separator = path.match(/[\\/]/u)?.[0] ?? "/";
  const parts = path.split(/[\\/]+/u);
  if (!parts.at(-1)) parts.pop();
  const name = parts.pop() || separator;
  const basenameWidth = visibleWidth(name);
  const gap = `…${separator}`;

  function fit(columns: number): string {
    if (columns <= 0) return "";
    if (visibleWidth(path) <= columns) return path;
    if (basenameWidth > columns) {
      const tail = columns - 1;
      return `…${sliceByColumn(name, basenameWidth - tail, tail, true)}`;
    }

    // Keep the nearest meaningful parent when adding workspace context.
    const workspace = parts.lastIndexOf("packages");
    const parent = parts.findLastIndex((part) => part !== "src" && part !== "packages");
    let result = name;
    const outer = workspace >= 0 && workspace + 1 < parent ? workspace + 1 : -1;
    for (const index of [parent, outer]) {
      const part = parts[index];
      if (!part || index === 0) continue;
      const full = [...parts.slice(index), name].join(separator);
      const short = `${part}${separator}${gap}${result}`;
      if (visibleWidth(full) <= columns) result = full;
      else if (index < parts.length - 1 && visibleWidth(short) <= columns) result = short;
    }

    const first = parts[0];
    if (first !== undefined && first !== "packages") {
      const prefixed = `${first}${separator}${gap}${result}`;
      if (visibleWidth(prefixed) <= columns) return prefixed;
    }
    return result === name && visibleWidth(gap + name) <= columns ? gap + name : result;
  }

  return { basenameWidth, fit };
}
