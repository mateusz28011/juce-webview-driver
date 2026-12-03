/*
 * instance-selection.test.mjs — waitForInstance() (./shared) and connect({ instance }).
 *
 * Discovery records are written into a temporary HOME, so these tests never see
 * (or disturb) a bridge running on this machine. connect() is pointed at a tiny
 * scripted bridge that answers auth/hello/eval, with the `pid` its hello reports
 * under the test's control.
 */

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { connect } from '../tools/e2e.mjs';
import { parseHello, waitForInstance } from '../tools/shared.mjs';

let home, saved;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-inst-'));
  saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
            WEBVIEW_DRIVER_PORT: process.env.WEBVIEW_DRIVER_PORT, WEBVIEW_DRIVER_TOKEN: process.env.WEBVIEW_DRIVER_TOKEN };
  process.env.HOME = home; process.env.USERPROFILE = home;
  delete process.env.WEBVIEW_DRIVER_PORT; delete process.env.WEBVIEW_DRIVER_TOKEN;
  fs.mkdirSync(path.join(home, '.juce_webview_driver.d'));
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const register = (rec) => fs.writeFileSync(path.join(home, '.juce_webview_driver.d', `${rec.port}.json`), JSON.stringify(rec));
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;

// A live pid that is not ours, so two records can carry different live pids.
const otherLivePid = process.ppid;

test('waitForInstance: an empty selector keeps the default pick (lowest live port)', async () => {
  register({ port: 9002, token: 'B', pid: process.pid, label: 'b' });
  register({ port: 9001, token: 'A', pid: process.pid, label: 'a' });
  const r = await waitForInstance();
  assert.equal(r.port, 9001);
  assert.equal(r.token, 'A', 'port and token come from the same record');
});

test('waitForInstance: selects by label (string or RegExp), pid and processName', async () => {
  register({ port: 9001, token: 'A', pid: process.pid, processName: 'Host', label: 'Synth A' });
  register({ port: 9002, token: 'B', pid: otherLivePid, processName: 'Other', label: 'Synth B' });
  assert.equal((await waitForInstance({ label: 'Synth B' })).token, 'B');
  assert.equal((await waitForInstance({ label: /A$/ })).token, 'A');
  assert.equal((await waitForInstance({ pid: otherLivePid })).token, 'B');
  assert.equal((await waitForInstance({ processName: 'Host' })).token, 'A');
});

test('waitForInstance: startedAfter keeps only instances started at or after the time', async () => {
  register({ port: 9001, token: 'OLD', pid: process.pid, startedAt: '2026-01-01T10:00:00.000Z' });
  register({ port: 9002, token: 'NEW', pid: process.pid, startedAt: '2026-01-01T10:00:05.000Z' });
  register({ port: 9003, token: 'UNKNOWN', pid: process.pid }); // no startedAt: cannot satisfy startedAfter
  assert.equal((await waitForInstance({ startedAfter: '2026-01-01T10:00:01Z' })).token, 'NEW');
  assert.equal((await waitForInstance({ startedAfter: new Date('2026-01-01T10:00:05.000Z') })).token, 'NEW', 'inclusive');
  assert.equal((await waitForInstance({ startedAt: '2026-01-01T10:00:00.000Z' })).token, 'OLD');
});

test('waitForInstance: an explicit selector matching several instances is rejected, naming them', async () => {
  register({ port: 9001, token: 'A', pid: process.pid, label: 'x' });
  register({ port: 9002, token: 'B', pid: process.pid, label: 'x' });
  await assert.rejects(() => waitForInstance({ pid: process.pid }), (e) => {
    assert.match(e.message, /2 running instances match/);
    assert.match(e.message, /port 9001/);
    assert.match(e.message, /port 9002/);
    return true;
  });
});

test('waitForInstance: records of exited hosts are ignored', async () => {
  register({ port: 9001, token: 'STALE', pid: deadPid(), label: 'x' });
  register({ port: 9002, token: 'LIVE', pid: process.pid, label: 'x' });
  assert.equal((await waitForInstance({ label: 'x' })).token, 'LIVE', 'the dead record neither matches nor makes it ambiguous');
});

test('waitForInstance: waits for a matching instance to appear', async () => {
  setTimeout(() => register({ port: 9005, token: 'LATE', pid: process.pid, label: 'late' }), 120);
  const r = await waitForInstance({ label: 'late' }, { timeout: 3000, interval: 20 });
  assert.equal(r.token, 'LATE');
});

test('waitForInstance: times out with what it saw', async () => {
  register({ port: 9001, token: 'A', pid: process.pid, label: 'other' });
  await assert.rejects(() => waitForInstance({ label: 'missing' }, { timeout: 120, interval: 20 }),
    /no running instance matches \{"label":"missing"\} within 120ms.*port 9001/s);
});

test('waitForInstance: an abort signal stops the wait', async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error('test aborted')), 50);
  await assert.rejects(() => waitForInstance({ label: 'never' }, { timeout: 5000, interval: 20, signal: ac.signal }), /test aborted/);
  await assert.rejects(() => waitForInstance({}, { signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('waitForInstance: rejects unknown selector keys and bad values', async () => {
  await assert.rejects(() => waitForInstance({ lable: 'x' }), /unknown instance selector key "lable"/);
  await assert.rejects(() => waitForInstance({ startedAfter: 'not a date' }), /startedAfter/);
});

test('parseHello keeps the host pid when the reply carries one', () => {
  const base = { ok: true, ops: ['hello'], protocolVersion: 2, platform: 'mac' };
  assert.equal(parseHello({ ...base, pid: 4242 }).pid, 4242);
  assert.equal('pid' in parseHello(base), false, 'absent on older hosts');
});

// ---- connect({ instance }) --------------------------------------------------

function startBridge({ pid } = {}) {
  const state = { tokens: [] };
  const server = net.createServer((sock) => {
    sock.on('error', () => {});
    let acc = '';
    sock.on('data', (d) => {
      acc += d.toString('utf8');
      let nl;
      while ((nl = acc.indexOf('\n')) >= 0) {
        const line = acc.slice(0, nl); acc = acc.slice(nl + 1);
        const m = JSON.parse(line);
        if (m.op === 'auth') state.tokens.push(m.token);
        const reply = (o) => sock.write(JSON.stringify({ id: m.id, op: m.op, ok: true, ...o }) + '\n');
        if (m.op === 'hello') reply({ protocolVersion: 2, platform: 'linux', ops: ['hello', 'auth', 'eval'], authRequired: true, ...(pid ? { pid } : {}) });
        else if (m.op === 'eval') reply({ result: 'ok' });
        else reply({});
      }
    });
  });
  return new Promise((res) => server.listen(0, '127.0.0.1', () => res({ server, state, port: server.address().port })));
}

test('connect({ instance: selector }) connects to the selected record with its own token', async () => {
  const a = await startBridge({ pid: process.pid });
  const b = await startBridge({ pid: otherLivePid });
  try {
    register({ port: a.port, token: 'TA', pid: process.pid, label: 'a' });
    register({ port: b.port, token: 'TB', pid: otherLivePid, label: 'b' });
    const page = await connect({ instance: { label: 'b' }, log: () => {} });
    try {
      assert.deepEqual(b.state.tokens, ['TB']);
      assert.deepEqual(a.state.tokens, []);
      assert.equal(page.caps.pid, otherLivePid);
    } finally { page.close(); }
  } finally { a.server.close(); b.server.close(); }
});

test('connect({ instance: record }) uses that record and ignores the port/token environment', async () => {
  const a = await startBridge({ pid: process.pid });
  try {
    process.env.WEBVIEW_DRIVER_PORT = '1'; process.env.WEBVIEW_DRIVER_TOKEN = 'ENV';
    const page = await connect({ instance: { port: a.port, token: 'REC', pid: process.pid }, log: () => {} });
    page.close();
    assert.deepEqual(a.state.tokens, ['REC']);
  } finally { a.server.close(); }
});

test('connect({ instance }) waits for the instance when instanceTimeout is set', async () => {
  const a = await startBridge({ pid: process.pid });
  try {
    setTimeout(() => register({ port: a.port, token: 'LATE', pid: process.pid, label: 'late' }), 100);
    const page = await connect({ instance: { label: 'late' }, instanceTimeout: 3000, log: () => {} });
    page.close();
    assert.deepEqual(a.state.tokens, ['LATE']);
  } finally { a.server.close(); }
});

test('connect({ instance }) fails when the port now belongs to another process (port reuse)', async () => {
  const a = await startBridge({ pid: otherLivePid });
  try {
    await assert.rejects(
      () => connect({ instance: { port: a.port, token: 'T', pid: process.pid }, log: () => {} }),
      new RegExp(`served by pid ${otherLivePid}, not the selected instance's pid ${process.pid}`));
  } finally { a.server.close(); }
});

test('connect({ instance }) refuses an explicit port or token alongside it', async () => {
  await assert.rejects(() => connect({ instance: { label: 'x' }, port: 9001, log: () => {} }), /either `instance` or `port`\/`token`/);
  await assert.rejects(() => connect({ instance: { label: 'x' }, token: 'T', log: () => {} }), /either `instance` or `port`\/`token`/);
});

test('page.activate() targets the hello pid, and needs one', async () => {
  const a = await startBridge({ pid: deadPid() }); // no app has this pid: activation reports false
  const old = await startBridge({});                // an older host: no pid in hello
  try {
    const page = await connect({ port: a.port, token: 'T', log: () => {} });
    try { assert.equal(await page.activate(), false); } finally { page.close(); }
    const legacy = await connect({ port: old.port, token: 'T', log: () => {} });
    try { await assert.rejects(() => legacy.activate(), /needs the host pid/); } finally { legacy.close(); }
  } finally { a.server.close(); old.server.close(); }
});
