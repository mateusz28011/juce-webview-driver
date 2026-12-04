/*
 * e2e.test.mjs — tests for the Playwright-style client (tools/e2e.mjs).
 *
 * Zero-dependency (node:test/net). There is no real DOM here: a scripted mock
 * bridge serves canned `eval` results, which is enough to exercise the part that
 * lives in the client — selector compilation, the auto-wait/retry poll loop,
 * actionability gating (incl. cross-poll stability), timeouts, and the expect()
 * matchers. The page-side JS itself is exercised live against the real WebView.
 */

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';

import { activateApp, connect, expect, fileLogger, parseLayerTree, PAGE_HELPERS } from '../tools/e2e.mjs';
import { listInstances, loadDiscovery, onJsonLines } from '../tools/shared.mjs';

// The op set the mock advertises by default. Pinned to the real module's kOpTable
// by the 'mock ops mirror kOpTable' test below, so the mock cannot drift from the host.
const DEFAULT_OPS = ['hello', 'ping', 'auth', 'eval', 'eval_big', 'bounds', 'shot', 'shot_stream', 'layerdebug', 'layertree', 'sink_replay'];

// Returned from onEval to make the mock never answer that eval (a stalled host).
const HANG = Symbol('hang');

// The host's eval_big value contract (WebViewDriver.cpp handleEvalBig):
// undefined/null -> ''; string as-is; else JSON.stringify, undefined -> ''.
function hostString(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  const s = JSON.stringify(v);
  return s === undefined ? '' : s;
}
// The host's eval_big chunk boundary: a slice never ends on a high surrogate.
function hostSlice(s, off, n) {
  let end = Math.min(off + n, s.length);
  if (end < s.length && end - off > 1) { const c = s.charCodeAt(end - 1); if (c >= 0xd800 && c <= 0xdbff) end--; }
  return s.slice(off, end);
}

// Close every page opened during a test, even if an assertion threw first — a
// leaked persistent socket would otherwise keep node --test from exiting.
const openPages = [];
afterEach(() => { for (const p of openPages.splice(0)) { try { p.close(); } catch {} } });

// Mock bridge: handles auth + eval + shot, records every eval code, and lets the
// test script the result per eval via onEval(code, state). It also tracks every
// connected socket so a test can push unsolicited `sink` frames (the live
// console/network/error stream) via the returned pushSink() helper.
function startMock({ onEval, onEvalBig, onShot, onShotStream, onLayerTree, hello = {}, dropOnHello = false, bigChunk = 60000 } = {}) {
  const state = { evals: [], evalMessages: [], token: null, sockets: [], helloCount: 0 };
  const server = net.createServer((sock) => {
    sock.on('error', () => {});
    state.sockets.push(sock);
    sock.on('close', () => { const i = state.sockets.indexOf(sock); if (i >= 0) state.sockets.splice(i, 1); });
    let acc = '';
    sock.on('data', (d) => {
      acc += d.toString('utf8');
      let nl;
      while ((nl = acc.indexOf('\n')) >= 0) {
        const line = acc.slice(0, nl); acc = acc.slice(nl + 1);
        if (!line.trim()) continue;
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.token != null) state.token = m.token;
        const reply = (o) => sock.write(JSON.stringify({ id: m.id, ...o }) + '\n');
        if (m.op === 'auth') { reply({ op: 'auth', ok: true }); continue; }
        if (m.op === 'hello') {
          // The default op list mirrors the real module's kOpTable — the client
          // negotiates against it, so a mock that under-advertises would fail
          // every guarded op. `hello` overrides simulate an older/newer host.
          state.helloCount++;
          if (dropOnHello) { sock.destroy(); return; } // transport failure, not a legacy host
          reply({ op: 'hello', ok: true, protocolVersion: 2, platform: 'mac',
                  moduleVersion: '0.4.0',
                  ops: DEFAULT_OPS,
                  screenshotAvailable: true, authRequired: true, ...hello });
          continue;
        }
        if (m.op === 'sink_replay') {
          // host writes buffered sink frames first, then the ack
          sock.write(JSON.stringify({ op: 'sink', seq: 1, event: { kind: 'net', t: 1, data: { kind: 'fetch', url: '/replayed', status: 200 } } }) + '\n');
          reply({ op: 'sink_replay', ok: true, count: 1 });
          continue;
        }
        if (m.op === 'eval') {
          state.evals.push(m.code);
          state.evalMessages.push(m);
          let result;
          try { result = onEval ? onEval(m.code, state) : 'ok'; }
          catch (e) { reply({ op: 'eval', ok: false, error: { code: 'EVAL_ERROR', message: String(e) } }); continue; }
          if (result === HANG) continue;
          if (result && typeof result === 'object' && typeof result.__raw === 'string') { sock.write(result.__raw.replace('$ID', String(m.id)) + '\n'); continue; }
          reply({ op: 'eval', ok: true, result });
          continue;
        }
        if (m.op === 'eval_big') {
          state.evals.push(m.code);
          // Follow the HOST's eval_big contract (not the client fallback): evaluate the
          // expression to a raw value (onEvalBig, else onEval with {big:true}), convert
          // it with hostString, then read it back in bigChunk slices that never split
          // a surrogate pair, advancing by each slice's actual length.
          try {
            const v = onEvalBig ? onEvalBig(m.code, state) : onEval ? onEval(m.code, state, { big: true }) : undefined;
            if (v === HANG) continue;
            const str = hostString(v);
            let out = '';
            for (let off = 0; off < str.length;) { const piece = hostSlice(str, off, bigChunk); out += piece; off += piece.length; }
            reply({ op: 'eval_big', ok: true, result: out });
          } catch (e) { reply({ op: 'eval_big', ok: false, error: { code: 'EVAL_ERROR', message: String(e) } }); }
          continue;
        }
        if (m.op === 'shot') {
          const r = onShot ? onShot(m) : { ok: true, path: m.path || '/tmp/webview-driver-shot.png' };
          reply({ op: 'shot', ...r });
          continue;
        }
        if (m.op === 'shot_stream') {
          const n = onShotStream ? onShotStream(m, state) : 3;
          for (let i = 0; i < n; i++)
            sock.write(JSON.stringify({ op: 'sink', seq: 1000 + i,
              event: { kind: 'frame', t: i * 0.03, data: { path: `/tmp/frames/frame-${i}.png`, w: 120, h: 80 } } }) + '\n');
          reply({ op: 'shot_stream', ok: true, count: n, dir: '/tmp/frames' });
          continue;
        }
        if (m.op === 'layerdebug') {
          state.layerDebug = m.enabled;
          reply({ op: 'layerdebug', ok: true, enabled: m.enabled });
          continue;
        }
        if (m.op === 'layertree') {
          const r = onLayerTree ? onLayerTree(m) : { ok: false, error: { code: 'LAYER_UNAVAILABLE', message: 'no WKWebView found' } };
          reply({ op: 'layertree', ...r });
          continue;
        }
        reply({ op: m.op, ok: false, error: { code: 'UNKNOWN_OP', message: 'unknown' } });
      }
    });
  });
  const pushSink = (event) => {
    const frame = JSON.stringify({ op: 'sink', event }) + '\n';
    for (const s of state.sockets) s.write(frame);
  };
  return new Promise((res) => server.listen(0, '127.0.0.1', () => res({ server, state, port: server.address().port, pushSink })));
}

const found = (over = {}) => JSON.stringify({
  n: 1,
  state: { visible: true, enabled: true, editable: false, hit: true, box: { x: 0, y: 0, w: 10, h: 10 }, text: 'X', ...over },
});
const missing = () => JSON.stringify({ n: 0, state: null });

async function openPage(port, opts = {}) {
  // log: no-op keeps these unit tests silent (no log file / stderr spam).
  const page = await connect({ host: '127.0.0.1', port, token: 'T', timeout: 1000, interval: 20, log: () => {}, ...opts });
  openPages.push(page);
  return page;
}

test('connect authenticates and injects the page helpers once', async () => {
  const { server, state, port } = await startMock({ onEval: () => 'ok' });
  try {
    const page = await openPage(port);
    assert.equal(state.token, 'T');
    assert.ok(state.evals.some((c) => c.includes('window.__wvd =')), 'helper bundle injected');
    page.close();
  } finally { server.close(); }
});

test('locator.click auto-waits for the element, then clicks once stable', async () => {
  let probes = 0;
  const onEval = (code) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('resolveAll')) { probes++; return probes >= 2 ? found() : missing(); }
    return 'ok'; // click action
  };
  const { server, state, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await page.locator('text=X').click();
    assert.ok(state.evals.some((c) => c.includes("mse('click', 0)")), 'click action issued');
    assert.ok(probes >= 3, `retried until visible+stable (probes=${probes})`); // 1 missing + 2 equal boxes
    page.close();
  } finally { server.close(); }
});

test('locator.click rejects with a descriptive timeout when never actionable', async () => {
  const { server, port } = await startMock({ onEval: (c) => (c.includes('resolveAll') ? missing() : 'ok') });
  try {
    const page = await openPage(port);
    await assert.rejects(() => page.locator('text=nope').click({ timeout: 150 }), /not ready for "click"/);
    page.close();
  } finally { server.close(); }
});

test('locator.fill emits a React-safe native value setter + input/change dispatch', async () => {
  let action = null;
  const onEval = (code) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('resolveAll')) return found({ editable: true, text: '' });
    action = code; return 'ok';
  };
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await page.locator('input#bpm').fill('128');
    assert.match(action, /getOwnPropertyDescriptor\(proto, 'value'\)\.set/);
    assert.match(action, /dispatchEvent\(new Event\('input'/);
    assert.match(action, /dispatchEvent\(new Event\('change'/);
    // Focus must precede the value mutation so focus->change->blur-gated controlled
    // inputs (e.g. group length) actually commit on fill({enter}). See fillCode.
    assert.match(action, /el\.focus\(\)/);
    assert.ok(action.indexOf('el.focus()') < action.indexOf("Event('change'"), 'focuses before change');
    page.close();
  } finally { server.close(); }
});

test('expect(locator).toHaveText polls until the text matches', async () => {
  let probes = 0;
  const onEval = (code) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('resolveAll')) { probes++; return found({ text: probes >= 2 ? 'Ready' : 'Loading' }); }
    return 'ok';
  };
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await expect(page.locator('.status')).toHaveText('Ready', { timeout: 1000 });
    assert.ok(probes >= 2, `polled until match (probes=${probes})`);
    page.close();
  } finally { server.close(); }
});

test('expect(locator).toHaveCount matches the resolved count', async () => {
  const { server, port } = await startMock({ onEval: (c) => (c.includes('resolveAll') ? JSON.stringify({ n: 3, state: null }) : 'ok') });
  try {
    const page = await openPage(port);
    await expect(page.locator('.item')).toHaveCount(3, { timeout: 500 });
    await assert.rejects(() => expect(page.locator('.item')).toHaveCount(5, { timeout: 150 }), /toHaveCount:5/);
    page.close();
  } finally { server.close(); }
});

test('selectors (text= / role= / css) reach the page resolver verbatim', async () => {
  const seen = [];
  const onEval = (code) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('resolveAll')) { seen.push(code); return found(); }
    return 'ok';
  };
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await page.locator('text=Foo').isVisible();
    await page.locator('role=button[name="Save"]').isVisible();
    await page.locator('.css-sel').isVisible();
    assert.ok(seen.some((c) => c.includes('"text=Foo"')), 'text= selector passed through');
    assert.ok(seen.some((c) => c.includes('role=button[name=\\"Save\\"]')), 'role= selector passed through');
    assert.ok(seen.some((c) => c.includes('".css-sel"')), 'css selector passed through');
    page.close();
  } finally { server.close(); }
});

// Serve a scripted big value on BOTH readBig paths: the native eval_big op (the
// mock calls onEval with {big:true} and wants the raw value) and the client-side
// fallback's keyed bufInit/bufAt/bufFree protocol (parses key/offsets from the code).
function chunkResponder(getValue) {
  const bufs = new Map();
  return (code, _state, ctx) => {
    if (ctx && ctx.big) return getValue();
    let m = code.match(/__wvd\.bufInit\("([^"]+)"/);
    if (m) { const s = hostString(getValue()); bufs.set(m[1], s); return s.length; }
    m = code.match(/__wvd\.bufAt\("([^"]+)", (\d+), (\d+)\)/);
    if (m) { const s = bufs.get(m[1]); return s == null ? null : hostSlice(s, +m[2], +m[3]); }
    m = code.match(/__wvd\.bufFree\("([^"]+)"\)/);
    if (m) { bufs.delete(m[1]); return 1; }
    return undefined;
  };
}

// A "page" that really runs the injected snippets: PAGE_HELPERS under node:vm, and
// every eval code executed in that context. Pins the client's generated JS end to
// end (syntax, the __wvd contract) instead of pattern-matching strings.
function vmPage(globals = {}) {
  const ctx = vm.createContext({ ...globals });
  ctx.window = ctx;
  vm.runInContext(PAGE_HELPERS, ctx);
  const onEval = (code) => vm.runInContext(code, ctx);
  return { ctx, onEval };
}

test('backend() invokes a native fn, polls completion, returns the parsed result', async () => {
  const result = [{ key: 'init' }, { key: 'b' }];
  let polls = 0;
  const chunk = chunkResponder(() => JSON.stringify(result));
  const onEval = (code, state, ctx) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('__wvd.invoke(')) return 700;
    if (code.includes('__wvd.callDone(')) { polls++; return polls >= 2 ? 1 : 0; }
    const c = chunk(code, state, ctx); if (c !== undefined) return c;
    return 'ok';
  };
  const { server, state, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    const r = await page.backend('someNativeFn', 1, 'arg');
    assert.deepEqual(r, result);
    assert.ok(polls >= 2, `polled completion until done (polls=${polls})`);
    assert.ok(state.evals.some((c) => c.includes('callFree(700)')), 'page-side call record released');
  } finally { server.close(); }
});

test('backend() honors a custom backendTimeoutMs', async () => {
  const onEval = (code) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('__wvd.invoke(')) return 700;
    if (code.includes('__wvd.callDone(')) return 0; // completion never arrives
    return 'ok';
  };
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port, { backendTimeoutMs: 80, interval: 10 });
    const t0 = Date.now();
    await assert.rejects(() => page.backend('slowFn'), /timed out/);
    assert.ok(Date.now() - t0 < 2000, 'rejected on the short backend timeout, not the 10s default');
    page.close();
  } finally { server.close(); }
});

test('readBig() reassembles a value larger than the chunk size', async () => {
  const big = 'ABCDEFGHIJ'.repeat(10); // 100 chars
  let chunkCalls = 0;
  const chunk = chunkResponder(() => big);
  const onEval = (code, state, ctx) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('__wvd.bufAt(')) chunkCalls++;
    const c = chunk(code, state, ctx); if (c !== undefined) return c;
    return 'ok';
  };
  // This exercises the client-side chunk loop specifically, so force the fallback
  // (a host without the native eval_big op).
  const { server, port } = await startMock({
    onEval,
    hello: { ops: ['hello', 'ping', 'auth', 'eval', 'bounds', 'shot', 'layerdebug', 'layertree', 'sink_replay'] },
  });
  try {
    const page = await openPage(port);
    const out = await page.readBig(`'ignored'`, { chunk: 10 });
    assert.equal(out, big);
    assert.equal(chunkCalls, 10, 'fetched in 10 slices');
  } finally { server.close(); }
});

test('page.ariaSnapshot reads a structured role/name tree via readBig', async () => {
  const snap = JSON.stringify([{ role: 'button', name: 'Save' }, { role: 'textbox', name: 'Email', value: 'a@b.c' }]);
  const chunk = chunkResponder(() => snap);
  const onEval = (code, state, ctx) => {
    if (code.includes('window.__wvd =')) return 'ok';
    const c = chunk(code, state, ctx); if (c !== undefined) return c;
    return 'ok';
  };
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    const tree = await page.ariaSnapshot();
    assert.deepEqual(tree, [{ role: 'button', name: 'Save' }, { role: 'textbox', name: 'Email', value: 'a@b.c' }]);
    page.close();
  } finally { server.close(); }
});

test('locator.ariaSnapshot snapshots a subtree after waiting for visibility', async () => {
  const snap = JSON.stringify({ role: 'form', children: [{ role: 'button', name: 'Go' }] });
  const chunk = chunkResponder(() => snap);
  const onEval = (code, state, ctx) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('resolveAll')) return found();
    const c = chunk(code, state, ctx); if (c !== undefined) return c;
    return 'ok';
  };
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    const tree = await page.locator('#f').ariaSnapshot();
    assert.deepEqual(tree, { role: 'form', children: [{ role: 'button', name: 'Go' }] });
    page.close();
  } finally { server.close(); }
});

test('fireBackend fires a native fn name + params without awaiting', async () => {
  let fired = null;
  const onEval = (code) => { if (code.includes('__wvd.fire(')) { fired = code; return true; } return 'ok'; };
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await page.fireBackend('simX', 1, 2, true);
    assert.match(fired, /__wvd\.fire\("simX", \[1,2,true\]\)/);
  } finally { server.close(); }
});

test('getByTestId builds a [data-testid="..."] selector', async () => {
  const seen = [];
  const onEval = (code) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('resolveAll')) { seen.push(code); return found(); }
    return 'ok';
  };
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await page.getByTestId('my-id').isVisible();
    assert.ok(seen.some((c) => c.includes('[data-testid=\\"my-id\\"]')), 'testid selector built');
  } finally { server.close(); }
});

test('nth(i) passes the index to the page-side picker', async () => {
  const seen = [];
  const onEval = (code) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('resolveAll')) { seen.push(code); return found(); }
    return 'ok';
  };
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await page.locator('.x').nth(2).isVisible();
    assert.ok(seen.some((c) => c.includes('pick(".x", 2)')), 'index threaded to pick()');
  } finally { server.close(); }
});

test('drag presses, moves across the document, and releases (mouse sequence)', async () => {
  const seen = [];
  const onEval = (code) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('resolveAll')) return found(); // visible + enabled, box at origin
    if (code.includes("MouseEvent('mousedown'") || code.includes("MouseEvent('mousemove'")
        || code.includes("MouseEvent('mouseup'")) { seen.push(code); return 'ok'; }
    return 'ok';
  };
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port, { log: () => {} });
    await page.getByTestId('knob').drag({ dy: -40, steps: 3, settleMs: 5, stepMs: 0 });
    assert.ok(seen.some((c) => c.includes("MouseEvent('mousedown'")), 'pressed (mousedown)');
    assert.ok(seen.filter((c) => c.includes("MouseEvent('mousemove'")).length >= 3, 'moved in steps');
    assert.ok(seen.some((c) => c.includes("MouseEvent('mouseup'")), 'released (mouseup)');
    // mouse-only by default: no synthetic PointerEvent in the drag stream
    assert.ok(!seen.some((c) => c.includes('PointerEvent')), 'no pointer events by default');
  } finally { server.close(); }
});

test('connect({log}) reports each action as a concise line', async () => {
  const onEval = (code) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('resolveAll')) return found();
    if (code.includes('__wvd.fire(')) return true;
    return 'ok';
  };
  const { server, port } = await startMock({ onEval });
  try {
    const lines = [];
    const page = await openPage(port, { log: (m) => lines.push(m) });
    await page.getByTestId('go').click();
    await page.fireBackend('doThing', 7);
    assert.ok(lines.some((l) => l.startsWith('click ') && l.includes('go')), 'click logged');
    assert.ok(lines.some((l) => l.startsWith('fire doThing(')), 'fireBackend logged');
  } finally { server.close(); }
});

test('fileLogger appends timestamped lines to one file', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-log-')), 'agent.log');
  const log = fileLogger(f, { echo: false });
  log('click [data-testid="x"]');
  log('backend loadPreset("a")');
  const body = fs.readFileSync(f, 'utf8');
  assert.match(body, /click \[data-testid="x"\]/);
  assert.match(body, /backend loadPreset\("a"\)/);
  assert.equal(body.trim().split('\n').length, 2, 'one line per call, same file');
  assert.match(body, /^\d{2}:\d{2}:\d{2}\.\d{3} /, 'timestamped');
});

// ---- live page event stream -----------------------------------------------

test('waitForResponse resolves with the matching net event data', async () => {
  const { server, port, pushSink } = await startMock({ onEval: () => 'ok' });
  try {
    const page = await openPage(port);
    const pending = page.waitForResponse('/api/save', { timeout: 1000 });
    // unrelated event first, then the match — only the match should resolve it
    pushSink({ kind: 'net', t: 1, data: { kind: 'fetch', url: 'https://x/api/other', method: 'GET', status: 200, ms: 3 } });
    pushSink({ kind: 'net', t: 2, data: { kind: 'fetch', url: 'https://x/api/save', method: 'POST', status: 201, ms: 9 } });
    const data = await pending;
    assert.equal(data.url, 'https://x/api/save');
    assert.equal(data.status, 201);
    page.close();
  } finally { server.close(); }
});

test('waitForResponse accepts a predicate over the net event data', async () => {
  const { server, port, pushSink } = await startMock({ onEval: () => 'ok' });
  try {
    const page = await openPage(port);
    const pending = page.waitForResponse((r) => r.status >= 400, { timeout: 1000 });
    pushSink({ kind: 'net', t: 1, data: { kind: 'xhr', url: '/ok', status: 200, ms: 1 } });
    pushSink({ kind: 'net', t: 2, data: { kind: 'xhr', url: '/boom', status: 500, ms: 1 } });
    const data = await pending;
    assert.equal(data.url, '/boom');
    page.close();
  } finally { server.close(); }
});

test('waitForResponse rejects with a timeout when nothing matches', async () => {
  const { server, port, pushSink } = await startMock({ onEval: () => 'ok' });
  try {
    const page = await openPage(port);
    const pending = page.waitForResponse('/never', { timeout: 120 });
    pushSink({ kind: 'net', t: 1, data: { kind: 'fetch', url: '/api/else', status: 200, ms: 1 } });
    await assert.rejects(() => pending, /waitForEvent\(net\) timed out/);
    page.close();
  } finally { server.close(); }
});

test('replayEvents re-sends buffered sink events through the listeners', async () => {
  const { server, port } = await startMock({ onEval: () => 'ok' });
  try {
    const page = await openPage(port);
    const got = [];
    page.on('net', (ev) => got.push(ev.data.url));
    const n = await page.replayEvents();
    assert.equal(n, 1);
    assert.deepEqual(got, ['/replayed']);
    page.close();
  } finally { server.close(); }
});

// ---- version-skew guards --------------------------------------------------
// The npm client and the host's C++ module version independently (the plugin
// pins a module tag at build time), so the `hello` handshake is what keeps a
// stale pin from surfacing as a cryptic `unknown op` or an unchecked reply.

test('an op missing from the host names the module version instead of "unknown op"', async () => {
  // A host built against an older module: no layertree/layerdebug in its op set.
  const ops = ['hello', 'ping', 'auth', 'eval', 'bounds', 'shot', 'sink_replay'];
  const { server, port } = await startMock({ onEval: () => 'ok', hello: { ops, moduleVersion: '0.3.0' } });
  try {
    const page = await openPage(port);
    await assert.rejects(() => page.layerTree(), (e) => {
      assert.match(e.message, /needs the "layertree" op/);
      assert.match(e.message, /host module 0\.3\.0/, 'names the host module build');
      assert.match(e.message, /rebuild the plugin/, 'says how to fix it');
      // Consumers embed the module by FetchContent, git submodule, or a vendored
      // copy. Prescribing one sends the other two hunting for something that does
      // not exist in their build, so the advice must not name a single mechanism.
      assert.match(e.message, /submodule/, 'covers submodule integrations too');
      assert.doesNotMatch(e.message, /bump its FetchContent/, 'does not prescribe one integration');
      return true;
    });
    page.close();
  } finally { server.close(); }
});

test('a host speaking a newer protocol major fails the connection outright', async () => {
  const { server, port } = await startMock({ onEval: () => 'ok', hello: { protocolVersion: 99, moduleVersion: '9.0.0' } });
  try {
    await assert.rejects(() => openPage(port), /protocol 99 is newer than this client understands/);
  } finally { server.close(); }
});

test('a host too old to answer hello stays usable (guards stand down)', async () => {
  // Pre-handshake module: `hello` is an unknown op. Nothing may start failing
  // that used to work, so caps stay null and every requireOp() is a no-op.
  const { server, port } = await startMock({
    onEval: () => 'ok',
    hello: { ok: false, error: { code: 'UNKNOWN_OP', message: 'unknown op: hello' }, ops: undefined },
  });
  try {
    const page = await openPage(port);
    assert.equal(page.caps, null, 'no capabilities negotiated');
    assert.equal(await page.evaluate('1'), 'ok', 'ordinary ops still work');
    await assert.rejects(() => page.layerTree(), /no WKWebView found/, 'falls back to the host error, not a guard error');
    page.close();
  } finally { server.close(); }
});

test('a transport failure during the handshake fails loudly, not into silent no-guards', async () => {
  // Distinct from a legacy host: an exception means the connection is broken, and
  // folding it into "capabilities unknown" would disable every guard for the rest
  // of the session without a word. Simulated by dropping the socket on hello.
  const { server, port } = await startMock({ onEval: () => 'ok', dropOnHello: true });
  try {
    await assert.rejects(() => openPage(port), /bridge connection closed/);
  } finally { server.close(); }
});

test('a rejected page-helper injection fails connect() and closes the socket', async () => {
  // Left unchecked this returns a Page whose every locator then fails cryptically.
  const { server, state, port } = await startMock({
    onEval: (code) => { if (code.includes('window.__wvd =')) throw new Error('auth required'); return 'ok'; },
  });
  try {
    await assert.rejects(() => openPage(port), /bridge rejected the page helpers: .*auth required/);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(state.sockets.length, 0, 'the refused connection was closed, not leaked');
  } finally { server.close(); }
});

test('capabilities() reports moduleVersion and reuses the connect handshake', async () => {
  const { server, state, port } = await startMock({ onEval: () => 'ok', hello: { moduleVersion: '0.4.0' } });
  try {
    const page = await openPage(port);
    const caps = await page.capabilities();
    assert.equal(caps.moduleVersion, '0.4.0');
    assert.equal(caps.protocolVersion, 2);
    assert.ok(caps.ops.includes('layertree'));
    assert.equal(state.helloCount, 1, 'handshake taken once at connect, not re-requested');
    page.close();
  } finally { server.close(); }
});

test('page.on delivers console events to the subscriber', async () => {
  const { server, port, pushSink } = await startMock({ onEval: () => 'ok' });
  try {
    const page = await openPage(port);
    const got = [];
    const off = page.on('console', (ev) => got.push(ev));
    // Await delivery instead of sleeping a fixed 30ms — TCP delivery on a slow
    // CI runner can take longer, and a '*' waiter resolves exactly when the
    // LAST pushed frame has arrived (frames are ordered on one socket), so
    // everything before it has demonstrably been dispatched to listeners.
    let arrived = page.waitForEvent('*', (ev) => ev.t === 2, { timeout: 5000 });
    pushSink({ kind: 'console', t: 1, data: { level: 'warn', args: ['hi'] } });
    pushSink({ kind: 'net', t: 2, data: { url: '/x' } }); // wrong kind, must be ignored
    await arrived;
    off();
    arrived = page.waitForEvent('console', (ev) => ev.t === 3, { timeout: 5000 });
    pushSink({ kind: 'console', t: 3, data: { level: 'log', args: ['after-off'] } });
    await arrived; // a live waiter sees it — only the unsubscribed `off` handler must not
    assert.equal(got.length, 1, 'only the console event, and not after unsubscribe');
    assert.equal(got[0].data.args[0], 'hi');
    page.close();
  } finally { server.close(); }
});

test('waitForEvent matches an error event by predicate', async () => {
  const { server, port, pushSink } = await startMock({ onEval: () => 'ok' });
  try {
    const page = await openPage(port);
    const pending = page.waitForEvent('error', (ev) => ev.data.message.includes('boom'), { timeout: 1000 });
    pushSink({ kind: 'error', t: 1, data: { message: 'harmless' } });
    pushSink({ kind: 'error', t: 2, data: { message: 'kaboom!' } });
    const ev = await pending;
    assert.match(ev.data.message, /kaboom/);
    page.close();
  } finally { server.close(); }
});

test('captureStream streams frame events and returns the dir + count', async () => {
  const { server, port } = await startMock({ onEval: () => 'ok', onShotStream: () => 4 });
  try {
    const page = await openPage(port);
    const live = [];
    page.on('frame', (ev) => live.push(ev.data.path));
    const r = await page.captureStream({ fps: 24, durationMs: 100 });
    assert.equal(r.count, 4);
    assert.equal(r.frames.length, 4);
    assert.equal(r.dir, '/tmp/frames');
    assert.equal(live.length, 4, 'frame events delivered live to page.on(frame)');
    assert.match(r.frames[0].path, /frame-0\.png$/);
    page.close();
  } finally { server.close(); }
});

test('captureStream fails clearly when the host lacks shot_stream', async () => {
  const { server, port } = await startMock({
    onEval: () => 'ok',
    hello: { ops: ['hello', 'ping', 'auth', 'eval', 'bounds', 'shot', 'layerdebug', 'layertree', 'sink_replay'] },
  });
  try {
    const page = await openPage(port);
    await assert.rejects(() => page.captureStream(), /needs the "shot_stream" op/);
    page.close();
  } finally { server.close(); }
});

test('waitForEvent resolves on a navigation (reload) event', async () => {
  const { server, port, pushSink } = await startMock({ onEval: () => 'ok' });
  try {
    const page = await openPage(port);
    const pending = page.waitForEvent('navigation', { timeout: 1000 });
    pushSink({ kind: 'navigation', t: 1, data: { url: 'https://app.test/next', title: 'Next' } });
    const ev = await pending;
    assert.equal(ev.data.url, 'https://app.test/next');
    page.close();
  } finally { server.close(); }
});

test('readBig uses the native eval_big op when the host advertises it', async () => {
  const big = 'Z'.repeat(200000);
  const { server, port, state } = await startMock({ onEval: () => 'ok', onEvalBig: () => big });
  try {
    const page = await openPage(port);
    const out = await page.readBig('window.bigState');
    assert.equal(out, big, 'gets the full native result in one request');
    // PAGE_HELPERS defines W.bufInit, so match the fallback CALL (window.__wvd.bufInit(...)).
    assert.ok(!state.evals.some((c) => c.includes('__wvd.bufInit(')), 'did not fall back to the __wvd chunk loop');
    page.close();
  } finally { server.close(); }
});

test('readBig falls back to the __wvd chunk loop on a host without eval_big', async () => {
  const onEval = (code) => {
    if (code.includes('__wvd.bufInit(')) return 5;
    if (code.includes('__wvd.bufAt(')) return 'HELLO';
    return 'ok';
  };
  const { server, port, state } = await startMock({
    onEval,
    hello: { ops: ['hello', 'ping', 'auth', 'eval', 'bounds', 'shot', 'layerdebug', 'layertree', 'sink_replay'] }, // no eval_big
  });
  try {
    const page = await openPage(port);
    const out = await page.readBig('window.x');
    assert.equal(out, 'HELLO');
    assert.ok(state.evals.some((c) => c.includes('__wvd.bufInit(')), 'used the client-side chunk fallback');
    page.close();
  } finally { server.close(); }
});

test('waitForFunction polls a page expression until it is truthy', async () => {
  let n = 0;
  const onEval = (code) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('ready')) { n++; return n >= 3; } // false, false, true
    return 'ok';
  };
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await page.waitForFunction('window.ready', { timeout: 1000, interval: 10 });
    assert.ok(n >= 3, `polled until truthy (n=${n})`);
    page.close();
  } finally { server.close(); }
});

test('page.screenshot issues the shot op and returns the host path', async () => {
  const { server, state, port } = await startMock({ onEval: () => 'ok', onShot: (m) => ({ ok: true, path: m.path || '/tmp/auto.png' }) });
  try {
    const page = await openPage(port);
    const p1 = await page.screenshot();
    assert.equal(p1, '/tmp/auto.png');
    const p2 = await page.screenshot({ path: '/tmp/ui.png' });
    assert.equal(p2, '/tmp/ui.png');
    assert.equal(state.evals.length, 1, 'shot is a protocol op, not an eval (only the helper bundle was eval\'d)');
    page.close();
  } finally { server.close(); }
});

test('page.screenshot surfaces a shot failure as a thrown error', async () => {
  const { server, port } = await startMock({ onEval: () => 'ok', onShot: () => ({ ok: false, error: { code: 'SCREENSHOT_UNAVAILABLE', message: 'screenshot unavailable' } }) });
  try {
    const page = await openPage(port);
    await assert.rejects(() => page.screenshot(), /screenshot unavailable/);
    page.close();
  } finally { server.close(); }
});

test('page.capabilities returns the hello handshake', async () => {
  const { server, port } = await startMock({ onEval: () => 'ok' });
  try {
    const page = await openPage(port);
    const caps = await page.capabilities();
    assert.equal(caps.protocolVersion, 2);
    assert.equal(caps.platform, 'mac');
    assert.ok(caps.ops.includes('shot'));
    assert.equal(caps.screenshotAvailable, true);
    assert.equal(caps.authRequired, true);
    page.close();
  } finally { server.close(); }
});

test('page.screenshot forwards a clip rect to the shot op', async () => {
  let shotMsg = null;
  const { server, port } = await startMock({ onEval: () => 'ok', onShot: (m) => { shotMsg = m; return { ok: true, path: m.path || '/tmp/x.png' }; } });
  try {
    const page = await openPage(port);
    await page.screenshot({ path: '/tmp/ui.png', clip: { x: 10, y: 20, w: 100, h: 50 } });
    assert.deepEqual(shotMsg.rect, { x: 10, y: 20, w: 100, h: 50 });
    page.close();
  } finally { server.close(); }
});

const LAYER_TREE_FIXTURE = `(CALayer tree root
  (layer bounds [x: 0 y: 0 width: 1300 height: 1000])
  (layer position [x: 1 y: 1])
  (sublayers
    (
      (layer bounds [x: 0 y: 0 width: 398 height: 209])
      (layer anchorPoint [x: 0 y: 0]))
    (
      (layer bounds [x: -12 y: -12.5 width: 398 height: 209]))
    (
      (layer bounds [x: 0 y: 0 width: 26 height: 106]))))`;

test('page.layerDebug toggles the layerdebug op and page.layerTree returns the dump', async () => {
  const { server, port, state } = await startMock({
    onEval: () => 'ok',
    onLayerTree: () => ({ ok: true, text: LAYER_TREE_FIXTURE })
  });
  try {
    const page = await openPage(port);
    assert.equal(await page.layerDebug(true), true);
    assert.equal(state.layerDebug, true);
    await page.layerDebug(false);
    assert.equal(state.layerDebug, false);
    assert.equal(await page.layerTree(), LAYER_TREE_FIXTURE);
    page.close();
  } finally { server.close(); }
});

test('page.layerTree surfaces the no-webview error as a thrown error', async () => {
  const { server, port } = await startMock({ onEval: () => 'ok' });
  try {
    const page = await openPage(port);
    await assert.rejects(() => page.layerTree(), /no WKWebView found/);
    page.close();
  } finally { server.close(); }
});

test('parseLayerTree extracts every layer bounds entry, incl. negative/fractional', () => {
  const layers = parseLayerTree(LAYER_TREE_FIXTURE);
  assert.deepEqual(layers, [
    { x: 0, y: 0, width: 1300, height: 1000 },
    { x: 0, y: 0, width: 398, height: 209 },
    { x: -12, y: -12.5, width: 398, height: 209 },
    { x: 0, y: 0, width: 26, height: 106 }
  ]);
  assert.deepEqual(parseLayerTree(''), []);
  assert.deepEqual(parseLayerTree(null), []);
});

test('locator.screenshot crops to the element box', async () => {
  let shotMsg = null;
  const onEval = (code) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('resolveAll')) return found({ box: { x: 5, y: 6, w: 70, h: 80 } });
    return 'ok';
  };
  const { server, port } = await startMock({ onEval, onShot: (m) => { shotMsg = m; return { ok: true, path: '/tmp/el.png' }; } });
  try {
    const page = await openPage(port);
    const out = await page.locator('#panel').screenshot({ path: '/tmp/el.png' });
    assert.equal(out, '/tmp/el.png');
    assert.deepEqual(shotMsg.rect, { x: 5, y: 6, w: 70, h: 80 });
    page.close();
  } finally { server.close(); }
});

// ---- element-level actions ------------------------------------------------

// Records every non-probe action snippet; probe always reports actionable.
function actionMock(over) {
  const seen = [];
  const onEval = (code) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('resolveAll')) return found(over);
    seen.push(code); return 'ok';
  };
  return { onEval, seen };
}

test('hover waits for actionability then dispatches a pointer/mouse over-sequence', async () => {
  const { onEval, seen } = actionMock();
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await page.locator('.menu').hover();
    assert.ok(seen.some((c) => c.includes("'pointerover'") || c.includes("'mouseover'")), 'hover sequence issued');
    page.close();
  } finally { server.close(); }
});

test('dblclick dispatches the click sequence twice plus a dblclick', async () => {
  const { onEval, seen } = actionMock();
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await page.locator('button').dblclick();
    const code = seen.find((c) => c.includes("'dblclick'"));
    assert.ok(code, 'dblclick event issued');
    assert.equal((code.match(/'click'/g) || []).length, 1, 'click dispatched via mse() once in the loop body');
    page.close();
  } finally { server.close(); }
});

test('type sends per-character key events and value updates', async () => {
  const { onEval, seen } = actionMock();
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await page.locator('input').type('ab');
    const code = seen.find((c) => c.includes('keydown'));
    assert.ok(code, 'key events issued');
    assert.match(code, /"ab"/);
    assert.match(code, /getOwnPropertyDescriptor/); // React-safe value path for fields
    page.close();
  } finally { server.close(); }
});

test('press dispatches a single key without blurring (keeps focus)', async () => {
  const { onEval, seen } = actionMock();
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await page.locator('input').press('Enter');
    const code = seen.find((c) => c.includes('keydown'));
    assert.ok(code, 'key issued');
    assert.match(code, /"Enter"/);
    assert.ok(!code.includes('el.blur()'), 'press keeps focus (no blur)');
    page.close();
  } finally { server.close(); }
});

test('selectOption sends a <select> value/label matcher', async () => {
  const { onEval, seen } = actionMock();
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await page.locator('select').selectOption('Tenor');
    const code = seen.find((c) => c.includes('el.options'));
    assert.ok(code, 'select snippet issued');
    assert.match(code, /"Tenor"/);
    page.close();
  } finally { server.close(); }
});

test('check / uncheck send a checkbox toggle snippet', async () => {
  const { onEval, seen } = actionMock();
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await page.locator('#agree').check();
    await page.locator('#agree').uncheck();
    const codes = seen.filter((c) => c.includes("el.type !== 'checkbox'"));
    assert.equal(codes.length, 2, 'one snippet per check/uncheck');
    assert.ok(codes.some((c) => c.includes('if (!el.checked) el.click();')), 'check toggles on when off');
    assert.ok(codes.some((c) => c.includes('if (el.checked) el.click();')), 'uncheck toggles off when on');
    page.close();
  } finally { server.close(); }
});

test('focus sends el.focus()', async () => {
  const { onEval, seen } = actionMock();
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await page.locator('input').focus();
    assert.ok(seen.some((c) => c.includes('el.focus()')), 'focus snippet issued');
    page.close();
  } finally { server.close(); }
});

// ---- expect extensions ----------------------------------------------------

test('expect(locator).toHaveValue polls the input value', async () => {
  let probes = 0;
  const onEval = (code) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('resolveAll')) { probes++; return found({ value: probes >= 2 ? '128' : '' }); }
    return 'ok';
  };
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await expect(page.locator('input#bpm')).toHaveValue('128', { timeout: 1000 });
    assert.ok(probes >= 2, `polled until value matched (probes=${probes})`);
    page.close();
  } finally { server.close(); }
});

test('expect(locator).toBeChecked reads the checked flag', async () => {
  const { server, port } = await startMock({ onEval: (c) => (c.includes('resolveAll') ? found({ checked: true }) : 'ok') });
  try {
    const page = await openPage(port);
    await expect(page.locator('#agree')).toBeChecked({ timeout: 500 });
    page.close();
  } finally { server.close(); }
});

test('expect(locator).not inverts the matcher', async () => {
  const { server, port } = await startMock({ onEval: (c) => (c.includes('resolveAll') ? found({ visible: false }) : 'ok') });
  try {
    const page = await openPage(port);
    await expect(page.locator('.hidden')).not.toBeVisible({ timeout: 500 });
    await assert.rejects(() => expect(page.locator('.hidden')).toBeVisible({ timeout: 120 }), /not ready for "toBeVisible"/);
    page.close();
  } finally { server.close(); }
});

// ---- expect.poll (value-level, no DOM) ------------------------------------

test('expect.poll retries fn until the matcher holds', async () => {
  let n = 0;
  await expect.poll(() => ++n, { timeout: 1000, interval: 5 }).toBe(3);
  assert.equal(n, 3);
});

test('expect.poll supports comparison matchers and .not', async () => {
  let n = 0;
  await expect.poll(() => (n += 2), { timeout: 1000, interval: 5 }).toBeGreaterThanOrEqual(6);
  assert.ok(n >= 6);
  await expect.poll(() => 'ready', { timeout: 200, interval: 5 }).toContain('read');
  await expect.poll(() => 5, { timeout: 200, interval: 5 }).not.toBe(4);
});

test('expect.poll rejects with the last value when it never matches', async () => {
  await assert.rejects(
    () => expect.poll(() => 1, { timeout: 120, interval: 10 }).toBe(2),
    /expect\.poll toBe\(2\) not met within 120ms \(last=1\)/,
  );
});

test('expect.poll treats a throwing fn as not-yet', async () => {
  let n = 0;
  await expect.poll(() => { if (++n < 3) throw new Error('not ready'); return 'ok'; }, { timeout: 1000, interval: 5 }).toBe('ok');
  assert.equal(n, 3);
});

// ---- settle primitives (page.poll / page.pollStable) ------------------------

test('page.poll returns the value once pred holds, without throwing', async () => {
  let reads = 0;
  const onEval = (code) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('JSON.stringify((\nwindow.someCounter\n)')) return String(++reads);
    return 'ok';
  };
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    const v = await page.poll('window.someCounter', (n) => n >= 3, { timeout: 1000, interval: 5 });
    assert.equal(v, 3);
    assert.ok(reads >= 3, `re-evaluated until pred held (reads=${reads})`);
  } finally { server.close(); }
});

test('page.poll returns the LAST value on timeout (caller asserts on it)', async () => {
  const onEval = (code) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('JSON.stringify(')) return '7';
    return 'ok';
  };
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    const v = await page.poll('window.x', (n) => n === 99, { timeout: 80, interval: 10 });
    assert.equal(v, 7, 'timeout surfaces the real last value, not an exception');
  } finally { server.close(); }
});

test('page.pollStable waits until consecutive reads settle on one value', async () => {
  // Value ramps 1,2,3 then stays at 4 — pollStable must skip the mid-ramp reads.
  const ramp = [1, 2, 3, 4, 4, 4, 4, 4, 4, 4];
  let i = 0;
  const onEval = (code) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('JSON.stringify(')) return String(ramp[Math.min(i++, ramp.length - 1)]);
    return 'ok';
  };
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    const v = await page.pollStable('window.ramping', { timeout: 2000, interval: 5, settles: 2 });
    assert.equal(v, 4, 'returned the settled value, not a mid-ramp one');
    assert.ok(i >= 6, `kept reading until stable (reads=${i})`);
  } finally { server.close(); }
});

// ---- render-perf probe -------------------------------------------------------

test('measureRenderPerf installs the probe, then returns parsed stats (motion via selector)', async () => {
  const stats = { durMs: 500, commitsPerSec: 12, p50gap: 8, p95gap: 12, p99gap: 30, maxGap: 41,
    framesOver24: 2, framesOver50: 0, measuredHz: 120, frameBudgetMs: 8.33,
    framesDroppedRel: 3, framesDropped2x: 1, p99Frames: 3.6, motion: true };
  const chunk = chunkResponder(() => JSON.stringify(stats));
  let installed = 0;
  const onEval = (code, state, ctx) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('__wvdPerfProbe=J')) { installed++; assert.ok(code.includes('.knob path'), 'motionSelector reached the probe'); return 1; }
    const c = chunk(code, state, ctx); if (c !== undefined) return c;
    return 'ok';
  };
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    const r = await page.measureRenderPerf({ durationMs: 10, motionSelector: '.knob path' });
    assert.equal(installed, 1, 'probe installed once');
    assert.deepEqual(r, stats);
  } finally { server.close(); }
});

// ---- activateApp -------------------------------------------------------------

test('activateApp resolves false without an app name (and off-macOS)', async () => {
  assert.equal(await activateApp(''), false);
  assert.equal(await activateApp(undefined), false);
});

// ---- quality-review regressions ------------------------------------------------

test('mock ops mirror the C++ kOpTable (the mock cannot drift from the host)', () => {
  const cpp = fs.readFileSync(new URL('../juce_webview_driver/detail/WebViewDriver.cpp', import.meta.url), 'utf8');
  // Parse `{ "opname", &Impl::handler }` entries from the table definition, sized or
  // not; platform-gated entries (#if around a row) still count — compare the full table.
  const at = cpp.search(/kOpTable\s*\[\s*\d*\s*\]\s*=?\s*\{/);
  assert.ok(at >= 0, 'kOpTable definition found');
  const body = cpp.slice(at, cpp.indexOf('};', at));
  const ops = [...body.matchAll(/\{\s*"([a-z_]+)"\s*,/g)].map((m) => m[1]);
  assert.ok(ops.length >= 5, `parsed the op table (${ops.join(', ')})`);
  assert.deepEqual([...ops].sort(), [...DEFAULT_OPS].sort());
});

test('pointer actions scroll the target into view inside the actionability probe', async () => {
  const probes = [];
  const onEval = (code) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('resolveAll')) { probes.push(code); return found({ editable: true }); }
    return 'ok';
  };
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    for (const act of ['click', 'hover', 'dblclick']) {
      probes.length = 0;
      await page.locator('#far')[act]();
      assert.ok(probes.length && probes.every((c) => c.includes('__wvd.revealAt(el, pos)')), `${act} probes scroll`);
    }
    probes.length = 0;
    await page.locator('#far').fill('x');
    assert.ok(!probes.some((c) => c.includes('__wvd.revealAt(el, pos)')), 'non-pointer probes do not scroll');
  } finally { server.close(); }
});

// A minimal DOM for vmPage: enough for the real probe + pointer-action code to run.
// Elements record the pointer/mouse events dispatched on them (type + client point).
function domPage({ elements, elementFromPoint, viewport = { w: 800, h: 600 }, body, documentElement }) {
  class MouseEvent { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } }
  class PointerEvent extends MouseEvent {}
  const document = { querySelectorAll: (sel) => elements[sel] || [], elementFromPoint, getElementById: () => null, body, documentElement };
  return vmPage({ document, getComputedStyle: (n) => n._style, MouseEvent, PointerEvent,
                  innerWidth: viewport.w, innerHeight: viewport.h });
}
function domEl(name, rect, { style = {}, ...props } = {}) {
  const e = {
    name, tagName: 'BUTTON', textContent: name, events: [], getAttribute: () => null,
    getBoundingClientRect: () => ({ x: rect.x, y: rect.y, left: rect.x, top: rect.y, width: rect.w, height: rect.h }),
    dispatchEvent(ev) { e.events.push({ type: ev.type, x: ev.clientX, y: ev.clientY }); return true; },
    ...props,
  };
  e.contains = props.contains || ((o) => o === e);
  e._style = { display: 'block', visibility: 'visible', opacity: '1', ...style };
  return e;
}
const inRect = (r, x, y) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;

test('click reveals a target clipped by a nested scroll container and clicks it where it is visible', async () => {
  // The row's box is inside the viewport, but its overflow:auto container clips it.
  const box = { x: 0, y: 0, w: 200, h: 100 };
  const rowRect = { x: 0, y: 300, w: 200, h: 20 };
  const body = domEl('body', { x: 0, y: 0, w: 800, h: 600 });
  const scroller = domEl('scroller', box, { style: { overflowY: 'auto' }, parentNode: body });
  const scrolls = [];
  const row = domEl('row', rowRect, { parentNode: scroller,
    scrollIntoView: (o) => { scrolls.push(o.block); rowRect.y = 70; } });
  scroller.contains = (o) => o === scroller || o === row;
  body.contains = (o) => o === body || o === scroller || o === row;
  const { onEval } = domPage({ elements: { '#row': [row] },
    elementFromPoint: (x, y) => (inRect(box, x, y) ? (inRect(rowRect, x, y) ? row : scroller) : body) });
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await page.locator('#row').click({ timeout: 500 });
    assert.deepEqual(scrolls, ['nearest'], 'scrolled once, into the container');
    const clicks = row.events.filter((e) => e.type === 'click');
    assert.equal(clicks.length, 1, 'the row itself got the click');
    assert.ok(inRect({ x: 0, y: 70, w: 200, h: 20 }, clicks[0].x, clicks[0].y), `at a visible point (${clicks[0].x},${clicks[0].y})`);
    assert.equal(scroller.events.length + body.events.length, 0, 'nothing else was clicked');
  } finally { server.close(); }
});

test('click prefers the target over an ancestor under a probe point (a clipped button under a parent overlay)', async () => {
  // A 100 px button in a 60 px overflow:hidden scroller: visible at x 0..60.
  // Its parent's overlay (a ::before, say) covers x 0..40 of it; the button
  // itself is on top at x 40..60. The centre of the visible part (30, 20) lands
  // on the parent, which counts as a hit only when no probe reaches the button:
  // the click must reach the button, as it did in 0.8.1 (at the box centre).
  const body = domEl('body', { x: 0, y: 0, w: 800, h: 600 });
  const box = { x: 0, y: 0, w: 60, h: 100 };
  const scroller = domEl('scroller', box, { style: { overflowX: 'hidden', overflowY: 'hidden' }, parentNode: body });
  const btnRect = { x: 0, y: 0, w: 100, h: 40 };
  const wrap = domEl('wrap', { x: 0, y: 0, w: 100, h: 40 }, { parentNode: scroller });
  const button = domEl('button', btnRect, { parentNode: wrap });
  wrap.contains = (o) => o === wrap || o === button;
  scroller.contains = (o) => o === scroller || o === wrap || o === button;
  body.contains = (o) => o === body || o === scroller || o === wrap || o === button;
  const { onEval } = domPage({ elements: { '#btn': [button] }, body,
    elementFromPoint: (x, y) => (!inRect(box, x, y) ? body : !inRect(btnRect, x, y) ? scroller : x < 40 ? wrap : button) });
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await page.locator('#btn').click({ timeout: 500 });
    const clicks = button.events.filter((e) => e.type === 'click');
    assert.equal(clicks.length, 1, `the button's own click handler fires (wrap got ${JSON.stringify(wrap.events.map((e) => e.type))})`);
    assert.ok(clicks[0].x >= 40 && clicks[0].x < 60, `at a point where the button is on top (${clicks[0].x},${clicks[0].y})`);
    assert.equal(wrap.events.length + scroller.events.length + body.events.length, 0, 'nothing else was clicked');
  } finally { server.close(); }
});

// The nested-scroller fixture of the click test above, with scroll offsets tracked.
function clippedRowPage() {
  const box = { x: 0, y: 0, w: 200, h: 100 };
  const rowRect = { x: 0, y: 300, w: 200, h: 20 };
  const body = domEl('body', { x: 0, y: 0, w: 800, h: 600 });
  const scroller = domEl('scroller', box, { style: { overflowY: 'auto' }, parentNode: body, scrollTop: 0 });
  const scrolls = [];
  const row = domEl('row', rowRect, { parentNode: scroller,
    scrollIntoView: (o) => { scrolls.push(o.block); scroller.scrollTop += rowRect.y - 70; rowRect.y = 70; } });
  scroller.contains = (o) => o === scroller || o === row;
  body.contains = (o) => o === body || o === scroller || o === row;
  const overlay = domEl('overlay', box);
  const page = { blocked: false };
  const { onEval } = domPage({ elements: { '#row': [row] },
    elementFromPoint: (x, y) => (page.blocked ? overlay : inRect(box, x, y) ? (inRect(rowRect, x, y) ? row : scroller) : body) });
  return Object.assign(page, { onEval, row, rowRect, scroller, overlay, body, scrolls });
}

test('click scrolls a body that is its own scroll container', async () => {
  // html { overflow: hidden } + body { overflow: auto; height: 200px }.
  const html = domEl('html', { x: 0, y: 0, w: 800, h: 600 }, { style: { overflowX: 'hidden', overflowY: 'hidden' } });
  const bodyBox = { x: 0, y: 0, w: 800, h: 200 };
  const body = domEl('body', bodyBox, { style: { overflowX: 'auto', overflowY: 'auto' }, parentNode: html, scrollTop: 0 });
  const rowRect = { x: 0, y: 400, w: 100, h: 20 };
  const row = domEl('row', rowRect, { parentNode: body,
    scrollIntoView: () => { body.scrollTop += rowRect.y - 150; rowRect.y = 150; } });
  body.contains = (o) => o === body || o === row;
  const { onEval } = domPage({ elements: { '#row': [row] }, body, documentElement: html,
    elementFromPoint: (x, y) => (inRect(bodyBox, x, y) ? (inRect(rowRect, x, y) ? row : body) : html) });
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await page.locator('#row').click({ timeout: 500 });
    assert.equal(body.scrollTop, 250, 'the body scrolled');
    assert.equal(row.events.filter((e) => e.type === 'click').length, 1, 'the row got the click');
    assert.equal(body.events.length + html.events.length, 0);
  } finally { server.close(); }
});

test('read-only locator calls never scroll a clipped target', async () => {
  const f = clippedRowPage();
  const { server, port } = await startMock({ onEval: f.onEval });
  try {
    const page = await openPage(port);
    const loc = page.locator('#row');
    assert.equal(await loc.isVisible(), true);
    assert.equal(await loc.count(), 1);
    assert.equal(await loc.textContent(), 'row');
    await expect(loc).toBeVisible({ timeout: 300 });
    await expect(loc).toHaveCount(1, { timeout: 300 });
    assert.deepEqual(f.scrolls, [], 'no scrollIntoView call');
    assert.equal(f.scroller.scrollTop, 0, 'scroll offset unchanged');
    assert.equal(f.rowRect.y, 300, 'the row did not move');
    await loc.click({ timeout: 500 });
    assert.deepEqual(f.scrolls, ['nearest'], 'only the action scrolled');
  } finally { server.close(); }
});

test('a click whose hit point vanishes before dispatch waits and retries; force dispatches directly', async () => {
  const f = clippedRowPage();
  let dispatches = 0;
  // The first dispatch finds an overlay over the row (a re-render between the probe
  // and the dispatch); it clears again right after.
  const onEval = (code, state, ctx) => {
    const action = code.includes("mse('click'");
    if (action && ++dispatches === 1) { f.blocked = true; try { return f.onEval(code, state, ctx); } finally { f.blocked = false; } }
    return f.onEval(code, state, ctx);
  };
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await page.locator('#row').click({ timeout: 1000 });
    assert.equal(dispatches, 2, 'retried once');
    assert.equal(f.overlay.events.length, 0, 'the overlay got nothing');
    assert.equal(f.row.events.filter((e) => e.type === 'click').length, 1, 'the row got exactly one click');

    // Covered for good: an ordinary click times out, force still dispatches on the row.
    f.blocked = true;
    await assert.rejects(() => page.locator('#row').click({ timeout: 200 }), /not ready for "click"/);
    f.row.events.length = 0;
    await page.locator('#row').click({ force: true, timeout: 300 });
    assert.equal(f.row.events.filter((e) => e.type === 'click').length, 1, 'force reached the row');
    assert.equal(f.overlay.events.length, 0);
  } finally { server.close(); }
});

test('pointer actions dispatch at the verified hit point, not the centre', async () => {
  // A small occluder covers only the centre; a quarter point reaches the target.
  const target = domEl('target', { x: 0, y: 0, w: 100, h: 100 });
  const dot = domEl('dot', { x: 45, y: 45, w: 10, h: 10 });
  const { onEval } = domPage({ elements: { '#t': [target] },
    elementFromPoint: (x, y) => (x === 50 && y === 50 ? dot : target) });
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    for (const act of ['click', 'hover', 'dblclick']) {
      target.events.length = 0;
      await page.locator('#t')[act]({ timeout: 500 });
      assert.ok(target.events.length > 0, `${act} reached the target`);
      assert.ok(target.events.every((e) => e.x === 25 && e.y === 25), `${act} at the hit point`);
    }
    assert.equal(dot.events.length, 0, 'the occluder got nothing');
  } finally { server.close(); }
});

test('evaluate resolves undefined when the host reply carries no result', async () => {
  // A host answers a top-level `undefined` value with { ok: true } and no `result`.
  const { server, port } = await startMock({ onEval: (code) => (code === 'void 0' ? undefined : 'ok') });
  try {
    const page = await openPage(port);
    assert.equal(await page.evaluate('void 0', { timeoutMs: 500 }), undefined);
    assert.equal(await page.evaluate('1'), 'ok', 'the connection stays usable');
  } finally { server.close(); }
});

test('poll / pollStable / readBig parenthesize the expression (a || b stays valid JS)', async () => {
  const { ctx, onEval } = vmPage({ a: 0, b: 'B' });
  for (const ops of [DEFAULT_OPS, DEFAULT_OPS.filter((o) => o !== 'eval_big')]) {
    const { server, port } = await startMock({ onEval, hello: { ops } });
    try {
      const page = await openPage(port);
      assert.equal(await page.poll('a || b', (v) => v === 'B', { timeout: 200 }), 'B');
      assert.equal(await page.pollStable('a || b', { timeout: 200, interval: 5 }), 'B');
      assert.equal(await page.readBig('a || b'), 'B', `readBig via ${ops.includes('eval_big') ? 'eval_big' : 'fallback'}`);
      ctx.fn = () => 1;
      assert.equal(await page.poll('fn', () => true), null, 'an unserializable value reads as null, not a hung eval');
    } finally { server.close(); }
  }
});

test('poll / pollStable / readBig tolerate a trailing // comment in the expression', async () => {
  const { onEval } = vmPage({ x: 'X' });
  for (const ops of [DEFAULT_OPS, DEFAULT_OPS.filter((o) => o !== 'eval_big')]) {
    const { server, port } = await startMock({ onEval, hello: { ops } });
    try {
      const page = await openPage(port);
      const via = ops.includes('eval_big') ? 'eval_big' : 'fallback';
      assert.equal(await page.readBig('x // c'), 'X', `readBig via ${via}`);
      assert.equal(await page.poll('x // c', (v) => v === 'X', { timeout: 200 }), 'X', `poll (${via})`);
      assert.equal(await page.pollStable('x // c', { timeout: 200, interval: 5 }), 'X', `pollStable (${via})`);
    } finally { server.close(); }
  }
});

test('readBig: host value contract + surrogate-safe chunking, identical on both paths', async () => {
  const emoji = 'ab\u{1F600}cd\u{1F680}\u{1F680}e';
  const cases = [
    ['null', ''], ['undefined', ''], ['({ x: 1, y: [2] })', '{"x":1,"y":[2]}'], ['(() => 1)', ''],
    ['42', '42'], ['"plain"', 'plain'], ['emoji', emoji],
  ];
  for (const native of [true, false]) {
    const { ctx, onEval } = vmPage({ emoji });
    const { server, port } = await startMock({
      onEval, bigChunk: 3, hello: { ops: native ? DEFAULT_OPS : DEFAULT_OPS.filter((o) => o !== 'eval_big') },
    });
    try {
      const page = await openPage(port);
      for (const [expr, want] of cases) {
        // chunk:3 puts a slice boundary right after 'ab' + a high surrogate.
        assert.equal(await page.readBig(expr, { chunk: 3 }), want, `${native ? 'eval_big' : 'fallback'}: ${expr}`);
      }
      assert.ok(await until(() => Object.keys(ctx.__wvd._buf).length === 0), 'fallback buffers are freed after each read');
    } finally { server.close(); }
  }
});

test('readBig fallback reads are keyed: concurrent reads do not clobber each other', async () => {
  const { onEval } = vmPage({ one: 'A'.repeat(50), two: 'B'.repeat(70) });
  const { server, port } = await startMock({ onEval, hello: { ops: DEFAULT_OPS.filter((o) => o !== 'eval_big') } });
  try {
    const page = await openPage(port);
    const [x, y] = await Promise.all([page.readBig('one', { chunk: 7 }), page.readBig('two', { chunk: 7 })]);
    assert.equal(x, 'A'.repeat(50));
    assert.equal(y, 'B'.repeat(70));
  } finally { server.close(); }
});

test('after a page reload wipes window.__wvd, the helpers self-heal (re-inject + retry)', async () => {
  const emitted = [];
  const { ctx, onEval } = vmPage({ __JUCE__: { backend: { emitEvent: (n, p) => emitted.push(p.name), addEventListener() {} } } });
  const { server, state, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    vm.runInContext("delete window.__wvd", ctx); // simulate a reload
    assert.equal(await page.fireBackend('doThing'), true);
    assert.deepEqual(emitted, ['doThing']);
    assert.equal(state.evals.filter((c) => c.includes('window.__wvd = W')).length, 2, 're-injected exactly once');
    vm.runInContext("delete window.__wvd", ctx);
    assert.equal(await page.readBig('"after reload"'), 'after reload');
  } finally { server.close(); }
});

test('an older helper bundle on the page (a 0.8.x client injected it after a reload) is upgraded before use', async () => {
  // 0.8.x bundles carry no version stamp and lack the helpers this client calls
  // (stateAt, revealAt, ...): using them as they are would throw in the page.
  const emitted = [];
  const { ctx, onEval } = vmPage({ __JUCE__: { backend: { emitEvent: (n, p) => emitted.push(p.name), addEventListener() {} } } });
  const { server, state, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    const injections = () => state.evals.filter((c) => c.includes('window.__wvd = W')).length;
    assert.equal(injections(), 1);
    const stamp = vm.runInContext('window.__wvd.v', ctx);
    assert.equal(typeof stamp, 'number');
    // What a 0.8.x client leaves behind: no stamp, the old names only.
    vm.runInContext('window.__wvd = { fire: window.__wvd.fire, resolveAll: window.__wvd.resolveAll }', ctx);
    assert.equal(await page.fireBackend('doThing'), true);
    assert.deepEqual(emitted, ['doThing']);
    assert.equal(injections(), 2, 're-injected once');
    assert.equal(vm.runInContext('window.__wvd.v', ctx), stamp);
    assert.equal(vm.runInContext('typeof window.__wvd.stateAt', ctx), 'function');
    // An older stamp is upgraded too; a newer one (a newer client's bundle) is used as it is.
    vm.runInContext(`window.__wvd.v = ${stamp - 1}`, ctx);
    await page.fireBackend('again');
    assert.equal(injections(), 3);
    vm.runInContext(`window.__wvd.v = ${stamp + 1}`, ctx);
    await page.fireBackend('newer');
    assert.equal(injections(), 3);
    assert.deepEqual(emitted, ['doThing', 'again', 'newer']);
  } finally { server.close(); }
});

test('a request after the connection closed rejects immediately', async () => {
  const { server, state, port } = await startMock({ onEval: () => 'ok' });
  try {
    const page = await openPage(port);
    for (const s of state.sockets) s.destroy();
    await page.waitForEvent('*', { timeout: 2000 }).catch(() => {}); // settles once the close lands
    const t0 = Date.now();
    await assert.rejects(() => page.evaluate('1'), /closed/);
    assert.ok(Date.now() - t0 < 500, 'no 15 s request timeout');
    const p2 = await openPage(port);
    p2.close();
    await assert.rejects(() => p2.evaluate('1'), /closed/);
  } finally { server.close(); }
});

test('waitForEvent / waitForResponse / captureStream reject when the connection closes', async () => {
  const { server, state, port } = await startMock({
    onEval: () => 'ok',
    onShotStream: (_m, st) => { for (const s of st.sockets) s.destroy(); return 0; },
  });
  try {
    let page = await openPage(port);
    const ev = page.waitForEvent('net', { timeout: 10000 });
    const resp = page.waitForResponse('/x', { timeout: 10000 });
    const t0 = Date.now();
    for (const s of state.sockets) s.destroy();
    await assert.rejects(ev, /aborted/);
    await assert.rejects(resp, /aborted/);
    assert.ok(Date.now() - t0 < 2000, 'rejected on close, not on timeout');
    page = await openPage(port);
    await assert.rejects(() => page.captureStream({ durationMs: 50, timeout: 10000 }), /closed/);
  } finally { server.close(); }
});

test('an unparseable reply fails its own request instead of timing out', async () => {
  const onEval = (code) => (code === 'garbage' ? { __raw: '{"id":$ID,"ok":tru' } : 'ok');
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    const t0 = Date.now();
    await assert.rejects(() => page.evaluate('garbage'), /unparseable/);
    assert.ok(Date.now() - t0 < 1000);
    assert.equal(await page.evaluate('1'), 'ok', 'the connection stays usable');
  } finally { server.close(); }
});

test('onJsonLines: reassembles split lines, surfaces bad lines, caps line length', () => {
  const sock = new EventEmitter();
  let destroyed = null;
  sock.destroy = (e) => { destroyed = e; };
  const got = [], errs = [];
  onJsonLines(sock, (m) => got.push(m), { onError: (e) => errs.push(e), maxLineLength: 64 });
  const wire = Buffer.from('{"id":1,"v":"café"}\n\n{"id":2,"v":"x"}\n{"id":3,"v":nope}\n');
  for (let i = 0; i < wire.length; i++) sock.emit('data', wire.subarray(i, i + 1)); // byte-by-byte
  assert.deepEqual(got, [{ id: 1, v: 'café' }, { id: 2, v: 'x' }]);
  assert.equal(errs.length, 1);
  assert.equal(errs[0].id, 3, 'the reply id is recovered from the bad line');
  sock.emit('data', Buffer.from('x'.repeat(65)));
  assert.equal(errs.length, 2);
  assert.match(errs[1].message, /exceeds 64/);
  assert.ok(destroyed, 'socket destroyed on an over-long line');
  sock.emit('data', Buffer.from('{"id":4}\n'));
  assert.equal(got.length, 2, 'nothing delivered after the reader gave up');

  // Without onError, a bad line is skipped (historical behaviour for callers).
  const s2 = new EventEmitter(); const got2 = [];
  onJsonLines(s2, (m) => got2.push(m));
  s2.emit('data', Buffer.from('not json\n{"ok":true}\n'));
  assert.deepEqual(got2, [{ ok: true }]);
});

test('loadDiscovery: a preferred port never falls back to another instance', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-disc-'));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home; process.env.USERPROFILE = home;
  try {
    const d = path.join(home, '.juce_webview_driver.d');
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, '9001.json'), JSON.stringify({ port: 9001, token: 'A', pid: process.pid }));
    fs.writeFileSync(path.join(home, '.juce_webview_driver.json'), JSON.stringify({ port: 9100, token: 'LEGACY' }));
    assert.equal(loadDiscovery(9001).token, 'A');
    assert.deepEqual(loadDiscovery(9002), {}, 'unregistered port -> {} (not instance 9001, not the legacy file)');
    assert.equal(loadDiscovery(9100).token, 'LEGACY', 'the legacy file still serves its own port');
    assert.equal(loadDiscovery().token, 'A', 'no preference -> lowest live instance');
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('listInstances skips records whose host process is gone', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-disc-'));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home; process.env.USERPROFILE = home;
  try {
    const deadPid = spawnSync(process.execPath, ['-e', '']).pid; // exited by the time spawnSync returns
    const d = path.join(home, '.juce_webview_driver.d');
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, '9001.json'), JSON.stringify({ port: 9001, token: 'STALE', pid: deadPid }));
    fs.writeFileSync(path.join(d, '9002.json'), JSON.stringify({ port: 9002, token: 'LIVE', pid: process.pid }));
    fs.writeFileSync(path.join(d, '9003.json'), JSON.stringify({ port: 9003, token: 'OLD' })); // no pid: older host, kept
    assert.deepEqual(listInstances().map((i) => i.port), [9002, 9003]);
    assert.equal(loadDiscovery().token, 'LIVE', 'the stale lower port is not picked first');
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('toHaveText / toHaveValue with a /g or /y RegExp do not flake via lastIndex', async () => {
  const { server, port } = await startMock({ onEval: (c) => (c.includes('resolveAll') ? found({ text: 'Ready', value: '128' }) : 'ok') });
  try {
    const page = await openPage(port);
    const re = /Ready/g;
    // With a shared lastIndex, every other test() fails, so .not would "pass".
    await assert.rejects(() => expect(page.locator('.s')).not.toHaveText(re, { timeout: 150 }), /not\.toHaveText/);
    await expect(page.locator('.s')).toHaveText(re, { timeout: 150 });
    await assert.rejects(() => expect(page.locator('input')).not.toHaveValue(/128/y, { timeout: 150 }), /not\.toHaveValue/);
    assert.equal(re.lastIndex, 0, 'the caller\'s RegExp is untouched');
  } finally { server.close(); }
});

test('type() accepts a number', async () => {
  const { onEval, seen } = actionMock();
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await page.locator('input').type(42);
    const code = seen.find((c) => c.includes('keydown'));
    assert.match(code, /const text = "42";/);
    assert.doesNotThrow(() => new vm.Script(code));
  } finally { server.close(); }
});

test('locator waits honor their timeout even when the host stalls a probe', async () => {
  const onEval = (code) => (code.includes('window.__wvd =') ? 'ok' : code.includes('resolveAll') ? HANG : 'ok');
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    const t0 = Date.now();
    await assert.rejects(() => page.locator('#x').click({ timeout: 300 }), /not ready for "click" within 300ms/);
    assert.ok(Date.now() - t0 < 2000, `bounded by the locator timeout (took ${Date.now() - t0}ms), not the 15 s request timeout`);
  } finally { server.close(); }
});

test('drag always releases (mouseup) even when a move fails', async () => {
  const seen = [];
  const onEval = (code) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('resolveAll')) return found();
    if (code.includes("MouseEvent('mousemove'")) throw new Error('move blew up');
    seen.push(code); return 'ok';
  };
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await assert.rejects(() => page.locator('.knob').drag({ dy: 10, steps: 2, settleMs: 0, stepMs: 0 }), /move blew up/);
    assert.ok(seen.some((c) => c.includes("MouseEvent('mouseup'")), 'mouseup still sent');
  } finally { server.close(); }
});

test('backend() fails fast when a reload drops the pending call record', async () => {
  const onEval = (code) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('__wvd.invoke(')) return 700;
    if (code.includes('__wvd.callDone(')) return -1;
    return 'ok';
  };
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port, { backendTimeoutMs: 5000 });
    const t0 = Date.now();
    await assert.rejects(() => page.backend('fn'), /lost: the page reloaded/);
    assert.ok(Date.now() - t0 < 1000);
  } finally { server.close(); }
});

test('measureRenderPerf: never stacks DevTools-hook wrappers and auto-stops page-side', async () => {
  const installs = [];
  const stats = { durMs: 1 };
  const chunk = chunkResponder(() => JSON.stringify(stats));
  const onEval = (code, state, ctx) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('__wvdPerfProbe=J')) { installs.push(code); return 1; }
    const c = chunk(code, state, ctx); if (c !== undefined) return c;
    return 'ok';
  };
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await page.measureRenderPerf({ durationMs: 1 });
    await page.measureRenderPerf({ durationMs: 1 });
  } finally { server.close(); }

  let now = 0; const frames = [];
  const orig = function orig() { return 'orig'; };
  const hook = { onCommitFiberRoot: orig };
  const ctx = vm.createContext({ performance: { now: () => now }, requestAnimationFrame: (f) => frames.push(f), __REACT_DEVTOOLS_GLOBAL_HOOK__: hook });
  ctx.window = ctx;
  vm.runInContext(installs[0], ctx);
  const first = ctx.__wvdPerfProbe;
  // Simulate a stale wrapper left behind (e.g. a crashed client) before the next run.
  vm.runInContext(installs[1], ctx);
  assert.equal(first.running, false, 'the earlier probe was stopped');
  assert.equal(hook.onCommitFiberRoot.__wvdOrig, orig, 'wraps the ORIGINAL hook, not the previous wrapper');
  assert.equal(hook.onCommitFiberRoot(), 'orig');
  const J = ctx.__wvdPerfProbe;
  assert.equal(J.commits, 1);
  now = J.maxMs + 1; // nobody came back to read it
  frames.at(-1)();
  assert.equal(J.running, false, 'auto-stopped after maxMs');
  assert.equal(hook.onCommitFiberRoot, orig, 'hook restored on auto-stop');
});

test('getByTestId quotes the id as a CSS string; press derives KeyboardEvent.code', async () => {
  const { onEval, seen } = actionMock();
  const probes = [];
  const { server, port } = await startMock({ onEval: (c) => { if (c.includes('resolveAll')) probes.push(c); return onEval(c); } });
  try {
    const page = await openPage(port);
    await page.getByTestId('a"b\\c').isVisible();
    assert.ok(probes.some((c) => c.includes(JSON.stringify('[data-testid="a\\"b\\\\c"]'))), 'quote + backslash escaped');
    for (const [key, code] of [['a', 'KeyA'], ['Z', 'KeyZ'], ['1', 'Digit1'], ['Enter', 'Enter'], [' ', 'Space'], ['Shift', 'ShiftLeft'], ['/', 'Slash']]) {
      seen.length = 0;
      await page.locator('input').press(key);
      assert.ok(seen.some((c) => c.includes(`code: ${JSON.stringify(code)}`)), `${JSON.stringify(key)} -> ${code}`);
    }
  } finally { server.close(); }
});

// ---- evaluateAsync / fetchResource ----------------------------------------------
// The mock plays the page side of the async slot: asyncStart registers the
// promise, asyncPoll reports 0 pending / 1 resolved / 2 rejected / -1 gone, and the
// value comes back through eval_big (asyncValue: '' for undefined, else JSON text).
/** Wait (briefly) for a condition the client reaches without awaiting it,
 *  such as the fire-and-forget slot cleanup. */
async function until(cond, ms = 1000) {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) return false; await new Promise((r) => setTimeout(r, 5)); }
  return true;
}

function asyncMock({ polls = [1], value = '""', error = 'Error: boom', onPoll } = {}) {
  const seen = { starts: [], polls: 0, frees: 0, errors: 0 };
  const onEval = (code, state) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('__wvd.asyncStart(')) { seen.starts.push(code); return 1; }
    if (code.includes('__wvd.asyncPoll(')) {
      if (onPoll) { const r = onPoll(seen.polls, state); seen.polls++; return r; }
      return polls[Math.min(seen.polls++, polls.length - 1)];
    }
    if (code.includes('__wvd.asyncError(')) { seen.errors++; return error; }
    if (code.includes('__wvd.asyncFree(')) { seen.frees++; return 1; }
    return 'ok';
  };
  const onEvalBig = (code) => (code.includes('__wvd.asyncValue(') ? value : '');
  return { seen, onEval, onEvalBig };
}

test('evaluateAsync waits for the promise and returns its JSON value', async () => {
  const m = asyncMock({ polls: [0, 0, 1], value: '{"a":[1,2]}' });
  const { server, port } = await startMock({ onEval: m.onEval, onEvalBig: m.onEvalBig });
  try {
    const page = await openPage(port);
    assert.deepEqual(await page.evaluateAsync('fetch("x").then((r) => r.json())'), { a: [1, 2] });
    assert.equal(m.seen.polls, 3, 'polled until settled');
    assert.ok(m.seen.starts[0].includes('() => (\nfetch("x").then((r) => r.json())\n)'), 'expression wrapped verbatim in a thunk');
    assert.match(m.seen.starts[0], /\n\), 10000\)\n/, 'the slot gets a lease, so a disconnected client cannot pin it');
    assert.ok(await until(() => m.seen.frees === 1), 'the page-side slot is freed');
  } finally { server.close(); }
});

test('evaluateAsync resolves undefined for a value JSON cannot carry', async () => {
  const m = asyncMock({ value: '' });
  const { server, port } = await startMock({ onEval: m.onEval, onEvalBig: m.onEvalBig });
  try {
    const page = await openPage(port);
    assert.equal(await page.evaluateAsync('Promise.resolve()'), undefined);
  } finally { server.close(); }
});

test('evaluateAsync rejects with the page-side rejection', async () => {
  const m = asyncMock({ polls: [0, 2], error: 'TypeError: nope' });
  const { server, port } = await startMock({ onEval: m.onEval, onEvalBig: m.onEvalBig });
  try {
    const page = await openPage(port);
    await assert.rejects(() => page.evaluateAsync('Promise.reject(new TypeError("nope"))'), /promise rejected: TypeError: nope/);
    assert.ok(await until(() => m.seen.frees === 1));
  } finally { server.close(); }
});

test('evaluateAsync is bounded by its timeout and frees the slot', async () => {
  const m = asyncMock({ polls: [0] });
  const { server, port } = await startMock({ onEval: m.onEval, onEvalBig: m.onEvalBig });
  try {
    const page = await openPage(port);
    const t0 = Date.now();
    await assert.rejects(() => page.evaluateAsync('new Promise(() => {})', { timeout: 150 }), /timed out after 150ms/);
    assert.ok(Date.now() - t0 < 1000, 'gave up near the timeout');
    assert.ok(await until(() => m.seen.frees === 1));
  } finally { server.close(); }
});

// One deadline covers every stage of the call: a stalled reply anywhere must
// not stretch it (no per-request floor, no unbounded re-injection, transfer or
// cleanup). SLACK absorbs scheduling, not a stage's own timeout.
const SLACK = 120;
for (const [stage, hang] of [
  ['a poll', (code) => code.includes('__wvd.asyncPoll(')],
  ['the helper re-injection', (code, n) => code.includes('window.__wvd =') && n.injections > 1],
  ['the value transfer', null],
]) {
  test(`evaluateAsync keeps its deadline when ${stage} stalls`, async () => {
    const m = asyncMock({ polls: [1], value: '"v"' });
    const n = { injections: 0 };
    const onEval = (code, state) => {
      if (code.includes('window.__wvd =')) n.injections++;
      if (hang && hang(code, n)) return HANG;
      // re-injection stage: the start finds the helpers missing (a reload)
      if (stage === 'the helper re-injection' && code.includes('__wvd.asyncStart(')) return '__wvd_helpers_missing__';
      return m.onEval(code, state);
    };
    const onEvalBig = (code) => (stage === 'the value transfer' ? HANG : m.onEvalBig(code));
    const { server, port } = await startMock({ onEval, onEvalBig });
    try {
      const page = await openPage(port);
      const t0 = Date.now();
      await assert.rejects(() => page.evaluateAsync('x()', { timeout: 40 }), /timed out after 40ms/);
      const took = Date.now() - t0;
      assert.ok(took < 40 + SLACK, `took ${took}ms`);
    } finally { server.close(); }
  });
}

test('evaluateAsync returns without waiting for a stalled slot cleanup', async () => {
  const m = asyncMock({ polls: [1], value: '"v"' });
  const onEval = (code, state) => (code.includes('__wvd.asyncFree(') ? (m.seen.frees++, HANG) : m.onEval(code, state));
  const { server, port } = await startMock({ onEval, onEvalBig: m.onEvalBig });
  try {
    const page = await openPage(port);
    const t0 = Date.now();
    assert.equal(await page.evaluateAsync('x()', { timeout: 60 }), 'v');
    assert.ok(Date.now() - t0 < 60 + SLACK, `took ${Date.now() - t0}ms`);
    assert.ok(await until(() => m.seen.frees === 1), 'the cleanup was still sent');
  } finally { server.close(); }
});

test('evaluateAsync fails fast when a reload drops the pending promise', async () => {
  const m = asyncMock({ polls: [0, -1] });
  const { server, port } = await startMock({ onEval: m.onEval, onEvalBig: m.onEvalBig });
  try {
    const page = await openPage(port);
    await assert.rejects(() => page.evaluateAsync('new Promise(() => {})', { timeout: 5000 }), /slot lost: page reloaded, or not polled within the lease/);
  } finally { server.close(); }
});

test('evaluateAsync rejects when the connection drops while waiting', async () => {
  const m = asyncMock({ onPoll: (n, state) => { if (n >= 1) { for (const s of state.sockets) s.destroy(); return HANG; } return 0; } });
  const { server, port } = await startMock({ onEval: m.onEval, onEvalBig: m.onEvalBig });
  try {
    const page = await openPage(port);
    await assert.rejects(() => page.evaluateAsync('new Promise(() => {})', { timeout: 5000 }), /connection closed/);
  } finally { server.close(); }
});

test('evaluate (raw) is unchanged: no async slot is involved', async () => {
  const m = asyncMock();
  const { server, port } = await startMock({ onEval: (c, s) => (c === '1+1' ? 2 : m.onEval(c, s)) });
  try {
    const page = await openPage(port);
    assert.equal(await page.evaluate('1+1'), 2);
    assert.equal(m.seen.starts.length, 0);
  } finally { server.close(); }
});

test('fetchResource resolves the path against the JUCE ResourceProvider root of the host platform', async () => {
  for (const [platform, root] of [['mac', 'juce://juce.backend/'], ['linux', 'juce://juce.backend/'], ['windows', 'https://juce.backend/']]) {
    const m = asyncMock({ value: '"hello"' });
    const { server, port } = await startMock({ onEval: m.onEval, onEvalBig: m.onEvalBig, hello: { platform } });
    try {
      const page = await openPage(port);
      assert.equal(await page.fetchResource('data/state.txt'), 'hello');
      assert.ok(m.seen.starts[0].includes(JSON.stringify(root + 'data/state.txt')), `${platform}: ${m.seen.starts[0].slice(0, 300)}`);
      assert.ok(m.seen.starts[0].includes('"text"'), 'as defaults to text');
    } finally { server.close(); }
  }
});

test('fetchResource honours baseUrl and absolute URLs, and parses json', async () => {
  const m = asyncMock({ value: '{"rows":3}' });
  const { server, port } = await startMock({ onEval: m.onEval, onEvalBig: m.onEvalBig });
  try {
    const page = await openPage(port);
    assert.deepEqual(await page.fetchResource('/api/state.json', { as: 'json', baseUrl: 'http://127.0.0.1:5173/app/' }), { rows: 3 });
    assert.ok(m.seen.starts[0].includes('"http://127.0.0.1:5173/api/state.json"'));
    assert.ok(m.seen.starts[0].includes('"json"'));
    await page.fetchResource('https://juce.backend/x.bin', { as: 'json' });
    assert.ok(m.seen.starts[1].includes('"https://juce.backend/x.bin"'), 'an absolute URL is used as is');
  } finally { server.close(); }
});

test('fetchResource as bytes decodes the page-side base64 into a Uint8Array', async () => {
  const bytes = Uint8Array.from([0, 1, 2, 250, 255]);
  const m = asyncMock({ value: JSON.stringify(Buffer.from(bytes).toString('base64')) });
  const { server, port } = await startMock({ onEval: m.onEval, onEvalBig: m.onEvalBig });
  try {
    const page = await openPage(port);
    const out = await page.fetchResource('meter.bin', { as: 'bytes' });
    assert.ok(out instanceof Uint8Array);
    assert.deepEqual([...out], [...bytes]);
  } finally { server.close(); }
});

test('fetchResource needs a baseUrl when the platform root is unknown, and a known `as`', async () => {
  const m = asyncMock();
  const { server, port } = await startMock({ onEval: m.onEval, onEvalBig: m.onEvalBig, hello: { platform: 'other' } });
  try {
    const page = await openPage(port);
    await assert.rejects(() => page.fetchResource('x.json'), /pass \{ baseUrl \}/);
    await assert.rejects(() => page.fetchResource('x', { as: 'blob', baseUrl: 'http://h/' }), /as must be 'text', 'json' or 'bytes'/);
    assert.equal(m.seen.starts.length, 0);
  } finally { server.close(); }
});

// ---- click / dblclick options --------------------------------------------------

test('click({ position }) probes and dispatches at that point of the element box', async () => {
  const probes = [];
  const { onEval, seen } = actionMock();
  const { server, port } = await startMock({ onEval: (c) => { if (c.includes('resolveAll(') && !c.includes('window.__wvd =')) probes.push(c); return onEval(c); } });
  try {
    const page = await openPage(port);
    await page.locator('.pad').click({ position: { x: 5, y: 6 } });
    assert.ok(probes.length >= 2 && probes.every((c) => c.includes('{"x":5,"y":6}')), 'actionability checks the same point');
    const action = seen.at(-1);
    assert.ok(action.includes('const pos = {"x":5,"y":6}'), 'dispatch uses the same point');
    assert.ok(action.includes('window.__wvd.hitAt(el, pos)'));
    assert.ok(action.includes("mse('click', 0)"));
  } finally { server.close(); }
});

test("click({ button: 'right' }) dispatches the contextmenu sequence with button 2", async () => {
  const { onEval, seen } = actionMock();
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await page.locator('.row').click({ button: 'right' });
    const action = seen.at(-1);
    assert.ok(action.includes("ptr('pointerdown', 2, 2)") && action.includes("mse('mousedown', 2, 1, 2)"), 'right button pressed');
    assert.ok(action.includes("mse('mouseup', 0, 1, 2)"));
    assert.ok(action.includes("mse('contextmenu', 0, 1, 2)"), 'contextmenu fired');
    assert.ok(!action.includes("mse('click'"), 'no click event for the right button');
    assert.ok(action.indexOf("'mouseup'") < action.indexOf("'contextmenu'"), 'contextmenu after mouseup');
  } finally { server.close(); }
});

test('dblclick({ position }) dispatches both clicks and the dblclick at that point', async () => {
  const { onEval, seen } = actionMock();
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await page.locator('.cell').dblclick({ position: { x: 1, y: 2 } });
    const action = seen.at(-1);
    assert.ok(action.includes('const pos = {"x":1,"y":2}'));
    assert.ok(action.includes("mse('dblclick', 0, 2)"));
  } finally { server.close(); }
});

test('click/dblclick reject an unknown button or a malformed position before touching the page', async () => {
  const { onEval, seen } = actionMock();
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await assert.rejects(() => page.locator('.x').click({ button: 'middle' }), /button must be 'left' or 'right'/);
    await assert.rejects(() => page.locator('.x').click({ position: { x: 'a', y: 1 } }), /position must be \{ x, y \}/);
    await assert.rejects(() => page.locator('.x').dblclick({ position: { x: -1, y: 1 } }), /position must be \{ x, y \}/);
    assert.equal(seen.length, 0);
  } finally { server.close(); }
});

test('click({ position }) and right-click retry when the verified point vanished before dispatch', async () => {
  for (const opts of [{ position: { x: 3, y: 4 } }, { button: 'right' }]) {
    let dispatches = 0;
    const probes = [];
    const onEval = (code) => {
      if (code.includes('window.__wvd =')) return 'ok';
      if (code.includes('resolveAll(')) { probes.push(code); return found(); }
      dispatches++;
      return dispatches === 1 ? 'not-hittable' : 'ok';
    };
    const { server, port } = await startMock({ onEval });
    try {
      const page = await openPage(port);
      await page.locator('.pad').click(opts);
      assert.equal(dispatches, 2, `${JSON.stringify(opts)}: dispatched again after the wait started over`);
      if (opts.position) assert.ok(probes.every((c) => c.includes('{"x":3,"y":4}')), 'every probe checks the same point');
    } finally { server.close(); }
  }
});

test('click retries a dispatch that found the target gone (a rerender between probe and dispatch)', async () => {
  let dispatches = 0;
  const onEval = (code) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('resolveAll(')) return found();
    dispatches++;
    return dispatches === 1 ? 'gone' : 'ok';
  };
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await page.locator('.pad').click({ position: { x: 3, y: 4 } });
    assert.equal(dispatches, 2);
  } finally { server.close(); }
});

// The generated probe and dispatch code, run for real: PAGE_HELPERS and every
// eval execute in a vm "page" with a stub DOM, so the exact point, the button
// and the retry path are checked on what the page would do, not on strings.
function pointerPage({ rect, viewport = { w: 800, h: 600 } }) {
  const events = [];
  class Ev { constructor(type, init) { this.type = type; Object.assign(this, init); } }
  class MouseEvent extends Ev {}
  class PointerEvent extends Ev {}
  const target = {
    tagName: 'DIV', textContent: 'pad', parentNode: null, children: [], childNodes: [],
    getAttribute: () => null,
    getBoundingClientRect: () => ({ x: rect.x, y: rect.y, left: rect.x, top: rect.y, width: rect.w, height: rect.h }),
    scrollIntoView: () => {},
    dispatchEvent: (e) => { events.push(e); return true; },
  };
  target.contains = (o) => o === target;
  const dom = { present: true };
  const document = {
    documentElement: null,
    querySelectorAll: (s) => (s === '.pad' && dom.present ? [target] : []),
    elementFromPoint: (x, y) => (x >= rect.x && x < rect.x + rect.w && y >= rect.y && y < rect.y + rect.h ? target : null),
  };
  const style = { display: 'block', visibility: 'visible', opacity: '1', position: 'static' };
  const { ctx, onEval: run } = vmPage({ document, getComputedStyle: () => style, MouseEvent, PointerEvent, innerWidth: viewport.w, innerHeight: viewport.h });
  return { ctx, run, events, dom };
}

test('generated click code, run in a stub page: retries a target that vanished, then fires at the exact point', async () => {
  for (const button of ['left', 'right']) {
    const p = pointerPage({ rect: { x: 100, y: 50, w: 40, h: 20 } });
    let dispatches = 0;
    const onEval = (code) => {
      const isDispatch = code.includes("mse('mousedown'");
      if (isDispatch && ++dispatches === 1) p.dom.present = false; // rerendered away...
      const r = p.run(code);
      if (isDispatch) p.dom.present = true;                         // ...and back
      return r;
    };
    const { server, port } = await startMock({ onEval });
    try {
      const page = await openPage(port);
      await page.locator('.pad').click({ position: { x: 5, y: 15 }, button });
      assert.equal(dispatches, 2, `${button}: dispatched again after "gone"`);
      assert.ok(p.events.length > 0);
      for (const e of p.events) assert.deepEqual([e.clientX, e.clientY], [105, 65], `${button} ${e.type} at the requested point`);
      const down = p.events.find((e) => e.type === 'mousedown');
      assert.equal(down.button, button === 'right' ? 2 : 0);
      assert.equal(p.events.at(-1).type, button === 'right' ? 'contextmenu' : 'click');
    } finally { server.close(); }
  }
});

test('generated click code, run in a stub page: a point clipped by the viewport is never clicked', async () => {
  const p = pointerPage({ rect: { x: 780, y: 10, w: 40, h: 20 } });
  const { server, port } = await startMock({ onEval: (code) => p.run(code) });
  try {
    const page = await openPage(port);
    await page.locator('.pad').click({ position: { x: 10, y: 5 }, timeout: 300 });
    assert.deepEqual([p.events[0].clientX, p.events[0].clientY], [790, 15], 'the visible part is clickable');
    p.events.length = 0;
    await assert.rejects(() => page.locator('.pad').click({ position: { x: 30, y: 5 }, timeout: 300 }), /click/);
    assert.equal(p.events.length, 0, 'nothing dispatched past the viewport edge');
  } finally { server.close(); }
});

test('fetchResource takes an absolute URL even when the platform has no known root', async () => {
  const m = asyncMock({ value: '"abs"' });
  const { server, port } = await startMock({ onEval: m.onEval, onEvalBig: m.onEvalBig, hello: { platform: 'other' } });
  try {
    const page = await openPage(port);
    assert.equal(await page.fetchResource('http://127.0.0.1:5173/x.txt'), 'abs');
    assert.ok(m.seen.starts[0].includes('"http://127.0.0.1:5173/x.txt"'));
  } finally { server.close(); }
});

// fetchResource's page code, run for real against a stub fetch in a vm page.
function fetchPage(responses) {
  const requested = [];
  const fetch = (url) => {
    requested.push(url);
    const r = responses[url] ?? { status: 404, body: '' };
    const bytes = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
    return Promise.resolve({
      ok: r.status >= 200 && r.status < 300, status: r.status,
      text: () => Promise.resolve(new TextDecoder().decode(bytes)),
      json: () => Promise.resolve(JSON.parse(new TextDecoder().decode(bytes))),
      arrayBuffer: () => Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)),
    });
  };
  const { onEval } = vmPage({ fetch, btoa, Uint8Array });
  return { onEval, onEvalBig: (code) => onEval(code), requested };
}

test('fetchResource page code, run against a stub fetch: text, json, bytes and a real non-2xx', async () => {
  const root = 'juce://juce.backend/';
  const p = fetchPage({
    [root + 'a.txt']: { status: 200, body: 'héllo' },
    [root + 'a.json']: { status: 200, body: '{"rows":[1,2]}' },
    [root + 'a.bin']: { status: 200, body: Uint8Array.from([0, 1, 254, 255]) },
    [root + 'gone.txt']: { status: 404, body: 'nope' },
  });
  const { server, port } = await startMock({ onEval: p.onEval, onEvalBig: p.onEvalBig });
  try {
    const page = await openPage(port);
    assert.equal(await page.fetchResource('a.txt'), 'héllo');
    assert.deepEqual(await page.fetchResource('a.json', { as: 'json' }), { rows: [1, 2] });
    assert.deepEqual([...await page.fetchResource('a.bin', { as: 'bytes' })], [0, 1, 254, 255]);
    await assert.rejects(() => page.fetchResource('gone.txt'), /promise rejected: Error: HTTP 404 fetching juce:\/\/juce\.backend\/gone\.txt/);
    assert.deepEqual(p.requested, ['a.txt', 'a.json', 'a.bin', 'gone.txt'].map((f) => root + f));
  } finally { server.close(); }
});

// readBig carries ONE absolute deadline. The page's replies come back at once
// here, but each one moves the client's clock (Date.now) forward, so a budget is
// used up by successive replies without any request timing out on its own.
// Each request also arms a real timer for what is left of the budget, so the
// budget and the skew are seconds: what is left for a request is never so
// short that a slow runner times it out before the mock's reply arrives.
async function withSkewedClock(fn) {
  // Frozen apart from the skew: real elapsed time on a slow runner must not use up the budget.
  const realNow = Date.now;
  const base = realNow();
  const clock = { skew: 0 };
  Date.now = () => base + clock.skew;
  try { return await fn(clock); } finally { Date.now = realNow; }
}

test('readBig (chunk fallback): successive chunks that use up the budget reject; the cleanup is still sent', async () => {
  await withSkewedClock(async (clock) => {
    const seen = { at: 0, free: 0 };
    const value = 'abcdefghij';
    const onEval = (code) => {
      if (code.includes('window.__wvd =')) return 'ok';
      if (code.includes('__wvd.bufInit(')) { seen.init = code; return value.length; }
      const m = code.match(/__wvd\.bufAt\("[^"]+", (\d+), (\d+)\)/);
      if (m) { seen.at++; clock.skew += 4000; return value.slice(+m[1], +m[1] + +m[2]); }
      if (code.includes('__wvd.bufFree(')) { seen.free++; return 1; }
      return 'ok';
    };
    const { server, port } = await startMock({ onEval, hello: { ops: DEFAULT_OPS.filter((o) => o !== 'eval_big') } });
    try {
      const page = await openPage(port);
      await assert.rejects(() => page.readBig('window.big', { chunk: 2, timeoutMs: 10000 }), /timeout/);
      assert.equal(seen.at, 3, 'no chunk is requested once the 10 s are spent (3 x 4 s)');
      assert.match(seen.init, /\n\), 15000\)/, 'the buffer gets a lease (the budget plus a margin), so a disconnected client cannot pin it');
      assert.ok(await until(() => seen.free === 1), 'the buffer is freed anyway');
    } finally { server.close(); }
  });
});

test('readBig (eval_big): a re-injection that uses up the budget rejects without a second transfer', async () => {
  await withSkewedClock(async (clock) => {
    let injections = 0, bigs = 0;
    const onEval = (code) => {
      if (code.includes('window.__wvd =') && ++injections > 1) clock.skew += 20000;
      return 'ok';
    };
    const onEvalBig = () => { bigs++; return '__wvd_helpers_missing__'; };
    const { server, port } = await startMock({ onEval, onEvalBig });
    try {
      const page = await openPage(port);
      await assert.rejects(() => page.readBig('window.big', { timeoutMs: 10000 }), /timeout/);
      assert.equal(bigs, 1);
    } finally { server.close(); }
  });
});

test('evaluateAsync reports a start that did not run (WebView2 returns null for a syntax error)', async () => {
  const m = asyncMock({ polls: [-1] });
  const onEval = (code, state) => (code.includes('__wvd.asyncStart(') ? null : m.onEval(code, state));
  const { server, port } = await startMock({ onEval, onEvalBig: m.onEvalBig });
  try {
    const page = await openPage(port);
    await assert.rejects(() => page.evaluateAsync('const x = 1; return x;'), /evaluateAsync could not start the expression/);
    assert.equal(m.seen.polls, 0, 'no poll for a slot that was never created');
  } finally { server.close(); }
});

test('the page-side lease covers the call: at least its own timeout plus a margin', async () => {
  const m = asyncMock({ value: '1' });
  const { server, port } = await startMock({ onEval: m.onEval, onEvalBig: m.onEvalBig });
  try {
    const page = await openPage(port);
    await page.evaluateAsync('Promise.resolve(1)', { timeout: 30000 });
    assert.match(m.seen.starts[0], /\n\), 35000\)\n/, 'a 30 s call is never dropped for want of a poll before its timeout');
    await page.fetchResource('data.json', { timeout: 60000 }).catch(() => {});
    assert.match(m.seen.starts[1], /\n\), 65000\)\n/, 'fetchResource rides on the same lease');
  } finally { server.close(); }
  const seen = {};
  const onEval = (code) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('__wvd.bufInit(')) { seen.init = code; return 2; }
    if (code.includes('__wvd.bufAt(')) return 'ab';
    return 1;
  };
  const mock = await startMock({ onEval, hello: { ops: DEFAULT_OPS.filter((o) => o !== 'eval_big') } });
  try {
    const page = await openPage(mock.port);
    assert.equal(await page.readBig('window.big', { timeoutMs: 40000 }), 'ab');
    assert.match(seen.init, /\n\), 45000\)/, 'the fallback buffer lease covers the read');
  } finally { mock.server.close(); }
});

test('a click that times out after a retried dispatch reports the timeout it was given', async () => {
  let dispatches = 0;
  const onEval = (code) => {
    if (code.includes('window.__wvd =')) return 'ok';
    if (code.includes('resolveAll(')) return found({ hit: dispatches === 0 });
    dispatches++;
    return 'not-hittable';
  };
  const { server, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    await assert.rejects(() => page.locator('.pad').click({ timeout: 400 }), /not ready for "click" within 400ms/);
    assert.equal(dispatches, 1);
  } finally { server.close(); }
});

test('readBig without a timeout leases its fallback buffer past a slow slice request (fake clock)', async () => {
  // The page side runs the real helper bundle on a fake clock and fake timers.
  // The first slice request takes the per-request default (15 s) to answer: the
  // buffer must still be there when it does.
  let now = 1000;
  const timers = [];
  const advance = (ms) => {
    now += ms;
    for (const t of timers.splice(0).sort((a, b) => a.at - b.at)) { if (t.at <= now) t.fn(); else timers.push(t); }
  };
  const win = { document: {} };
  win.window = win;
  const ctx = vm.createContext({ window: win, document: win.document, getComputedStyle: () => ({}),
    setTimeout: (fn, ms) => { timers.push({ fn, at: now + ms }); return timers.length; } });
  let slow = true;
  const onEval = (code) => {
    if (code.includes('window.__wvd =')) {
      vm.runInContext(PAGE_HELPERS, ctx);
      win.__wvd._now = () => now;
      return 'ok';
    }
    if (code.includes('__wvd.bufAt(') && slow) { slow = false; advance(15000); }
    return vm.runInContext(code, ctx);
  };
  const { server, port } = await startMock({ onEval, hello: { ops: DEFAULT_OPS.filter((o) => o !== 'eval_big') } });
  try {
    const page = await openPage(port);
    assert.equal(await page.readBig('"x".repeat(50)', { chunk: 20 }), 'x'.repeat(50));
  } finally { server.close(); }
});

test('a 0.8.1 client injecting its helper bundle mid-read does not swap out the fallback read', async () => {
  // A 0.8.x client reuses window.__wvd and redefines its own helpers (bigInit,
  // bigAt, bigFree: no lease) while this client reads a leased buffer. Slices
  // 15 s apart must keep refreshing the lease (20 s here) to the end.
  const BUNDLE_081 = fs.readFileSync(new URL('./reference/page-helpers-0.8.1.js', import.meta.url), 'utf8');
  let now = 1000;
  const timers = [];
  const advance = (ms) => {
    now += ms;
    for (const t of timers.splice(0).sort((a, b) => a.at - b.at)) { if (t.at <= now) t.fn(); else timers.push(t); }
  };
  const win = { document: { querySelectorAll: () => [] } };
  win.window = win;
  const ctx = vm.createContext({ window: win, document: win.document, getComputedStyle: () => ({}),
    setTimeout: (fn, ms) => { timers.push({ fn, at: now + ms }); return timers.length; } });
  let slices = 0;
  const onEval = (code) => {
    if (code.includes('window.__wvd = W')) {
      vm.runInContext(PAGE_HELPERS, ctx);
      win.__wvd._now = () => now;
      return 'ok';
    }
    if (/__wvd\.(bufAt|bigAt)\(/.test(code)) { // bigAt: the name the 0.9 client used before
      if (++slices === 2) assert.equal(vm.runInContext(BUNDLE_081, ctx), 'ok', 'the 0.8.1 bundle installs over ours');
      if (slices > 1) advance(15000);
    }
    return vm.runInContext(code, ctx);
  };
  const { server, port } = await startMock({ onEval, hello: { ops: DEFAULT_OPS.filter((o) => o !== 'eval_big') } });
  try {
    const page = await openPage(port);
    assert.equal(await page.readBig('"x".repeat(50)', { chunk: 10, timeoutMs: 15000 }), 'x'.repeat(50));
    assert.equal(slices, 5);
    assert.equal(typeof win.__wvd.bigAt, 'function', 'the 0.8.1 client keeps its own helpers');
  } finally { server.close(); }
});

test('evaluate asks the host for undefined; a request without the field gets null from a 0.9 host on WebView2', async () => {
  // A 0.9 host with WebView2: undefined is recovered (no `result`) only when asked.
  const onEval = (code, state) => {
    const m = state.evalMessages[state.evalMessages.length - 1];
    if (code === 'void 0') return m.keepUndefined === true ? { __raw: '{"id":$ID,"op":"eval","ok":true}' } : null;
    return 'ok';
  };
  const { server, state, port } = await startMock({ onEval });
  try {
    const page = await openPage(port);
    assert.equal(await page.evaluate('void 0'), undefined);
    const sent = state.evalMessages.filter((m) => m.code === 'void 0');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].keepUndefined, true, 'the client opts in');
    assert.ok(state.evalMessages.every((m) => m.keepUndefined === true || m.code.includes('window.__wvd = W')),
      'every eval of the session opts in (the helper injection needs no answer but ok)');
    assert.equal(await page.evaluate('null'), 'ok');
  } finally { server.close(); }
});

// ---- a 0.8.1 client and this one on the same page ------------------------------
// Both reuse window.__wvd and redefine their helpers on each injection. Whatever
// a 0.8.1 client calls must keep 0.8.1's behaviour after this bundle installs,
// and this client must keep working after a 0.8.1 bundle installs over it.

// One page: a button partly left of an 800x600 viewport (x -80..20). The hit test
// sees only what is inside the viewport; scrollIntoView moves the button the way
// a browser would (centre, or the nearest edge).
function mixedPage() {
  const VW = 800, VH = 600;
  const events = [];
  let who = null;
  const btn = {
    tagName: 'BUTTON', textContent: 'Go', children: [], childNodes: [],
    rect: null,
    getAttribute: () => null,
    getBoundingClientRect() { const r = this.rect; return { x: r.x, y: r.y, width: r.w, height: r.h, left: r.x, top: r.y, right: r.x + r.w, bottom: r.y + r.h }; },
    contains(o) { return o === btn; },
    scrollIntoView(o = {}) {
      const r = btn.rect;
      if (o.inline === 'center') r.x = (VW - r.w) / 2; else if (r.x < 0) r.x = 0; else if (r.x + r.w > VW) r.x = VW - r.w;
      if (o.block === 'center') r.y = (VH - r.h) / 2; else if (r.y < 0) r.y = 0; else if (r.y + r.h > VH) r.y = VH - r.h;
    },
    dispatchEvent(e) { events.push({ who, type: e.type, x: e.clientX, y: e.clientY }); return true; },
  };
  const reset = () => { btn.rect = { x: -80, y: 10, w: 100, h: 20 }; };
  reset();
  const style = { display: 'block', visibility: 'visible', opacity: '1', position: 'static', overflow: 'visible', overflowX: 'visible', overflowY: 'visible', transform: 'none' };
  const document = {
    querySelectorAll: (s) => (s === '#go' ? [btn] : []),
    elementFromPoint: (x, y) => {
      if (x < 0 || y < 0 || x >= VW || y >= VH) return null;
      const r = btn.rect;
      return x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h ? btn : null;
    },
    getElementById: () => null,
  };
  class Ev { constructor(type, init) { Object.assign(this, init); this.type = type; } }
  const ctx = vm.createContext({ document, innerWidth: VW, innerHeight: VH, getComputedStyle: () => style, MouseEvent: Ev, PointerEvent: Ev });
  ctx.window = ctx;
  const onEval = (code) => vm.runInContext(code, ctx);
  return { ctx, btn, events, reset, onEval, as: (w) => { who = w; } };
}

const CLIENT_081 = new URL('./reference/client-0.8.1/e2e.mjs', import.meta.url);
const BUNDLE_081_FILE = new URL('./reference/page-helpers-0.8.1.js', import.meta.url);

// Runs a 0.8.1 client's click, hover and a W.state read with the bundles loaded
// in `order` ('081' alone, '081+09' or '09+081'); a 0.9 client clicks too when
// it is connected. Returns what each one dispatched and saw.
async function mixedRun(order) {
  const { connect: connect081 } = await import(CLIENT_081.href);
  const p = mixedPage();
  const { server, port } = await startMock({ onEval: p.onEval });
  const pages = [];
  const open = async (v) => {
    const pg = v === '081'
      ? await connect081({ host: '127.0.0.1', port, token: 'T', timeout: 2000, interval: 10, log: () => {} })
      : await openPage(port, { timeout: 2000, interval: 10 });
    pages.push(pg);
    return pg;
  };
  try {
    const seq = order.split('+');
    const byV = {};
    for (const v of seq) byV[v] = await open(v);
    const legacy = byV['081'];
    const out = {};
    p.reset();
    out.stateBefore = JSON.parse(vm.runInContext('JSON.stringify(window.__wvd.state(document.querySelectorAll("#go")[0]))', p.ctx));
    p.as('081'); p.reset();
    await legacy.locator('#go').click();
    out.click = p.events.filter((e) => e.who === '081' && e.type === 'click');
    out.clickRect = { ...p.btn.rect };
    p.reset();
    const mark = p.events.length;
    await legacy.locator('#go').hover();
    out.hover = p.events.slice(mark).filter((e) => e.who === '081' && e.type === 'mouseover');
    out.stateAfter = JSON.parse(vm.runInContext('JSON.stringify(window.__wvd.state(document.querySelectorAll("#go")[0]))', p.ctx));
    if (byV['09']) {
      p.as('09'); p.reset();
      await byV['09'].locator('#go').click();
      out.click09 = p.events.filter((e) => e.who === '09' && e.type === 'click');
      out.rect09 = { ...p.btn.rect };
    }
    return out;
  } finally {
    for (const pg of pages) pg.close();
    server.close();
  }
}

test('a connected 0.8.1 client clicks, hovers and reads state as it did alone, with this bundle loaded before or after its own', async () => {
  const alone = await mixedRun('081');
  // 0.8.1 alone: the button is scrolled to the viewport centre and clicked there.
  assert.deepEqual(alone.click.map((e) => [e.x, e.y]), [[400, 300]]);
  assert.deepEqual(alone.hover.map((e) => [e.x, e.y]), [[400, 300]]);
  for (const order of ['081+09', '09+081']) {
    const mixed = await mixedRun(order);
    assert.deepEqual(mixed.click, alone.click, `${order}: the 0.8.1 click lands where it did alone`);
    assert.deepEqual(mixed.hover, alone.hover, `${order}: the 0.8.1 hover too`);
    assert.deepEqual(mixed.stateBefore, alone.stateBefore, `${order}: W.state of a partly hidden button is 0.8.1's`);
    assert.deepEqual(mixed.stateAfter, alone.stateAfter, `${order}: W.state after the scroll too`);
    // This client still clicks the button, inside its box and the viewport.
    assert.equal(mixed.click09.length, 1, `${order}: the 0.9 client clicked`);
    const [c] = mixed.click09, r = mixed.rect09;
    assert.ok(c.x >= Math.max(0, r.x) && c.x < r.x + r.w && c.y >= r.y && c.y < r.y + r.h, `${order}: the 0.9 click is on the visible button (${JSON.stringify({ c, r })})`);
  }
});

test('every helper the 0.8.1 bundle defines has 0.8.1\'s code in this bundle', () => {
  // A 0.8.1 client calls these names; the only way to keep its behaviour
  // whichever bundle installed last is for both bundles to define them alike.
  const text = fs.readFileSync(BUNDLE_081_FILE, 'utf8').replace(/\r\n/g, '\n'); // a Windows checkout may have CRLF
  const load = (src) => {
    const ctx = vm.createContext({ document: { querySelectorAll: () => [] }, getComputedStyle: () => ({}) });
    ctx.window = ctx;
    vm.runInContext(src, ctx);
    return ctx.__wvd;
  };
  const old = load(text), cur = load(PAGE_HELPERS);
  const names = Object.keys(old).filter((k) => typeof old[k] === 'function');
  assert.ok(names.length >= 15, `found the 0.8.1 helpers (${names.join(', ')})`);
  for (const k of names) assert.equal(String(cur[k]), String(old[k]), `W.${k} is 0.8.1's`);
});
