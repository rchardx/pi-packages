import { sanitizeToolText } from "../ui/inline.ts";

/** Result cards keep tenths for short calls and seconds for long ones. */
export function formatDuration(ms: number, mode: "clock" | "result" = "clock"): string {
  const clamped = Math.max(0, ms);
  if (mode === "result") {
    const tenths = Math.round(clamped / 100);
    if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
  }
  const seconds = Math.round(clamped / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${minutes % 60}m${mode === "result" ? `${seconds % 60}s` : ""}`;
}

/** Single-line, codepoint-safe summary for collapsed cards and listings. */
export function singleLine(text: string, max = 80): string {
  const flat = sanitizeToolText(text).trim().replace(/\s+/gu, " ");
  if (!Number.isFinite(max)) return flat;
  const chars = [...flat];
  return chars.length <= max ? flat : `${chars.slice(0, Math.max(0, max - 1)).join("")}…`;
}
