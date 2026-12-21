import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { CURSOR_MARKER, visibleWidth } from "@earendil-works/pi-tui";
import {
  ansiKeyHint,
  ansiTheme,
  assertCardLines,
  assertClippedTitle,
} from "../../../scripts/card-assertions.ts";
import { type JobRecord, MAX_JOBS, SessionJobs, TAIL_BYTES, TailBuffer } from "../src/jobs.ts";
import {
  buildNotification,
  type CancelDetails,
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
import { captureSnapshot } from "../src/snapshot.ts";

const ESC = "\u001B";

test("Output snapshots read only complete, sanitized UTF-8 from the bounded TailBuffer", () => {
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

  const streamBuf = new TailBuffer();
  const job = {
    id: "bg_00000000",
    command: `echo ${ESC}[31mred${ESC}[0m`,
    startedAtMs: Date.now(),
    tail: streamBuf,
  };
  const snapshot = () => captureSnapshot(job);
  assert.equal(snapshot().output, "No output yet.");
  assert.equal(snapshot().command, "echo red");
  const emoji = Buffer.from("🚀");
  streamBuf.append(emoji.subarray(0, 2));
  assert.equal(snapshot().output, "No output yet.");
  streamBuf.append(emoji.subarray(2));
  streamBuf.append(Buffer.from(`${ESC}[`));
  assert.equal(snapshot().output, "🚀");
  streamBuf.append(Buffer.from("31m10%\r20%\rline1\r"));
  assert.equal(snapshot().output, "🚀10%\n20%\nline1");
  streamBuf.append(Buffer.from(`\n${ESC}[0m${ESC}_Gf=100;`));
  for (let i = 0; i < 70; i++) streamBuf.append(Buffer.alloc(1_000, 65));
  assert.equal(snapshot().marker, "");
  streamBuf.append(Buffer.from(`${ESC}\\OK\n`));
  assert.equal(snapshot().output, "🚀10%\n20%\nline1\nOK");
  assert.equal(tailText(streamBuf.text(), 2), "line1\nOK");
  streamBuf.append(Buffer.alloc(TAIL_BYTES, 97));
  streamBuf.append(Buffer.from("TAIL"));
  assert.equal(streamBuf.bytes, TAIL_BYTES);
  assert.equal(streamBuf.truncated, true);
  assert.equal(snapshot().marker, "Earlier output discarded");
  assert.equal(snapshot().output, `${"a".repeat(TAIL_BYTES - 4)}TAIL`);
});

test("stop claims a job immediately and shutdown waits for every in-flight exit", async () => {
  const session = new SessionJobs();
  const completed: JobRecord[] = [];
  const onComplete = (job: JobRecord) => completed.push(job);
  const natural = session.startJob(
    "echo ok",
    undefined,
    async (_, onData) => {
      onData(Buffer.from([0x61, 0xe2, 0x82]));
      return 0;
    },
    onComplete,
  );
  await setImmediate();
  assert.match(natural.id, /^bg_[0-9a-f]{8}$/u);
  assert.equal(natural.tail.text(), "a\uFFFD");
  assert.equal(await session.stopJob(natural.id), undefined);

  let releaseExit = () => {};
  const aborted: string[] = [];
  const slow = session.startJob(
    "slow",
    undefined,
    (signal, onData) => {
      onData(Buffer.from("ready\n"));
      signal.addEventListener("abort", () => aborted.push("slow"));
      return new Promise((resolve) => {
        releaseExit = () => resolve(1);
      });
    },
    onComplete,
  );
  const sibling = session.startJob(
    "sibling",
    undefined,
    (signal) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          aborted.push("sibling");
          resolve(1);
        });
      }),
    onComplete,
  );

  const stopping = session.stopJob(slow.id);
  assert.equal(await session.stopJob(slow.id), undefined);
  assert.deepEqual(aborted, ["slow"]);
  assert.deepEqual(session.runningJobs(), [sibling]);

  let done = false;
  const shutdown = session.shutdown().then(() => {
    done = true;
  });
  await setImmediate();
  assert.deepEqual(aborted, ["slow", "sibling"]);
  assert.equal(done, false);
  releaseExit();
  await shutdown;
  assert.equal((await stopping)?.tail.text(), "ready\n");
  assert.deepEqual(completed, [natural]);
});

test("VT500 sanitizers, tailText bounding, and TUI cards uphold display invariants", () => {
  assert.equal(formatDuration(45_000), "45s");
  assert.equal(formatDuration(72_000), "1m12s");
  assert.equal(formatDuration(271_500_000), "75h25m");

  assert.equal(sanitizeDisplay("line 1\t🚀\nline 2"), "line 1\t🚀\nline 2");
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

  assert.equal(isStartDetails({ jobId: "bg_a1b2c3d4" }), true);
  assert.equal(isStartDetails({ jobId: "" }), false);
  assert.equal(isStartDetails({ truncation: undefined }), false);
  assert.equal(isStartDetails(undefined), false);

  const theme = {
    bg: (_token: string, text: string) => text,
    fg: (_token: string, text: string) => text,
    bold: (text: string) => text,
  };
  const keyHint = (_action: string, label: string) => `ctrl+o ${label}`;

  assert.equal(renderNotification({}, { expanded: true }, theme), undefined);

  const job = {
    id: "bg_a1b2c3d4",
    command: "echo command_display_end",
    startedAtMs: 0,
    tail: new TailBuffer(),
  };
  job.tail.append(Buffer.from("latest tail", "utf8"));
  const built = buildNotification(job, { kind: "exit", exitCode: 0 }, 72_000);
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

  const unsafe = `${ESC}]52;c;YQ==\u0007`;
  const invalidOutcome = { ...built.details, outcome: unsafe } as unknown as typeof built.details;
  assert.equal(
    renderNotification({ details: invalidOutcome }, { expanded: true }, theme),
    undefined,
  );
  const invalidExit = { ...built.details, exitCode: unsafe } as unknown as typeof built.details;
  const historical = renderNotification({ details: invalidExit }, { expanded: false }, theme);
  assert.ok(historical);
  assert.match(historical.render(120).join(""), /exit \?/u);
  assert.equal(historical.render(120).join("").includes(ESC), false);

  const builtErr = buildNotification(job, { kind: "error", message: "spawn ENOENT" }, 3_000);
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
  assert.equal(
    renderCancelResult(
      {
        content: [{ type: "text", text: `${ESC}[31mNo running job.${ESC}[0m` }],
        details: undefined,
      },
      { expanded: true, isPartial: false },
      theme,
      { isError: true, durationMs: undefined, keyHint },
    )
      .render(120)[0]
      ?.trimEnd(),
    "No running job.",
  );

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

  assertClippedTitle(renderCancelCall({}, ansiTheme));
  const ansiNote = renderNotification({ details: built.details }, { expanded: false }, ansiTheme);
  assert.ok(ansiNote);
  assertCardLines(ansiNote.render(36), 36);
  const ansiCancel = renderCancelResult(
    {
      content: [{ type: "text", text: "Cancelled" }],
      details: {
        jobId: "bg_a1b2c3d4",
        command: "测试\tdev --workspace important-service-with-very-long-arguments",
        tail: "ready",
      },
    },
    { expanded: false, isPartial: false },
    ansiTheme,
    {
      isError: false,
      durationMs: 200,
      keyHint: ansiKeyHint,
    },
  );
  const mediumCancel = ansiCancel.render(72)[0] ?? "";
  assertCardLines([mediumCancel], 72);
  assert.ok(mediumCancel.includes(ansiTheme.fg("dim", " · ") + ansiKeyHint("", "to expand")));
  const prefix = "Cancelled bg_a1b2c3d4 · ";
  const suffix = " · 0.2s · ctrl+o to expand";
  const shortest = `${prefix}测…${suffix}`;
  const width = visibleWidth(shortest);
  const summary = (columns: number) =>
    stripVTControlCharacters(ansiCancel.render(columns).join(""));
  assert.equal(summary(width), shortest);
  assert.ok(summary(width - 1).startsWith(`${prefix}测试   dev`));
  assert.match(stripVTControlCharacters(mediumCancel), /… · 0\.2s · ctrl\+o to expand$/u);
});
