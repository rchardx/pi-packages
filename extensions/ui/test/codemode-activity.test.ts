import assert from "node:assert/strict";
import { test } from "node:test";
import type { CodemodeToolDetails } from "@earendil-works/pi-coding-agent";
import { codemodeActivity } from "../src/codemode-activity.ts";

type Call = CodemodeToolDetails["calls"][number];

function snapshot(...calls: [string, Call["status"]][]): CodemodeToolDetails {
  return {
    calls: calls.map(([name, status], index) => ({
      id: `script/${index}`,
      name,
      args: "{}",
      status,
    })),
  };
}

test("empty scripts stay hidden unless they fail or are cancelled", () => {
  assert.deepEqual(codemodeActivity(undefined, "running"), []);
  assert.deepEqual(codemodeActivity(snapshot(), "ok"), []);
  assert.deepEqual(codemodeActivity(undefined, "error"), [{ name: "codemode", status: "error" }]);
  assert.deepEqual(codemodeActivity(snapshot(), "cancelled"), [
    { name: "codemode", status: "cancelled" },
  ]);
});

test("each snapshot reports individual calls in order, including failures the script handled", () => {
  const partial = snapshot(["read", "ok"], ["read", "running"]);
  assert.deepEqual(codemodeActivity(partial, "running"), [
    { name: "read", status: "ok" },
    { name: "read", status: "running" },
  ]);

  const final = snapshot(["read", "ok"], ["read", "error"], ["edit", "ok"], ["write", "ok"]);
  const expected = [
    { name: "read", status: "ok" },
    { name: "read", status: "error" },
    { name: "edit", status: "ok" },
    { name: "write", status: "ok" },
  ];
  assert.deepEqual(codemodeActivity(final, "ok"), expected);
  assert.deepEqual(codemodeActivity(final, "error"), expected);
});

test("only classifier and image model calls lose their namespace", () => {
  const details = snapshot(
    ["models.classify", "ok"],
    ["models.generateImages", "cancelled"],
    ["models.custom", "error"],
    ["mcp__docs__search", "ok"],
  );
  assert.deepEqual(codemodeActivity(details, "cancelled"), [
    { name: "classify", status: "ok" },
    { name: "generateImages", status: "cancelled" },
    { name: "models.custom", status: "error" },
    { name: "mcp__docs__search", status: "ok" },
  ]);
});

test("a script failure is distinct from a cancellation and keeps confirmed changes", () => {
  const details = snapshot(["write", "ok"], ["bash", "cancelled"]);
  assert.deepEqual(codemodeActivity(details, "error"), [
    { name: "write", status: "ok" },
    { name: "bash", status: "cancelled" },
    { name: "codemode", status: "error" },
  ]);
  assert.deepEqual(codemodeActivity(snapshot(["edit", "ok"]), "cancelled"), [
    { name: "edit", status: "ok" },
    { name: "codemode", status: "cancelled" },
  ]);
});
