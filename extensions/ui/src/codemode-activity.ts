import type { CodemodeToolDetails } from "@earendil-works/pi-coding-agent";
import type { Activity } from "./activity.ts";

function callName(name: string): string {
  if (name === "models.classify") return "classify";
  if (name === "models.generateImages") return "generateImages";
  return name;
}

export function codemodeActivity(details: unknown, status: Activity["status"]): Activity[] {
  const calls = (details as CodemodeToolDetails | undefined)?.calls ?? [];
  const activity = calls.map((call) => ({ name: callName(call.name), status: call.status }));
  if (
    (status === "error" || status === "cancelled") &&
    !calls.some((call) => call.status === status)
  ) {
    activity.push({ name: "codemode", status });
  }
  return activity;
}
