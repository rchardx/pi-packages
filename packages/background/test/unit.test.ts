import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { CURSOR_MARKER, visibleWidth } from "@earendil-works/pi-tui";
import {
  createSessionJobs,
  type JobRecord,
  MAX_JOBS,
  TAIL_BYTES,
  TailBuffer,
} from "../src/jobs.ts";
import {
  buildNotification,
  formatDuration,
  isStartDetails,
  oneLine,
  renderCancelCall,
  renderCancelResult,
  renderNotification,
  renderStartResult,
  sanitizeDisplay,
  tailText,
} from "../src/notify.ts";

const ESC = "\u001B";

function makeJob(id: string, command = "npm test", settled = Promise.resolve()): JobRecord {
  return {
    id,
    command,
    controller: new AbortController(),
    startedAtMs: Date.now(),
    tail: new TailBuffer(),
    settled,
  };
}

test("TailBuffer preserves UTF-8 boundaries and SessionJobs serializes single-claim completion, stop, and shutdown", async () => {
  assert.equal(MAX_JOBS, 16);
  assert.equal(TAIL_BYTES, 64 * 1024);

  // 1. Fixed circular buffer streams UTF-8 + VT500 across chunk boundaries without retaining per-chunk objects or control payloads.
  const buf = new TailBuffer(8);
  buf.append(Buffer.from("abcd"));
  assert.equal(buf.truncated, false);
  for (const byte of Buffer.from("🚀ok", "utf8")) {
    buf.append(Buffer.from([byte]));
  }
  assert.equal(buf.truncated, true);
  assert.equal(buf.bytes, 8);
  assert.equal(buf.text(), "cd🚀ok");
  const utf8Ring = new TailBuffer(5);
  utf8Ring.append(Buffer.from("🚀xyz", "utf8"));
  assert.equal(utf8Ring.text(), "xyz");
  assert.equal(utf8Ring.text().includes("\uFFFD"), false);
  utf8Ring.clear();
  assert.equal(utf8Ring.bytes, 0);
  assert.equal(utf8Ring.truncated, false);

  // Split escape sequences, split CRLF, and >64 KiB APC image control strings never leak into tailText!
  const streamBuf = new TailBuffer();
  streamBuf.append(Buffer.from(`${ESC}[`));
  streamBuf.append(Buffer.from("31mline1\r"));
  streamBuf.append(Buffer.from(`\n${ESC}[0m${ESC}_Gf=100;`));
  for (let i = 0; i < 70; i++) streamBuf.append(Buffer.alloc(1_000, 65));
  streamBuf.append(Buffer.from(`${ESC}\\OK\n`));
  assert.equal(tailText(streamBuf.text()), "line1\nOK");

  // 65,540 independent 1-byte writes wrap cleanly inside the single pre-allocated 64 KiB ring.
  const singleByteRing = new TailBuffer();
  for (let i = 0; i < 65_536; i++) singleByteRing.append(Buffer.from([97]));
  for (const byte of Buffer.from("TAIL")) singleByteRing.append(Buffer.from([byte]));
  assert.equal(singleByteRing.bytes, TAIL_BYTES);
  assert.equal(singleByteRing.truncated, true);
  assert.ok(singleByteRing.text().endsWith("aaaaTAIL"));

  // 2. Unique IDs and single-claim finishJob.
  const session = createSessionJobs();
  const ids = new Set(Array.from({ length: 32 }, () => session.newJobId()));
  assert.equal(ids.size, 32);
  for (const id of ids) assert.match(id, /^bg_[0-9a-f]{8}$/u);

  const natural = makeJob(session.newJobId(), "echo ok");
  natural.tail.append(Buffer.from([0x61, 0xe2, 0x82])); // 'a' + truncated 3-byte UTF-8 sequence
  session.jobs.set(natural.id, natural);
  let countWhenClaimed = -1;
  assert.equal(
    session.finishJob(natural, () => {
      countWhenClaimed = session.runningCount();
    }),
    true,
  );
  assert.equal(countWhenClaimed, 0);
  assert.equal(natural.tail.text(), "a\uFFFD");
  assert.equal(session.finishJob(natural), false);

  // 3. Overlapping stopJob and killAll retain active registry slots until process exit and preserve appended tail.
  let releaseExit = () => {};
  const exitGate = new Promise<void>((resolve) => {
    releaseExit = resolve;
  });
  const slowExit = makeJob(session.newJobId(), "sleep 60", exitGate);
  slowExit.tail.append(Buffer.from("ready on :3000\n", "utf8"));
  const fastSibling = makeJob(session.newJobId(), "sleep 10");
  session.jobs.set(slowExit.id, slowExit);
  session.jobs.set(fastSibling.id, fastSibling);

  const stopping = session.stopJob(slowExit.id);
  assert.equal(slowExit.controller.signal.aborted, true);
  assert.equal(fastSibling.controller.signal.aborted, false);
  assert.equal(await session.stopJob(slowExit.id), undefined);
  assert.equal(session.runningCount(), 1);
  assert.equal(session.jobs.size, 2, "stopping job keeps active slot until settled resolves");

  session.shuttingDown = true;
  let killAllSettled = false;
  const killing = session.killAll().then(() => {
    killAllSettled = true;
  });
  await setImmediate();
  assert.equal(fastSibling.controller.signal.aborted, true);
  assert.equal(killAllSettled, false, "killAll awaits already-in-flight stopJob process exit");

  releaseExit();
  await killing;
  const stoppedRecord = await stopping;
  assert.equal(stoppedRecord, slowExit);
  assert.equal(tailText(stoppedRecord?.tail.text() ?? ""), "ready on :3000");
  assert.equal(session.jobs.size, 0);
});

test("VT500 state-machine sanitizers, notifications, start cards, and cancel cards uphold display invariants", () => {
  assert.equal(formatDuration(45_000), "45s");
  assert.equal(formatDuration(72_000), "1m12s");
  assert.equal(formatDuration(271_500_000), "75h25m");

  // 1. DEC VT500 / ECMA-48 state machine: CSI, OSC/APC (BEL/ST/C1 ST), DCS (ignores BEL, ends on ST), CAN/SUB, ESC preemption.
  assert.equal(
    sanitizeDisplay(
      `a${ESC}[31mb${ESC}]52;c;YQ==\u0007${ESC}_Gf=100;ok${ESC}\\${ESC}(0${ESC}([${ESC}c\u009d0;title\u009c\u0000c`,
    ),
    "abc",
  );
  assert.equal(sanitizeDisplay(`before${CURSOR_MARKER}after`), "beforeafter");
  assert.equal(sanitizeDisplay("before\u009fpi:c\u0007after"), "beforeafter");
  assert.equal(sanitizeDisplay(`${ESC}Pq#0;2;0;0;0\u009cbuild OK\u0007`), "build OK");
  assert.equal(sanitizeDisplay(`start${ESC}Pqfoo\u0007bar${ESC}\\end`), "startend");
  assert.equal(
    tailText("before\u009d0;title\u0018build failed\u0007after"),
    "beforebuild failedafter",
  );
  assert.equal(tailText(`${ESC}]0;unclosed${ESC}[31mbuild failed${ESC}[0m\u0007`), "build failed");
  assert.equal(tailText(`${ESC}[1Aerror: missing file`), "error: missing file");

  // 2. Codepoint-safe truncation on surrogate pairs / emoji.
  const emojiCmd = `echo ${"🚀".repeat(20)}`;
  const capped = oneLine(emojiCmd, 12);
  assert.equal([...capped].length, 12);
  assert.equal(/\p{Cs}/u.test(capped), false);
  assert.equal(oneLine("echo a\r\necho b"), "echo a ⏎ echo b");
  assert.equal(tailText("10%\r20%\r30%\rdone", 2), "30%\ndone");

  const theme = {
    bg: (_token: string, text: string) => text,
    fg: (_token: string, text: string) => text,
    bold: (text: string) => text,
  };
  const keyHint = (_action: string, label: string) => `ctrl+o ${label}`;

  // 3. Completion notification card: collapsed 3-line box truncates narrow summary; expanded wraps full command summary and shows error/tail.
  const job = makeJob("bg_a1b2c3d4", "echo command_display_end");
  job.tail.append(Buffer.from("latest tail", "utf8"));
  const built = buildNotification(job, { kind: "exit", exitCode: 0 }, 72_000);
  const collapsed = renderNotification(
    { details: built.details },
    { expanded: false, outputPad: 1 },
    theme,
  );
  const expanded = renderNotification(
    { details: built.details },
    { expanded: true, outputPad: 1 },
    theme,
  );
  assert.ok(collapsed && expanded);
  const narrow = collapsed.render(36);
  assert.equal(narrow.length, 3);
  assert.ok(narrow.every((line) => visibleWidth(line) <= 36));
  assert.doesNotMatch(narrow.join("\n"), /command_display_end/u);
  assert.match(collapsed.render(80)[1] ?? "", /bg_a1b2c3d4 · exit 0 · 1m12s/u);
  const narrowExpandedJoined = expanded
    .render(36)
    .map((line) => line.trim())
    .join("");
  assert.ok(
    narrowExpandedJoined.includes("command_display_end"),
    "expanded notification wraps full command summary on narrow widths",
  );
  assert.match(expanded.render(120).join("\n"), /latest tail/u);

  const builtErr = buildNotification(
    makeJob("bg_err00001", "bad-cmd"),
    { kind: "error", message: "spawn ENOENT" },
    3_000,
  );
  const expandedErr = renderNotification(
    { details: builtErr.details },
    { expanded: true, outputPad: 1 },
    theme,
  );
  assert.match(expandedErr?.render(120).join("\n") ?? "", /Error: spawn ENOENT/u);

  // 4. Start and cancel cards.
  assert.equal(isStartDetails({ jobId: "bg_a1b2c3d4" }), true);
  assert.equal(isStartDetails({ truncating: true }), false);
  const startCard = renderStartResult(
    { jobId: "bg_a1b2c3d4" },
    { expanded: false, isPartial: false },
    theme,
    { durationMs: 100 },
  );
  assert.equal(startCard.render(120)[0]?.trimEnd(), "Started background job bg_a1b2c3d4 · 0.1s");

  assert.equal(
    renderCancelCall({ job_id: ` ${ESC}[31mbg_a1b2c3d4${ESC}[0m ` }, theme)
      .render(80)[0]
      ?.trimEnd(),
    "bash_cancel  bg_a1b2c3d4",
  );
  assert.equal(
    renderCancelResult(
      {
        content: [
          { type: "text", text: `${ESC}[31mNo running background job bg_missing.${ESC}[0m` },
        ],
        details: undefined,
      },
      { expanded: false, isPartial: false },
      theme,
      { isError: true, durationMs: undefined, keyHint },
    )
      .render(120)[0]
      ?.trimEnd(),
    "No running background job bg_missing.",
  );

  for (const tail of ["", "ready on :3000"]) {
    const details = {
      jobId: "bg_a1b2c3d4",
      command: "npm run dev --workspace important-service",
      tail,
    };
    const collapsedCancel = renderCancelResult(
      { content: [{ type: "text", text: "Cancelled" }], details },
      { expanded: false, isPartial: false },
      theme,
      { isError: false, durationMs: tail ? 200 : undefined, keyHint },
    );
    assert.doesNotMatch(collapsedCancel.render(38).join("\n"), /important-service/u);
    assert.equal(
      collapsedCancel.render(160).join("\n").includes("ctrl+o to expand"),
      Boolean(tail),
    );

    const expandedCancel = renderCancelResult(
      { content: [{ type: "text", text: "Cancelled" }], details },
      { expanded: true, isPartial: false },
      theme,
      { isError: false, durationMs: tail ? 200 : undefined, keyHint },
    );
    assert.ok(
      expandedCancel
        .render(38)
        .map((line) => line.trim())
        .join("")
        .includes("important-service"),
      "expanded cancel card wraps full command summary regardless of tail",
    );
    const wideExpanded = expandedCancel.render(160).join("\n");
    assert.equal(wideExpanded.includes("ctrl+o to collapse"), Boolean(tail));
    assert.equal(wideExpanded.includes("ready on :3000"), Boolean(tail));
  }
});
