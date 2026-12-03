/*
 * node-test-example.test.mjs — examples/node-test/run-live.mjs fails a required
 * live run that executed no test, and only then. Runs with an empty temporary
 * HOME, so no bridge on this machine is ever found.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';

const runner = fileURLToPath(new URL('../examples/node-test/run-live.mjs', import.meta.url));

/** The runner's environment: a temporary HOME, and none of this test's
 *  node:test context (or run() refuses to recurse and reports nothing). */
function liveEnv(home, env) {
  const { NODE_TEST_CONTEXT: _ctx, REQUIRE_LIVE: _req, LIVE_LABEL: _l, LIVE_WAIT_MS: _w, ...base } = process.env;
  return { ...base, HOME: home, USERPROFILE: home, ...env };
}

function runLive(args, env = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-live-'));
  try {
    const r = spawnSync(process.execPath, [runner, ...args], { encoding: 'utf8', timeout: 60000, env: liveEnv(home, env) });
    return { code: r.status, out: r.stdout + r.stderr, home };
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

/** runLive without blocking this process, so bridges served from here can answer. */
function runLiveAsync(args, { env = {}, home }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [runner, ...args], { env: liveEnv(home, env) });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const kill = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.on('close', (code) => { clearTimeout(kill); resolve({ code, out }); });
  });
}

/** A minimal bridge that confirms as this process, and its discovery record. */
async function bridge(home, label) {
  const server = net.createServer((sock) => {
    sock.on('error', () => {});
    let acc = '';
    sock.on('data', (d) => {
      acc += d;
      let nl;
      while ((nl = acc.indexOf('\n')) >= 0) {
        const m = JSON.parse(acc.slice(0, nl)); acc = acc.slice(nl + 1);
        const reply = { id: m.id, op: m.op, ok: true };
        if (m.op === 'hello') Object.assign(reply, { protocolVersion: 2, platform: 'linux', ops: ['hello', 'auth', 'eval'], pid: process.pid });
        if (m.op === 'eval') reply.result = 'ok';
        sock.write(JSON.stringify(reply) + '\n');
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  fs.mkdirSync(path.join(home, '.juce_webview_driver.d'), { recursive: true });
  fs.writeFileSync(path.join(home, '.juce_webview_driver.d', `${port}.json`), JSON.stringify({ port, token: 'T', pid: process.pid, label }));
  return server;
}

test('an optional live run with no host skips and exits 0', () => {
  const r = runLive([]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /skipped 2/, 'both live cases ran as skips');
  assert.match(r.out, /0 live test\(s\) executed/);
});

test('a required live run with no host fails: zero tests executed', () => {
  for (const r of [runLive(['--require-live']), runLive([], { REQUIRE_LIVE: '1' })]) {
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /no test executed/);
  }
});

test('a required run that executed tests passes, and a failing test still fails it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-live-files-'));
  try {
    const ok = path.join(dir, 'ok.test.mjs'), bad = path.join(dir, 'bad.test.mjs');
    fs.writeFileSync(ok, "import { test } from 'node:test'; test('ran', () => {}); test('skipped', { skip: true }, () => {});\n");
    fs.writeFileSync(bad, "import { test } from 'node:test'; test('broken', () => { throw new Error('x'); });\n");
    const pass = runLive([ok, '--require-live']);
    assert.equal(pass.code, 0, pass.out);
    assert.match(pass.out, /1 live test\(s\) executed \(required\)/);
    assert.equal(runLive([bad]).code, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a required run of a file with no tests fails: the file itself is not a test', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-live-files-'));
  try {
    const empty = path.join(dir, 'empty.test.mjs');
    fs.writeFileSync(empty, '// no tests here\n');
    const r = runLive([empty, '--require-live']);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /no test executed/);
    const crash = path.join(dir, 'crash.test.mjs');
    fs.writeFileSync(crash, "throw new Error('broken import');\n");
    const c = runLive([crash]);
    assert.equal(c.code, 1, 'a file that fails to load fails the run');
    assert.match(c.out, /the run failed; 0 live test\(s\) executed/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the example fails, not skips, when several hosts match its label', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-live-'));
  const servers = [await bridge(home, 'dup'), await bridge(home, 'dup')];
  try {
    const r = await runLiveAsync([], { home, env: { LIVE_LABEL: 'dup' } });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /2 running instances match/);
    const one = await runLiveAsync(['--require-live'], { home, env: { LIVE_LABEL: 'nobody' } });
    assert.equal(one.code, 1, 'no match is a skip, which a required run rejects');
    assert.match(one.out, /no test executed/);
  } finally {
    for (const s of servers) s.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the example rejects a malformed LIVE_WAIT_MS instead of waiting forever', () => {
  const r = runLive([], { LIVE_WAIT_MS: 'abc' });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /LIVE_WAIT_MS/);
});

/** Kill a fixture process if it is still alive (a supervision regression must
 *  not leave it running past the test). */
const reap = (pid) => { if (pid > 0) try { process.kill(pid, 'SIGKILL'); } catch {} };
const readPid = (file) => { try { return Number(fs.readFileSync(file, 'utf8')) || 0; } catch { return 0; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const waitFor = async (ok, ms) => { const until = Date.now() + ms; while (!ok() && Date.now() < until) await new Promise((r) => setTimeout(r, 25)); return ok(); };

/** Start run-live.mjs without blocking, under a deadline of the test's own.
 *  Every node process of the run (the runner, its detached inner runner, the
 *  workers) records "pid ppid" at startup through a preload, so cleanup reaches
 *  the inner runner and its process group whatever the runner under test did.
 *  `closed` resolves with { code, signal } once the runner has exited and its
 *  output pipes have closed, and rejects if the deadline passes first.
 *  `cleanup(pids)` kills the runner, the inner runner (its whole group on
 *  POSIX) and `pids`, waits for the pipes (bounded) and resolves true once all
 *  of them are gone. */
function watchRun(args, { home, dir, env = {}, deadlineMs = 30000 }) {
  const pidLog = path.join(dir, 'pids.log'), preload = path.join(dir, 'record-pid.mjs');
  fs.writeFileSync(preload, `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(pidLog)}, process.pid + ' ' + process.ppid + '\\n');\n`);
  const nodeOptions = [process.env.NODE_OPTIONS, `--import=${pathToFileURL(preload).href}`].filter(Boolean).join(' ');
  const proc = spawn(process.execPath, [runner, ...args], { env: liveEnv(home, { ...env, NODE_OPTIONS: nodeOptions }) });
  let out = '';
  proc.stdout.on('data', (d) => { out += d; });
  proc.stderr.on('data', (d) => { out += d; });
  const inner = () => {
    try {
      for (const line of fs.readFileSync(pidLog, 'utf8').split('\n')) {
        const [pid, ppid] = line.split(' ').map(Number);
        if (pid > 0 && ppid === proc.pid) return pid;
      }
    } catch {}
    return 0;
  };
  let timer = null;
  const closed = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`watchdog: the runner did not exit and close its output within ${deadlineMs} ms\n${out}`)), deadlineMs);
    proc.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
  closed.catch(() => {});
  const cleanup = async (pids = []) => {
    clearTimeout(timer);
    const lead = inner(), group = process.platform !== 'win32' && lead > 0;
    const all = [proc.exitCode === null && proc.signalCode === null ? proc.pid : 0, group ? 0 : lead, ...pids].filter((pid) => pid > 0);
    for (const pid of all) reap(pid);
    if (group) try { process.kill(-lead, 'SIGKILL'); } catch {}
    const gone = await waitFor(() => !all.some(alive) && (!group || groupGone(lead)), 5000);
    await Promise.race([closed.catch(() => {}), new Promise((r) => setTimeout(r, 5000))]);
    proc.stdout.destroy(); proc.stderr.destroy();
    return gone;
  };
  /** The inner runner has exited, and on POSIX its whole process group too. */
  const innerGone = () => { const lead = inner(); return lead > 0 && !alive(lead) && (process.platform === 'win32' || groupGone(lead)); };
  return { proc, out: () => out, inner, innerGone, closed, cleanup };
}
/** POSIX: no process is left in the process group led by `pgid`. */
const groupGone = (pgid) => { try { process.kill(-pgid, 0); return false; } catch (e) { return e.code === 'ESRCH'; } };

test('--timeout stops a hanging live file and leaves no worker behind', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-live-files-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-live-'));
  const pidFile = path.join(dir, 'worker.pid');
  let run = null, passed = false;
  try {
    const hang = path.join(dir, 'hang.test.mjs');
    fs.writeFileSync(hang, `import { test } from 'node:test';
import fs from 'node:fs';
test('hangs', async () => {
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
  setInterval(() => {}, 1000);
  await new Promise(() => {});
});
`);
    const t0 = Date.now();
    run = watchRun([hang, '--timeout', '1500'], { home, dir });
    const { code } = await run.closed;
    assert.equal(code, 1, run.out());
    assert.ok(Date.now() - t0 < 30000, 'the runner itself stopped the run');
    const pid = readPid(pidFile);
    assert.ok(pid > 0);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the node:test worker exited with the runner');
    assert.ok(run.inner() > 0, `the inner runner registered\n${run.out()}`);
    assert.ok(await waitFor(run.innerGone, 2000), 'the inner runner and its process group are gone');
    const bad = runLive([hang, '--timeout', 'soon']);
    assert.equal(bad.code, 1);
    assert.match(bad.out, /--timeout/);
    passed = true;
  } finally {
    const gone = run ? await run.cleanup([readPid(pidFile)]) : true;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
    if (passed) assert.ok(gone, 'cleanup leaves no inner runner, process group or worker');
  }
});

// Every platform: the runner owns its workers' process tree and needs no
// process listing to stop it. A `ps` that hangs comes first on PATH; it records
// the pid of the helper it hangs in (sleep, or a node process on Windows), and
// watchRun's own deadline and cleanup reach every process of the run, so a
// regression leaks nothing past this test. Only the SIGKILL
// escalation is POSIX: on Windows the first kill cannot be ignored.
test('--timeout stops a worker that ignores SIGTERM, without relying on ps', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-live-files-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-live-'));
  const pidFile = path.join(dir, 'worker.pid'), helperFile = path.join(dir, 'helper.pid');
  let run = null, passed = false;
  try {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'ps'), `#!/bin/sh\necho $$ > '${helperFile}'\nexec sleep 600\n`, { mode: 0o755 });
    const helper = path.join(dir, 'ps-helper.mjs');
    fs.writeFileSync(helper, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(helperFile)}, String(process.pid)); setInterval(() => {}, 1000);\n`);
    fs.writeFileSync(path.join(bin, 'ps.cmd'), `@"${process.execPath}" "${helper}"\r\n`);
    const stubborn = path.join(dir, 'stubborn.test.mjs');
    fs.writeFileSync(stubborn, `import { test } from 'node:test';
import fs from 'node:fs';
process.on('SIGTERM', () => {});
test('ignores SIGTERM', async () => {
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
  setInterval(() => {}, 1000);
  await new Promise(() => {});
});
`);
    const t0 = Date.now();
    run = watchRun([stubborn, '--timeout', '1500'],
      { home, dir, env: { LIVE_KILL_GRACE_MS: '500', PATH: bin + path.delimiter + process.env.PATH } });
    const { code } = await run.closed;
    const pid = readPid(pidFile);
    assert.ok(run.inner() > 0, `the inner runner registered\n${run.out()}`);
    assert.ok(pid > 0, run.out());
    assert.equal(code, 1, run.out());
    assert.ok(Date.now() - t0 < 30000, `the runner stopped on its own (${Date.now() - t0} ms)`);
    if (process.platform !== 'win32') assert.match(run.out(), /SIGKILL/, 'the escalation is reported');
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the worker that ignored SIGTERM is gone');
    assert.equal(readPid(helperFile), 0, 'the runner never ran ps');
    assert.ok(await waitFor(run.innerGone, 2000), 'the inner runner and its process group are gone');
    passed = true;
  } finally {
    const gone = run ? await run.cleanup([readPid(pidFile), readPid(helperFile)]) : true;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
    if (passed) assert.ok(gone, 'the inner runner, its worker and the ps helper are gone');
  }
});

// POSIX: the workers live in the inner runner's process group, which outlives
// it. Windows has no such group: once the inner runner is gone, taskkill /T can
// no longer find its tree (documented in run-live.mjs).
test('a crashed or killed inner runner still has its workers stopped', { skip: process.platform === 'win32' && 'no process group to reach orphaned workers on Windows' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-live-files-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-live-'));
  const pidFile = path.join(dir, 'worker.pid');
  let run = null, passed = false;
  try {
    const hang = path.join(dir, 'hang.test.mjs');
    fs.writeFileSync(hang, `import { test } from 'node:test';
import fs from 'node:fs';
test('hangs', async () => {
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
  setInterval(() => {}, 1000);
  await new Promise(() => {});
});
`);
    run = watchRun([hang], { home, dir, env: { LIVE_KILL_GRACE_MS: '500' } });
    assert.ok(await waitFor(() => readPid(pidFile) > 0, 20000), `the worker started\n${run.out()}`);
    const worker = readPid(pidFile), inner = run.inner();
    assert.ok(inner > 0 && inner !== run.proc.pid, 'the inner runner registered');
    process.kill(inner, 'SIGKILL');
    // Rejects if the runner needs the watchdog to end.
    const { code, signal } = await run.closed;
    assert.deepEqual({ code, signal }, { code: 1, signal: null }, run.out());
    assert.match(run.out(), /test processes still running/, 'the runner reports the cleanup');
    assert.ok(await waitFor(() => !alive(worker), 2000), `the worker of the killed inner runner is gone\n${run.out()}`);
    assert.ok(await waitFor(run.innerGone, 2000), 'its process group is empty');
    passed = true;
  } finally {
    const gone = run ? await run.cleanup([readPid(pidFile)]) : true;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
    if (passed) assert.ok(gone, 'the inner runner and its worker are gone');
  }
});

test('without a test:summary event a failed non-todo test fails the run', async () => {
  const { tally } = await import(pathToFileURL(runner).href);
  const file = '/live/a.test.mjs';
  const leaf = (name, extra = {}) => ({ name, nesting: 0, file, details: { type: 'test' }, ...extra });
  const feed = (events) => {
    const stream = new EventEmitter();
    const done = tally(stream, new Set([file]));
    for (const [type, e] of events) stream.emit(type, e);
    stream.emit('end');
    return done;
  };
  assert.deepEqual(await feed([['test:pass', leaf('a')], ['test:fail', leaf('b', { details: { type: 'test', error: {} } })]]),
    { executed: 2, success: false });
  assert.deepEqual(await feed([['test:pass', leaf('a')], ['test:fail', leaf('t', { todo: true, details: { type: 'test', error: {} } })]]),
    { executed: 1, success: true }, 'a todo failure neither counts nor fails it');
  assert.deepEqual(await feed([['test:pass', leaf('a')], ['test:summary', { success: false }]]),
    { executed: 1, success: false }, 'with a summary, node:test decides');
});

test('the exit status follows the node:test summary, and only leaf cases that ran count', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-live-files-'));
  const file = (name, body) => { const p = path.join(dir, name); fs.writeFileSync(p, body); return p; };
  try {
    const hook = file('hook.test.mjs', `import { describe, it, before } from 'node:test';
describe('suite', () => { before(() => { throw new Error('setup failed'); }); it('case', () => {}); });
`);
    const h = runLive([hook]);
    assert.equal(h.code, 1, 'a failing suite setup hook fails the run');
    assert.match(h.out, /0 live test\(s\) executed/, 'the cancelled case did not run');
    const todo = file('todo.test.mjs', `import { test } from 'node:test';
test('known bug', { todo: true }, () => { throw new Error('expected'); });
test('works', () => {});
`);
    const t = runLive([todo, '--require-live']);
    assert.equal(t.code, 0, `an expected TODO failure does not fail the run\n${t.out}`);
    assert.match(t.out, /1 live test\(s\) executed \(required\)/);
    const group = file('group.test.mjs', `import { test } from 'node:test';
test('group', async (t) => { await t.test('a', { skip: true }, () => {}); await t.test('b', { skip: true }, () => {}); });
`);
    const g = runLive([group, '--require-live']);
    assert.equal(g.code, 1, 'a group whose children all skipped executed nothing');
    assert.match(g.out, /no test executed/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a bare --timeout without a value is an error', () => {
  const r = runLive(['--timeout']);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /--timeout/);
});
