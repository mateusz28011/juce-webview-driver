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

test('--timeout stops a hanging live file and leaves no worker behind', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-live-files-'));
  const pidFile = path.join(dir, 'worker.pid');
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
    const r = runLive([hang, '--timeout', '1500']);
    assert.equal(r.code, 1, r.out);
    assert.ok(Date.now() - t0 < 30000, 'the runner itself stopped the run');
    const pid = readPid(pidFile);
    assert.ok(pid > 0);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the node:test worker exited with the runner');
    const bad = runLive([hang, '--timeout', 'soon']);
    assert.equal(bad.code, 1);
    assert.match(bad.out, /--timeout/);
  } finally {
    reap(readPid(pidFile));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Every platform: the runner owns its workers' process tree and needs no
// process listing to stop it. A `ps` that hangs comes first on PATH; it records
// the pid of the helper it hangs in (sleep, or a node process on Windows), so a
// regression that calls it leaks nothing past this test. Only the SIGKILL
// escalation is POSIX: on Windows the first kill cannot be ignored.
test('--timeout stops a worker that ignores SIGTERM, without relying on ps', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-live-files-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-live-'));
  const pidFile = path.join(dir, 'worker.pid'), helperFile = path.join(dir, 'helper.pid');
  let proc = null, watchdog = null;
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
    proc = spawn(process.execPath, [runner, stubborn, '--timeout', '1500'],
      { env: liveEnv(home, { LIVE_KILL_GRACE_MS: '500', PATH: bin + path.delimiter + process.env.PATH }) });
    let out = '';
    proc.stdout.on('data', (d) => { out += d; });
    proc.stderr.on('data', (d) => { out += d; });
    // Independent of the runner under test: after 30 s it, the worker and the
    // helper are killed whatever the runner did.
    watchdog = setTimeout(() => { for (const pid of [proc.pid, readPid(pidFile), readPid(helperFile)]) reap(pid); }, 30000);
    const code = await new Promise((r) => proc.on('close', r));
    const pid = readPid(pidFile);
    assert.ok(pid > 0, out);
    assert.equal(code, 1, out);
    assert.ok(Date.now() - t0 < 30000, `the runner stopped on its own (${Date.now() - t0} ms)`);
    if (process.platform !== 'win32') assert.match(out, /SIGKILL/, 'the escalation is reported');
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the worker that ignored SIGTERM is gone');
    assert.equal(readPid(helperFile), 0, 'the runner never ran ps');
  } finally {
    clearTimeout(watchdog);
    const left = [proc && proc.exitCode === null && proc.signalCode === null ? proc.pid : 0, readPid(pidFile), readPid(helperFile)].filter((pid) => pid > 0);
    for (const pid of left) reap(pid);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
    assert.ok(await waitFor(() => !left.some(alive), 5000), `the worker and the ps helper are gone (pids ${left})`);
  }
});

// POSIX: the workers live in the inner runner's process group, which outlives
// it. Windows has no such group: once the inner runner is gone, taskkill /T can
// no longer find its tree (documented in run-live.mjs).
test('a crashed or killed inner runner still has its workers stopped', { skip: process.platform === 'win32' && 'no process group to reach orphaned workers on Windows' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-live-files-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-live-'));
  const pidFile = path.join(dir, 'worker.pid');
  // "<worker pid> <inner runner pid>", written once the worker is running its test.
  const pids = () => { try { const [w, i] = fs.readFileSync(pidFile, 'utf8').split(' ').map(Number); return { worker: w || 0, inner: i || 0 }; } catch { return { worker: 0, inner: 0 }; } };
  let outer = null, watchdog = null;
  try {
    const hang = path.join(dir, 'hang.test.mjs');
    fs.writeFileSync(hang, `import { test } from 'node:test';
import fs from 'node:fs';
test('hangs', async () => {
  fs.writeFileSync(${JSON.stringify(pidFile)}, process.pid + ' ' + process.ppid);
  setInterval(() => {}, 1000);
  await new Promise(() => {});
});
`);
    outer = spawn(process.execPath, [runner, hang], { env: liveEnv(home, { LIVE_KILL_GRACE_MS: '500' }) });
    let out = '';
    outer.stdout.on('data', (d) => { out += d; });
    outer.stderr.on('data', (d) => { out += d; });
    const closed = new Promise((r) => outer.on('close', (code) => r(code)));
    // Independent of the runner under test: whatever it does, nothing outlives 30 s.
    watchdog = setTimeout(() => { reap(outer.pid); reap(pids().inner); reap(pids().worker); }, 30000);
    assert.ok(await waitFor(() => pids().worker > 0, 20000), `the worker started\n${out}`);
    const { worker, inner } = pids();
    assert.notEqual(inner, outer.pid, 'the worker runs under the inner runner');
    process.kill(inner, 'SIGKILL');
    const code = await closed;
    assert.notEqual(code, 0, out);
    assert.match(out, /test processes still running/, 'the runner reports the cleanup');
    assert.ok(await waitFor(() => !alive(worker), 2000), `the worker of the killed inner runner is gone\n${out}`);
  } finally {
    clearTimeout(watchdog);
    const { worker, inner } = pids();
    for (const pid of [outer?.pid, inner, worker]) reap(pid);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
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
