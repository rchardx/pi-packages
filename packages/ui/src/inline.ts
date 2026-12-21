import { stripVTControlCharacters } from "node:util";
import { CURSOR_MARKER } from "@earendil-works/pi-tui";

export const INLINE_SGR_RESET = "\u001b[22;23;24;25;27;28;29;39m";

/** Strip terminal escape sequences, cursor markers, and control characters while keeping tabs and newlines. */
export function sanitizeToolText(value: string): string {
  return stripVTControlCharacters(value.replaceAll(CURSOR_MARKER, ""))
    .replace(/\r\n?/gu, "\n")
    .replace(/[\p{Cc}]/gu, (ch) => (ch === "\n" || ch === "\t" ? ch : ""));
}
