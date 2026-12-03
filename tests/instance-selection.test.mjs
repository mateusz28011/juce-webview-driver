/*
 * instance-selection.test.mjs — waitForInstance() (./shared) and connect({ instance }).
 *
 * Discovery records are written into a temporary HOME, so these tests never see
 * (or disturb) a bridge running on this machine. Each record points at a tiny
 * scripted bridge that checks the token, answers auth/hello/eval, and reports a
 * `pid` under the test's control: waitForInstance verifies a record against the
 * bridge on its port before selecting it.
 *
 * No test activates a real app: page.activate() runs a fake `osascript` named by
 * $WEBVIEW_DRIVER_OSASCRIPT that only records its arguments.
 */

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { connect } from '../tools/e2e.mjs';
import { InstanceSelectionError, parseHello, waitForInstance } from '../tools/shared.mjs';

let home, saved, servers;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-inst-'));
  saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
            WEBVIEW_DRIVER_PORT: process.env.WEBVIEW_DRIVER_PORT, WEBVIEW_DRIVER_TOKEN: process.env.WEBVIEW_DRIVER_TOKEN,
            WEBVIEW_DRIVER_OSASCRIPT: process.env.WEBVIEW_DRIVER_OSASCRIPT };
  process.env.HOME = home; process.env.USERPROFILE = home;
  delete process.env.WEBVIEW_DRIVER_PORT; delete process.env.WEBVIEW_DRIVER_TOKEN;
  fs.mkdirSync(path.join(home, '.juce_webview_driver.d'));
  servers = [];
});
afterEach(() => {
  for (const s of servers) { s.close(); for (const c of s.conns) c.destroy(); }
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const register = (rec) => fs.writeFileSync(path.join(home, '.juce_webview_driver.d', `${rec.port}.json`), JSON.stringify(rec));
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;

// A live pid that is not ours, so two records can carry different live pids.
const otherLivePid = process.ppid;

/** A scripted bridge: `token` is required by auth, `pid` goes into hello (omit it
 *  to play a module older than the pid field). Records every auth token and how
 *  many sockets were opened and closed. */
function startBridge({ pid, token = null, instanceId, hello = {} } = {}) {
  const state = { tokens: [], sockets: 0, closed: 0 };
  const server = net.createServer((sock) => {
    state.sockets++;
    server.conns.add(sock);
    sock.on('close', () => { state.closed++; server.conns.delete(sock); });
    sock.on('error', () => {});
    let acc = '', authed = token === null;
    sock.on('data', (d) => {
      acc += d.toString('utf8');
      let nl;
      while ((nl = acc.indexOf('\n')) >= 0) {
        const line = acc.slice(0, nl); acc = acc.slice(nl + 1);
        const m = JSON.parse(line);
        const reply = (o) => sock.write(JSON.stringify({ id: m.id, op: m.op, ok: true, ...o }) + '\n');
        const refuse = () => sock.write(JSON.stringify({ id: m.id, op: m.op, ok: false, error: { code: 'AUTH_REQUIRED', message: 'auth required' } }) + '\n');
        if (m.op === 'auth') {
          state.tokens.push(m.token);
          if (token !== null && m.token !== token) { refuse(); continue; }
          authed = true; reply({}); continue;
        }
        if (!authed) { refuse(); continue; }
        if (m.op === 'hello') reply({ protocolVersion: 2, platform: 'linux', ops: ['hello', 'auth', 'eval'], authRequired: token !== null, ...(pid ? { pid } : {}), ...(instanceId ? { instanceId } : {}), ...hello });
        else if (m.op === 'eval') reply({ result: 'ok' });
        else reply({});
      }
    });
  });
  server.conns = new Set();
  servers.push(server);
  return new Promise((res) => server.listen(0, '127.0.0.1', () => res({ server, state, port: server.address().port })));
}

/** Start a bridge and publish a matching discovery record for it. */
async function live({ token = 'T', pid = process.pid, hello, ...fields } = {}) {
  const b = await startBridge({ pid: hello ? undefined : pid, token, instanceId: fields.instanceId, hello });
  register({ port: b.port, token, pid, ...fields });
  return b;
}

/** A port nothing listens on (bound, then released). */
async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

const settled = (state) => new Promise((resolve) => {
  const t0 = Date.now();
  const check = () => (state.closed === state.sockets || Date.now() - t0 > 2000 ? resolve() : setTimeout(check, 10));
  check();
});

test('waitForInstance: an empty selector picks the lowest verified port', async () => {
  const a = await live({ token: 'A', label: 'a' });
  const b = await live({ token: 'B', label: 'b' });
  const r = await waitForInstance();
  assert.equal(r.port, Math.min(a.port, b.port));
  assert.equal(r.token, a.port < b.port ? 'A' : 'B', 'port and token come from the same record');
});

test('waitForInstance: selects by label (string or RegExp), pid and processName', async () => {
  await live({ token: 'A', pid: process.pid, processName: 'Host', label: 'Synth A' });
  await live({ token: 'B', pid: otherLivePid, processName: 'Other', label: 'Synth B' });
  assert.equal((await waitForInstance({ label: 'Synth B' })).token, 'B');
  assert.equal((await waitForInstance({ label: /A$/ })).token, 'A');
  assert.equal((await waitForInstance({ pid: otherLivePid })).token, 'B');
  assert.equal((await waitForInstance({ processName: 'Host' })).token, 'A');
});

test('waitForInstance: startedAfter keeps only instances started at or after the time', async () => {
  await live({ token: 'OLD', startedAt: '2026-01-01T10:00:00.000Z' });
  await live({ token: 'NEW', startedAt: '2026-01-01T10:00:05.000Z' });
  await live({ token: 'UNKNOWN' }); // no startedAt: cannot satisfy startedAfter
  assert.equal((await waitForInstance({ startedAfter: '2026-01-01T10:00:01Z' })).token, 'NEW');
  assert.equal((await waitForInstance({ startedAfter: new Date('2026-01-01T10:00:05.000Z') })).token, 'NEW', 'inclusive');
  assert.equal((await waitForInstance({ startedAt: '2026-01-01T10:00:00.000Z' })).token, 'OLD');
});

test('waitForInstance: an explicit selector matching several instances is rejected, naming them', async () => {
  const a = await live({ token: 'A', label: 'x' });
  const b = await live({ token: 'B', label: 'x' });
  await assert.rejects(() => waitForInstance({ pid: process.pid }), (e) => {
    assert.ok(e instanceof InstanceSelectionError);
    assert.equal(e.code, 'INSTANCE_AMBIGUOUS');
    assert.match(e.message, /2 running instances match/);
    assert.match(e.message, new RegExp(`port ${a.port}`));
    assert.match(e.message, new RegExp(`port ${b.port}`));
    return true;
  });
});

test('waitForInstance: records that cannot be confirmed are never selected', async () => {
  await live({ token: 'LIVE', label: 'x' });
  // The host exited: its pid is gone.
  const gone = await startBridge({ pid: process.pid, token: 'GONE' });
  register({ port: gone.port, token: 'GONE', pid: deadPid(), label: 'x' });
  // No pid at all (a host too old to publish one).
  const nopid = await startBridge({ pid: process.pid, token: 'NOPID' });
  register({ port: nopid.port, token: 'NOPID', label: 'x' });
  // The pid was recycled: a live process, but the bridge on the port reports another.
  const reused = await startBridge({ pid: otherLivePid, token: 'REUSED' });
  register({ port: reused.port, token: 'REUSED', pid: process.pid, label: 'x' });
  // A listener that refuses the record's token (the port went to another bridge).
  const stranger = await startBridge({ pid: process.pid, token: 'SOMEONE-ELSE' });
  register({ port: stranger.port, token: 'MINE', pid: process.pid, label: 'x' });
  // Nothing listens on the port any more.
  register({ port: await freePort(), token: 'CLOSED', pid: process.pid, label: 'x' });
  // A malformed record.
  register({ port: 70000, token: 'BAD', pid: process.pid, label: 'x' });
  assert.equal((await waitForInstance({ label: 'x' })).token, 'LIVE', 'only the confirmed record matches, so it is not ambiguous');
  for (const b of [reused, stranger]) await settled(b.state);
  assert.equal(reused.state.closed, reused.state.sockets, 'verification sockets are closed');
});

test('waitForInstance: an older bridge without a hello pid is not selected', async () => {
  const old = await startBridge({ token: 'OLD' });
  register({ port: old.port, token: 'OLD', pid: process.pid, label: 'old' });
  await assert.rejects(() => waitForInstance({ label: 'old' }, { timeout: 0 }), { code: 'INSTANCE_NOT_FOUND' });
});

test('waitForInstance: waits for a matching instance to appear', async () => {
  setTimeout(() => { void live({ token: 'LATE', label: 'late' }); }, 120);
  const r = await waitForInstance({ label: 'late' }, { timeout: 3000, interval: 20 });
  assert.equal(r.token, 'LATE');
});

test('waitForInstance: times out with what it saw', async () => {
  const a = await live({ token: 'A', label: 'other' });
  await assert.rejects(() => waitForInstance({ label: 'missing' }, { timeout: 120, interval: 20 }), (e) => {
    assert.equal(e.code, 'INSTANCE_NOT_FOUND');
    assert.match(e.message, new RegExp(`no running instance matches \\{"label":"missing"\\} within 120ms.*port ${a.port}`, 's'));
    return true;
  });
});

test('waitForInstance: an abort signal stops the wait', async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error('test aborted')), 50);
  await assert.rejects(() => waitForInstance({ label: 'never' }, { timeout: 5000, interval: 20, signal: ac.signal }), /test aborted/);
  await assert.rejects(() => waitForInstance({}, { signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('waitForInstance: rejects unknown selector keys, bad values and non-finite wait options', async () => {
  await assert.rejects(() => waitForInstance({ lable: 'x' }), /unknown instance selector key "lable"/);
  await assert.rejects(() => waitForInstance({ startedAfter: 'not a date' }), /startedAfter/);
  for (const opts of [{ timeout: NaN }, { timeout: -1 }, { timeout: Infinity }, { interval: 0 }, { interval: NaN }])
    await assert.rejects(() => waitForInstance({}, opts), TypeError, JSON.stringify(opts));
});

test('parseHello keeps the host pid when the reply carries one', () => {
  const base = { ok: true, ops: ['hello'], protocolVersion: 2, platform: 'mac' };
  assert.equal(parseHello({ ...base, pid: 4242 }).pid, 4242);
  assert.equal('pid' in parseHello(base), false, 'absent on older hosts');
  assert.equal(parseHello({ ...base, instanceId: 'abc' }).instanceId, 'abc');
  assert.equal('instanceId' in parseHello({ ...base, instanceId: '' }), false, 'an empty id is no id');
});

// ---- connect({ instance }) --------------------------------------------------

test('connect({ instance: selector }) connects to the selected record with its own token', async () => {
  const a = await live({ token: 'TA', pid: process.pid, label: 'a' });
  const b = await live({ token: 'TB', pid: otherLivePid, label: 'b' });
  const page = await connect({ instance: { label: 'b' }, log: () => {} });
  try {
    assert.ok(b.state.tokens.length >= 1 && b.state.tokens.every((t) => t === 'TB'));
    assert.ok(a.state.tokens.every((t) => t === 'TA'), 'the other bridge only ever saw its own token');
    assert.equal(page.caps.pid, otherLivePid);
  } finally { page.close(); }
});

test('connect({ instance: record }) uses that record and ignores the port/token environment', async () => {
  const a = await startBridge({ pid: process.pid, token: 'REC' });
  process.env.WEBVIEW_DRIVER_PORT = '1'; process.env.WEBVIEW_DRIVER_TOKEN = 'ENV';
  const page = await connect({ instance: { port: a.port, token: 'REC', pid: process.pid }, log: () => {} });
  page.close();
  assert.deepEqual(a.state.tokens, ['REC']);
});

test('connect({ instance }) waits for the instance when instanceTimeout is set', async () => {
  setTimeout(() => { void live({ token: 'LATE', label: 'late' }); }, 100);
  const page = await connect({ instance: { label: 'late' }, instanceTimeout: 3000, log: () => {} });
  page.close();
});

test('connect({ instance }) fails when the port now belongs to another process (port reuse)', async () => {
  const a = await startBridge({ pid: otherLivePid, token: 'T' });
  await assert.rejects(
    () => connect({ instance: { port: a.port, token: 'T', pid: process.pid }, log: () => {} }),
    new RegExp(`served by pid ${otherLivePid}, not the selected instance's pid ${process.pid}`));
  await settled(a.state);
  assert.equal(a.state.closed, a.state.sockets, 'the socket is closed');
});

test('connect({ instance }) requires a confirmed pid and an accepted token', async () => {
  const old = await startBridge({ token: 'T' }); // no pid in hello
  await assert.rejects(() => connect({ instance: { port: old.port, token: 'T', pid: process.pid }, log: () => {} }),
    /older than this client: its hello reports no pid/);
  const b = await startBridge({ pid: process.pid, token: 'RIGHT' });
  await assert.rejects(() => connect({ instance: { port: b.port, token: 'WRONG', pid: process.pid }, log: () => {} }),
    /rejected the instance's token/);
  await assert.rejects(() => connect({ instance: { port: b.port, token: 'RIGHT' }, log: () => {} }),
    /record has no pid/);
});

// The selected instance ran without a token (allowUnauthenticatedLoopback); it
// exited and an authenticated bridge took its port. connect() still opens with
// a (tokenless) auth, so that bridge's refusal is reported as port reuse, not
// as a module older than the client.
test('connect({ instance }) with a tokenless record reports a port taken by an authenticated bridge as port reuse', async () => {
  const taken = await startBridge({ pid: process.pid, token: 'OTHER' });
  await assert.rejects(() => connect({ instance: { port: taken.port, token: '', pid: process.pid }, log: () => {} }),
    /rejected the instance's token; the instance exited or its port was reused/);
  assert.deepEqual(taken.state.tokens, [undefined], 'one auth, without a token');
  await settled(taken.state);
  assert.equal(taken.state.closed, taken.state.sockets, 'the socket is closed');
  // Its own bridge (no token) still accepts the tokenless auth.
  const own = await startBridge({ pid: process.pid, token: null });
  const page = await connect({ instance: { port: own.port, token: '', pid: process.pid }, log: () => {} });
  page.close();
  assert.deepEqual(own.state.tokens, [undefined]);
});

// An editor closed and another one in the same process took its port. The new
// bridge runs without a token, so it accepts the stale one, and it reports the
// same pid: only the per-start instanceId tells it from the selected instance.
test('port reuse by another editor in the same process: an unauthenticated bridge with another instanceId is refused', async () => {
  const replacement = await startBridge({ pid: process.pid, token: null, instanceId: 'NEW' });
  const rec = { port: replacement.port, token: 'STALE', pid: process.pid, instanceId: 'OLD', label: 'ed' };
  register(rec);
  await assert.rejects(() => waitForInstance({ label: 'ed' }, { timeout: 0 }), { code: 'INSTANCE_NOT_FOUND' });
  await assert.rejects(() => connect({ instance: rec, log: () => {} }), /another bridge instance/);
  await settled(replacement.state);
  assert.equal(replacement.state.closed, replacement.state.sockets, 'the sockets are closed');
  // A bridge that reports no instanceId cannot be the one that published it.
  const older = await startBridge({ pid: process.pid, token: null });
  await assert.rejects(() => connect({ instance: { ...rec, port: older.port }, log: () => {} }), /another bridge instance/);
});

test('a matching instanceId connects; a record from an older host without one keeps the pid check only', async () => {
  const b = await live({ token: 'T', pid: process.pid, instanceId: 'ID1', label: 'same' });
  const rec = await waitForInstance({ label: 'same' }, { timeout: 0 });
  assert.equal(rec.instanceId, 'ID1');
  const page = await connect({ instance: rec, log: () => {} });
  assert.equal(page.caps.instanceId, 'ID1');
  page.close();
  // Older host: the record has no instanceId, so any id in hello is accepted.
  const page2 = await connect({ instance: { port: b.port, token: 'T', pid: process.pid }, log: () => {} });
  page2.close();
});

test('a malformed instanceId (empty or not a string) is refused, not treated as absent', async () => {
  for (const [label, instanceId] of [['empty', ''], ['number', 7], ['null', null]]) {
    // The bridge reports some id; a record whose own id is malformed cannot be
    // confirmed against it, and must not fall back to the pid check alone.
    const b = await startBridge({ pid: process.pid, token: 'T', instanceId: 'LIVE' });
    register({ port: b.port, token: 'T', pid: process.pid, instanceId, label: `bad-${label}` });
    await assert.rejects(() => waitForInstance({ label: `bad-${label}` }, { timeout: 0 }), { code: 'INSTANCE_NOT_FOUND' }, label);
    await assert.rejects(() => connect({ instance: { port: b.port, token: 'T', pid: process.pid, instanceId }, log: () => {} }),
      /instanceId/, label);
    await settled(b.state);
    assert.equal(b.state.closed, b.state.sockets, `${label}: every socket is closed`);
  }
});

test('startedAfter accepts a startedAt written with a decimal comma', async () => {
  await live({ token: 'T', label: 'comma', startedAt: '2030-01-02T03:04:05,678+01:00' });
  assert.equal((await waitForInstance({ label: 'comma', startedAfter: Date.parse('2030-01-02T02:04:05.000Z') }, { timeout: 0 })).label, 'comma');
});

test('legacy connect() without instance is unchanged: no pid needed', async () => {
  const old = await startBridge({ token: 'T' });
  const page = await connect({ port: old.port, token: 'T', log: () => {} });
  assert.equal(page.caps.pid, undefined);
  page.close();
});

test('connect({ instance }) refuses an explicit port or token alongside it', async () => {
  await assert.rejects(() => connect({ instance: { label: 'x' }, port: 9001, log: () => {} }), /either `instance` or `port`\/`token`/);
  await assert.rejects(() => connect({ instance: { label: 'x' }, token: 'T', log: () => {} }), /either `instance` or `port`\/`token`/);
});

// ---- activation (fake osascript only) ------------------------------------------

/** A stand-in `osascript` that records its arguments and prints `ok`. */
function fakeOsascript() {
  const dir = fs.mkdtempSync(path.join(home, 'osa-'));
  const log = path.join(dir, 'calls.jsonl');
  const bin = path.join(dir, 'osascript');
  fs.writeFileSync(bin, `#!${process.execPath}\nrequire('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');\nprocess.stdout.write('ok\\n');\n`);
  fs.chmodSync(bin, 0o755);
  process.env.WEBVIEW_DRIVER_OSASCRIPT = bin;
  return () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
}

test('page.activate() sends the hello pid to osascript (macOS) and needs a pid', async () => {
  const calls = fakeOsascript();
  const a = await startBridge({ pid: 4242, token: 'T' });
  const page = await connect({ port: a.port, token: 'T', log: () => {} });
  try {
    const raised = await page.activate();
    if (process.platform === 'darwin') {
      assert.equal(raised, true);
      assert.deepEqual(calls(), [['-l', 'JavaScript', '-e', "Application(4242).activate(); 'ok'"]]);
    } else {
      assert.equal(raised, false);
      assert.deepEqual(calls(), [], 'nothing runs off macOS');
    }
  } finally { page.close(); }
  const old = await startBridge({ token: 'T' });
  const legacy = await connect({ port: old.port, token: 'T', log: () => {} });
  try {
    assert.equal(await legacy.activate(), false, 'without a host pid nothing is activated, on any platform');
    assert.deepEqual(calls().filter((c) => c[3] !== "Application(4242).activate(); 'ok'"), [], 'and no osascript runs');
  } finally { legacy.close(); }
});

test('page.activate() off macOS resolves false even without a host pid', async () => {
  const old = await startBridge({ token: 'T' });
  const legacy = await connect({ port: old.port, token: 'T', log: () => {} });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: process.platform === 'linux' ? 'win32' : 'linux' });
  try { assert.equal(await legacy.activate(), false); } finally {
    Object.defineProperty(process, 'platform', platform);
    legacy.close();
  }
});

test('connect({ activateHost }) activates the confirmed host, and closes the socket when it cannot', async () => {
  const calls = fakeOsascript();
  await live({ token: 'T', pid: process.pid, label: 'a' });
  const page = await connect({ instance: { label: 'a' }, activateHost: true, log: () => {} });
  page.close();
  if (process.platform === 'darwin') assert.deepEqual(calls().map((c) => c[3]), [`Application(${process.pid}).activate(); 'ok'`]);
});

// A host built with the 0.8.1 module: its hello has moduleVersion 0.8.1 and no
// pid or instanceId; its discovery record has a pid.
const hello081 = { moduleVersion: '0.8.1', platform: 'mac', screenshotAvailable: false };

test('against a 0.8.1 host, page.activate() and connect({ activateHost }) skip activation with a warning, never fail', async () => {
  const calls = fakeOsascript();
  const old = await startBridge({ token: 'T', hello: hello081 });
  const warnings = [];
  const onWarning = (w) => warnings.push(w);
  process.on('warning', onWarning);
  try {
    const page = await connect({ port: old.port, token: 'T', activateHost: true, log: () => {} });
    try {
      assert.equal(await page.evaluate('1'), 'ok', 'the connection works');
      assert.equal(await page.activate(), false, 'nothing to activate by');
    } finally { page.close(); }
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls(), [], 'no osascript runs');
    if (process.platform === 'darwin') {
      assert.ok(warnings.length >= 1, 'a warning says activation was skipped');
      assert.match(warnings[0].message, /0\.8\.1.*no pid|no pid.*0\.8\.1/s);
      assert.match(warnings[0].message, /upgrade the module/i);
      assert.equal(warnings[0].code, 'WVD_HOST_PID_UNKNOWN');
    }
  } finally { process.off('warning', onWarning); }
});

test('against a 0.8.1 host, connect({ instance }) and waitForInstance say the host module is older and must be upgraded', async () => {
  const old = await live({ token: 'T', pid: process.pid, label: 'old', hello: hello081 });
  await assert.rejects(() => connect({ instance: { port: old.port, token: 'T', pid: process.pid }, log: () => {} }),
    /module 0\.8\.1\b.*older than this client.*upgrade the module/is);
  await assert.rejects(() => waitForInstance({ label: 'old' }, { timeout: 200 }), (e) => {
    assert.ok(e instanceof InstanceSelectionError);
    assert.equal(e.code, 'INSTANCE_NOT_FOUND');
    assert.match(e.message, new RegExp(`port ${old.port} runs juce_webview_driver module 0\\.8\\.1.*older.*upgrade the module`, 'is'));
    return true;
  });
  await assert.rejects(() => waitForInstance({}, { timeout: 0 }), /older.*upgrade the module/is, 'an empty selector says so too');
});

/** A listener that accepts connections and never answers (a hung or foreign service). */
async function silentListener() {
  const state = { sockets: 0, closed: 0 };
  const server = net.createServer((sock) => {
    state.sockets++; server.conns.add(sock);
    sock.on('close', () => { state.closed++; server.conns.delete(sock); });
    sock.on('error', () => {});
    sock.resume(); // read (and drop) what arrives, so the client's close is seen
  });
  server.conns = new Set();
  servers.push(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { state, port: server.address().port };
}

test('waitForInstance: an abort or a short timeout stops an active scan and closes its probes', async () => {
  const a = await silentListener(), b = await silentListener();
  for (const s of [a, b]) register({ port: s.port, token: 'T', pid: process.pid, label: 'x' });
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error('stop now')), 50);
  let t0 = Date.now();
  await assert.rejects(() => waitForInstance({ label: 'x' }, { timeout: 10000, signal: ac.signal }), /stop now/);
  assert.ok(Date.now() - t0 < 400, `abort took ${Date.now() - t0}ms`);
  await settled(a.state); await settled(b.state);
  assert.ok(a.state.sockets >= 1 && a.state.closed === a.state.sockets, `the pending probe sockets are closed: ${JSON.stringify([a.state, b.state])}`);
  assert.ok(b.state.closed === b.state.sockets);
  t0 = Date.now();
  await assert.rejects(() => waitForInstance({ label: 'x' }, { timeout: 10 }), { code: 'INSTANCE_NOT_FOUND' });
  assert.ok(Date.now() - t0 < 400, `a 10 ms wait took ${Date.now() - t0}ms`);
  t0 = Date.now();
  await assert.rejects(() => waitForInstance({}, { timeout: 10 }), { code: 'INSTANCE_NOT_FOUND' });
  assert.ok(Date.now() - t0 < 400, `the sequential default scan took ${Date.now() - t0}ms`);
});

test('waitForInstance: timeout 0 is one full scan, so an unconfirmable lower port does not hide a live higher one', async () => {
  const healthy = await startBridge({ pid: process.pid, token: 'GOOD' });
  // Port 1: below any port the OS hands out, and nothing listens there (refused at once).
  register({ port: 1, token: 'OLD', pid: process.pid });
  register({ port: healthy.port, token: 'GOOD', pid: process.pid });
  assert.equal((await waitForInstance({}, { timeout: 0 })).token, 'GOOD');
  const page = await connect({ instance: {}, log: () => {} });
  page.close();
});
