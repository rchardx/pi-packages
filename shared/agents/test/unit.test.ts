import assert from "node:assert/strict";
import { test } from "node:test";
import type { BeforeAgentStartEvent } from "@earendil-works/pi-coding-agent";
import { boundedUtf8 } from "../payload.ts";
import {
  createRootDelivery,
  isPersistentHostMode,
  isToolReachable,
  type RootSessionUpdate,
  rolePromptOwner,
} from "../session.ts";
import { formatDuration, singleLine } from "../text.ts";

test("only persistent hosts can delegate and only one reachable tool advertises roles", () => {
  assert.ok(isPersistentHostMode("tui"));
  assert.ok(isPersistentHostMode("rpc"));
  assert.ok(!isPersistentHostMode("print"));
  assert.ok(!isPersistentHostMode("json"));

  const owner = (selectedTools: string[], hiddenTools: string[] = []) =>
    rolePromptOwner({ selectedTools, hiddenTools });
  assert.equal(owner(["subagent"]), "subagent");
  assert.equal(owner(["subagent", "swarm"]), "swarm");
  assert.equal(owner(["subagent", "swarm"], ["swarm"]), "subagent");
  assert.equal(owner(["subagent", "swarm"], ["subagent", "swarm"]), undefined);
  assert.equal(owner(["subagent", "codemode"], ["subagent"]), "subagent");
  assert.equal(owner(["subagent", "codemode"], ["subagent", "codemode"]), undefined);
  assert.equal(owner(["subagent", "codemode", "swarm"], ["subagent"]), "swarm");

  const tools = ["subagent_send", "subagent_wait"];
  const indirect = { selectedTools: [...tools, "codemode"], hiddenTools: tools };
  assert.ok(isToolReachable("subagent_send", indirect, true));
  assert.ok(!isToolReachable("subagent_wait", indirect));
});

test("each root delivery owns its wake, boundary drafts, abort and shutdown", () => {
  const sent: [string, boolean][] = [];
  let idle = true;
  function delivery(queue: RootSessionUpdate[]) {
    return createRootDelivery(
      {
        sendMessage(message, options) {
          sent.push([message.customType, !!options?.triggerTurn]);
        },
      },
      {
        display: (position) =>
          Array.isArray(position)
            ? !position.some((entry) => entry.type === "custom_message")
            : position.messageType === "user",
        isIdle: () => idle,
        takeWakeUpdate: () => queue.shift(),
        drainBoundaryUpdates: () => queue.splice(0),
      },
    );
  }
  const update = (customType: string) => ({ customType, content: "text", details: {} });
  const first = delivery([update("wake"), update("start"), update("late")]);
  const second = delivery([update("other")]);
  first.wakeIdle();
  first.wakeIdle();
  second.wakeIdle();
  assert.deepEqual(sent, [
    ["wake", true],
    ["other", true],
  ]);
  const wake = { messageType: "custom" } as BeforeAgentStartEvent;
  assert.deepEqual(first.beforeStart(wake), { message: { ...update("start"), display: false } });
  first.close();
  assert.equal(first.beforeStart(wake), undefined);
  assert.equal(first.atBoundary({ entries: [] }), undefined);
  first.onSettled({ type: "agent_settled", aborted: true });
  assert.equal(sent.length, 2);

  idle = false;
  const queue = [update("during"), update("next")];
  const active = delivery(queue);
  active.wakeIdle();
  const prior = { type: "custom" as const, customType: "prior" };
  assert.deepEqual(active.atBoundary({ entries: [prior] }), {
    entries: [
      prior,
      { type: "custom_message", ...update("during"), display: true },
      { type: "custom_message", ...update("next"), display: false },
    ],
    continue: true,
  });
  assert.equal(active.atBoundary({ entries: [] }), undefined);
  queue.push(update("after-abort"));
  assert.equal(active.atBoundary({ entries: [], outcome: "aborted" }), undefined);
  idle = true;
  active.onSettled({ type: "agent_settled", aborted: true });
  assert.deepEqual(sent.slice(2), [["after-abort", false]]);
  assert.equal(active.beforeStart(wake), undefined);
});

test("agent summaries strip terminal controls and keep character and byte limits separate", () => {
  assert.equal(
    singleLine("\u001b[31mred\u001b[0m\r\n\u001b[1Anext\u0007\u001b_Gf=100;graphics\u001b\\ok"),
    "red nextok",
  );
  assert.equal(singleLine(`Task ${"🚀".repeat(20)}`, 10), "Task 🚀🚀🚀🚀…");
  for (const [ms, clock, result] of [
    [-250, "0s", "0.0s"],
    [0, "0s", "0.0s"],
    [45_000, "45s", "45.0s"],
    [59_499, "59s", "59.5s"],
    [59_949, "1m0s", "59.9s"],
    [59_950, "1m0s", "1m0s"],
    [72_000, "1m12s", "1m12s"],
    [3_599_500, "1h0m", "1h0m0s"],
    [271_503_000, "75h25m", "75h25m3s"],
  ] as const) {
    assert.equal(formatDuration(ms), clock);
    assert.equal(formatDuration(ms, "result"), result);
  }
  const capped = boundedUtf8("中文😀".repeat(200), 100);
  assert.ok(Buffer.byteLength(capped) <= 100 && !capped.includes("\uFFFD"));
  assert.ok(capped.endsWith("\n[truncated]"));
});
