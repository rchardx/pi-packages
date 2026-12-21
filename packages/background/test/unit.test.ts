import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER } from "@earendil-works/pi-tui";
import {
  ansiKeyHint,
  ansiTheme,
  assertCardLines,
  assertCompactRow,
} from "../../../scripts/card-assertions.ts";
import { type JobRecord, MAX_JOBS, SessionJobs, TAIL_BYTES, TailBuffer } from "../src/jobs.ts";
import {
  buildNotification,
  cancelRenderer,
  type CancelDetails,
  type NotificationDetails,
  formatDuration,
  isStartDetails,
  oneLine,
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

test("VT500 sanitizers, durations and bounded output summaries preserve display text", () => {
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

  assert.equal(
    renderStartResult({ jobId: "bg_a1b2c3d4" }, { expanded: false, isPartial: false }, plainTheme, {
      durationMs: 100,
    })
      .render(120)[0]
      ?.trimEnd(),
    "Started background job bg_a1b2c3d4 · 0.1s",
  );
});

const plainTheme = {
  fg: (_token: string, text: string) => text,
  bold: (text: string) => text,
} as Theme;
const jobId = "bg_a1b2c3d4";
const unsafe = `${ESC}]52;c;YQ==\u0007${CURSOR_MARKER}`;
const command = `npm test 测试 e\u0301${unsafe}\nsecond`;
const tail = `first\n${unsafe}last`;

test("bash_cancel merges the stop request with its own outcome and expands the captured tail", () => {
  for (const theme of [ansiTheme, plainTheme]) {
    const args = { job_id: `${unsafe}${jobId} ` };
    const context = {
      args,
      state: {},
      expanded: false,
      isPartial: false,
      isError: false,
      durationMs: 200,
      outputPad: theme === ansiTheme ? 1 : 0,
      keyHint:
        theme === ansiTheme ? ansiKeyHint : (_action: string, label: string) => `ctrl+o ${label}`,
    } as Parameters<typeof cancelRenderer.renderCall>[2];
    const pad = " ".repeat(context.outputPad);
    const render = (ctx: typeof context, details?: CancelDetails, text = "") => {
      const call = cancelRenderer.renderCall(ctx.args, theme, ctx);
      const result = cancelRenderer.renderResult(
        { content: [{ type: "text", text }], details },
        ctx,
        theme,
        ctx,
      );
      return (width: number) => [...call.render(width), ...result.render(width)];
    };
    const pending = cancelRenderer.renderCall({}, theme, context);
    assert.equal(assertCompactRow(pending.render(60), 60), `${pad}• bash_cancel`);
    const partial = render({ ...context, isPartial: true });
    assert.equal(assertCompactRow(partial(80), 80), `${pad}… bash_cancel ${jobId} · stopping…`);
    const details = { jobId, command, tail };
    const collapsed = render(context, details);
    const primary = `- bash_cancel ${jobId} · cancelled`;
    const exact = primary.length + 2 * context.outputPad;
    assert.equal(assertCompactRow(collapsed(exact), exact), pad + primary);
    const wide = `${pad}- bash_cancel ${jobId} · cancelled · npm test 测试 e\u0301 ⏎ second · 0.2s`;
    for (const width of [100, 1, 18, 40, 100]) {
      const lines = collapsed(width);
      const row = assertCompactRow(lines, width);
      assert.ok(!lines.join("").includes(ESC + "]"));
      if (width === 100) assert.equal(row, wide);
      if (width === 40) assert.ok(row.includes(`${jobId} · cancelled`));
    }
    const open = { ...context, expanded: true };
    const lines = render(open, details)(100);
    assertCardLines(lines, 100);
    assert.match(
      stripVTControlCharacters(lines.join("\n")),
      /second.*0\.2s · ctrl\+o to collapse[\s\S]*first\s+last/u,
    );
    const failure = render(
      { ...context, isError: true },
      undefined,
      `${unsafe}Unknown job\nTry again`,
    );
    assert.equal(
      assertCompactRow(failure(110), 110),
      `${pad}✗ bash_cancel ${jobId} · failed: Unknown job ⏎ Try again · 0.2s · ctrl+o to expand`,
    );
    const missing = render(
      { ...context, isError: true },
      undefined,
      `No running background job ${jobId} in this session.`,
    );
    for (const width of [40, 80]) {
      assert.ok(assertCompactRow(missing(width), width).includes(`${jobId} · failed`));
    }
    assert.equal(
      assertCompactRow(render({ ...context, args: {} }, { ...details, tail: "" })(100), 100),
      `${pad}- bash_cancel · cancelled ${jobId} · npm test 测试 e\u0301 ⏎ second · 0.2s`,
    );
    assert.match(
      assertCompactRow(render(context, undefined, "Legacy result")(80), 80),
      /Legacy result/u,
    );
  }
});

test("standalone completion rows retain the job lifetime, actual outcome and expandable output", () => {
  const job = { id: jobId, command, startedAtMs: 0, tail: new TailBuffer() };
  job.tail.append(Buffer.from(tail));
  const render = (details?: NotificationDetails, expanded = false) =>
    renderNotification(
      {
        role: "custom",
        customType: "bash-job:notification",
        content: "",
        display: true,
        timestamp: 1,
        ...(details && { details }),
      },
      { expanded, outputPad: 1, keyHint: ansiKeyHint } as Parameters<typeof renderNotification>[1],
      ansiTheme,
    );
  for (const [outcome, status] of [
    [{ kind: "exit", exitCode: 0 }, "exit 0"],
    [{ kind: "exit", exitCode: 1 }, "exit 1"],
    [{ kind: "timeout", seconds: 72 }, "timeout"],
    [{ kind: "error", message: `${unsafe}spawn ENOENT` }, "error: spawn ENOENT"],
  ] as const) {
    const { details } = buildNotification(job, outcome, 72_000);
    const collapsed = render(details);
    assert.ok(collapsed);
    const ok = status === "exit 0";
    const expected = ` ${ok ? "✓" : "✗"} background ${jobId} · ${status} · npm test 测试 e\u0301 ⏎ second · 1m 12s${ok ? "" : " · ctrl+o to expand"}`;
    for (const width of [120, 2, 16, 36, 40, 60, 80, 120]) {
      const lines = collapsed.render(width);
      const row = assertCompactRow(lines, width);
      assert.ok(!lines.join("").includes(ESC + "]"));
      if (width === 120) assert.equal(row, expected);
      if (width === 40 || width === 60)
        assert.ok(row.includes(`${jobId} · ${details.outcome === "error" ? "error" : status}`));
    }
    const lines = render(details, true)?.render(120) ?? [];
    assertCardLines(lines, 120);
    const full = stripVTControlCharacters(lines.join("\n"));
    assert.ok(full.includes(status));
    assert.match(full, /second.*ctrl\+o to collapse[\s\S]*first\s+last/u);
  }

  const { details } = buildNotification(job, { kind: "exit", exitCode: 0 }, 100);
  assert.equal(render(), undefined);
  assert.equal(
    render({ ...details, outcome: unsafe } as unknown as NotificationDetails),
    undefined,
  );
  const missingExit = { ...details, exitCode: unsafe } as unknown as NotificationDetails;
  assert.match(assertCompactRow(render(missingExit)?.render(100) ?? [], 100), /exit \?/u);
  const aborted = { ...details, outcome: "aborted" as const, tail: "" };
  assert.match(assertCompactRow(render(aborted)?.render(100) ?? [], 100), /aborted/u);
});
