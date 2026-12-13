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
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type Component, visibleWidth } from "@earendil-works/pi-tui";
import { completeSubagentArgs } from "../index.ts";
import { parentOptions } from "../src/cli.ts";
import {
  formatRolesPrompt,
  loadConfig,
  MAX_DEADLINE_SECONDS,
  parseConfig,
  resolveRole,
} from "../src/config.ts";
import { AgentInbox, formatAgentList, formatWaitOutcome } from "../src/inbox.ts";
import { Mailbox } from "../src/mailbox.ts";
import {
  buildNotification,
  formatDuration,
  formatMessage,
  formatPartialProgress,
  MESSAGE_TYPE,
  NOTIFICATION_TYPE,
  renderMessageNotification,
  renderNotification,
  sanitizeDisplayText,
  singleLine,
  summarizeToolCall,
} from "../src/notify.ts";
import {
  bounded,
  childInstructions,
  DEADLINE_MS,
  type DeliveryAck,
  formatIncompleteReport,
  isPersistentHostMode,
  isProgress,
  isToolReachable,
  type Launch,
  MAX_CONCURRENT,
  MAX_HEADLINE_BYTES,
  MAX_MESSAGE_BYTES,
  MAX_PROGRESS_BYTES,
  MAX_REPORT_BYTES,
  MAX_REQUESTS,
  MAX_ROLE_DESCRIPTION_BYTES,
  MAX_ROLE_INSTRUCTIONS_BYTES,
  MAX_ROLE_TOOLS,
  MAX_ROOT_WAIT_SECONDS,
  MAX_WAIT_SECONDS,
  type MessageEnvelope,
  type Result,
  WAIT_COALESCE_MS,
} from "../src/protocol.ts";
import {
  renderCancelCall,
  renderCancelResult,
  renderListCall,
  renderListResult,
  renderSendCall,
  renderSendResult,
  renderSubagentCall,
  renderSubagentResult,
  renderWaitCall,
  renderWaitResult,
} from "../src/render.ts";
import type { Execution } from "../src/runner.ts";
import { Tasks } from "../src/tasks.ts";

const ESC = "\u001B";
const CHILD_ID = "ebb6911b-2339-4d69-9a4b-25270d2c1ebf";
const OTHER_CHILD_ID = "11111111-2222-4333-8444-555555555555";

type ToolRenderContext = Parameters<NonNullable<ToolDefinition["renderResult"]>>[3];
type CustomMessageInput<T> = Parameters<MessageRenderer<T>>[0];
type CustomMessageOptions = Parameters<MessageRenderer<unknown>>[1];

const plainTheme = {
  bg: (_token: string, text: string) => text,
  fg: (_token: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

function renderCtx(overrides: Partial<ToolRenderContext> = {}): ToolRenderContext {
  return {
    args: {},
    toolCallId: "call-1",
    invalidate() {},
    lastComponent: undefined,
    state: undefined,
    cwd: process.cwd(),
    executionStarted: true,
    argsComplete: true,
    isPartial: false,
    expanded: false,
    showImages: false,
    isError: false,
    durationMs: undefined,
    outputPad: 0,
    keyText: () => "alt+o",
    keyHint: (_binding, label) => `alt+o ${label}`,
    ...overrides,
  };
}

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
    keyText: () => "ctrl+o",
    keyHint: (_binding, label) => `ctrl+o ${label}`,
  };
}

function renderLines(component: Component, width = 120): string[] {
  return component.render(width).map((line) => stripVTControlCharacters(line).trimEnd());
}

before(() => {
  initTheme("dark");
});

test("parentOptions forwards explicit extensions, restrictions, and prompt files while stripping --agent-dir", async (t) => {
  for (const source of [
    "./extension.ts",
    "/tmp/extension.ts",
    "builtin:codemode",
    "npm:@example/pi-tools@1.2.3",
    "git:github.com/example/pi-tools@main",
  ]) {
    assert.deepEqual(parentOptions(["-e", source], process.cwd()).extensions, [source]);
  }

  for (const flag of ["-ne", "--no-extensions"]) {
    const opts = parentOptions(
      [flag, "--no-mcp", "--offline", "-e", "builtin:codemode", "--extension", "npm:@example/x"],
      process.cwd(),
    );
    assert.equal(opts.noExtensions, true);
    assert.equal(opts.noMcp, true);
    assert.deepEqual(opts.flags, ["--no-extensions", "--no-mcp", "--offline"]);
    assert.deepEqual(opts.extensions, ["builtin:codemode", "npm:@example/x"]);
  }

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

  assert.equal(parentOptions([], process.cwd()).allowedTools, undefined);
  assert.equal(parentOptions(["--tools", "-write"], process.cwd()).allowedTools, undefined);
  assert.equal(parentOptions(["--no-builtin-tools"], process.cwd()).allowedTools, undefined);
  assert.deepEqual(parentOptions(["--no-tools"], process.cwd()).allowedTools, []);
  assert.deepEqual(
    parentOptions(["--no-tools", "--tools", "+read,+codemode,-read,+lab__read"], process.cwd())
      .allowedTools,
    ["codemode", "lab__read"],
  );
  assert.deepEqual(
    parentOptions(["--tools", "subagent,codemode,mcp__fixture__ping,lab__read"], process.cwd())
      .allowedTools,
    ["subagent", "codemode", "mcp__fixture__ping", "lab__read"],
  );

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
  assert.deepEqual(empty, {
    maxConcurrent: MAX_CONCURRENT,
    maxRequests: MAX_REQUESTS,
    deadlineSeconds: DEADLINE_MS / 1000,
    roles: {},
  });
  assert.equal(formatRolesPrompt(empty.roles), undefined);
  assert.throws(() => resolveRole(empty, "explorer"), /No roles are configured/u);
  assert.throws(() => resolveRole(empty, "   "), /nonempty/u);

  const configured = parseConfig({
    maxConcurrent: 4,
    maxRequests: 16,
    deadlineSeconds: MAX_DEADLINE_SECONDS,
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
    "Configured subagent roles (pass `role` to `subagent`, or omit `role` for a general-purpose child):\n" +
      "- explorer (anthropic/claude-haiku-4-5; thinking: low; tools: read, grep): Fast read-only navigation.\n" +
      "- solver (tools: none)",
  );
  assert.equal(
    formatRolesPrompt(configured.roles, "`swarm` `add`"),
    "Configured subagent roles (pass `role` to `swarm` `add`, or omit `role` for a general-purpose child):\n" +
      "- explorer (anthropic/claude-haiku-4-5; thinking: low; tools: read, grep): Fast read-only navigation.\n" +
      "- solver (tools: none)",
  );

  for (const [invalid, pattern] of [
    [null, /JSON object/u],
    [[], /JSON object/u],
    [{ maxJobs: 4 }, /Unknown configuration field/u],
    [{ maxConcurrent: 0 }, /positive integer/u],
    [{ maxRequests: 0 }, /positive integer/u],
    [{ deadlineSeconds: 0 }, /positive number/u],
    [{ deadlineSeconds: MAX_DEADLINE_SECONDS + 1 }, /positive number/u],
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

test("isToolReachable, childInstructions, sanitizers, completions, and notification cards preserve tool/UTF-8 contracts", () => {
  // Reachability distinguishes direct declarations, codemode `only` hiding, and swarm/headless hiding.
  assert.equal(
    isToolReachable("subagent", { selectedTools: ["subagent"], hiddenTools: [] }, true),
    true,
  );
  assert.equal(
    isToolReachable(
      "subagent",
      { selectedTools: ["subagent", "codemode"], hiddenTools: ["subagent"] },
      true,
    ),
    true,
  );
  assert.equal(
    isToolReachable(
      "subagent",
      { selectedTools: ["subagent", "swarm"], hiddenTools: ["subagent"] },
      true,
    ),
    false,
  );
  assert.equal(
    isToolReachable(
      "subagent_wait",
      { selectedTools: ["subagent_wait", "codemode"], hiddenTools: ["subagent_wait"] },
      false,
    ),
    false,
  );

  // Independent canSend / canWait instructions never mention ungranted communication tools.
  const sendOnly = childInstructions(CHILD_ID, { canSend: true, canWait: false }, "reporter");
  assert.match(sendOnly, /subagent_send/u);
  assert.doesNotMatch(sendOnly, /subagent_wait/u);

  const waitOnly = childInstructions(CHILD_ID, { canSend: false, canWait: true });
  assert.match(waitOnly, /subagent_wait/u);
  assert.doesNotMatch(waitOnly, /subagent_send/u);

  const managed = childInstructions(
    CHILD_ID,
    { canSend: true, canWait: true },
    "worker",
    "Stay scoped.",
    true,
  );
  assert.doesNotMatch(managed, /Your agent ID|subagent_send|subagent_wait/u);
  assert.match(managed, /Role instructions \(worker\):\nStay scoped\./u);

  // /subagents argument completion.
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

  assert.equal(isPersistentHostMode("tui"), true);
  assert.equal(isPersistentHostMode("rpc"), true);
  assert.equal(isPersistentHostMode("print"), false);
  assert.equal(isPersistentHostMode("json"), false);

  // Codepoint-safe truncation and terminal escape stripping.
  assert.equal(sanitizeDisplayText(`${ESC}[31mred${ESC}[0m\r\nnext\u0007`), "red\nnext");
  const emojiSummary = singleLine(`Task ${"🚀".repeat(20)}`, 10);
  assert.equal([...emojiSummary].length, 10);
  assert.equal(/\p{Cs}/u.test(emojiSummary), false);
  assert.equal(formatDuration(259_200_000), "72h0m");

  const utf8Cap = bounded("中文😀".repeat(200), 100);
  assert.ok(Buffer.byteLength(utf8Cap) <= 100 && !utf8Cap.includes("\uFFFD"));

  assert.equal(summarizeToolCall("grep", { pattern: "TODO", path: "src" }), "grep TODO in src");
  assert.equal(summarizeToolCall("mcp__db__exec", { query: "SELECT 1" }), "mcp__db__exec");

  const partial = formatPartialProgress(
    "Updated src/auth.ts.",
    [
      { summary: "edit src/auth.ts", state: "ok" },
      { summary: "bash npm test", state: "running" },
    ],
    5,
  );
  assert.ok(partial);
  const longIncomplete = formatIncompleteReport("e".repeat(MAX_REPORT_BYTES), partial);
  assert.equal(
    Buffer.byteLength(longIncomplete),
    MAX_HEADLINE_BYTES + Buffer.byteLength(`\n\n${partial}`),
  );
  assert.equal(isProgress({ requests: 1, tokens: 2, partial }), true);
  assert.equal(
    isProgress({ requests: 1, tokens: 2, partial: "x".repeat(MAX_PROGRESS_BYTES + 1) }),
    false,
  );

  // Result and message notification cards via public MessageRenderer<T>.
  const built = buildNotification(
    { id: CHILD_ID, role: "reviewer", task: "Review changes\nLine 2", startedAt: 1_000 },
    { status: "completed", report: `${ESC}[2J**Clean** pass.`, requests: 1, tokens: 95 },
    73_000,
  );
  const collapsed = renderNotification(
    customMsg(NOTIFICATION_TYPE, built.details),
    msgOptions(false),
    plainTheme,
  );
  const expanded = renderNotification(
    customMsg(NOTIFICATION_TYPE, built.details),
    msgOptions(true),
    plainTheme,
  );
  assert.ok(collapsed && expanded);
  assert.equal(collapsed.render(40).length, 3);
  assert.ok(collapsed.render(40).every((line) => visibleWidth(line) <= 40));
  const expandedNote = stripVTControlCharacters(expanded.render(100).join("\n"));
  assert.match(expandedNote, new RegExp(`${CHILD_ID} · 1 request · 95 tokens`, "u"));
  assert.match(expandedNote, /Clean pass\./u);

  const envelope: MessageEnvelope = {
    id: "m1",
    from: CHILD_ID,
    to: "main",
    message: "**Question**",
  };
  assert.match(formatMessage(envelope), new RegExp(`^Message from subagent ${CHILD_ID}:`, "u"));
  const msgExpanded = renderMessageNotification(
    customMsg(MESSAGE_TYPE, envelope),
    msgOptions(true),
    plainTheme,
  );
  assert.match(
    stripVTControlCharacters(msgExpanded?.render(100).join("\n") ?? ""),
    new RegExp(`${CHILD_ID} → main`, "u"),
  );
});

test("tool renderers derive solely from details, wrap expanded UUIDs, and distinguish active state", () => {
  // 1. subagent & subagent_send render details.task / details.message rather than stale args.
  assert.deepEqual(
    renderLines(renderSubagentCall({ task: "STALE_ARG_TASK", role: "explorer" }, plainTheme)),
    ["subagent (explorer)  STALE_ARG_TASK"],
  );
  assert.deepEqual(
    renderLines(
      renderSubagentResult(
        {
          content: [{ type: "text", text: "Started" }],
          details: {
            id: CHILD_ID,
            role: "explorer",
            task: "## Real task\n\nCheck **pricing.py**.",
          },
        },
        { expanded: true, isPartial: false },
        plainTheme,
        renderCtx({ args: { task: "STALE_ARG_TASK" }, expanded: true, durationMs: 300 }),
      ),
    ),
    [`Started ${CHILD_ID} · 0.3s · alt+o to collapse`, "", "Real task", "", "Check pricing.py."],
  );

  assert.deepEqual(
    renderLines(renderSendCall({ to: CHILD_ID, message: "STALE_MSG" }, plainTheme)),
    ["subagent_send → ebb6911b  STALE_MSG"],
  );
  assert.deepEqual(
    renderLines(
      renderSendResult(
        {
          content: [{ type: "text", text: "Queued" }],
          details: { to: CHILD_ID, message: "Use port **9090**." },
        },
        { expanded: true, isPartial: false },
        plainTheme,
        renderCtx({ args: { message: "STALE_MSG" }, expanded: true, durationMs: 100 }),
      ),
    ),
    [`main → ${CHILD_ID} · queued · 0.1s · alt+o to collapse`, "", "Use port 9090."],
  );

  // 2. Expanded subagent_list wraps full 36-char UUIDs on narrow screens instead of truncating them.
  assert.deepEqual(renderLines(renderListCall({}, plainTheme)), ["subagent_list"]);
  const narrowLines = renderLines(
    renderListResult(
      {
        content: [{ type: "text", text: "Running" }],
        details: {
          agents: [
            { id: CHILD_ID, role: "explorer", elapsedMs: 12_000, task: "Inspect repository" },
          ],
        },
      },
      { expanded: true, isPartial: false },
      plainTheme,
      renderCtx({ expanded: true }),
    ),
    24,
  );
  assert.ok(narrowLines.length >= 4, "wrap 38-column UUID row across narrow 24-column lines");
  assert.ok(
    narrowLines
      .map((line) => line.trim())
      .join("")
      .includes(CHILD_ID),
    "preserve complete UUID across wrapped narrow lines",
  );

  // 3. subagent_wait derives scoped state and expandable full UUIDs from details.ids, using active wording.
  assert.deepEqual(
    renderLines(
      renderWaitCall(
        { ids: [CHILD_ID, OTHER_CHILD_ID], all: true, timeoutSeconds: 300 },
        plainTheme,
      ),
    ),
    ["subagent_wait  all · ebb6911b, 11111111 · 300s"],
  );
  const waitResult = {
    content: [{ type: "text" as const, text: "Still active." }],
    details: {
      outcome: "timeout" as const,
      waitedMs: 300_000,
      unsettled: 1,
      ids: [CHILD_ID, OTHER_CHILD_ID],
    },
  };
  assert.deepEqual(
    renderLines(
      renderWaitResult(waitResult, { expanded: false, isPartial: false }, plainTheme, renderCtx()),
    ),
    ["1 targeted still active after 5m0s · alt+o to expand"],
  );
  assert.deepEqual(
    renderLines(
      renderWaitResult(
        waitResult,
        { expanded: true, isPartial: false },
        plainTheme,
        renderCtx({ expanded: true }),
      ),
    ),
    [
      "1 targeted still active after 5m0s · alt+o to collapse",
      "",
      `- ${CHILD_ID}`,
      `- ${OTHER_CHILD_ID}`,
    ],
  );

  assert.deepEqual(renderLines(renderCancelCall({ id: CHILD_ID }, plainTheme)), [
    "subagent_cancel  ebb6911b",
  ]);
  assert.deepEqual(
    renderLines(
      renderCancelResult(
        {
          content: [{ type: "text", text: "Cancelled." }],
          details: {
            id: CHILD_ID,
            status: "cancelled",
            report: "Stopped.",
            requests: 2,
            tokens: 180,
          },
        },
        { expanded: true, isPartial: false },
        plainTheme,
        renderCtx({ expanded: true, durationMs: 200 }),
      ),
    ),
    [
      `${CHILD_ID} · cancelled · 2 requests · 180 tokens · 0.2s · alt+o to collapse`,
      "",
      "Stopped.",
    ],
  );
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
    let resolve: (value: T) => void = () => {};
    let reject: (error: Error) => void = () => {};
    const promise = new Promise<T>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    return { promise, resolve, reject };
  }

  function fake(onDeliver?: (env: MessageEnvelope) => DeliveryAck | Promise<DeliveryAck>) {
    const ready = deferred<void>();
    const done = deferred<Result>();
    const received: MessageEnvelope[] = [];
    let state: "running" | "stopping" | "finished" = "running";
    void done.promise.then(() => {
      state = "finished";
    });
    const execution: Execution = {
      ready: ready.promise,
      done: done.promise,
      run() {},
      async deliver(env) {
        if (onDeliver) return onDeliver(env);
        received.push(env);
        return { accepted: true };
      },
      tryCancel() {
        if (state !== "running") return { accepted: false, reason: state };
        return { accepted: true, done: execution.cancel() };
      },
      cancel() {
        if (state === "running") state = "stopping";
        ready.reject(new Error("cancelled"));
        return done.promise;
      },
    };
    void ready.promise.catch(() => {});
    return {
      execution,
      ready,
      done,
      received,
      beginTimeout() {
        state = "stopping";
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
      sendToMain.push(opts?.onSend);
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
  assert.deepEqual(await managedHandle.deliver("board update"), { accepted: true });
  assert.equal(managedChild.received[0]?.message, "board update");

  managedChild.done.resolve(completed);
  await setImmediate();
  assert.equal(managedExits.length, 1);
  assert.equal(tasks.activeCount(), 2);

  const pendingStartup = tasks.launch({ ...baseLaunch, task: "Starting" });
  const startupId = [...tasks.records.keys()].find((id) => id !== idA && id !== idB);
  assert.ok(startupId);
  assert.deepEqual(await tasks.stop(startupId), { status: "not_found" });
  assert.throws(() => tasks.resolveWaitIds([startupId]), /No subagent/u);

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

  // Runner timeout in progress rejects stop() and preserves timed_out notification.
  childB.beginTimeout();
  assert.deepEqual(await tasks.stop(idB), { status: "stopping" });
  childB.done.resolve({ ...completed, status: "timed_out" });
  await setImmediate();
  assert.equal(notifications[0]?.status, "timed_out");
  assert.deepEqual([...tasks.resolveWaitIds([idA, idB])], [idA, idB]);
  assert.equal(tasks.unsettledCount(new Set([idA, idB])), 0);

  const shuttingDown = tasks.shutdown();
  startupChild.done.resolve({ ...completed, status: "cancelled" });
  await assert.rejects(pendingStartup);
  await shuttingDown;
});
