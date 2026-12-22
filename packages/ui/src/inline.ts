export const INLINE_SGR_RESET = "\u001b[22;23;24;25;27;28;29;39m";

type VtState = "ground" | "esc" | "esc_int" | "csi" | "osc" | "osc_esc" | "dcs" | "dcs_esc";

/**
 * DEC VT500 / ECMA-48 sanitizer for decoded UTF-8 text.
 *
 * Strips 7-bit escape/control sequences (including APC/DCS/PM/SOS and OSC cursor markers)
 * and Unicode C0/C1 controls while either preserving tabs and CR/CRLF-normalized newlines
 * (`multiline: true`) or mapping line breaks and tabs to spaces (`multiline: false`).
 */
export function stripVtSequences(
  text: string,
  options: { allowSgr?: boolean; collapseSpaces?: boolean; multiline?: boolean } = {},
): string {
  const { allowSgr = false, collapseSpaces = false, multiline = false } = options;

  let state: VtState = "ground";
  let pendingCr = false;
  let hasVisible = false;
  let csiParams = "";
  let sgrValid = false;
  let out = "";

  const emitWhitespace = (code: number) => {
    if (code === 0x0a && pendingCr) {
      pendingCr = false;
      return;
    }
    pendingCr = code === 0x0d;
    out += multiline ? (code === 0x09 ? "\t" : "\n") : " ";
  };
  const emitChar = (ch: string) => {
    pendingCr = false;
    if (collapseSpaces && ch.trim()) hasVisible = true;
    out += ch;
  };

  for (let i = 0; i < text.length; ) {
    if (state === "ground" && !pendingCr && !collapseSpaces) {
      let end = i;
      while (end < text.length) {
        const unit = text.charCodeAt(end);
        if (
          (unit >= 0x20 && unit <= 0x7e) ||
          (multiline && (unit === 0x09 || unit === 0x0a)) ||
          unit >= 0xa0
        ) {
          end++;
        } else {
          break;
        }
      }
      if (end > i) {
        if (i === 0 && end === text.length) return text;
        out += text.slice(i, end);
        i = end;
        continue;
      }
    }

    const code = text.codePointAt(i) ?? 0;
    const step = code > 0xffff ? 2 : 1;
    const ch = text.slice(i, i + step);
    i += step;

    if (state === "osc_esc" || state === "dcs_esc") {
      if (code === 0x5c) {
        state = "ground";
        continue;
      }
      state = "esc";
    }
    if (code === 0x18 || code === 0x1a) {
      state = "ground";
      continue;
    }
    if (code === 0x1b) {
      state = state === "osc" ? "osc_esc" : state === "dcs" ? "dcs_esc" : "esc";
      continue;
    }
    if (code >= 0x80 && code <= 0x9f) {
      if (code === 0x9b) {
        state = "csi";
        csiParams = "";
        sgrValid = false;
      } else if (code === 0x9d || code === 0x9f) {
        state = "osc";
      } else if (code === 0x90 || code === 0x98 || code === 0x9e) {
        state = "dcs";
      } else {
        state = "ground";
      }
      continue;
    }
    if (state === "osc") {
      if (code === 0x07) state = "ground";
      continue;
    }
    if (state === "dcs") {
      continue;
    }
    if (state === "esc") {
      if (code >= 0x20 && code <= 0x2f) {
        state = "esc_int";
      } else if (code === 0x5b) {
        state = "csi";
        csiParams = "";
        sgrValid = allowSgr;
      } else if (code === 0x5d || code === 0x5f) {
        state = "osc";
      } else if (code === 0x50 || code === 0x58 || code === 0x5e) {
        state = "dcs";
      } else if (code >= 0x30 && code <= 0x7e) {
        state = "ground";
      } else if (code === 0x09 || code === 0x0a || code === 0x0d) {
        emitWhitespace(code);
      } else if (code >= 0xa0) {
        state = "ground";
        emitChar(ch);
      }
      continue;
    }
    if (state === "esc_int") {
      if (code >= 0x30 && code <= 0x7e) state = "ground";
      else if (code === 0x09 || code === 0x0a || code === 0x0d) emitWhitespace(code);
      else if (code >= 0xa0) {
        state = "ground";
        emitChar(ch);
      }
      continue;
    }
    if (state === "csi") {
      if (code >= 0x30 && code <= 0x3f) {
        if (sgrValid && code <= 0x3b) csiParams += ch;
        else sgrValid = false;
      } else if (code >= 0x20 && code <= 0x2f) {
        sgrValid = false;
      } else if (code >= 0x40 && code <= 0x7e) {
        if (sgrValid && code === 0x6d) {
          pendingCr = false;
          out += `\u001b[${csiParams}m`;
        }
        state = "ground";
      } else if (code === 0x09 || code === 0x0a || code === 0x0d) {
        sgrValid = false;
        emitWhitespace(code);
      } else if (code >= 0xa0) {
        state = "ground";
        emitChar(ch);
      }
      continue;
    }
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      emitWhitespace(code);
    } else if (code >= 0x20 && code !== 0x7f) {
      emitChar(ch);
    }
  }

  if (!collapseSpaces) return out;
  return hasVisible ? out.replace(/ +/gu, " ").trim() : "";
}

/** Strip terminal escape sequences, cursor markers, and control characters while keeping tabs and newlines. */
export function sanitizeToolText(value: string): string {
  return stripVtSequences(value, { multiline: true });
}
