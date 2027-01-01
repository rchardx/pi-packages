import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, test } from "node:test";
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import {
  initTheme,
  type MessageRenderer,
  type Theme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER } from "@earendil-works/pi-tui";
import { ansiTheme, assertCardLines, assertCompactRow } from "../../../scripts/card-assertions.ts";
import { completeSubagentArgs } from "../index.ts";
import {
  ActivityWindow,
  formatActivity,
  formatActivityLines,
  formatIncompleteReport,
  formatPartialProgress,
  MAX_ACTIVITY_ENTRIES,
  MAX_HEADLINE_BYTES,
  MAX_PROGRESS_BYTES,
  MAX_REPORT_BYTES,
  partialText,
} from "../src/activity.ts";
import { type DeliveryAck, MAX_MESSAGE_BYTES, type Result } from "../src/bridge.ts";
import { childInstructions } from "../src/child.ts";
import { parentOptions } from "../src/cli.ts";
import {
  formatRolesPrompt,
  loadConfig,
  MAX_CONCURRENT,
  MAX_ROLE_DESCRIPTION_BYTES,
  MAX_ROLE_INSTRUCTIONS_BYTES,
  MAX_ROLE_TOOLS,
  parseConfig,
  resolveRole,
} from "../src/config.ts";
import {
  AgentInbox,
  formatAgentList,
  formatWaitOutcome,
  MAX_ROOT_WAIT_SECONDS,
  MAX_WAIT_SECONDS,
  WAIT_COALESCE_MS,
} from "../src/inbox.ts";
import { Mailbox } from "../src/mailbox.ts";
import {
  buildNotification,
  formatMessage,
  MESSAGE_TYPE,
  NOTIFICATION_TYPE,
  renderMessageNotification,
  renderNotification,
} from "../src/notify.ts";
import { isProgress, type MessageEnvelope } from "../src/protocol.ts";
import {
  cancelRenderer,
  listRenderer,
  sendRenderer,
  subagentRenderer,
  waitRenderer,
} from "../src/render.ts";
import type { Execution, Launch } from "../src/runner.ts";
import { Tasks } from "../src/tasks.ts";

const ESC = "\u001B";
const CHILD_ID = "ebb6911b-2339-4d69-9a4b-25270d2c1ebf";
const OTHER_CHILD_ID = "11111111-2222-4333-8444-555555555555";

type CustomMessageInput<T> = Parameters<MessageRenderer<T>>[0];
type CustomMessageOptions = Parameters<MessageRenderer<unknown>>[1];

const plainTheme = {
  bg: (_token: string, text: string) => text,
  fg: (_token: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

function customMsg<T>(customType: string, details: T): CustomMessageInput<T> {
  return {
    role: "custom",
    customType,
    content: "",
    display: true,
    details,
    timestamp: 1,
  };
}

function msgOptions(expanded: boolean, outputPad = 1): CustomMessageOptions {
  return {
    expanded,
    outputPad,
    keyText: () => "alt+o",
    keyHint: (_binding, label) => `alt+o ${label}`,
  };
}

before(() => {
  initTheme("dark");
});

test("parentOptions forwards explicit extensions, restrictions, and prompt files while stripping --agent-dir", async (t) => {
  const parse = (...args: string[]) => parentOptions(args, process.cwd());
  const sources = [
    "./extension.ts",
    "builtin:codemode",
    "npm:@example/pi-tools@1.2.3",
    "git:github.com/example/pi-tools@main",
  ];
  const opts = parse(
    "-ne",
    "--no-mcp",
    "--offline",
    ...sources.flatMap((source) => ["-e", source]),
  );
  assert.ok(opts.noExtensions && opts.noMcp);
  assert.deepEqual(opts.flags, ["--no-extensions", "--no-mcp", "--offline"]);
  assert.deepEqual(opts.extensions, sources);

  assert.throws(() => parentOptions(["--api-key", "secret"], process.cwd()), /API-key override/u);
  assert.deepEqual(
    parentOptions(
      [
        "--agent-dir",
        "-ne",
        "--agent-dir=/tmp/ignored-agent",
        "-nbt",
        "-ns",
        "-nc",
        "-xt",
        "mcp__*,write",
        "--model",
        "ignored",
        "--",
        "-ne",
      ],
      process.cwd(),
    ),
    {
      excludeTools: ["mcp__*", "write"],
      extensions: [],
      flags: ["--no-builtin-tools", "--no-skills", "--no-context-files"],
      noExtensions: false,
      noMcp: false,
    },
  );

  assert.equal(parse("--tools", "-write").allowedTools, undefined);
  assert.equal(parse("--no-builtin-tools").allowedTools, undefined);
  assert.deepEqual(parse("--no-tools").allowedTools, []);
  assert.deepEqual(
    parse("--no-tools", "--tools", "+read,+codemode,-read,+lab__read").allowedTools,
    ["codemode", "lab__read"],
  );
  const tools = ["subagent", "codemode", "mcp__fixture__ping", "lab__read"];
  assert.deepEqual(parse("--tools", tools.join(",")).allowedTools, tools);

  const dir = await mkdtemp(join(tmpdir(), "pi-subagents-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "system.md"), "Base");
  await writeFile(join(dir, "append.md"), "Extra");
  assert.deepEqual(
    parentOptions(
      [
        "--system-prompt",
        "system.md",
        "--append-system-prompt",
        "Literal",
        "--append-system-prompt",
        "append.md",
      ],
      dir,
    ).flags,
    [
      "--system-prompt",
      join(dir, "system.md"),
      "--append-system-prompt",
      "Literal",
      "--append-system-prompt",
      join(dir, "append.md"),
    ],
  );
});

test("parseConfig, resolveRole, formatRolesPrompt, and loadConfig enforce role and limit contracts", async (t) => {
  const empty = parseConfig({});
  assert.deepEqual(empty, { maxConcurrent: MAX_CONCURRENT, roles: {} });
  assert.equal(formatRolesPrompt(empty.roles), undefined);
  assert.throws(() => resolveRole(empty, "explorer"), /No roles are configured/u);
  assert.throws(() => resolveRole(empty, "   "), /nonempty/u);

  const configured = parseConfig({
    maxConcurrent: 4,
    roles: {
      explorer: {
        description: "Fast read-only navigation.",
        provider: "anthropic",
        model: "claude-haiku-4-5",
        thinking: "low",
        tools: ["read", "grep"],
      },
      disabled_role: false,
      solver: { tools: [] },
    },
  });
  assert.equal(resolveRole(configured, " explorer ")?.name, "explorer");
  assert.throws(() => resolveRole(configured, "missing"), /Configured roles: explorer, solver\./u);
  assert.equal(
    formatRolesPrompt(configured.roles),
    "Configured subagent roles:\n" +
      "- explorer (anthropic/claude-haiku-4-5; thinking: low; tools: read, grep): Fast read-only navigation.\n" +
      "- solver (tools: none)",
  );

  for (const [invalid, pattern] of [
    [null, /JSON object/u],
    [[], /JSON object/u],
    [{ deadlineSeconds: 1800 }, /Unknown configuration field "deadlineSeconds"/u],
    [{ maxConcurrent: 0 }, /positive integer/u],
    [{ roles: { explorer: { deadlineSeconds: 300 } } }, /Unknown field "deadlineSeconds"/u],
    [{ roles: [] }, /roles must be a JSON object/u],
    [JSON.parse('{"roles":{"__proto__":{}}}'), /Invalid role name/u],
    [{ roles: { "-bad": {} } }, /Invalid role name/u],
    [{ roles: { explorer: true } }, /must be a JSON object or false/u],
    [{ roles: { explorer: { provider: "openai" } } }, /provider and model together/u],
    [{ roles: { explorer: { thinking: "turbo" } } }, /thinking must be one of/u],
    [{ roles: { explorer: { description: "a\nb" } } }, /single-line nonempty/u],
    [
      { roles: { explorer: { description: "x".repeat(MAX_ROLE_DESCRIPTION_BYTES + 1) } } },
      /at most/u,
    ],
    [
      { roles: { explorer: { instructions: "x".repeat(MAX_ROLE_INSTRUCTIONS_BYTES + 1) } } },
      /instructions must be nonempty and at most/u,
    ],
    [
      {
        roles: {
          explorer: { tools: Array.from({ length: MAX_ROLE_TOOLS + 1 }, (_, i) => `t${i}`) },
        },
      },
      /at most/u,
    ],
    [{ roles: { explorer: { tools: ["read", "-write"] } } }, /Role "explorer"/u],
    [{ roles: { explorer: { tools: ["read", "subagent_list"] } } }, /root-session tools/u],
  ] as const) {
    assert.throws(() => parseConfig(invalid), pattern);
  }

  const dir = await mkdtemp(join(tmpdir(), "pi-subagents-config-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cfgPath = join(dir, "subagents.json");
  assert.deepEqual(await loadConfig(cfgPath), empty);
  await writeFile(cfgPath, "{invalid");
  await assert.rejects(loadConfig(cfgPath), /Invalid subagents configuration/u);
});

test("child instructions reflect available parent messaging and the assigned role", () => {
  const readOnly = childInstructions({ canSend: false, canWait: false }, "explorer");
  assert.match(
    readOnly,
    /Messages from the parent \("main"\) refine or redirect your assignment\./u,
  );
  assert.doesNotMatch(readOnly, /Your agent ID|subagent_send|subagent_wait/u);

  const sendOnly = childInstructions({ canSend: true, canWait: false }, "reporter");
  assert.match(sendOnly, /subagent_send/u);
  assert.doesNotMatch(sendOnly, /subagent_wait/u);

  const waitOnly = childInstructions({ canSend: false, canWait: true });
  assert.match(waitOnly, /subagent_wait/u);
  assert.doesNotMatch(waitOnly, /subagent_send/u);

  const managed = childInstructions(
    { canSend: true, canWait: true },
    "worker",
    "Stay scoped.",
    true,
  );
  assert.doesNotMatch(
    managed,
    /You are a subagent|Messages from the parent|Finish with a concise report|subagent_send|subagent_wait/u,
  );
  assert.match(managed, /Role instructions \(worker\):\nStay scoped\./u);
});

test("command completion exposes running IDs", () => {
  assert.equal(completeSubagentArgs("stop ", []), null);
  const running = [
    { id: CHILD_ID, role: "explorer", startedAt: 1_000, task: "Inspect auth" },
    { id: OTHER_CHILD_ID, startedAt: 11_000, task: "Run tests" },
  ];
  assert.deepEqual(completeSubagentArgs("st", running, 13_000), [
    {
      value: "stop ",
      label: "stop",
      description: "Stop a running subagent (2 running)",
    },
  ]);
  assert.equal(completeSubagentArgs("stop ", running, 13_000)?.length, 2);
  assert.deepEqual(completeSubagentArgs("stop ebb", running, 13_000), [
    {
      value: `stop ${CHILD_ID}`,
      label: CHILD_ID,
      description: "explorer · 12s · Inspect auth",
    },
  ]);
  assert.equal(completeSubagentArgs("unknown ", running, 13_000), null);
});

test("live diagnostics stay out of reports and unfinished calls remain unconfirmed", () => {
  const calls = new ActivityWindow();
  assert.equal(formatActivity(), "Processing…");
  assert.equal(formatActivity({ phase: "responding", activity: calls.snapshot() }), "Responding…");
  const read = { toolCallId: "private-id", toolName: "read" };
  const grep = { toolCallId: "b", toolName: "grep" };
  calls.record({ type: "tool_execution_start", ...read, args: { path: `${ESC}[31msrc\na.ts` } });
  calls.record({ type: "tool_execution_start", ...grep, args: { pattern: "TODO", path: "src" } });
  assert.equal(
    formatActivity({ phase: "responding", activity: calls.snapshot() }),
    "… grep TODO in src (+1 more)",
  );
  calls.record({ type: "tool_execution_end", ...grep, result: "private output", isError: false });
  const progress = {
    requests: 1,
    tokens: 2,
    phase: "responding" as const,
    partial: "Checking.",
    activity: calls.snapshot(),
  };
  assert.equal(isProgress(progress), true);
  assert.equal(isProgress({ ...progress, phase: "paused" }), false);
  assert.equal(formatActivity(progress), "… read src a.ts");
  assert.deepEqual(formatActivityLines(progress), ["  … read src a.ts", "  ✓ grep TODO in src"]);
  const partial = formatPartialProgress(progress);
  assert.equal(
    partial,
    "Last assistant message:\nChecking.\n\nRecent tool activity:\n- read src a.ts (completion unconfirmed)\n- grep TODO in src",
  );
  assert.doesNotMatch(JSON.stringify(progress), /private/u);
  calls.record({
    type: "tool_execution_end",
    ...read,
    result: { content: [{ type: "text", text: `\n${ESC}[31mENOENT: missing\nstack trace` }] },
    isError: true,
  });
  const activity = calls.snapshot();
  const next = { ...progress, phase: "thinking" as const, activity };
  assert.equal(isProgress(next), true);
  assert.equal(formatActivity({ activity }), "✗ read src a.ts — ENOENT: missing");
  assert.equal(formatActivity(next), "Thinking…");
  assert.deepEqual(formatActivityLines(next), [
    "  Thinking…",
    "  ✗ read src a.ts — ENOENT: missing",
    "  ✓ grep TODO in src",
  ]);
  assert.equal(
    formatPartialProgress(next),
    "Last assistant message:\nChecking.\n\nRecent tool activity:\n- grep TODO in src\n- read src a.ts (error)",
  );
  const shell = { toolCallId: "c", toolName: "bash" };
  calls.record({ type: "tool_execution_start", ...shell, args: { command: "check" } });
  calls.record({
    type: "tool_execution_end",
    ...shell,
    result: {
      content: [{ type: "text", text: "build output" }],
      structuredContent: { exit_code: 7 },
    },
    isError: true,
  });
  assert.equal(
    formatActivity({ activity: calls.snapshot() }),
    "✗ bash check — Command exited with code 7",
  );
  const other = { toolCallId: "d", toolName: "mcp__db__exec" };
  calls.record({ type: "tool_execution_start", ...other, args: { query: "SELECT 1" } });
  calls.record({ type: "tool_execution_end", ...other, result: { content: [] }, isError: true });
  assert.equal(formatActivity({ activity: calls.snapshot() }), "✗ mcp__db__exec");
});

test("activity, assistant text and IPC stay bounded independently and reject invalid previews", () => {
  const calls = new ActivityWindow();
  const long = "😀".repeat(500);
  for (let i = 0; i <= MAX_ACTIVITY_ENTRIES; i++) {
    calls.record({
      type: "tool_execution_start",
      toolCallId: String(i),
      toolName: "grep",
      args: { pattern: long, path: long },
    });
  }
  const activity = calls.snapshot();
  assert.equal(activity.entries.length, MAX_ACTIVITY_ENTRIES);
  assert.equal(activity.running, MAX_ACTIVITY_ENTRIES + 1);
  assert.match(formatActivity({ activity }), /… \(\+8 more\)$/u);
  const base = { requests: 1, tokens: 2, phase: "responding" as const, activity };
  for (const text of [long.repeat(10), '"'.repeat(MAX_PROGRESS_BYTES)]) {
    const progress = { ...base, partial: partialText(text) };
    const wire = JSON.stringify({ type: "progress", progress });
    assert.ok(Buffer.byteLength(wire) <= MAX_PROGRESS_BYTES && !wire.includes("\uFFFD"));
    assert.equal(isProgress(progress), true);
    const partial = formatPartialProgress(progress);
    assert.ok(partial);
    assert.match(
      partial,
      /^Last assistant message:\n[\s\S]*\[truncated\]\n\nRecent tool activity \(last 8 of 9\):/u,
    );
    const longIncomplete = formatIncompleteReport("e".repeat(MAX_REPORT_BYTES), partial);
    assert.equal(
      Buffer.byteLength(longIncomplete),
      MAX_HEADLINE_BYTES + Buffer.byteLength(`\n\n${partial}`),
    );
  }
  assert.equal(isProgress({ ...base, partial: "x".repeat(MAX_PROGRESS_BYTES) }), false);
  assert.equal(isProgress({ ...base, activity: { ...activity, running: 1 } }), false);
  assert.equal(
    isProgress({
      ...base,
      activity: { ...activity, entries: [...activity.entries, activity.entries[0]] },
    }),
    false,
  );
  for (const entry of [
    { summary: "read", state: "maybe" },
    { summary: "read", state: "ok", args: { secret: true } },
    { summary: "read", state: "ok", diagnostic: "unexpected" },
    { summary: "read", state: "error", diagnostic: "bad\nline" },
    { summary: "read", state: "error", diagnostic: long },
    { summary: "read\u202e", state: "ok" },
    { summary: "read\nbad", state: "ok" },
    { summary: `${ESC}[2Jread`, state: "ok" },
    { summary: long, state: "ok" },
  ]) {
    assert.equal(
      isProgress({ ...base, activity: { total: 1, running: 0, entries: [entry] } }),
      false,
    );
  }
  // The oldest call no longer has a retained summary; never claim a settled tool is running.
  for (let i = MAX_ACTIVITY_ENTRIES; i >= 0; i--) {
    calls.record({
      type: "tool_execution_end",
      toolCallId: String(i),
      toolName: "grep",
      result: { content: [{ type: "text", text: i % 2 ? long : '"'.repeat(500) }] },
      isError: true,
    });
    if (i === 1) {
      const progress = { activity: calls.snapshot() };
      assert.equal(formatActivity(progress), "… 1 tool running");
      assert.equal(formatActivityLines(progress)[0], "  … 1 tool running");
    }
  }
  const failed = { ...base, activity: calls.snapshot(), partial: partialText(long.repeat(10)) };
  assert.equal(isProgress(failed), true);
  assert.ok(failed.activity.entries.every((entry) => entry.diagnostic?.endsWith("…")));
  assert.match(formatActivity({ activity: failed.activity }), /^✗ grep — "/u);
});

const controls = `${ESC}_Gf=100;payload${ESC}\\${ESC}[2J${ESC}]52;c;YQ==\u0007${CURSOR_MARKER}\u0000`;

function assertSanitized(lines: readonly string[]) {
  const raw = lines.join("\n");
  for (const unsafe of [CURSOR_MARKER, `${ESC}[2J`, "YQ==", "payload", "\u0000"]) {
    assert.ok(!raw.includes(unsafe), JSON.stringify(raw));
  }
}

function notification<T>(
  render: MessageRenderer<T>,
  type: string,
  details: T,
  theme: Theme,
  pad: number,
) {
  const message = customMsg(type, details);
  const row = render(message, msgOptions(false, pad), theme);
  const open = render(message, msgOptions(true, pad), theme);
  assert.ok(row && open);
  const collapsed = (width: number) => {
    const lines = row.render(width);
    assertSanitized(lines);
    return assertCompactRow(lines, width);
  };
  const wide = collapsed(180);
  for (const width of [1, 2, 12, 32, 60, 80]) collapsed(width);
  assert.equal(collapsed(180), wide);
  const lines = open.render(180);
  assertSanitized(lines);
  assertCardLines(lines, 180);
  const full = stripVTControlCharacters(lines.join("\n"));
  assert.match(full, /alt\+o to collapse/u);
  return { collapsed, wide, full };
}

test("result notifications show the terminal outcome and expand to usage and the available report", () => {
  for (const [status, icon, phrase] of [
    ["completed", "✓", "completed"],
    ["cancelled", "-", "cancelled"],
    ["failed", "✗", "failed"],
    ["limit_reached", "✗", "limit reached"],
    ["timed_out", "✗", "timed out"],
  ] as const) {
    const report =
      status === "completed"
        ? "**Clean** pass."
        : formatIncompleteReport("Interrupted", "Recent activity");
    const { details } = buildNotification(
      { id: CHILD_ID, role: "reviewer", task: "Review changes\nLine 2", startedAt: 1_000 },
      { status, report: controls + report, requests: 1, tokens: 95 },
      73_000,
    );
    for (const [theme, pad] of [
      [plainTheme, 0],
      [ansiTheme, 1],
    ] as const) {
      const { wide, full, collapsed } = notification(
        renderNotification,
        NOTIFICATION_TYPE,
        details,
        theme,
        pad,
      );
      const hint = icon === "✗" ? " · alt+o to expand" : "";
      assert.equal(
        wide,
        `${" ".repeat(pad)}${icon} subagent ebb6911b (reviewer) · ${phrase} · Review changes Line 2 · 1m12s${hint}`,
      );
      assert.ok(collapsed(40).includes(phrase));
      assert.ok(full.includes(CHILD_ID));
      assert.match(full, /1 turn · 95 tokens/u);
      assert.ok(full.includes(status === "completed" ? "Clean pass." : "Recent activity"));
    }
  }
});

test("messages keep the sender before a clipped preview and expand to both endpoints and Markdown", () => {
  for (const [from, to, label] of [
    [CHILD_ID, "main", "subagent ebb6911b"],
    ["main", OTHER_CHILD_ID, "main"],
  ] as const) {
    const envelope: MessageEnvelope = {
      id: "m1",
      from,
      to,
      message: `${controls}**Question**\n${"大e\u0301".repeat(30)} end`,
    };
    const sender = from === "main" ? "main" : `subagent ${from}`;
    assert.equal(formatMessage(envelope), `Message from ${sender}:\n\n${envelope.message}`);
    for (const [theme, pad] of [
      [plainTheme, 0],
      [ansiTheme, 1],
    ] as const) {
      const { collapsed, wide, full } = notification(
        renderMessageNotification,
        MESSAGE_TYPE,
        envelope,
        theme,
        pad,
      );
      const prefix = `${" ".repeat(pad)}→ ${label}  **Question**`;
      assert.ok(wide.startsWith(prefix) && wide.endsWith(" end"));
      assert.ok(collapsed(42).startsWith(prefix));
      assert.doesNotMatch(collapsed(42), /e…| end/u);
      assert.ok(full.includes(`${from} → ${to}`));
      assert.match(full, /Question[\s\S]* end/u);
      assert.doesNotMatch(full, /\*\*Question\*\*/u);
    }
  }
  const historical = {
    role: "custom",
    customType: MESSAGE_TYPE,
    content: "legacy",
    display: true,
    timestamp: 1,
  } as const;
  assert.equal(renderMessageNotification(historical, msgOptions(false), plainTheme), undefined);
  assert.equal(
    renderNotification(
      { ...historical, customType: NOTIFICATION_TYPE },
      msgOptions(true),
      plainTheme,
    ),
    undefined,
  );
});

const ids = [CHILD_ID, OTHER_CHILD_ID];
const prompt = `${controls}Review 大e\u0301\n\n${"details ".repeat(30)}**last line**`;
const agent = { id: CHILD_ID, role: "reviewer", task: prompt };
const cancelled = { id: CHILD_ID, status: "cancelled", requests: 1, tokens: 42, report: prompt };
const scoped = { ids, all: true, timeoutSeconds: 300 };
const timeout = { ids, outcome: "timeout", waitedMs: 300_000, unsettled: 1 };

const toolCases = [
  [
    subagentRenderer,
    agent,
    agent,
    "✓ subagent (reviewer)  Review 大e\u0301",
    "started ebb6911b",
    "last line",
  ],
  [
    sendRenderer,
    { to: CHILD_ID, message: prompt },
    { to: CHILD_ID, message: prompt },
    "✓ subagent_send → ebb6911b",
    "queued",
    "last line",
  ],
  [
    waitRenderer,
    scoped,
    timeout,
    "✓ subagent_wait all ebb6911b, 11111111",
    "timeout · 1 still active",
    OTHER_CHILD_ID,
  ],
  [
    listRenderer,
    {},
    { agents: [{ ...agent, elapsedMs: 12_000 }] },
    "✓ subagent_list",
    "1 running",
    "reviewer · 12s",
  ],
  [
    cancelRenderer,
    { id: CHILD_ID },
    cancelled,
    "- subagent_cancel ebb6911b",
    "cancelled",
    "1 turn · 42 tokens",
  ],
] as const;

function toolRow(
  tool: (typeof toolCases)[number][0],
  args: unknown,
  details: unknown,
  {
    theme = plainTheme,
    outputPad = 0,
    expanded = false,
    isPartial = false,
    isError = false,
    output = "",
  } = {},
) {
  // Exercise the renderer boundary where Pi may supply incomplete arguments or no details.
  const renderer = tool as Required<ToolRenderers>;
  assert.equal(renderer.renderShell, "self");
  const context = {
    ...msgOptions(expanded, outputPad),
    state: {},
    args,
    durationMs: isPartial ? undefined : 250,
    isPartial,
    isError,
  } as Parameters<typeof renderer.renderCall>[2];
  const call = () => renderer.renderCall(args, theme, context);
  const result = () =>
    renderer.renderResult(
      {
        content: output ? [{ type: "text", text: output }] : [],
        details,
      },
      context,
      theme,
      context,
    );
  function compose() {
    const heading = call();
    const outcome = result();
    return (width = 120) => {
      const lines = [...heading.render(width), ...outcome.render(width)];
      assertSanitized(lines);
      if (!expanded) return assertCompactRow(lines, width);
      assertCardLines(lines, width);
      return stripVTControlCharacters(lines.join("\n"));
    };
  }
  return { call, result, compose, context };
}

test("root tools compose one safe row, resize, and expand to full structured details", () => {
  for (const [renderer, args, details, prefix, status, extra] of toolCases) {
    for (const theme of [plainTheme, ansiTheme]) {
      for (const outputPad of [0, 1]) {
        const options = { theme, outputPad };
        const render = toolRow(renderer, args, details, options).compose();
        const wide = render(160);
        assert.ok(wide.startsWith(" ".repeat(outputPad) + prefix), wide);
        assert.ok(wide.includes(status), wide);
        assert.doesNotMatch(wide, /to expand/u);
        const expanded = toolRow(renderer, args, details, { ...options, expanded: true }).compose();
        for (const width of [1, 12, 28, 48, 80]) render(width);
        for (const width of [28, 80, 160]) {
          const body = expanded(width);
          assert.ok(body.replaceAll(/\s/gu, "").includes(CHILD_ID), body);
          if (width === 160) {
            assert.ok(body.includes(extra), body);
            assert.match(body, /alt\+o to collapse/u);
          }
        }
        assert.equal(render(160), wide);
      }
    }

    const pending = toolRow(renderer, undefined, undefined, { isPartial: true, theme: ansiTheme });
    const heading = pending.call().render(80);
    assert.match(assertCompactRow(heading, 80), /^• subagent/u);
    assert.doesNotMatch(stripVTControlCharacters(heading.join("")), / $/u);
    const progress = toolRow(renderer, args, undefined, {
      isPartial: true,
      output: "loading",
    }).compose();
    assert.match(progress(80), /^… subagent.* · loading$/u);
    const error = { isError: true, output: `${controls}Denied\nMore information` };
    const failed = toolRow(renderer, args, undefined, error).compose();
    assert.match(failed(100), /^✗ subagent.* · Denied · 0\.3s · alt\+o to expand$/u);
    const diagnostic = toolRow(renderer, args, undefined, { ...error, expanded: true }).compose()();
    assert.match(diagnostic, /More information/u);
    if (renderer === waitRenderer || renderer === cancelRenderer || renderer === sendRenderer) {
      assert.ok(diagnostic.includes(CHILD_ID), diagnostic);
    }
    if (renderer === waitRenderer) {
      assert.ok(diagnostic.includes(OTHER_CHILD_ID), diagnostic);
      assert.match(diagnostic, /limit 300s/u);
      const waiting = toolRow(renderer, args, undefined, { isPartial: true });
      assert.match(assertCompactRow(waiting.call().render(80), 80), /limit 300s/u);
    }

    // HTML paints the call before the result and only toggles the result.
    const html = toolRow(renderer, args, details);
    assert.ok(assertCompactRow(html.result().render(120), 120).includes(status));
    assertCompactRow(html.call().render(120), 120);
    assert.ok(assertCompactRow(html.result().render(120), 120).includes(status));
    html.context.expanded = true;
    const content = stripVTControlCharacters(html.result().render(160).join("\n"));
    assert.ok(content.includes(CHILD_ID) && content.includes(extra), content);
  }
});

test("waits distinguish scope, updates, idle and timeout, with one actual wait duration", () => {
  for (const [args, details, text] of [
    [{}, { outcome: "woke", waitedMs: 300 }, "any · update queued · 0.3s"],
    [{ all: true }, { outcome: "idle", waitedMs: 0 }, "all · idle · 0.0s"],
    [
      { ids },
      { outcome: "timeout", ids, waitedMs: 2000 },
      "any ebb6911b, 11111111 · timeout · 2.0s",
    ],
    [scoped, timeout, "all ebb6911b, 11111111  limit 300s · timeout · 1 still active · 5m0s"],
  ] as const) {
    assert.equal(toolRow(waitRenderer, args, details).compose()(), `✓ subagent_wait ${text}`);
  }
});

test("empty lists and cancellation races report the returned state, not the requested action", () => {
  assert.match(toolRow(listRenderer, {}, { agents: [] }).compose()(), /no subagents running/u);
  for (const [status, icon, phrase] of [
    ["completed", "✓", "completed"],
    ["failed", "!", "failed"],
    ["limit_reached", "!", "limit reached"],
    ["timed_out", "!", "timed out"],
    ["cancelled", "-", "cancelled"],
  ]) {
    const result = { ...cancelled, status };
    const args = { id: CHILD_ID };
    assert.equal(
      toolRow(cancelRenderer, args, result).compose()(),
      `${icon} subagent_cancel ebb6911b · ${phrase} · 0.3s`,
    );
    assert.match(
      toolRow(cancelRenderer, args, result, { expanded: true }).compose()(),
      /last line/u,
    );
  }
});

test("AgentInbox and Mailbox bound messages, coalesce wakes, and scope waitForUpdates", async (t) => {
  const timer = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(timer));

  const inbox = new AgentInbox(2);
  assert.equal(inbox.acceptMessage(), true);
  assert.equal(inbox.acceptMessage(), true);
  assert.equal(inbox.acceptMessage(), false);
  inbox.consumeMessage();
  assert.equal(inbox.acceptMessage(), true);
  assert.equal(inbox.hasQueued(), true);
  inbox.clear();
  assert.equal(inbox.hasQueued(), false);
  await assert.rejects(inbox.wait(MAX_WAIT_SECONDS + 1), /at most 300/u);

  const update = (content: string) => ({ customType: "test", content, details: { content } });
  const mailbox = new Mailbox(2);
  const active = new Set(["a", "b", "c"]);
  const targets = new Set(["a", "b"]);
  const unsettledTargets = () => [...targets].filter((id) => active.has(id)).length;

  let anyDone = false;
  let allDone = false;
  const waitAny = mailbox.waitForUpdates(5, undefined, unsettledTargets, false, targets);
  const waitAll = mailbox.waitForUpdates(5, undefined, unsettledTargets, true, targets);
  void waitAny.then(() => {
    anyDone = true;
  });
  void waitAll.then(() => {
    allDone = true;
  });

  // Unrelated updates stay queued without waking scoped waits past the coalesce window.
  assert.equal(mailbox.offerMessage(update("msg-c"), "c"), true);
  active.delete("c");
  mailbox.wake();
  mailbox.addResult(update("res-c"), "c");
  await sleep(WAIT_COALESCE_MS + 30);
  assert.equal(anyDone, false);
  assert.equal(allDone, false);

  active.delete("a");
  mailbox.wake();
  mailbox.addResult(update("res-a"), "a");
  assert.equal((await waitAny).outcome, "woke");
  assert.equal(allDone, false);

  active.delete("b");
  mailbox.wake();
  mailbox.addResult(update("res-b"), "b");
  assert.equal((await waitAll).outcome, "woke");
  assert.deepEqual(
    mailbox.drain().map((entry) => entry.content),
    ["msg-c", "res-c", "res-a", "res-b"],
  );

  // Timeout on all-wait reports unsettled count; model formatting distinguishes active (running or stopping).
  active.add("a");
  const timedOut = await mailbox.waitForUpdates(0.04, undefined, unsettledTargets, true, targets);
  assert.equal(timedOut.outcome, "timeout");
  assert.equal("unsettled" in timedOut && timedOut.unsettled, 1);
  assert.equal(
    formatWaitOutcome(timedOut, true),
    "1 targeted subagent(s) still active (running or stopping) after 0s.",
  );
  assert.equal(formatAgentList([]), "No subagents running.");
  await assert.rejects(mailbox.wait(MAX_ROOT_WAIT_SECONDS + 1), /at most 3600/u);
});

test("Tasks unifies ordinary and managed concurrency while isolating ordinary subagent controls", async () => {
  const baseLaunch: Launch = {
    cwd: process.cwd(),
    provider: "test",
    model: "test",
    thinking: "off",
    trusted: false,
    extensions: [],
    activeTools: ["read"],
    requiredTools: ["read"],
    task: "Task",
  };
  const completed: Result = { status: "completed", report: "done", requests: 1, tokens: 10 };

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function fake() {
    const ready = deferred<void>();
    const done = deferred<Result>();
    const received: MessageEnvelope[] = [];
    let stopping = false;
    const execution: Execution = {
      progress: undefined,
      ready: ready.promise,
      done: done.promise,
      run() {},
      deliver(env, onAck) {
        received.push(env);
        onAck({ accepted: true });
      },
      tryCancel() {
        return stopping
          ? { accepted: false, reason: "stopping" }
          : { accepted: true, done: execution.cancel() };
      },
      cancel() {
        stopping = true;
        ready.reject(new Error("cancelled"));
        return done.promise;
      },
    };
    return {
      execution,
      ready,
      done,
      received,
      beginFailure() {
        stopping = true;
      },
    };
  }

  const childA = fake();
  const childB = fake();
  const managedChild = fake();
  const startupChild = fake();
  const queue = [childA, childB, managedChild, startupChild];
  const sendToMain: Array<((msg: string) => void) | undefined> = [];
  const mainMessages: MessageEnvelope[] = [];
  const notifications: Result[] = [];
  const managedExits: Result[] = [];

  const tasks = new Tasks({
    notify: (_task, result) => notifications.push(result),
    start: (_launch, opts) => {
      const next = queue.shift();
      assert.ok(next);
      sendToMain.push(opts.onSend);
      return next.execution;
    },
    deliverToMain: (env) => {
      mainMessages.push(env);
      return { accepted: true };
    },
  });

  // Ordinary + managed children share activeCount() / maxConcurrent, while managed stays hidden from ordinary subagent views.
  const launchA = tasks.launch(
    { ...baseLaunch, role: "explorer", task: "Task A" },
    undefined,
    MAX_CONCURRENT,
  );
  childA.ready.resolve();
  const idA = await launchA;

  const launchB = tasks.launch({ ...baseLaunch, task: "Task B" });
  childB.ready.resolve();
  const idB = await launchB;

  const spawnManagedPromise = tasks.spawnManaged(
    { ...baseLaunch, role: "explorer", task: "Managed worker" },
    { maxConcurrent: 3, onExit: (res) => managedExits.push(res) },
  );
  managedChild.ready.resolve();
  const managedHandle = await spawnManagedPromise;

  assert.equal(tasks.activeCount(), 3);
  assert.equal(tasks.runningCount(), 2);
  assert.equal(tasks.unsettledCount(), 2);
  await assert.rejects(
    tasks.launch({ ...baseLaunch, task: "Over cap" }, undefined, 3),
    /At most 3 subagents may run/u,
  );
  assert.deepEqual(await tasks.stop(managedHandle.id), { status: "not_found" });
  assert.throws(() => tasks.resolveWaitIds([managedHandle.id]), /No subagent/u);
  await assert.rejects(tasks.cancel(managedHandle.id), /No subagent/u);
  await assert.rejects(tasks.sendToChild(managedHandle.id, "hi"), /No subagent/u);
  const acks: DeliveryAck[] = [];
  managedHandle.deliver("board update", (ack) => acks.push(ack));
  assert.deepEqual(acks, [{ accepted: true }]);
  assert.equal(managedChild.received[0]?.message, "board update");

  managedChild.done.resolve(completed);
  await setImmediate();
  assert.equal(managedExits.length, 1);
  assert.equal(tasks.activeCount(), 2);

  const pendingStartup = tasks.launch({ ...baseLaunch, task: "Starting" });
  assert.equal(tasks.activeCount(), 3);
  assert.deepEqual(
    tasks.list().map((agent) => agent.id),
    [idA, idB],
  );

  // Bidirectional messaging and input bounds.
  assert.equal(await tasks.sendToChild(` ${idA} `, "supplement"), idA);
  assert.equal(childA.received[0]?.message, "supplement");
  sendToMain[1]?.("status from B");
  assert.equal(mainMessages[0]?.from, idB);
  await assert.rejects(tasks.sendToChild(idA, "x".repeat(MAX_MESSAGE_BYTES + 1)), /at most/u);
  await assert.rejects(tasks.sendToChild(idA.slice(0, 8), "short id"), /Pass the full UUID/u);

  // Synchronous stop claim drops runningCount immediately while unsettledCount stays >0 until done resolves.
  const stoppingA = tasks.stop(idA);
  assert.equal(tasks.runningCount(), 1);
  assert.equal(tasks.unsettledCount(), 2);
  assert.deepEqual(await tasks.stop(idA), { status: "stopping" });
  childA.done.resolve({ ...completed, status: "cancelled" });
  assert.equal((await stoppingA).status, "stopped");
  assert.equal(notifications.length, 0);

  // A failure already claimed by the runner must still reach the parent.
  childB.beginFailure();
  assert.deepEqual(await tasks.stop(idB), { status: "stopping" });
  childB.done.resolve({ ...completed, status: "failed" });
  await setImmediate();
  assert.equal(notifications[0]?.status, "failed");
  assert.deepEqual([...tasks.resolveWaitIds([idA, idB])], [idA, idB]);
  assert.equal(tasks.unsettledCount(new Set([idA, idB])), 0);

  // Immediate exits after readiness must reach both kinds of owner exactly once.
  for (const managed of [false, true]) {
    const child = fake();
    queue.push(child);
    const reports = managed ? managedExits : notifications;
    const before = reports.length;
    const launched = managed
      ? tasks.spawnManaged(baseLaunch, { onExit: (result) => managedExits.push(result) })
      : tasks.launch(baseLaunch);
    child.ready.resolve();
    child.done.resolve(completed);
    await launched;
    await setImmediate();
    assert.equal(reports.length, before + 1);
    assert.equal(tasks.activeCount(), 1);
  }

  const shuttingDown = tasks.shutdown();
  startupChild.done.resolve({ ...completed, status: "cancelled" });
  await assert.rejects(pendingStartup);
  await shuttingDown;
});
