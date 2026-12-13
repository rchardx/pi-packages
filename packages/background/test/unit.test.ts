import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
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
  type CancelDetails,
  formatDuration,
  isCancelDetails,
  isNotificationDetails,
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

test("TailBuffer preserves UTF-8 boundaries, strips VT500 escapes in-stream, and SessionJobs serializes single-claim settlement", async () => {
  assert.equal(MAX_JOBS, 16);
  assert.equal(TAIL_BYTES, 64 * 1024);

  const buf = new TailBuffer(8);
  buf.append(Buffer.from("abcd"));
  assert.equal(buf.truncated, false);
  for (const byte of Buffer.from("🚀ok", "utf8")) buf.append(Buffer.from([byte]));
  assert.equal(buf.truncated, true);
  assert.equal(buf.bytes, 8);
  assert.equal(buf.text(), "cd🚀ok");

  const utf8Ring = new TailBuffer(5);
  utf8Ring.append(Buffer.from("🚀xyz", "utf8"));
  assert.equal(utf8Ring.text(), "xyz");
  utf8Ring.clear();
  assert.equal(utf8Ring.bytes, 0);
  assert.equal(utf8Ring.truncated, false);

  // Split escape sequences, split CRLF, CR progress bars, and >64 KiB APC payloads never leak into TailBuffer.text().
  const streamBuf = new TailBuffer();
  streamBuf.append(Buffer.from(`${ESC}[`));
  streamBuf.append(Buffer.from("31m10%\r20%\rline1\r"));
  streamBuf.append(Buffer.from(`\n${ESC}[0m${ESC}_Gf=100;`));
  for (let i = 0; i < 70; i++) streamBuf.append(Buffer.alloc(1_000, 65));
  streamBuf.append(Buffer.from(`${ESC}\\OK\n`));
  assert.equal(tailText(streamBuf.text(), 2), "line1\nOK");

  const singleByteRing = new TailBuffer();
  for (let i = 0; i < 65_536; i++) singleByteRing.append(Buffer.from([97]));
  for (const byte of Buffer.from("TAIL")) singleByteRing.append(Buffer.from([byte]));
  assert.equal(singleByteRing.bytes, TAIL_BYTES);
  assert.equal(singleByteRing.truncated, true);
  assert.ok(singleByteRing.text().endsWith("aaaaTAIL"));

  const session = createSessionJobs();
  const ids = new Set(Array.from({ length: 32 }, () => session.newJobId()));
  assert.equal(ids.size, 32);
  for (const id of ids) assert.match(id, /^bg_[0-9a-f]{8}$/u);

  const natural = makeJob(session.newJobId(), "echo ok");
  natural.tail.append(Buffer.from([0x61, 0xe2, 0x82]));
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
  assert.equal(session.jobs.size, 2);

  session.shuttingDown = true;
  let killAllSettled = false;
  const killing = session.killAll().then(() => {
    killAllSettled = true;
  });
  await setImmediate();
  assert.equal(fastSibling.controller.signal.aborted, true);
  assert.equal(killAllSettled, false);

  releaseExit();
  await killing;
  const stoppedRecord = await stopping;
  assert.equal(stoppedRecord, slowExit);
  assert.equal(tailText(stoppedRecord?.tail.text() ?? ""), "ready on :3000");
  assert.equal(session.jobs.size, 0);
});

test("VT500 sanitizers, tailText bounding, runtime detail guards, and TUI cards uphold display invariants", () => {
  assert.equal(formatDuration(45_000), "45s");
  assert.equal(formatDuration(72_000), "1m12s");
  assert.equal(formatDuration(271_500_000), "75h25m");

  const cleanSample = "line 1\t🚀\nline 2";
  assert.equal(sanitizeDisplay(cleanSample), cleanSample);
  for (const [raw, expected] of [
    [
      `a${ESC}[31mb${ESC}]52;c;YQ==\u0007${ESC}_Gf=100;ok${ESC}\\${ESC}(0${ESC}([${ESC}c\u009d0;title\u009c\u0000c`,
      "abc",
    ],
    [`before${CURSOR_MARKER}after`, "beforeafter"],
    ["before\u009fpi:c\u0007after", "beforeafter"],
    [`${ESC}Pq#0;2;0;0;0\u009cbuild OK\u0007`, "build OK"],
    [`start${ESC}Pqfoo\u0007bar${ESC}\\end`, "startend"],
    ["before\u009d0;title\u0018build failed\u0007after", "beforebuild failedafter"],
    [`${ESC}]0;unclosed${ESC}[31mbuild failed${ESC}[0m\u0007`, "build failed"],
    [`${ESC}[1Aerror: missing file`, "error: missing file"],
    ["10%\r20%\r30%\rdone", "10%\n20%\n30%\ndone"],
  ] as const) {
    assert.equal(sanitizeDisplay(raw), expected);
  }

  const capped = oneLine(`echo ${"🚀".repeat(20)}`, 12);
  assert.equal([...capped].length, 12);
  assert.equal(/\p{Cs}/u.test(capped), false);
  assert.equal(oneLine("echo a\r\necho b"), "echo a ⏎ echo b");
  assert.equal(tailText("a\nb\nc\nd\n", 2), "c\nd");
  assert.equal(tailText("   \n  "), "");
  assert.equal(tailText("🚀".repeat(10), 40, 4), "🚀🚀🚀🚀");

  const theme = {
    bg: (_token: string, text: string) => text,
    fg: (_token: string, text: string) => text,
    bold: (text: string) => text,
  };
  const keyHint = (_action: string, label: string) => `ctrl+o ${label}`;

  assert.equal(isStartDetails({ jobId: "bg_a1b2c3d4" }), true);
  assert.equal(isStartDetails({ jobId: "" }), false);
  assert.equal(isCancelDetails({ jobId: "bg_a1b2c3d4", command: "npm test", tail: "ok" }), true);
  assert.equal(isCancelDetails({ jobId: "bg_a1b2c3d4", command: 42, tail: "ok" }), false);

  for (const malformed of [
    undefined,
    null,
    "corrupt",
    [],
    {},
    { jobId: "", command: "ls", outcome: "completed", durationMs: 0, tail: "" },
    { jobId: "bg_1", command: 123, outcome: "completed", durationMs: 0, tail: "" },
    { jobId: "bg_1", command: "ls", outcome: "unknown", durationMs: 0, tail: "" },
    { jobId: "bg_1", command: "ls", outcome: "completed", durationMs: -1, tail: "" },
    { jobId: "bg_1", command: "ls", outcome: "completed", durationMs: Number.NaN, tail: "" },
    { jobId: "bg_1", command: "ls", outcome: "completed", durationMs: 0, tail: null },
    { jobId: "bg_1", command: "ls", outcome: "completed", exitCode: "0", durationMs: 0, tail: "" },
    { jobId: "bg_1", command: "ls", outcome: "error", durationMs: 0, tail: "", error: 99 },
  ]) {
    assert.equal(isNotificationDetails(malformed), false);
    assert.equal(renderNotification({ details: malformed }, { expanded: true }, theme), undefined);
  }

  const job = makeJob("bg_a1b2c3d4", "echo command_display_end");
  job.tail.append(Buffer.from("latest tail", "utf8"));
  const built = buildNotification(job, { kind: "exit", exitCode: 0 }, 72_000);
  assert.equal(isNotificationDetails(built.details), true);
  const collapsed = renderNotification({ details: built.details }, { expanded: false }, theme);
  const expanded = renderNotification({ details: built.details }, { expanded: true }, theme);
  assert.ok(collapsed && expanded);
  const narrow = collapsed.render(36);
  assert.equal(narrow.length, 3);
  assert.ok(narrow.every((line) => visibleWidth(line) <= 36));
  assert.doesNotMatch(narrow.join("\n"), /command_display_end/u);
  assert.match(collapsed.render(80)[1] ?? "", /bg_a1b2c3d4 · exit 0 · 1m12s/u);
  assert.ok(
    expanded
      .render(36)
      .map((line) => line.trim())
      .join("")
      .includes("command_display_end"),
  );
  assert.match(expanded.render(120).join("\n"), /latest tail/u);

  const builtErr = buildNotification(
    makeJob("bg_err00001", "bad-cmd"),
    { kind: "error", message: "spawn ENOENT" },
    3_000,
  );
  assert.match(
    renderNotification({ details: builtErr.details }, { expanded: true }, theme)
      ?.render(120)
      .join("\n") ?? "",
    /Error: spawn ENOENT/u,
  );

  assert.equal(
    renderStartResult({ jobId: "bg_a1b2c3d4" }, { expanded: false, isPartial: false }, theme, {
      durationMs: 100,
    })
      .render(120)[0]
      ?.trimEnd(),
    "Started background job bg_a1b2c3d4 · 0.1s",
  );
  assert.equal(
    renderCancelCall({ job_id: ` ${ESC}[31mbg_a1b2c3d4${ESC}[0m ` }, theme)
      .render(80)[0]
      ?.trimEnd(),
    "bash_cancel  bg_a1b2c3d4",
  );
  for (const [isError, details, msg, expected] of [
    [true, undefined, `${ESC}[31mNo running job.${ESC}[0m`, "No running job."],
    [false, { jobId: 123 } as unknown as CancelDetails, "Corrupt entry", "Corrupt entry"],
  ] as const) {
    assert.equal(
      renderCancelResult(
        { content: [{ type: "text", text: msg }], details },
        { expanded: true, isPartial: false },
        theme,
        { isError, durationMs: undefined, keyHint },
      )
        .render(120)[0]
        ?.trimEnd(),
      expected,
    );
  }

  for (const tail of ["", "ready on :3000"]) {
    const details: CancelDetails = {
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
    );
    const wideExpanded = expandedCancel.render(160).join("\n");
    assert.equal(wideExpanded.includes("ctrl+o to collapse"), Boolean(tail));
    assert.equal(wideExpanded.includes("ready on :3000"), Boolean(tail));
  }
});
