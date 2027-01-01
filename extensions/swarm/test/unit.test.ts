import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { type ExtensionContext, initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  CURSOR_MARKER,
  KeybindingsManager,
  TUI_KEYBINDINGS,
} from "@earendil-works/pi-tui";
import {
  ansiTheme,
  assertCardLines,
  assertCompactRow,
  mockInspector,
} from "../../../scripts/card-assertions.ts";
import type {
  DeliveryAck,
  DeliveryCallback,
  ManagedChildHandle,
  ManagedSpawnRequest,
  Progress,
} from "../../subagents/src/bridge.ts";
import { completeSwarmArgs } from "../index.ts";
import { formatRosterSection, formatStatusReport, SwarmBoard } from "../src/board.ts";
import { inspectSwarm, type SwarmViewer } from "../src/inspector.ts";
import {
  MAX_AUTONOMOUS_POSTS,
  MAX_BOARD_POSTS,
  MAX_BRIEF_INPUT_BYTES,
  MAX_POST_INPUT_BYTES,
  MAX_STATUS_POSTS,
  SWARM_WORKER_ENV,
  type SwarmInput,
  type SwarmOutput,
  type SwarmPostOutput,
  validateWorkerName,
} from "../src/protocol.ts";
import {
  boardActivity,
  formatStatusBarText,
  renderBoardNotification,
  swarmRenderer,
} from "../src/render.ts";

function gate() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

function fixture(onCoordinatorWake = () => {}) {
  let viewer: SwarmViewer | undefined;
  let footer: string | undefined;
  const board = new SwarmBoard({
    swarmExtensionPath: "swarm/index.ts",
    onUpdate() {
      footer = formatStatusBarText(board, true);
      viewer?.("update");
    },
    onProgress() {
      viewer?.("update");
    },
    onCoordinatorWake,
  });

  async function add(
    name: string,
    {
      brief = `Task ${name}`,
      role,
      startup,
      manualAck = false,
      onCancel,
      signal,
      ignoreSpawnAbort = false,
    }: {
      brief?: string;
      role?: string;
      startup?: Promise<void>;
      manualAck?: boolean;
      onCancel?: () => Promise<void>;
      signal?: AbortSignal;
      ignoreSpawnAbort?: boolean;
    } = {},
  ) {
    let request!: ManagedSpawnRequest;
    const deliveries: string[] = [];
    let pending: DeliveryCallback | undefined;
    let currentProgress: Progress | undefined;
    const handle: ManagedChildHandle = {
      id: name,
      get progress() {
        return currentProgress;
      },
      deliver(message, onAck) {
        assert.equal(pending, undefined, "only one batch may be in flight");
        deliveries.push(message);
        if (manualAck) pending = onAck;
        else onAck({ accepted: true });
      },
      async cancel() {
        await onCancel?.();
        return { status: "cancelled", report: "Cancelled.", requests: 0, tokens: 0 };
      },
    };
    const result = await board.add(
      async (req, combinedSignal) => {
        request = req;
        assert.equal(req.env?.[SWARM_WORKER_ENV], name);
        if (startup) await startup;
        if (!ignoreSpawnAbort) combinedSignal.throwIfAborted();
        return handle;
      },
      { name, brief, ...(role !== undefined ? { role } : {}) },
      signal,
    );
    return {
      ...result,
      request,
      deliveries,
      ack(result: DeliveryAck = { accepted: true }) {
        assert.ok(pending);
        const reply = pending;
        pending = undefined;
        reply(result);
      },
      settle(report: string) {
        currentProgress = undefined;
        request.onIdle?.({ status: "completed", report, requests: 1, tokens: 10 });
      },
      setProgress(progress: Progress | undefined) {
        currentProgress = progress;
        request.onProgress?.();
      },
      async post(to: readonly string[], message: string) {
        return (await request.onExtensionCall?.({ type: "post", to, message })) as SwarmPostOutput;
      },
    };
  }
  function inspect(t: TestContext, keys?: KeybindingsManager) {
    const view = mockInspector(keys);
    const ctx = { ui: { setWidget: view.setWidget } } as ExtensionContext;
    const done = inspectSwarm(
      ctx,
      () => board,
      () => true,
      (current) => {
        viewer = current;
      },
    );
    t.after(() => viewer?.("close"));
    return { ...view, done };
  }
  return { board, add, inspect, footer: () => footer };
}

test("worker identifiers and UTF-8 limits apply to assignments, posts and silent-turn reports", async () => {
  assert.equal(validateWorkerName(" @Config_2 "), "config_2");
  for (const [bad, pattern] of [
    ["@", /required/u],
    ["ALL", /reserved/u],
    ["@Coordinator", /reserved/u],
    ["system", /reserved/u],
    ["-leading", /Invalid worker name/u],
    ["src/parser", /Invalid worker name/u],
    ["has space", /Invalid worker name/u],
    ["a".repeat(25), /Invalid worker name/u],
  ] as const)
    assert.throws(() => validateWorkerName(bad), pattern);

  const { board, add } = fixture();
  await assert.rejects(add("a", { role: " " }), /Role name must be nonempty/u);
  const brief = "🚀".repeat(MAX_BRIEF_INPUT_BYTES / 4);
  await assert.rejects(add("a", { brief: `${brief}!` }), /Worker brief/u);
  const worker = await add("a", { brief: ` ${brief} ` });
  assert.equal(worker.body, brief);
  assert.equal(board.snapshots()[0]?.briefSummary, `${"🚀".repeat(99)}…`);
  const message = "🚀".repeat(MAX_POST_INPUT_BYTES / 4);
  board.postFromCoordinator(["a"], message);
  assert.throws(() => board.postFromCoordinator(["a"], `${message}!`), /Board message/u);
  await assert.rejects(worker.post(["coordinator"], `${message}!`), /Board message/u);
  worker.settle(brief);
  const report = board.takePendingCoordinatorUpdate()?.details.posts[0]?.message;
  assert.ok(report && Buffer.byteLength(report) <= MAX_POST_INPUT_BYTES);
  assert.match(report, /^🚀+\n\[truncated\]$/u);
});

test("routing isolates peer messages and batches coordinator updates until failure or wave completion", async (t) => {
  const wake = t.mock.fn();
  const { board, add } = fixture(wake);
  assert.throws(() => board.postFromCoordinator(["parser"], "hello"), /No active swarm workers/u);
  const parser = await add("parser", { role: "explorer" });
  const validator = await add("validator");
  const reviewer = await add("reviewer");
  assert.equal(parser.request.role, "explorer");
  assert.deepEqual(parser.request.includeTools, ["swarm_post"]);
  assert.deepEqual(parser.request.omitTools, ["swarm"]);
  assert.match(validator.request.task, /#2 \[coordinator -> @validator\]/u);
  assert.doesNotMatch(validator.request.task, /#1 \[coordinator -> @parser\]/u);
  assert.doesNotMatch(reviewer.request.task, /#1|#2/u);
  for (const [targets, pattern] of [
    [
      ["validatr"],
      /Unknown or inactive target "validatr"\. Active targets: coordinator, validator, reviewer, all\./u,
    ],
    [["@parser"], /cannot post only to itself/u],
    [[], /must contain at least one recipient name/u],
    [["@coordinator, @validator"], /pass each target as a separate item/u],
  ] as const)
    await assert.rejects(parser.post(targets, "bad"), pattern);
  for (const [targets, pattern] of [
    [["coordinator"], /Coordinator cannot target "coordinator"/u],
    [
      ["parser", "ghost"],
      /Unknown or inactive worker "ghost"\. Active workers: parser, validator, reviewer/u,
    ],
    [["@parser, @validator"], /pass each target as a separate item/u],
  ] as const)
    assert.throws(() => board.postFromCoordinator(targets, "bad"), pattern);

  const body = "Updated `@rchardx/pi-packages` and `@types/node` (`@param span`).";
  const posted = await parser.post(["@Parser", "@Validator", "validator"], body);
  assert.deepEqual(posted, {
    id: 4,
    to: ["validator"],
    activeTargets: ["coordinator", "validator", "reviewer"],
  });
  assert.equal(validator.deliveries.length, 1);
  assert.ok(validator.deliveries[0]?.includes(`#4 [parser -> @validator]\n${body}`));
  assert.deepEqual(parser.deliveries, []);
  assert.deepEqual(reviewer.deliveries, []);

  board.postFromCoordinator(["reviewer"], "Audit spans");
  assert.equal(reviewer.deliveries.length, 1);
  assert.match(reviewer.deliveries[0] ?? "", /#5 \[coordinator -> @reviewer\]\nAudit spans/u);
  assert.doesNotMatch(reviewer.deliveries[0] ?? "", /#4 \[parser -> @validator\]/u);

  assert.deepEqual((await parser.post(["all", "@Coordinator"], "broadcast")).to, [
    "coordinator",
    "validator",
    "reviewer",
  ]);
  assert.match(
    reviewer.deliveries.at(-1) ?? "",
    /#6 \[parser -> @coordinator, @validator, @reviewer\]\nbroadcast/u,
  );
  assert.deepEqual(board.postFromCoordinator(["@ALL", "parser"], "review").to, [
    "parser",
    "validator",
    "reviewer",
  ]);
  assert.equal(wake.mock.callCount(), 0);
  validator.request.onExit?.({
    status: "failed",
    report: "Out of memory",
    requests: 1,
    tokens: 10,
  });
  assert.deepEqual(board.counts(), { working: 2, waiting: 0 });
  assert.equal(wake.mock.callCount(), 1);
  const early = board.takePendingCoordinatorUpdate();
  assert.deepEqual(
    early?.details.posts.map((post) => post.exitStatus ?? post.message),
    [body, "broadcast", "failed"],
  );
  assert.match(early?.content ?? "", /Worker "validator" exited \(failed\):\nOut of memory/u);

  await parser.post(["coordinator"], "Parser done");
  parser.settle("Parser done");
  assert.equal(board.hasPendingCoordinatorUpdate(), false);
  reviewer.settle("Reviewer done");
  assert.equal(wake.mock.callCount(), 2);
  const update = board.takePendingCoordinatorUpdate();
  assert.deepEqual(update?.details.workers, [
    { name: "parser", state: "waiting", role: "explorer" },
    { name: "reviewer", state: "waiting" },
  ]);
  assert.deepEqual(
    update?.details.posts.map((post) => post.message),
    ["Parser done", "Reviewer done"],
  );
  assert.throws(
    () => board.postFromCoordinator(["validator"], "after crash"),
    /Unknown or inactive worker/u,
  );
  await add("validator");
  assert.deepEqual(board.liveWorkerNames(), ["parser", "reviewer", "validator"]);
});

test("named kills surface cancellation failures; bulk cleanup and closeAll await prior in-flight cancellations", async () => {
  const { board, add } = fixture();
  const fail = async () => {
    throw new Error("Cancellation failed");
  };
  const first = await add("a", { onCancel: fail });
  await assert.rejects(board.kill("@A"), /Cancellation failed/u);
  await assert.rejects(first.post(["coordinator"], "stale"), /no longer active/u);
  // Both bulk operations must wait for the single kill even after its name is reused.
  const slowGate = gate();
  await add("slow", { onCancel: () => slowGate.ready });
  const singleKill = board.kill("slow");
  assert.deepEqual(board.liveWorkerNames(), []);
  await add("slow", { onCancel: fail });
  const finished: string[] = [];
  const bulk = board.kill("all");
  void bulk.then(() => finished.push("bulk"));

  // A caller abort that races spawn resolution still retires and awaits the returned handle.
  const abortGate = gate();
  const callerAbort = new AbortController();
  let abortedCancelled = false;
  const abortedAdd = add("late", {
    signal: callerAbort.signal,
    ignoreSpawnAbort: true,
    onCancel: async () => {
      await abortGate.ready;
      abortedCancelled = true;
      throw new Error("Cleanup failed after abort");
    },
  });
  callerAbort.abort();
  await assert.rejects(abortedAdd, /abort/iu);
  assert.deepEqual(board.liveWorkerNames(), []);

  // Spawn has handed off the handle, but add() hasn't resumed to publish the brief.
  const handoff = gate();
  let cancellations = 0;
  const pending = add("fast", {
    onCancel: async () => {
      cancellations++;
      await handoff.ready;
    },
  });
  const closing = board.closeAll();
  assert.equal(board.closeAll(), closing);
  const rejected = assert.rejects(pending, /ended during worker startup/u);
  void closing.then(() => finished.push("close"));
  await setImmediate();
  assert.equal(cancellations, 1);
  assert.equal(abortedCancelled, false);
  assert.deepEqual(finished, []);
  handoff.release();
  await rejected;
  await setImmediate();
  assert.deepEqual(finished, []);
  slowGate.release();
  await singleKill;
  assert.deepEqual(await bulk, ["slow"]);
  await setImmediate();
  assert.deepEqual(finished, ["bulk"]);
  abortGate.release();
  assert.deepEqual(await closing, ["fast"]);
  assert.equal(abortedCancelled, true);
  assert.equal(cancellations, 1);
  assert.ok(!board.recentPosts().some((post) => post.to.includes("fast")));
  await assert.rejects(add("b"), /owning session has ended/u);
});

test("only successful starts publish briefs and unresolved starts prevent quiescence", async () => {
  const { board, add } = fixture();
  const held = gate();
  const first = add("a", { startup: held.ready, brief: "Cancelled" });
  assert.deepEqual(board.recentPosts(Infinity), []);
  const killing = board.kill("a");
  const a = await add("a");
  const replacement = board.recentPosts(Infinity);
  assert.deepEqual(
    replacement.map((post) => post.id),
    [a.postId],
  );
  held.release();
  await assert.rejects(first, /abort/iu);
  await killing;
  assert.deepEqual(board.liveWorkerNames(), ["a"]);
  assert.deepEqual(board.recentPosts(Infinity), replacement);

  const b = await add("b");
  await a.post(["b"], "Final peer sync");
  await b.post(["a"], "Ack");
  const committed = board.recentPosts(Infinity);
  const broken = add("broken", { startup: Promise.reject(new Error("Spawn failed")) });
  assert.deepEqual(board.recentPosts(Infinity), committed);
  a.settle("A done");
  b.settle("B done");
  assert.equal(board.hasPendingCoordinatorUpdate(), false);
  await assert.rejects(broken, /Spawn failed/u);
  assert.equal(board.hasPendingCoordinatorUpdate(), true);
  assert.deepEqual(board.recentPosts(Infinity), committed);
});

test("starting peers receive queued posts once and delayed acknowledgements hold off quiescence", async () => {
  const { board, add } = fixture();
  const a = await add("a");
  const startup = gate();
  const pending = add("b", { startup: startup.ready, manualAck: true });
  const early = await a.post(["b"], "Early message");
  const historyIds = () => board.recentPosts(Infinity).map((post) => post.id);
  assert.deepEqual(historyIds(), [a.postId, early.id]);
  startup.release();
  const b = await pending;
  assert.ok(b.postId < early.id);
  assert.deepEqual(historyIds(), [a.postId, b.postId, early.id]);
  assert.equal(b.deliveries.length, 1);
  assert.match(b.deliveries[0] ?? "", /Early message/u);
  b.ack();
  a.settle("A done");
  assert.equal(board.hasPendingCoordinatorUpdate(), false);
  b.settle("Verified");
  assert.deepEqual(
    board.takePendingCoordinatorUpdate()?.details.posts.map((p) => p.message),
    ["Early message", "Verified"],
  );

  board.postFromCoordinator(["a"], "Continue");
  await a.post(["coordinator", "b"], "Wake b");
  a.settle("A waiting");
  const backlog = ["x", "y"].map((s) => s.repeat(MAX_POST_INPUT_BYTES));
  for (const message of backlog) board.postFromCoordinator(["b"], message);
  assert.equal(b.deliveries.length, 2);
  assert.equal(board.hasPendingCoordinatorUpdate(), false);
  for (const message of backlog) {
    b.ack();
    assert.ok(b.deliveries.at(-1)?.endsWith(message));
  }
  b.ack();
  assert.equal(b.deliveries.length, 4);
  assert.deepEqual(board.counts(), { working: 1, waiting: 1 });
  assert.equal(board.hasPendingCoordinatorUpdate(), false);
});

test("delivery and idle take effect in IPC order, even in one batch", async () => {
  const accepted = { accepted: true } as const;
  const full = { accepted: false, reason: "queue_full" } as const;
  for (const [first, ack, attempts, state] of [
    ["ack", accepted, 1, "waiting"],
    ["idle", accepted, 1, "working"],
    ["ack", full, 2, "working"],
    ["idle", full, 1, "waiting"],
  ] as const) {
    for (const split of [true, false]) {
      const updates: string[][] = [];
      const { board, add } = fixture(() => {
        const update = board.takePendingCoordinatorUpdate();
        assert.ok(update);
        updates.push(update.details.posts.map((post) => post.message));
      });
      const worker = await add("worker", { manualAck: true });
      board.postFromCoordinator(["worker"], "Update");
      const deliver = () => worker.ack(ack);
      const idle = () => worker.settle("Report");
      const [before, after] = first === "ack" ? [deliver, idle] : [idle, deliver];
      before();
      if (split) await setImmediate();
      assert.deepEqual(updates, []);
      assert.equal(worker.deliveries.length, 1);
      after();
      await setImmediate();
      assert.equal(worker.deliveries.length, attempts);
      if (attempts === 2) {
        assert.equal(worker.deliveries[1], worker.deliveries[0]);
        worker.ack();
      }
      assert.equal(board.snapshots()[0]?.state, state);
      if (state === "working") worker.settle("Follow-up");
      assert.deepEqual(updates, state === "working" ? [["Report", "Follow-up"]] : [["Report"]]);
    }
  }
});

test("only peer posts count toward the hop cap; coordinator input resumes all paused peers", async (t) => {
  const { board, add, inspect, footer } = fixture();
  const view = inspect(t);
  const pause = /Peer wakeups paused · coordinator post\/add to resume/u;
  const a = await add("a");
  const b = await add("b");
  for (let i = 0; i < MAX_AUTONOMOUS_POSTS; i++) await b.post(["coordinator"], `Progress ${i}`);
  board.takePendingCoordinatorUpdate({ includeProgress: true });
  for (let i = 1; i <= MAX_AUTONOMOUS_POSTS; i++) await b.post(["a"], `Hop ${i}`);
  assert.ok(a.deliveries.at(-1)?.includes(`Hop ${MAX_AUTONOMOUS_POSTS}`));
  assert.doesNotMatch(view.render(), pause);
  const atCap = a.deliveries.length;
  await b.post(["a"], "Held hop");
  assert.equal(footer(), "swarm: peers paused · 2 working");
  assert.equal(board.hasPendingCoordinatorUpdate(), false);
  a.settle("A idle while paused");
  b.settle("B idle while paused");
  const update = board.takePendingCoordinatorUpdate();
  assert.ok(update);
  assert.deepEqual(
    boardActivity(update.details).filter(({ notice }) => notice === "notice"),
    [{ name: "swarm", notice: "notice", status: "ok" }],
  );
  const pausedReview = update.content;
  assert.match(pausedReview, /autonomous board posts without coordinator input/u);
  assert.match(pausedReview, /Hop 1[\s\S]*Held hop/u);
  // The coordinator has read every update, but the paused peer still needs its post.
  for (let i = 0; i < MAX_BOARD_POSTS; i++) {
    await b.post(["coordinator"], "Still paused");
    assert.match(
      board.takePendingCoordinatorUpdate({ includeProgress: true })?.content ?? "",
      /Still paused/u,
    );
  }
  assert.match(view.render(), pause);
  assert.equal(footer(), "swarm: peers paused · 2 waiting");
  assert.equal(a.deliveries.length, atCap);
  board.postFromCoordinator(["b"], "Review");
  assert.equal(footer(), "swarm: 2 working");
  assert.deepEqual(a.deliveries.join("").match(/Held hop/gu), ["Held hop"]);
  assert.equal(b.deliveries.length, 1);
  assert.doesNotMatch(view.render(), pause);
  assert.equal(formatStatusBarText(board, true), "swarm: 2 working");
  assert.deepEqual(board.counts(), { working: 2, waiting: 0 });
  await b.post(["coordinator"], "Resumed");
  assert.ok(!board.recentPosts(Infinity).some((post) => post.message === "Held hop"));
});

test("eviction keeps the recent window and expires the oldest pending report only when necessary", async () => {
  const capacity = MAX_BOARD_POSTS - MAX_STATUS_POSTS;
  for (const count of [capacity, capacity + 1]) {
    const { board, add } = fixture();
    const a = await add("a");
    const reports = Array.from({ length: count }, (_, i) => `Report ${i}`);
    const replies = Array.from({ length: MAX_BOARD_POSTS + 1 - count }, (_, i) => `Reply ${i}`);
    for (const report of reports) await a.post(["coordinator"], report);
    for (const reply of replies) board.postFromCoordinator(["a"], reply);
    a.settle("Idle");
    assert.deepEqual(
      board.recentPosts(Infinity).map((post) => post.message),
      [...reports.slice(-capacity), ...replies.slice(-MAX_STATUS_POSTS)],
    );
    assert.deepEqual(
      board.takePendingCoordinatorUpdate()?.details.posts.map((post) => post.message),
      reports.slice(-capacity),
    );
  }
});

test("turn start and status consume one shared cursor, but read-only inspection does not", async (t) => {
  const { board, add, inspect } = fixture();
  const a = await add("a");
  const b = await add("b");
  await a.post(["b"], "Peer detail");
  assert.equal(board.takePendingCoordinatorUpdate(), undefined);
  assert.match(
    board.takePendingCoordinatorUpdate({ includeProgress: true })?.content ?? "",
    /Peer detail/u,
  );
  await b.post(["a"], "Peer report\nDetails");
  initTheme("dark");
  const view = inspect(t);
  assert.match(view.render(), /› @a/u);
  view.key("\t");
  assert.match(
    view.render(),
    /\[Board\][\s\S]*Peer detail\n\n› #4 \[b → @a\]\s+Peer report Details/u,
  );
  view.key("\r");
  assert.match(view.render(), /#4 \[b → @a\]\nPeer report[\s\S]*Details/u);
  assert.equal(board.hasPendingCoordinatorUpdate({ includeProgress: true }), true);
  const status = board.consumeStatus();
  assert.deepEqual(status.posts, board.recentPosts());
  const [recent, unseen] = status.text.split("Unseen board posts:");
  assert.match(recent ?? "", /Peer detail/u);
  assert.doesNotMatch(recent ?? "", /Peer report/u);
  assert.match(unseen ?? "", /Peer report\nDetails/u);
  assert.doesNotMatch(unseen ?? "", /Peer detail/u);
  assert.equal(board.hasPendingCoordinatorUpdate({ includeProgress: true }), false);

  const updates = Array.from({ length: MAX_STATUS_POSTS + 1 }, (_, i) => `Update ${i}`);
  for (const [i, message] of updates.entries()) {
    await b.post(["coordinator"], message);
    if (!i) assert.match(view.render(), /#4 \[b → @a\]\nPeer report/u);
  }
  assert.match(view.render(), /#4 no longer in recent posts/u);
  view.key("\u001b");
  assert.match(view.render(), /› #4 no longer in recent posts/u);
  view.key("\t");
  assert.match(view.render(), /› @a/u);
  view.key("\t");
  assert.match(view.render(), /› #4 no longer in recent posts/u);
  view.key("\u001b[B");
  assert.match(view.render(), /› #6 \[b → @coordinator\]\s+Update 1\n/u);
  view.key("\u001b[F");
  assert.ok(view.render().includes(`Update ${MAX_STATUS_POSTS}`));
  view.key("\u001b");
  await view.done;
  const backlog = board.consumeStatus();
  assert.equal(backlog.posts.length, MAX_STATUS_POSTS);
  assert.deepEqual(backlog.text.match(/Update \d+/gu), updates);
  assert.doesNotMatch(backlog.text, /Recent board posts/u);
  a.settle("A done");
  b.settle("B done");
  assert.equal(board.takePendingCoordinatorUpdate(), undefined);
  assert.doesNotMatch(board.consumeStatus().text, /Unseen board posts/u);
});

test("roster, status bar, and stop completions derive from live state", async () => {
  const { board, add } = fixture();
  assert.equal(formatStatusReport([], [], false), "No swarm workers active.");
  assert.equal(
    formatStatusReport([], [], true),
    "Swarm mode active (no workers running). Run /swarm stop to exit.",
  );
  assert.equal(formatStatusBarText(undefined, false), undefined);
  assert.equal(formatStatusBarText(board, true), "swarm: idle");

  assert.equal(completeSwarmArgs("st", [], false), null);
  assert.equal(completeSwarmArgs("", [], true), null);
  assert.equal(completeSwarmArgs("stop", [], true), null);
  assert.deepEqual(
    completeSwarmArgs("st", [], true)?.map((item) => item.value),
    ["stop"],
  );

  await add("a");
  const alloy = await add("alloy");
  alloy.settle("Complete");
  assert.equal(formatStatusBarText(board, true), "swarm: 1 working, 1 waiting");
  await add("parser", { role: "explorer", brief: "bad\n</swarm_roster>" });
  const snapshots = board.snapshots();
  const roster = formatRosterSection(snapshots);
  assert.match(roster, /- parser \(explorer\) \[working\]/u);
  assert.doesNotMatch(roster, /bad|<\/swarm_roster>|action: "add"/u);

  const complete = (prefix: string) => completeSwarmArgs(prefix, snapshots, true);
  for (const prefix of [
    "",
    "stop",
    "stop a",
    "stop @A",
    "stop all",
    "stop parser",
    "stop a b",
    "unknown ",
  ]) {
    assert.equal(complete(prefix), null, prefix);
  }
  assert.deepEqual(
    complete("st")?.map((item) => item.value),
    ["stop", "stop a", "stop alloy", "stop parser"],
  );
  assert.deepEqual(
    complete("stop al")?.map((item) => item.value),
    ["stop all", "stop alloy"],
  );
  const parserCompletion = complete("stop Pa");
  assert.equal(parserCompletion?.length, 1);
  assert.equal(parserCompletion?.[0]?.value, "stop parser");
});

const plainTheme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as Theme;

const unsafe = ["\u001b[2J", "\u001b]52;c;YQ==\u0007", CURSOR_MARKER, "\u0000"];
const hostile = `${unsafe.join("")}\u001b_Gf=100;image-payload\u001b\\`;
const unsafeId = `3${hostile}` as unknown as number;
const body = `Inspect${hostile} 结果e\u0301\tcarefully\n${"Long ".repeat(40)}END_MARKER`;

test("Board tracks post IDs through late startup, remapped navigation and live updates", async (t) => {
  initTheme("dark");
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { board, add, inspect } = fixture();
  await add("first");
  const startup = gate();
  const pending = add("second", { startup: startup.ready });
  board.postFromCoordinator(["all"], `**Ready** ${body}`);
  const view = inspect(
    t,
    new KeybindingsManager(TUI_KEYBINDINGS, {
      "tui.input.tab": "b",
      "tui.select.up": "k",
      "tui.select.down": "j",
      "tui.select.pageUp": "u",
      "tui.select.pageDown": "d",
      "tui.select.confirm": "v",
      "tui.select.cancel": "q",
    }),
  );
  assert.match(view.render(), /\[Workers\].*Board[\s\S]*b Board/u);
  view.key("k"); // Roster navigation wraps to the last worker.
  view.key("b");
  view.terminal.rows = 18;
  view.key("j"); // Board navigation stops at the newest post.
  assert.match(view.render(18), /Board[\s\S]*› #3/u);
  assert.match(
    view.render(),
    /› #3 \[coordinator → @first, @second\]\s+\*\*Ready\*\* Inspect 结果/u,
  );
  const renders = view.renders();
  t.mock.timers.tick(2000);
  assert.equal(view.renders(), renders);
  startup.release();
  await pending;
  assert.ok(view.renders() > renders);
  assert.match(view.render(), /\n {2}#2 .*\n {4}Task second\n\n› #3[\s\S]*k\/j select · 3\/3/u);
  view.key("\r");
  assert.match(view.render(), /› #3/u);
  view.key("v");
  view.terminal.rows = 15;
  for (const width of [1, 18, 80]) view.render(width);
  const raw = view.panel()?.render(80).join("") ?? "";
  for (const seq of unsafe) assert.ok(!raw.includes(seq));
  assert.doesNotMatch(raw, /image-payload|\*\*Ready\*\*/u);
  assert.match(view.render(), /Ready Inspect 结果[\s\S]*q back · k\/j scroll/u);
  view.key("d");
  assert.match(view.render(), /END_MARKER/u);
  board.postFromCoordinator(["second"], "Another post");
  assert.match(view.render(), /END_MARKER/u);
  view.key("u");
  assert.match(view.render(), /Ready Inspect/u);
  // Several keys can arrive before the next frame: Up must move away from End.
  view.key("\u001b[F");
  view.key("k");
  assert.doesNotMatch(view.render(), /END_MARKER/u);
  view.key("j");
  assert.match(view.render(), /END_MARKER/u);
  view.key("q");
  view.terminal.rows = 18;
  assert.match(view.render(), /› #3/u);
  view.key("d");
  assert.match(view.render(), /› #4/u);
  view.key("u");
  assert.match(view.render(), /› #2/u);
  view.key("\u001b[H");
  assert.match(view.render(), /› #1/u);
  view.key("j");
  assert.match(view.render(), /\n {2}#1 .*\n {4}Task first\n\n› #2/u);
  view.key("j");
  assert.match(view.render(), /\n {2}#2 .*\n {4}Task second\n\n› #3/u);
  view.key("k");
  assert.match(view.render(), /› #2 .*\n {4}Task second\n\n {2}#3/u);
  view.key("b");
  assert.match(view.render(), /› @second/u);
  view.key("q");
  await view.done;
});

test("worker messages follow sender and recipients only for the selected assignment", async (t) => {
  const { board, add, inspect } = fixture();
  const first = await add("one");
  const peer = await add("two");
  await first.post(["two"], "Previous outgoing");
  await peer.post(["one"], "Previous incoming");
  const view = inspect(t);
  assert.match(view.render(), /› @one/u);
  await board.kill("one");
  const current = await add("one", { brief: "Unique assignment" });
  await peer.post(["all"], "Group incoming");
  await current.post(["coordinator"], "Outgoing");
  await peer.post(["coordinator"], "Unrelated @one");
  view.key("\r");
  assert.doesNotMatch(view.render(), /Group incoming|Unique assignment/u);
  view.key("\u001b");
  view.key("\u001b[F");
  view.key("\r");
  const detail = view.render();
  assert.deepEqual(detail.match(/Unique assignment/gu), ["Unique assignment"]);
  assert.match(
    detail,
    /Recent messages\n#6 \[two → @coordinator, @one\] Group incoming\n#7 \[one → @coordinator\] Outgoing/u,
  );
  assert.doesNotMatch(detail, /Previous|Unrelated/u);
  board.postFromCoordinator(["one"], "Live incoming");
  assert.match(view.render(), /Live incoming/u);
});

test("Workers follows the selected assignment across roster changes, eviction and name reuse", async (t) => {
  initTheme("dark");
  t.mock.timers.enable({ apis: ["Date", "setInterval"] });
  const { board, add, inspect } = fixture();
  const view = inspect(
    t,
    new KeybindingsManager(TUI_KEYBINDINGS, {
      "tui.select.up": "k",
      "tui.select.down": "j",
      "tui.select.confirm": "v",
      "tui.select.cancel": "q",
    }),
  );
  assert.match(view.render(), /idle[\s\S]*No workers running/u);
  await add("first");
  const startup = gate();
  const pending = add("second", { role: "explorer", brief: body, startup: startup.ready });
  assert.ok(view.renders() > 0);
  assert.match(view.render(), /q close · tab Board · v view · k\/j select/u);
  view.key("j");
  assert.match(
    view.render(),
    /\n {4}Task first\n {4}Processing…\n\n› @second · starting · explorer/u,
  );
  startup.release();
  const second = await pending;
  await board.kill("first");
  const beforeProgress = view.renders();
  second.setProgress({
    requests: 2,
    tokens: 34,
    phase: "thinking",
    partial: "**Draft** notes.",
    activity: {
      total: 8,
      running: 0,
      entries: [
        ...Array.from({ length: 7 }, (_, i) => ({
          summary: `read file-${i}`,
          state: "ok" as const,
        })),
        { summary: "bash test", state: "error", diagnostic: "exit 1" },
      ],
    },
  });
  assert.ok(view.renders() > beforeProgress);
  assert.match(view.render(), /› @second · working · explorer[\s\S]*Thinking…/u);
  assert.match(
    formatStatusReport(board.inspectorWorkers(), [], true),
    /- second \[working, role: explorer, Thinking…\]:/u,
  );
  assert.doesNotMatch(JSON.stringify(board.consumeStatus()), /Thinking…|Draft|exit 1|progress/u);
  view.key("v");
  view.terminal.rows = 24;
  assert.match(
    view.render(),
    /^Swarm · @second ─+ working · cycle 0s ──\nexplorer · 2 turns · 34 tokens\nRecent activity\n {2}Thinking…\n {2}✗ bash test — exit 1\n {2}✓ read file-6/u,
  );
  view.key("\u001b[F");
  assert.match(view.render(), /END_MARKER\nLatest output\nDraft notes\./u);
  view.terminal.rows = 30;
  view.key("q");
  const renders = view.renders();
  t.mock.timers.tick(2000);
  assert.ok(view.renders() > renders);
  second.settle("Done");
  assert.match(view.render(), /› @second · waiting · explorer +cycle 2s/u);
  assert.doesNotMatch(view.render(), /Thinking…/u);

  for (let i = 0; i < MAX_BOARD_POSTS; i++) await second.post(["coordinator"], "Report");
  assert.ok(!board.recentPosts(Infinity).some((post) => post.kind === "brief"));
  view.key("\r");
  assert.match(view.render(), /› @second/u);
  view.key("v");
  view.terminal.rows = 15;
  for (const width of [1, 20, 80]) view.render(width);
  assert.match(view.render(40), /^@second ─+ waiting · cycle 2s/u);
  assert.match(view.render(), /Brief\nInspect[\s\S]*k\/j scroll/u);
  view.key("\u001b[6~");
  assert.match(view.render(), /END_MARKER/u);
  view.key("\u001b[5~");
  assert.doesNotMatch(view.render(), /END_MARKER/u);
  view.key("q");
  await board.kill("second");
  const replacement = await add("second", { brief: "Replacement" });
  view.key("v");
  assert.match(view.render(), /@second ─+ left ──\nexplorer/u);
  assert.doesNotMatch(view.render(), /Replacement/u);
  view.key("q");
  view.key("j");
  assert.match(view.render(), /› @second · working[\s\S]*Replacement/u);
  view.key("v");
  replacement.request.onExit?.({ status: "completed", report: "Exited", requests: 1, tokens: 1 });
  assert.match(view.render(), /@second ─+ left[\s\S]*Replacement/u);
  view.key("q");
  view.key("q");
  await view.done;
  const closed = view.counts();
  t.mock.timers.tick(1000);
  await add("third");
  assert.deepEqual(view.counts(), closed);
});

function context(
  args?: Partial<SwarmInput>,
  outputPad = 0,
): Parameters<typeof swarmRenderer.renderCall>[2] {
  return {
    args,
    toolCallId: "swarm",
    invalidate() {},
    lastComponent: undefined,
    cwd: ".",
    executionStarted: true,
    argsComplete: true,
    showImages: false,
    state: {},
    expanded: false,
    isError: false,
    isPartial: false,
    outputPad,
    durationMs: 120,
    keyHint: (_action: string, label: string) => `alt+z ${label}`,
    keyText: () => "alt+z",
  };
}

function checkView(components: Component[], outputPad: number, expanded = false) {
  let text = "";
  for (const width of [80, 32, 180, 80]) {
    const lines = components.flatMap((part) => part.render(width));
    const raw = lines.join("");
    for (const seq of unsafe) assert.ok(!raw.includes(seq));
    assert.doesNotMatch(raw, /image-payload/u);
    if (expanded) {
      assertCardLines(lines, width);
      text = lines.map((line) => stripVTControlCharacters(line).trimEnd()).join("\n");
    } else {
      text = assertCompactRow(lines, width);
      assert.equal(text.length - text.trimStart().length, outputPad);
    }
  }
  return text.trim();
}

test("swarm composes one row per operation and expands accepted bodies, roster and full recent posts", async () => {
  initTheme("dark");
  assert.equal(swarmRenderer.renderShell, "self");
  const { board, add } = fixture();
  const one = await add("one", { role: "explorer", brief: body });
  await add("two");
  one.settle("First report");
  board.postFromCoordinator(["two"], body);
  const { workers, posts } = board.consumeStatus();
  const cases: [SwarmInput, SwarmOutput, RegExp, RegExp][] = [
    [
      { action: "add", name: "one", role: "explorer", brief: body },
      { action: "add", name: one.name, role: "explorer", postId: one.postId, body: one.body },
      /swarm add @one \(explorer\).*Inspect.*Started #1/u,
      /END_MARKER/u,
    ],
    [
      { action: "post", to: ["@All"], message: "Draft" },
      { action: "post", postId: 3, to: ["one", "two"], body },
      /swarm post @all.*Posted #3 to @one, @two/u,
      /END_MARKER/u,
    ],
    [
      { action: "status" },
      { action: "status", workers, posts },
      /2 workers · 4 recent posts · coordinator: Inspect/u,
      /@one · explorer · waiting[\s\S]*@two · working[\s\S]*First report[\s\S]*#4 \[coordinator → @two\][\s\S]*END_MARKER/u,
    ],
    [
      { action: "status" },
      { action: "status", workers: [], posts: [] },
      /No swarm workers active/u,
      /No swarm workers active/u,
    ],
    [
      { action: "kill", name: "all" },
      { action: "kill", killed: ["one", "two"] },
      /swarm kill @all · Killed @one, @two/u,
      /Killed @one, @two/u,
    ],
    [
      { action: "kill", name: "all" },
      { action: "kill", killed: [] },
      /No active workers to kill/u,
      /No active workers to kill/u,
    ],
  ];
  for (const theme of [plainTheme, ansiTheme]) {
    for (const pad of [0, 1]) {
      for (const [args, details, expected, full] of cases) {
        const ctx = context(args, pad);
        const view = (expanded: boolean) => {
          ctx.expanded = expanded;
          const call = swarmRenderer.renderCall(args, theme, ctx);
          const output = swarmRenderer.renderResult({ content: [], details }, ctx, theme, ctx);
          return checkView([call, output], pad, expanded);
        };
        const row = view(false);
        assert.match(row, /^✓ swarm .* · 0\.1s$/u);
        assert.match(row, expected);
        const open = view(true);
        assert.match(open, full);
        assert.match(open, /alt\+z to collapse/u);
        assert.doesNotMatch(open, /Draft/u);
        assert.equal(view(false), row);
      }
    }
  }
});

test("pending and streaming calls, errors and HTML's separate result slot preserve the diagnostic and arguments", () => {
  initTheme("dark");
  const ctx = context();
  const call = () => swarmRenderer.renderCall(ctx.args, ansiTheme, ctx);
  const result = (text: string, details?: SwarmOutput) =>
    swarmRenderer.renderResult({ content: [{ type: "text", text }], details }, ctx, ansiTheme, ctx);
  assert.equal(checkView([call()], 0), "• swarm");
  ctx.args = { action: "post", to: ["@One"], message: body };
  ctx.isPartial = true;
  assert.match(checkView([call(), result("Queuing")], 0), /^… swarm post @one .* · Queuing$/u);
  ctx.isPartial = false;
  ctx.isError = true;
  const failure = `Rejected${hostile}\n${"why ".repeat(30)}DIAGNOSTIC`;
  const error = checkView([call(), result(failure)], 0);
  assert.match(error, /^✗ swarm post @one.* · Rejected.*alt\+z to expand$/u);
  ctx.expanded = true;
  assert.match(checkView([call(), result(failure)], 0, true), /END_MARKER[\s\S]*DIAGNOSTIC/u);

  const details: SwarmOutput = { action: "post", postId: unsafeId, to: ["one"], body };
  const orphan = context();
  const output = swarmRenderer.renderResult({ content: [], details }, orphan, plainTheme, orphan);
  assert.equal(checkView([output], 0), "✓ Posted #3 to @one · 0.1s");
  ctx.expanded = false;
  ctx.isError = false;
  ctx.durationMs = undefined;
  assert.match(checkView([call()], 0), /^• swarm post @one/u);
  assert.match(checkView([result("", details)], 0), /^✓ Posted #3/u);
  ctx.expanded = true;
  assert.match(
    checkView([result("", details)], 0, true),
    /swarm post @one[\s\S]*Posted #3[\s\S]*END_MARKER/u,
  );
});

test("board activity distinguishes worker exits from ordinary posts in a mixed batch", async () => {
  const { board, add } = fixture();
  const worker = await add("one");
  await worker.post(["coordinator"], 'Worker "one" exited (failed):');
  for (const status of [
    "failed",
    "timed_out",
    "limit_reached",
    "cancelled",
    "completed",
  ] as const) {
    const exiting = await add(status);
    exiting.request.onExit?.({ status, report: "Done", requests: 1, tokens: 0 });
  }
  worker.settle("Done");
  const update = board.takePendingCoordinatorUpdate();
  assert.ok(update);
  assert.deepEqual(boardActivity(update.details), [
    { name: "swarm", notice: "post", status: "ok" },
    { name: "swarm", notice: "notice", status: "error" },
    { name: "swarm", notice: "notice", status: "error" },
    { name: "swarm", notice: "notice", status: "error" },
    { name: "swarm", notice: "notice", status: "cancelled" },
    { name: "swarm", notice: "notice", status: "ok" },
  ]);
});

test("board batches preview only the latest post, flag notices and isolate Markdown across addressed messages", async () => {
  initTheme("dark");
  const { board, add } = fixture();
  const worker = await add("one");
  await worker.post(["coordinator"], "```ts\nunclosedFence()");
  await worker.post(["coordinator"], "SECOND_POST_VISIBLE\n\n<!-- unclosed block comment");
  await worker.post(["coordinator"], body);
  worker.settle("Done");
  const update = board.takePendingCoordinatorUpdate();
  assert.ok(update);
  const message = { ...update, role: "custom" as const, display: true, timestamp: 1 };
  const options = context();
  assert.equal(
    renderBoardNotification(
      { ...message, details: { posts: [], workers: [] } },
      options,
      plainTheme,
    ),
    undefined,
  );
  for (const theme of [plainTheme, ansiTheme]) {
    for (const outputPad of [0, 1]) {
      const view = (expanded: boolean) => {
        const board = renderBoardNotification(message, { ...options, outputPad, expanded }, theme);
        assert.ok(board);
        return checkView([board], outputPad, expanded);
      };
      const preview = view(false);
      assert.match(
        preview,
        /^→ swarm board 3 posts · #4 \[one → @coordinator\] Inspect 结果e\u0301/u,
      );
      assert.doesNotMatch(preview, /SECOND_POST_VISIBLE/u);
      const full = view(true);
      assert.match(full, /@one · waiting/u);
      let cursor = -1;
      for (const expected of [
        "#2 [one → @coordinator]",
        "```ts",
        "```",
        "#3 [one → @coordinator]",
        "SECOND_POST_VISIBLE",
        "#4 [one → @coordinator]",
        "END_MARKER",
      ]) {
        cursor = full.indexOf(expected, cursor + 1);
        assert.notEqual(cursor, -1, `Missing or out of order: ${expected}`);
      }
    }
  }
  worker.request.onExit?.({ status: "failed", report: `crash${hostile}`, requests: 1, tokens: 0 });
  const notice = board.takePendingCoordinatorUpdate();
  assert.ok(notice);
  const warnings = notice.details.posts.map((post) => ({ ...post, id: unsafeId }));
  const posts = [...warnings, ...message.details.posts.slice(-1)];
  const mixed = { ...message, details: { workers: [], posts } };
  const warning = renderBoardNotification(mixed, options, ansiTheme);
  assert.ok(warning);
  assert.match(checkView([warning], 0), /^! swarm board 2 posts · #4 .*Inspect/u);
  const open = renderBoardNotification(mixed, { ...options, expanded: true }, ansiTheme);
  assert.ok(open);
  assert.match(
    checkView([open], 0, true),
    /! #3 \[system → @coordinator\][\s\S]*crash[\s\S]*END_MARKER/u,
  );
});
