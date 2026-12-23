import assert from "node:assert/strict";
import { test } from "node:test";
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
  assert.deepEqual(first.takeForRunStart(), { ...update("start"), display: true });
  first.close();
  assert.equal(first.takeForRunStart(), undefined);
  assert.equal(first.atBoundary({ entries: [] }), undefined);
  first.onSettled({ type: "agent_settled", aborted: true });
  assert.equal(sent.length, 2);

  idle = false;
  const queue = [update("during")];
  const active = delivery(queue);
  active.wakeIdle();
  const prior = { type: "custom" as const, customType: "prior" };
  assert.deepEqual(active.atBoundary({ entries: [prior] }), {
    entries: [prior, { type: "custom_message", ...update("during"), display: true }],
    continue: true,
  });
  assert.equal(active.atBoundary({ entries: [] }), undefined);
  queue.push(update("after-abort"));
  assert.equal(active.atBoundary({ entries: [], outcome: "aborted" }), undefined);
  idle = true;
  active.onSettled({ type: "agent_settled", aborted: true });
  assert.deepEqual(sent.slice(2), [["after-abort", false]]);
  assert.equal(active.takeForRunStart(), undefined);
});

test("agent summaries strip terminal controls and keep character and byte limits separate", () => {
  assert.equal(
    singleLine("\u001b[31mred\u001b[0m\r\n\u001b[1Anext\u0007\u001b_Gf=100;graphics\u001b\\ok"),
    "red nextok",
  );
  assert.equal(singleLine(`Task ${"🚀".repeat(20)}`, 10), "Task 🚀🚀🚀🚀…");
  assert.equal(formatDuration(259_200_000), "72h0m");
  const capped = boundedUtf8("中文😀".repeat(200), 100);
  assert.ok(Buffer.byteLength(capped) <= 100 && !capped.includes("\uFFFD"));
  assert.ok(capped.endsWith("\n[truncated]"));
});
