import { contentText } from "@earendil-works/pi-ai";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { record } from "../agents/payload.ts";
import { sanitizeToolText } from "./inline.ts";

/** Pick one diagnostic for collapsed tool cards and live child activity. */
export function toolDiagnostic(toolName: string, result: AgentToolResult<unknown>) {
  // Codemode combines script output and errors before truncation.
  if (toolName === "codemode") return { message: "Script failed", extraLines: 0 };
  const output = sanitizeToolText(contentText(result.content)).trim();
  const lines = output.split("\n");
  let message = lines[0] ?? "";
  if (toolName === "bash" || toolName === "powershell") {
    // Pi appends shell status after stdout, including on timeout or abort.
    const data = result.structuredContent;
    message =
      record(data) && typeof data.exit_code === "number"
        ? `Command exited with code ${data.exit_code}`
        : (lines.at(-1) ?? "");
  }
  return { message, extraLines: lines.length - 1 };
}
