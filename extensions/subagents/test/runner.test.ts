import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { DeliveryAck } from "../src/bridge.ts";
import { isModelUsage, type ModelUsage, type Usage } from "../src/protocol.ts";
import { type Launch, startChild } from "../src/runner.ts";

const launch: Launch = {
  cwd: process.cwd(),
  provider: "test",
  model: "test",
  thinking: "off",
  trusted: false,
  extensions: [],
  activeTools: [],
  requiredTools: [],
  task: "Task",
};
const success = { status: "completed" as const, report: "done", requests: 1, tokens: 10 };

function script(body: string) {
  return [
    "-e",
    `process.stdin.resume(); process.send({type:'hello'}); process.on('message',m=>{if(m.type==='configure'){${body}}});`,
  ];
}

async function waitForFile(path: string, timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await readFile(path, "utf8");
    } catch {
      if (Date.now() >= deadline) assert.fail(`Timed out waiting for ${path}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

test("startChild handles IPC handshake, stdout draining, timeouts, crashes, and SIGKILL escalation", async (t) => {
  // 1. Handshake + typed ChildConfig + large stdout drain.
  const ok = startChild(launch, {
    args: script(
      `if(m.config.keepAlive!==false||m.config.managed!==false)process.exit(9);process.stdout.write('x'.repeat(100000));process.send({type:'ready'});process.on('message',msg=>{if(msg.type==='run'){process.send({type:'result',result:${JSON.stringify(success)}},()=>process.exit(0));}});`,
    ),
  });
  await ok.ready;
  ok.run();
  assert.deepEqual(await ok.done, success);

  // 2. Premature exit(0), startup_error, invalid result, and startup/deadline timeouts.
  const earlyExit = startChild(launch, { args: script("process.exit(0)") });
  await assert.rejects(earlyExit.ready, /before startup/u);
  assert.equal((await earlyExit.done).status, "failed");

  const startupErr = startChild(launch, {
    args: script("process.send({type:'startup_error',error:'missing tool'});"),
  });
  await assert.rejects(startupErr.ready, /missing tool/u);

  const startupTimeout = startChild(launch, {
    args: script("setInterval(()=>{},1000)"),
    startupMs: 50,
    graceMs: 20,
  });
  await assert.rejects(startupTimeout.ready, /timed out/u);
  assert.equal((await startupTimeout.done).status, "timed_out");

  // 3. Deadline timeout preserves SIGTERM progress flush and rejects concurrent tryCancel.
  const dir = await mkdtemp(join(tmpdir(), "pi-runner-timeout-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sigtermFlag = join(dir, "sigterm.flag");
  const releaseFlag = join(dir, "release.flag");
  const timedOut = startChild(launch, {
    args: script(
      `const fs = require('node:fs');
       process.send({type:'ready'});
       process.on('SIGTERM', () => {
         fs.writeFileSync(${JSON.stringify(sigtermFlag)}, '');
         const poll = setInterval(() => {
           if (!fs.existsSync(${JSON.stringify(releaseFlag)})) return;
           clearInterval(poll);
           process.send(
             {type:'progress', progress:{requests:3, tokens:90, partial:'Last assistant message:\\nHalfway done.'}},
             () => process.send({type:'result', result:{status:'cancelled', report:'aborted', requests:3, tokens:95}}, () => process.exit(143))
           );
         }, 10);
       });
       setInterval(()=>{},1000);`,
    ),
    deadlineMs: 600,
    graceMs: 2_000,
  });
  await timedOut.ready;
  assert.equal(timedOut.budget.deadlineMs, 600);
  timedOut.run();
  await waitForFile(sigtermFlag);
  assert.deepEqual(timedOut.tryCancel(), { accepted: false, reason: "stopping" });
  await writeFile(releaseFlag, "");
  assert.deepEqual(await timedOut.done, {
    status: "timed_out",
    report: "Child execution deadline exceeded.\n\nLast assistant message:\nHalfway done.",
    requests: 3,
    tokens: 95,
  });

  // 4. SIGTERM-ignoring child escalates to SIGKILL and retains prior progress; crash retains stderr.
  let synced = () => {};
  const afterSync = new Promise<void>((resolve) => {
    synced = resolve;
  });
  let progressUpdates = 0;
  const stubborn = startChild(launch, {
    onProgress: () => progressUpdates++,
    args: script(
      `process.on('SIGTERM',()=>{});
       process.send({type:'ready'});
       process.on('message', m => {
         if (m.type === 'run') {
           process.send({type:'progress', progress:{requests:2, tokens:45, activity:{total:1,running:1,entries:[{summary:'bash',state:'running'}]}}});
           process.send({type:'progress', progress:{requests:999, tokens:0, activity:{entries:'invalid'}}});
           process.send({type:'send', requestId:'sync', message:'sync'});
         }
       });
       setInterval(()=>{},1000)`,
    ),
    graceMs: 30,
    onSend: () => synced(),
  });
  await stubborn.ready;
  const beforeRun = stubborn.progress;
  assert.equal(beforeRun, undefined);
  stubborn.run();
  await afterSync;
  assert.equal(progressUpdates, 1);
  assert.deepEqual(stubborn.progress?.activity, {
    total: 1,
    running: 1,
    entries: [{ summary: "bash", state: "running" }],
  });
  const envelope = { id: "d", from: "main", to: "child", message: "wait" };
  const acks: DeliveryAck[] = [];
  stubborn.deliver(envelope, (ack) => {
    acks.push(ack);
    stubborn.deliver(envelope, (retry) => acks.push(retry));
  });
  const stopping = stubborn.cancel();
  assert.deepEqual(acks, [
    { accepted: false, reason: "unconfirmed" },
    { accepted: false, reason: "finished" },
  ]);
  assert.deepEqual(stubborn.progress, { requests: 2, tokens: 45 });
  const cancelled = await stopping;
  assert.equal(acks.length, 2);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.requests, 2);
  assert.match(cancelled.report, /bash \(interrupted\)/u);

  const crashed = startChild(launch, {
    args: script(
      `process.send({type:'ready'});
       process.on('message', m => {
         if (m.type === 'run') {
           process.send({type:'progress', progress:{requests:1, tokens:12, activity:{total:1,running:0,entries:[{summary:'write out.txt',state:'error'}]}}}, () => {
             process.stderr.write('boom\\n');
             process.exit(2);
           });
         }
       });`,
    ),
  });
  await crashed.ready;
  crashed.run();
  assert.match((await crashed.done).report, /exit 2[\s\S]*boom[\s\S]*write out\.txt \(error\)/u);
  assert.deepEqual(crashed.progress, { requests: 1, tokens: 12 });
});

if (process.platform !== "win32") {
  test("process-group cleanup reaps descendants, locks leader exit before close, and ignores EPERM", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "pi-runner-pgroup-"));
    t.after(() => rm(dir, { recursive: true, force: true }));

    // 1. Leader exits 0 with result while stdio-inheriting descendant holds pipes open and ignores SIGTERM:
    //    exit locks completion, rejects tryCancel as "finished", and escalates to reap descendant.
    const leaderPidFile = join(dir, "leader.pid");
    const descPidFile = join(dir, "desc.pid");
    const inherited = startChild(launch, {
      args: script(
        `const fs = require('node:fs');
         const { spawn } = require('node:child_process');
         fs.writeFileSync(${JSON.stringify(`${leaderPidFile}.tmp`)}, String(process.pid));
         fs.renameSync(${JSON.stringify(`${leaderPidFile}.tmp`)}, ${JSON.stringify(leaderPidFile)});
         process.send({type:'ready'});
         process.on('message', m => {
           if (m.type !== 'run') return;
           spawn(process.execPath, [
             '-e',
             'const fs=require("node:fs"); process.on("SIGTERM",()=>{}); fs.writeFileSync(${JSON.stringify(`${descPidFile}.tmp`)}, String(process.pid)); fs.renameSync(${JSON.stringify(`${descPidFile}.tmp`)}, ${JSON.stringify(descPidFile)}); setInterval(()=>{},1000);'
           ], { stdio: 'inherit' });
           const waitDesc = setInterval(() => {
             if (!fs.existsSync(${JSON.stringify(descPidFile)})) return;
             clearInterval(waitDesc);
             process.send({type:'result', result:${JSON.stringify(success)}}, () => process.exit(0));
           }, 10);
         });`,
      ),
      graceMs: 120,
    });
    t.after(() => inherited.cancel());
    await inherited.ready;
    inherited.run();
    const leaderPid = Number(await waitForFile(leaderPidFile));
    const descPid = Number(await waitForFile(descPidFile));
    while (true) {
      try {
        process.kill(leaderPid, 0);
        await new Promise((resolve) => setTimeout(resolve, 10));
      } catch {
        break;
      }
    }
    assert.deepEqual(inherited.tryCancel(), { accepted: false, reason: "finished" });
    assert.deepEqual(await inherited.done, success);
    assert.throws(() => process.kill(descPid, 0), { code: "ESRCH" });

    // 2. EPERM on process-group kill neither crashes parent nor blocks completion.
    const realKill = process.kill.bind(process);
    const killMock = t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
      if (pid < 0) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      return realKill(pid, signal);
    });
    try {
      const eperm = startChild(launch, {
        args: script(
          `process.send({type:'ready'});
           process.on('message', m => {
             if (m.type === 'run') process.send({type:'result', result:${JSON.stringify(success)}}, () => process.exit(0));
           });`,
        ),
      });
      await eperm.ready;
      eperm.run();
      assert.deepEqual(await eperm.done, success);
    } finally {
      killMock.mock.restore();
    }
  });
}

test("keepAlive streams usage and times out only active cycles", { timeout: 5000 }, async (t) => {
  const mkUsage = (input: number, output: number, total: number): Usage => ({
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: total / 2, output: total / 2, cacheRead: 0, cacheWrite: 0, total },
  });
  const validUsage: ModelUsage = { provider: "mock", model: "fast", usage: mkUsage(100, 20, 0.01) };
  assert.equal(isModelUsage(validUsage), true);
  assert.equal(
    isModelUsage({
      provider: "mock",
      model: "fast",
      usage: { ...mkUsage(10, 5, 0.002), extraProviderField: "trusted" } as Usage,
    }),
    true,
  );
  assert.equal(isModelUsage({ provider: "mock", model: "fast", usage: mkUsage(0, 0, 0) }), false);

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const events = new EventEmitter();
  const received: (DeliveryAck | ModelUsage)[] = [];
  const child = startChild(
    { ...launch, keepAlive: true, managed: true },
    {
      deadlineMs: 10_000,
      args: script(
        `process.send({type:'ready'});
         process.on('message', msg => {
           if (msg.type === 'run') {
             process.send({type:'progress', progress:{requests:1, tokens:10, activity:{total:1,running:0,entries:[{summary:'worker_post',state:'ok'}]}}});
             process.send({type:'idle', result:${JSON.stringify(success)}});
           } else if (msg.type === 'deliver') {
             process.send({type:'delivery_ack', deliveryId:msg.deliveryId, accepted:true});
             process.send({type:'active'});
             process.send({type:'usage', usage:${JSON.stringify(validUsage)}});
           }
         });`,
      ),
      onUsage: (entry) => {
        received.push(entry);
        events.emit("usage");
      },
      onIdle: (result) => events.emit("idle", result),
    },
  );
  t.after(() => child.cancel());
  t.mock.timers.tick(10_000);
  await child.ready;
  child.run();
  assert.deepEqual(await once(events, "idle"), [success]);
  assert.equal(child.progress, undefined);
  t.mock.timers.tick(10_000);

  const usage = once(events, "usage");
  const envelope = { id: "d", from: "main", to: "child", message: "wake" };
  child.deliver(envelope, (ack) => received.push(ack));
  await usage;
  assert.deepEqual(received, [{ accepted: true }, validUsage]);
  t.mock.timers.tick(10_000);
  assert.deepEqual(await child.done, {
    status: "timed_out",
    requests: 0,
    tokens: 0,
    report: "Child execution deadline exceeded.",
  });
});

test("missing IPC acknowledgements fail a waiting child", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const events = new EventEmitter();
  const child = startChild(
    { ...launch, keepAlive: true, managed: true },
    {
      args: script(
        `process.send({type:'ready'});
         process.on('message', msg => {
           if (msg.type === 'run') {
             process.send({type:'idle', result:${JSON.stringify(success)}});
           } else if (msg.type === 'deliver') {
             if (msg.envelope.message === 'full') {
               process.send({type:'delivery_ack', deliveryId:msg.deliveryId, accepted:false, reason:'queue_full'});
             } else if (msg.envelope.message === 'call') {
               process.send({type:'delivery_ack', deliveryId:msg.deliveryId, accepted:true});
               process.send({type:'extension_call', requestId:'r1', payload:{ping:'board'}});
             }
           } else if (msg.type === 'extension_result') {
             process.send({type:'idle', result:{...${JSON.stringify(success)}, report: JSON.stringify(msg)}});
           }
         });`,
      ),
      onIdle: (result) => events.emit("idle", result),
      onExtensionCall: (payload) => ({ ok: true, payload }),
    },
  );
  t.after(() => child.cancel());
  const deliver = (message: string) =>
    new Promise<DeliveryAck>((resolve) => {
      child.deliver({ id: message, from: "main", to: "child", message }, resolve);
    });
  await child.ready;
  child.run();
  await once(events, "idle");
  assert.deepEqual(await deliver("full"), { accepted: false, reason: "queue_full" });
  const idle = once(events, "idle");
  assert.deepEqual(await deliver("call"), { accepted: true });
  assert.match((await idle)[0].report, /"ping":"board"/u);
  t.mock.timers.tick(30_000);

  // A later ACK must not extend the oldest pending delivery's deadline.
  const first = deliver("silent");
  t.mock.timers.tick(15_000);
  const second = deliver("also silent");
  assert.deepEqual(await deliver("full"), { accepted: false, reason: "queue_full" });
  t.mock.timers.tick(15_000);
  assert.deepEqual(child.tryCancel(), { accepted: false, reason: "stopping" });
  assert.deepEqual(await first, { accepted: false, reason: "unconfirmed" });
  assert.deepEqual(await second, { accepted: false, reason: "unconfirmed" });
  const result = await child.done;
  assert.equal(result.status, "failed");
  assert.match(result.report, /acknowledge/u);
});
