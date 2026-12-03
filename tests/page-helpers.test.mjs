/*
 * page-helpers.test.mjs — behavioural tests for the page-side helper bundle
 * (PAGE_HELPERS / window.__wvd in tools/e2e.mjs).
 *
 * Same technique as capture.test.mjs: run the injected JS under node:vm against
 * a hand-rolled DOM stub, then drive the REAL selector engine (css / text= /
 * role=), the actionability probe (visibility, enabled, editable, multi-point
 * hit-test), and the aria snapshot (roles, names, container flattening). These
 * are the pieces most likely to carry edge-case bugs, and the e2e.test.mjs mock
 * bridge cannot see into them — it treats the bundle as an opaque string.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { PAGE_HELPERS } from '../tools/e2e.mjs';

// ---- DOM stub ---------------------------------------------------------------

function el({ tag = 'DIV', text = '', attrs = {}, style = {}, rect = { x: 0, y: 0, w: 10, h: 10 }, ...props } = {}) {
  const e = {
    tagName: tag,
    children: [],
    childNodes: [],
    textContent: text,
    getAttribute: (k) => (k in attrs ? attrs[k] : null),
    getBoundingClientRect: () => ({ x: rect.x, y: rect.y, width: rect.w, height: rect.h, left: rect.x, top: rect.y }),
    ...props,
  };
  e.contains = props.contains || ((o) => o === e);
  e._style = { display: 'block', visibility: 'visible', opacity: '1', ...style };
  return e;
}

// qsa: Map(selector -> element list); the fake querySelectorAll just serves it,
// so these tests pin __wvd's own logic (parsing, filtering, dedup, geometry) —
// not the browser's CSS engine.
function installHelpers({ qsa = new Map(), elementFromPoint = () => null, byId = {}, viewport = null, body, documentElement, globals = {} } = {}) {
  const document = {
    querySelectorAll: (s) => qsa.get(s) || [],
    elementFromPoint,
    getElementById: (id) => byId[id] || null,
    body,
    documentElement,
  };
  const win = { document, ...(viewport ? { innerWidth: viewport.w, innerHeight: viewport.h } : {}) };
  win.window = win;
  const ctx = vm.createContext({ window: win, document, getComputedStyle: (n) => n._style, ...globals });
  assert.equal(vm.runInContext(PAGE_HELPERS, ctx, { filename: 'PAGE_HELPERS' }), 'ok');
  return win.__wvd;
}

// ---- selector engine ---------------------------------------------------------

test('resolveAll: css selectors pass through to querySelectorAll', () => {
  const a = el({ text: 'A' });
  const W = installHelpers({ qsa: new Map([['.row', [a]]]) });
  assert.deepEqual([...W.resolveAll('.row')], [a]);
  assert.deepEqual([...W.resolveAll('.missing')], []);
});

test('resolveAll: text= matches exact trimmed text only', () => {
  const save = el({ tag: 'BUTTON', text: '  Save  ' });
  const saveAll = el({ tag: 'BUTTON', text: 'Save All' });
  const W = installHelpers({ qsa: new Map([['body *', [save, saveAll]]]) });
  assert.deepEqual([...W.resolveAll('text=Save')], [save], 'trimmed exact match; "Save All" excluded');
  assert.deepEqual([...W.resolveAll('text=Nope')], []);
});

test('resolveAll: text= keeps only the innermost match, not wrappers with the same text', () => {
  const btn = el({ tag: 'BUTTON', text: 'Save' });
  const span = el({ tag: 'SPAN', text: 'Save', contains: (o) => o === span || o === btn });
  const wrap = el({ tag: 'DIV', text: 'Save', contains: (o) => o === wrap || o === span || o === btn });
  const other = el({ tag: 'P', text: 'Save' }); // an unrelated second match survives
  const W = installHelpers({ qsa: new Map([['body *', [wrap, span, btn, other]]]) });
  assert.deepEqual([...W.resolveAll('text=Save')], [btn, other]);
});

test('resolveAll: role= maps tags + [role=], dedups, and filters by accessible name', () => {
  const native = el({ tag: 'BUTTON', text: 'Go' });
  const ariaBtn = el({ tag: 'DIV', attrs: { 'aria-label': 'Go' } });
  const other = el({ tag: 'BUTTON', text: 'Stop' });
  // `native` is served by BOTH queries to prove dedup.
  const W = installHelpers({
    qsa: new Map([
      ['button', [native, other]],
      ['[role=button]', [ariaBtn, native]],
    ]),
  });
  assert.deepEqual([...W.resolveAll('role=button')], [native, other, ariaBtn], 'union, deduped');
  assert.deepEqual([...W.resolveAll('role=button[name="Go"]')], [native, ariaBtn], 'aria-label OR text name match');
  assert.deepEqual([...W.resolveAll('role=button[name="Nope"]')], []);
  assert.deepEqual([...W.resolveAll('role=!!')], [], 'malformed role selector resolves to nothing');
});

test('pick: default is the LAST match; an index picks that match', () => {
  const a = el({ text: 'a' }), b = el({ text: 'b' });
  const W = installHelpers({ qsa: new Map([['.x', [a, b]]]) });
  assert.equal(W.pick('.x', null), b, 'null index -> last (freshest render wins)');
  assert.equal(W.pick('.x', 0), a);
  assert.equal(W.pick('.missing', null), null);
});

// ---- actionability probe (state) ----------------------------------------------

test('state: visible + enabled + editable + value/checked surface', () => {
  const input = el({ tag: 'INPUT', text: '', rect: { x: 10, y: 10, w: 100, h: 20 }, value: 'abc', checked: false });
  const W = installHelpers({ elementFromPoint: () => input });
  const s = W.state(input);
  assert.equal(s.visible, true);
  assert.equal(s.enabled, true);
  assert.equal(s.editable, true, 'INPUT without readOnly is editable');
  assert.equal(s.value, 'abc');
  assert.deepEqual(JSON.parse(JSON.stringify(s.box)), { x: 10, y: 10, w: 100, h: 20 });

  const disabled = el({ tag: 'BUTTON', disabled: true });
  assert.equal(installHelpers({ elementFromPoint: () => disabled }).state(disabled).enabled, false);
  const ariaDisabled = el({ tag: 'BUTTON', attrs: { 'aria-disabled': 'true' } });
  assert.equal(installHelpers({ elementFromPoint: () => ariaDisabled }).state(ariaDisabled).enabled, false);
  const readOnly = el({ tag: 'INPUT', readOnly: true });
  assert.equal(installHelpers({ elementFromPoint: () => readOnly }).state(readOnly).editable, false);
});

test('state: display:none / zero-size / opacity:0 are not visible', () => {
  for (const style of [{ display: 'none' }, { visibility: 'hidden' }, { opacity: '0' }]) {
    const e = el({ style });
    assert.equal(installHelpers().state(e).visible, false, JSON.stringify(style));
  }
  const zero = el({ rect: { x: 0, y: 0, w: 0, h: 0 } });
  assert.equal(installHelpers().state(zero).visible, false, 'zero-size box');
});

test('state: hit-test probes multiple points — a centre-only occluder does not block', () => {
  const target = el({ rect: { x: 0, y: 0, w: 100, h: 100 } });
  const occluder = el();
  // Occluder covers ONLY the centre point; the 4 quarter-points reach the target.
  const centreOnly = (x, y) => (x === 50 && y === 50 ? occluder : target);
  assert.equal(installHelpers({ elementFromPoint: centreOnly }).state(target).hit, true,
    'reachable at a quarter point despite an occluded centre');
  // A real blocking overlay covers every probe point.
  assert.equal(installHelpers({ elementFromPoint: () => occluder }).state(target).hit, false,
    'fully-covered element is not hittable');
  // Hitting a DESCENDANT of the target still counts (el.contains(top)).
  const child = el();
  const parent = el({ rect: { x: 0, y: 0, w: 100, h: 100 }, contains: (o) => o === child });
  assert.equal(installHelpers({ elementFromPoint: () => child }).state(parent).hit, true);
});

// ---- aria snapshot -------------------------------------------------------------

test('ariaSnapshot: roles by tag, names, values, and generic-container flattening', () => {
  const btn = el({ tag: 'BUTTON', text: 'Save' });
  const input = el({ tag: 'INPUT', attrs: { placeholder: 'Email' }, value: 'a@b.c', type: 'text' });
  // The real DOM exposes the input type both as an attribute (roleOf reads it)
  // and as a property (the value/checked branches read it) — mirror both.
  const check = el({ tag: 'INPUT', attrs: { type: 'checkbox' }, type: 'checkbox', checked: true });
  const hidden = el({ tag: 'BUTTON', text: 'Ghost', style: { display: 'none' } });
  const wrapper = el({ tag: 'DIV' }); // generic container -> flattened away
  wrapper.children = [btn, input, check, hidden];
  const heading = el({ tag: 'H2', text: 'Settings', childNodes: [{ nodeType: 3, nodeValue: 'Settings' }] });
  const root = el({ tag: 'DIV' });
  root.children = [heading, wrapper];

  const snap = JSON.parse(JSON.stringify(installHelpers().ariaSnapshot(root)));
  assert.deepEqual(snap, [
    { role: 'heading', name: 'Settings' },
    { role: 'button', name: 'Save' },
    { role: 'textbox', name: 'Email', value: 'a@b.c' },
    { role: 'checkbox', checked: true },
  ], 'containers flattened, invisible pruned, roles/names/value/checked surfaced');
});

test('ariaSnapshot: aria-label wins, aria-labelledby resolves through getElementById', () => {
  const label = el({ tag: 'SPAN', text: 'The Label' });
  const byLabel = el({ tag: 'BUTTON', attrs: { 'aria-labelledby': 'lbl' }, text: 'ignored' });
  const byAria = el({ tag: 'BUTTON', attrs: { 'aria-label': 'Direct' }, text: 'ignored' });
  const root = el({ tag: 'DIV' });
  root.children = [byAria, byLabel];
  const snap = JSON.parse(JSON.stringify(installHelpers({ byId: { lbl: label } }).ariaSnapshot(root)));
  assert.deepEqual(snap.map((n) => n.name), ['Direct', 'The Label']);
});

// ---- scroll into view, call records, chunked reads ------------------------------

test('scrollIntoViewIfNeeded: scrolls an off-viewport element into view, leaves a visible one alone', () => {
  const calls = [];
  const far = el({ rect: { x: 10, y: 2000, w: 50, h: 20 }, scrollIntoView: (o) => calls.push(o) });
  const near = el({ rect: { x: 10, y: 10, w: 50, h: 20 }, scrollIntoView: (o) => calls.push(o) });
  const W = installHelpers({ viewport: { w: 800, h: 600 } });
  assert.equal(W.scrollIntoViewIfNeeded(near), false);
  assert.equal(calls.length, 0);
  assert.equal(W.scrollIntoViewIfNeeded(far), true);
  // The stub never moves, so `nearest` leaves it clipped and the helper centres it.
  assert.deepEqual(JSON.parse(JSON.stringify(calls)),
    [{ block: 'nearest', inline: 'nearest', behavior: 'instant' }, { block: 'center', inline: 'center', behavior: 'instant' }]);
  const partly = el({ rect: { x: 790, y: 10, w: 50, h: 20 }, scrollIntoView: (o) => calls.push(o) });
  assert.equal(W.scrollIntoViewIfNeeded(partly), true, 'partly clipped counts as off-viewport');
  assert.equal(installHelpers().scrollIntoViewIfNeeded(far), false, 'no viewport size known -> no-op');
});

// A list inside a scroll container (overflow:auto) at the top of a tall viewport:
// the row's box lies inside the VIEWPORT, yet the container clips it. Scrolling it
// in moves the row to `shownY`. elementFromPoint mirrors a browser: inside the
// container's box it returns the row where the row is visible, else the container
// (an ANCESTOR of the row — which must not count as a hit); outside it, the body.
function nestedScroller({ rowY, shownY = 40, onScroll = () => {} } = {}) {
  const body = el({ tag: 'BODY', rect: { x: 0, y: 0, w: 800, h: 600 } });
  const box = { x: 0, y: 0, w: 200, h: 100 };
  const rowRect = { x: 0, y: rowY, w: 200, h: 20 };
  const scroller = el({ rect: box, style: { overflowX: 'hidden', overflowY: 'auto' } });
  const calls = [];
  const row = el({ tag: 'BUTTON', rect: rowRect, parentNode: scroller,
    scrollIntoView: (o) => { calls.push(o); onScroll(o, rowRect); if (!o || o.block !== 'nearest' || rowRect.y > box.h) rowRect.y = shownY; } });
  scroller.parentNode = body;
  scroller.contains = (o) => o === scroller || o === row;
  body.contains = (o) => o === body || o === scroller || o === row;
  const inside = (r, x, y) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
  const elementFromPoint = (x, y) => (inside(box, x, y) ? (inside(rowRect, x, y) ? row : scroller) : body);
  return { row, scroller, rowRect, calls, elementFromPoint };
}

test('state: a row clipped out of its scroll container is not hittable, though its ancestor is under the point', () => {
  const s = nestedScroller({ rowY: 300 });
  const W = installHelpers({ elementFromPoint: s.elementFromPoint, viewport: { w: 800, h: 600 } });
  assert.equal(W.state(s.row).hit, false, 'only the container/body is under the row box');
  s.rowRect.y = 40;
  assert.equal(W.state(s.row).hit, true, 'scrolled into the container: hittable');
});

test('scrollIntoViewIfNeeded: reveals a row clipped by a nested scroll container (nearest, then centre)', () => {
  const s = nestedScroller({ rowY: 300 });
  const W = installHelpers({ elementFromPoint: s.elementFromPoint, viewport: { w: 800, h: 600 } });
  assert.equal(W.scrollIntoViewIfNeeded(s.row), true, 'fits the viewport but the container clips it');
  assert.deepEqual(JSON.parse(JSON.stringify(s.calls)), [{ block: 'nearest', inline: 'nearest', behavior: 'instant' }],
    'nearest was enough: the row is visible and hittable afterwards');
  assert.equal(s.rowRect.y, 40);
  assert.equal(W.scrollIntoViewIfNeeded(s.row), false, 'idempotent once revealed');
  assert.equal(s.calls.length, 1);
});

test('scrollIntoViewIfNeeded: centres when nearest leaves the row unreachable', () => {
  // After a `nearest` scroll a sticky header sits over the row; only centring frees it.
  const s = nestedScroller({ rowY: 300, onScroll: (o, r) => { r.y = o.block === 'nearest' ? 80 : 40; } });
  const header = el();
  const efp = (x, y) => (y >= 75 && y < 100 ? header : s.elementFromPoint(x, y));
  const W = installHelpers({ elementFromPoint: efp, viewport: { w: 800, h: 600 } });
  assert.equal(W.scrollIntoViewIfNeeded(s.row), true);
  assert.deepEqual(JSON.parse(JSON.stringify(s.calls)),
    [{ block: 'nearest', inline: 'nearest', behavior: 'instant' }, { block: 'center', inline: 'center', behavior: 'instant' }]);
  assert.equal(W.state(s.row).hit, true);
});

test('scrollIntoViewIfNeeded: an occluded but unclipped element is not scrolled', () => {
  const s = nestedScroller({ rowY: 40 });
  const W = installHelpers({ elementFromPoint: () => el(), viewport: { w: 800, h: 600 } });
  assert.equal(W.scrollIntoViewIfNeeded(s.row), false, 'an overlay is not a reason to scroll');
  assert.equal(s.calls.length, 0);
});

test('clipping ignores overflow ancestors a fixed or absolute element escapes', () => {
  // A position:fixed popover inside a small overflow:hidden container is drawn
  // outside it; the container must not count as clipping it.
  const s = nestedScroller({ rowY: 300 });
  s.row._style.position = 'fixed';
  const efp = (x, y) => (y >= 300 && y < 320 && x < 200 ? s.row : s.elementFromPoint(x, y));
  const W = installHelpers({ elementFromPoint: efp, viewport: { w: 800, h: 600 } });
  assert.equal(W.state(s.row).hit, true);
  assert.equal(W.scrollIntoViewIfNeeded(s.row), false);
  // position:absolute whose containing block lies above the scroller escapes it too.
  s.row._style.position = 'absolute';
  assert.equal(W.state(s.row).hit, true);
  assert.equal(W.scrollIntoViewIfNeeded(s.row), false);
  // ...but not when the scroller itself is positioned (it is the containing block).
  s.scroller._style.position = 'relative';
  assert.equal(W.state(s.row).hit, false);
});
test('a transformed scroller clips fixed and absolute targets (it is their containing block)', () => {
  for (const position of ['fixed', 'absolute']) {
    const s = nestedScroller({ rowY: 300 });
    s.row._style.position = position;
    s.scroller._style.transform = 'translateZ(0)'; // static, but transformed
    const efp = (x, y) => (y >= 300 && y < 320 && x < 200 ? s.row : s.elementFromPoint(x, y));
    const W = installHelpers({ elementFromPoint: efp, viewport: { w: 800, h: 600 } });
    assert.equal(W.state(s.row).hit, false, `${position}: clipped by the transformed scroller`);
    assert.equal(W.scrollIntoViewIfNeeded(s.row), true, `${position}: scrolled into it`);
  }
  // will-change / filter / contain establish the containing block too.
  for (const style of [{ willChange: 'transform' }, { filter: 'blur(1px)' }, { contain: 'paint' }]) {
    const s = nestedScroller({ rowY: 300 });
    s.row._style.position = 'fixed';
    Object.assign(s.scroller._style, style);
    const W = installHelpers({ elementFromPoint: () => s.row, viewport: { w: 800, h: 600 } });
    assert.equal(W.state(s.row).hit, false, JSON.stringify(style));
  }
});

test('clipping follows composed ancestry: a slotted row is clipped by a scroller inside the shadow root', () => {
  const body = el({ tag: 'BODY', rect: { x: 0, y: 0, w: 800, h: 600 } });
  const host = el({ tag: 'X-LIST', rect: { x: 0, y: 0, w: 400, h: 400 }, parentNode: body });
  const shadowRoot = { nodeType: 11, host };
  const scroller = el({ rect: { x: 0, y: 0, w: 200, h: 100 }, style: { overflowY: 'auto' }, parentNode: shadowRoot });
  const slot = el({ tag: 'SLOT', rect: { x: 0, y: 0, w: 0, h: 0 }, style: { display: 'contents' }, parentNode: scroller });
  const row = el({ tag: 'BUTTON', rect: { x: 0, y: 300, w: 200, h: 20 }, parentNode: host, assignedSlot: slot });
  const W = installHelpers({ elementFromPoint: () => host, viewport: { w: 800, h: 600 } });
  assert.deepEqual(JSON.parse(JSON.stringify(W.visibleRect(row))), { l: 0, t: 300, r: 200, b: 100 }, 'empty: clipped away');
  assert.equal(W.state(row).hit, false);
});

test('clipping uses the scrollport, not the border box: a row under a thick border is clipped', () => {
  // 40px top and bottom borders: the scrollport is y 40..60 of the 0..100 box.
  const s = nestedScroller({ rowY: 10 });
  Object.assign(s.scroller, { clientLeft: 0, clientTop: 40, clientWidth: 200, clientHeight: 20, offsetWidth: 200, offsetHeight: 100 });
  const W = installHelpers({ elementFromPoint: (x, y) => (y >= 40 && y < 60 ? s.elementFromPoint(x, y) : s.scroller), viewport: { w: 800, h: 600 } });
  assert.equal(W.state(s.row).hit, false, 'the scroller border is under every point of the row');
  // A transformed (scaled 2x) scroller scales its scrollport too.
  const t = nestedScroller({ rowY: 0 });
  Object.assign(t.scroller, { clientLeft: 5, clientTop: 5, clientWidth: 90, clientHeight: 40, offsetWidth: 100, offsetHeight: 50 });
  assert.deepEqual(JSON.parse(JSON.stringify(installHelpers({ viewport: { w: 800, h: 600 } }).visibleRect(t.row))),
    { l: 10, t: 10, r: 190, b: 20 });
});

test('the body clips like a scroll container when the root element does not propagate its overflow', () => {
  // html { overflow: hidden } + a 200px body { overflow: auto }: the row at y 400 is
  // inside the 600px viewport but clipped by the body.
  const html = el({ tag: 'HTML', rect: { x: 0, y: 0, w: 800, h: 600 }, style: { overflowX: 'hidden', overflowY: 'hidden' } });
  const body = el({ tag: 'BODY', rect: { x: 0, y: 0, w: 800, h: 200 }, style: { overflowX: 'auto', overflowY: 'auto' }, parentNode: html });
  const calls = [];
  const row = el({ tag: 'BUTTON', rect: { x: 0, y: 400, w: 100, h: 20 }, parentNode: body, scrollIntoView: (o) => calls.push(o) });
  body.contains = (o) => o === body || o === row;
  const efp = (x, y) => (y < 200 ? body : html);
  const W = installHelpers({ elementFromPoint: efp, viewport: { w: 800, h: 600 }, body, documentElement: html });
  assert.equal(W.state(row).hit, false, 'clipped by the body');
  assert.equal(W.scrollIntoViewIfNeeded(row), true, 'scrolls the body');
  assert.ok(calls.length > 0);
  // With the root's overflow visible, the body's overflow belongs to the viewport.
  html._style.overflowX = html._style.overflowY = 'visible';
  const W2 = installHelpers({ elementFromPoint: () => row, viewport: { w: 800, h: 600 }, body, documentElement: html });
  assert.equal(W2.state(row).hit, true, 'the viewport, not the body, clips');
});

test('hitPoint: only the target or its composed descendants count, never an ancestor', () => {
  const s = nestedScroller({ rowY: 40 });
  const W = installHelpers({ elementFromPoint: () => s.scroller, viewport: { w: 800, h: 600 } });
  assert.equal(W.hitPoint(s.row), null, 'the container under the point is not the row');
  // A node inside the row's own shadow root (retargeting aside) is the row's.
  const inner = { parentNode: { nodeType: 11, host: s.row } };
  assert.ok(installHelpers({ elementFromPoint: () => inner, viewport: { w: 800, h: 600 } }).hitPoint(s.row));
});

test('scrollIntoViewIfNeeded: a scroll-behavior:smooth scroller is scrolled instantly', () => {
  // The stub only moves for an instant scroll, as a smooth scroll lands later.
  const s = nestedScroller({ rowY: 300, onScroll: (o, r) => { r.y = o.behavior === 'instant' ? 40 : 300; } });
  s.scroller._style.scrollBehavior = 'smooth';
  const W = installHelpers({ elementFromPoint: s.elementFromPoint, viewport: { w: 800, h: 600 } });
  assert.equal(W.scrollIntoViewIfNeeded(s.row), true);
  assert.equal(s.calls.length, 1, 'nearest landed at once; no centre scroll cancelled it');
  assert.equal(s.calls[0].behavior, 'instant');
});


test('callFree drops the page-side backend call record', () => {
  const W = installHelpers();
  W._calls[5] = { done: true, value: 1 };
  assert.equal(W.callDone(5), 1);
  W.callFree(5);
  assert.equal(W.callDone(5), -1);
});

test('bigInit/bigAt/bigFree: host value contract, keyed buffers, surrogate-safe slices', () => {
  const W = installHelpers();
  const read = (key, n) => { let out = '', off = 0; const len = W._big[key].length; while (off < len) { const p = W.bigAt(key, off, n); out += p; off += p.length; } return out; };
  assert.equal(W.bigInit('a', null), 0);
  assert.equal(W.bigInit('b', undefined), 0);
  assert.equal(W.bigInit('c', () => 1), 0, 'unserializable -> empty');
  W.bigInit('d', { x: 1 }); assert.equal(read('d', 2), '{"x":1}');
  const s = 'a\u{1F600}\u{1F600}b';
  W.bigInit('e', s);
  assert.equal(W.bigAt('e', 0, 2), 'a', 'a slice never ends on a high surrogate');
  for (const n of [2, 3, 4, 5]) assert.equal(read('e', n), s, `chunk ${n}`);
  W.bigInit('f', 'keep');
  W.bigFree('e');
  assert.equal(W.bigAt('e', 0, 2), null, 'freed buffer is gone');
  assert.equal(W.bigAt('f', 0, 4), 'keep', 'other keys untouched');
});

// ---- evaluateAsync slots ------------------------------------------------------

const settle = () => new Promise((r) => setImmediate(r));

test('asyncStart/asyncPoll/asyncValue: a resolved promise comes back as JSON text', async () => {
  const W = installHelpers();
  assert.equal(W.asyncStart('k', () => Promise.resolve({ a: 1 })), 1);
  assert.equal(W.asyncPoll('k'), 0, 'pending until the promise settles');
  await settle();
  assert.equal(W.asyncPoll('k'), 1);
  assert.equal(W.asyncValue('k'), '{"a":1}');
  W.asyncStart('plain', () => 42); // a plain value is awaited like a promise
  W.asyncStart('undef', () => Promise.resolve(undefined));
  await settle();
  assert.equal(W.asyncValue('plain'), '42');
  assert.equal(W.asyncValue('undef'), '', 'undefined -> empty text');
});

test('asyncStart: rejection, a throwing expression and an unserialisable value report state 2', async () => {
  const W = installHelpers();
  W.asyncStart('rej', () => Promise.reject(new TypeError('nope')));
  W.asyncStart('throw', () => { throw new Error('sync'); });
  W.asyncStart('big', () => Promise.resolve(10n));
  W.asyncStart('str', () => Promise.reject('plain reason'));
  await settle();
  for (const k of ['rej', 'throw', 'big', 'str']) assert.equal(W.asyncPoll(k), 2, k);
  assert.equal(W.asyncError('rej'), 'TypeError: nope');
  assert.equal(W.asyncError('throw'), 'Error: sync');
  assert.match(W.asyncError('big'), /not JSON-serialisable/);
  assert.equal(W.asyncError('str'), 'plain reason');
});

test('asyncFree drops the slot; a late settlement is ignored; a lost slot is reported', async () => {
  const W = installHelpers();
  let resolve;
  W.asyncStart('k', () => new Promise((r) => { resolve = r; }));
  assert.equal(W.asyncFree('k'), 1);
  resolve('late');
  await settle();
  assert.equal(W.asyncPoll('k'), -1, 'freed slots stay gone');
  assert.throws(() => W.asyncValue('k'), /lost/);
});

test('asyncStart with a lease: a slot nobody polls is dropped, a polled one survives', async () => {
  // A client that disconnects mid-call never frees its slot. The lease bounds
  // that: a slot not polled within it is dropped when it settles (so a large
  // late result is not kept) or when any later call starts (a sweep).
  const W = installHelpers();
  let now = 1000;
  W._now = () => now;
  let resolveAbandoned;
  W.asyncStart('abandoned', () => new Promise((r) => { resolveAbandoned = r; }), 5000);
  let resolveOther;
  W.asyncStart('other', () => new Promise((r) => { resolveOther = r; }), 5000);
  W.asyncStart('stuck', () => new Promise(() => {}), 5000);
  now += 4000;
  assert.equal(W.asyncPoll('other'), 0, 'the live session keeps polling');
  now += 2000; // 6 s since anyone polled "abandoned" or "stuck"; 2 s for "other"
  resolveAbandoned('x'.repeat(1000));
  await settle();
  assert.equal(W.asyncPoll('abandoned'), -1, 'an overdue slot is dropped when it settles, value and all');
  W.asyncStart('next', () => 1, 5000);
  assert.equal(W.asyncPoll('stuck'), -1, 'a later call sweeps a never-settling overdue slot');
  resolveOther('ok');
  await settle();
  assert.equal(W.asyncPoll('other'), 1, "another session's polled slot survives the sweep");
  assert.equal(W.asyncValue('other'), '"ok"');
  // Without a lease (an older client), slots keep the old behaviour.
  W.asyncStart('legacy', () => new Promise(() => {}));
  now += 60000;
  W.asyncStart('sweeper', () => 1, 5000);
  assert.equal(W.asyncPoll('legacy'), 0);
});

// ---- explicit action position ---------------------------------------------------

test('hitPoint with a position tests exactly that point of the bounding box', () => {
  const child = el();
  const target = el({ rect: { x: 100, y: 50, w: 40, h: 20 }, contains: (o) => o === target || o === child });
  const parent = el({ contains: () => true });
  const seen = [];
  let top = target;
  const W = installHelpers({ elementFromPoint: (x, y) => { seen.push([x, y]); return top; }, viewport: { w: 800, h: 600 } });
  assert.deepEqual({ ...W.hitPoint(target, { x: 5, y: 15 }), top: undefined }, { x: 105, y: 65, top: undefined });
  assert.deepEqual(seen, [[105, 65]], 'only the requested point is probed');
  top = child;
  assert.ok(W.hitPoint(target, { x: 5, y: 15 }), 'a descendant under the point counts');
  top = parent;
  assert.equal(W.hitPoint(target, { x: 5, y: 15 }), null, 'an ancestor under an explicit point does not');
  top = target;
  assert.equal(W.hitPoint(target, { x: 40, y: 5 }), null, 'x == width is outside the box');
  assert.equal(W.hitPoint(target, { x: 5, y: -1 }), null);
  assert.equal(W.state(target, { x: 5, y: 15 }).hit, true);
  assert.equal(W.state(target, { x: 50, y: 15 }).hit, false, 'state() reports the hit at that point');
});

test('hitPoint with a position refuses a point clipped by the viewport', () => {
  const target = el({ rect: { x: 780, y: 10, w: 40, h: 20 } });
  const W = installHelpers({ elementFromPoint: () => target, viewport: { w: 800, h: 600 } });
  assert.ok(W.hitPoint(target, { x: 10, y: 5 }), 'visible part');
  assert.equal(W.hitPoint(target, { x: 30, y: 5 }), null, 'past the right edge of the viewport');
});

test('hitAt/stateAt/revealAt keep the exact point when an older client re-injects its helpers', () => {
  // Several clients share one page. An older one re-injects its bundle, replacing
  // W.hitPoint/W.state/W.visibleRect/... with versions that ignore a position.
  // The position-aware entry points this client calls must not depend on them.
  const target = el({ rect: { x: 0, y: 0, w: 100, h: 20 }, scrollIntoView: () => {} });
  const seen = [];
  const W = installHelpers({ elementFromPoint: (x, y) => { seen.push([x, y]); return target; }, viewport: { w: 800, h: 600 } });
  const centre = (e) => { const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, top: e }; };
  W.hitPoint = (e) => centre(e);
  W.visibleRect = () => ({ l: -1e6, t: -1e6, r: 1e6, b: 1e6 });
  W.owns = () => true;
  W.flatParent = () => null;
  W.state = (e) => ({ hit: !!centre(e), legacy: true });
  W.scrollIntoViewIfNeeded = () => false;
  const hit = W.hitAt(target, { x: 30, y: 5 });
  assert.equal(hit.x, 30, 'the requested x, not the centre (50)');
  assert.deepEqual(seen, [[30, 5]]);
  assert.equal(W.stateAt(target, { x: 30, y: 5 }).legacy, undefined, 'stateAt is this client\'s own');
  assert.equal(W.stateAt(target, { x: 130, y: 5 }).hit, false, 'a point outside the box is not hittable');
  assert.equal(W.revealAt(target, { x: 30, y: 5 }), false, 'unclipped: nothing to scroll');
});

test('revealAt with a position leaves a partly clipped element alone when that point is visible', () => {
  // A row wider than its scroll container: the box is clipped, the requested
  // point is not. Scrolling (nearest or centre) would move the point away.
  const s = nestedScroller({ rowY: 40 });
  s.rowRect.w = 400; // container is 200 wide
  const W = installHelpers({ elementFromPoint: s.elementFromPoint, viewport: { w: 800, h: 600 } });
  assert.equal(W.revealAt(s.row, { x: 20, y: 5 }), false);
  assert.equal(s.calls.length, 0, 'no scroll for a visible point');
  assert.equal(W.stateAt(s.row, { x: 20, y: 5 }).hit, true);
  assert.equal(W.revealAt(s.row, { x: 300, y: 5 }), true, 'a clipped point is still revealed (by scrolling to it, see below)');
});

test('leased async slots and transfer buffers expire on their own; polled ones survive', async () => {
  // A client that disconnects never calls again, so expiry cannot wait for the
  // next call: each lease has its own page-side timer.
  const W = installHelpers({ globals: { setTimeout } });
  W.asyncStart('abandoned', () => 'x'.repeat(1e6), 40);
  W.asyncStart('polled', () => new Promise(() => {}), 40);
  W.bigInit('abandonedBuf', 'y'.repeat(1000), 40);
  W.bigInit('readBuf', 'zz', 40);
  await settle();
  assert.equal(W._async.abandoned.s, 1, 'settled within its lease');
  const t0 = Date.now();
  while (Date.now() - t0 < 200) {
    assert.equal(W.asyncPoll('polled'), 0);
    assert.equal(W.bigAt('readBuf', 0, 1), 'z');
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal('abandoned' in W._async, false, 'an abandoned settled slot is dropped with no further call');
  assert.equal(W.bigAt('abandonedBuf', 0, 1), null, 'an abandoned transfer buffer too');
  assert.equal(W.asyncPoll('polled'), 0, 'a polled slot survives');
  assert.equal(W.bigAt('readBuf', 1, 1), 'z', 'a buffer being read survives');
  W.asyncFree('polled'); W.bigFree('readBuf');
  // No lease (an older client): no timer, the buffer stays until freed.
  W.bigInit('legacy', 'q');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(W.bigAt('legacy', 0, 1), 'q');
});

test('revealAt with a position scrolls that point into view, not the whole element', () => {
  // A 400 px row in a 200 px horizontal scrollport. x:380 is clipped; scrolling
  // the row "into view" (nearest or centre) cannot show it, scrolling to the point can.
  const body = el({ tag: 'BODY', rect: { x: 0, y: 0, w: 800, h: 600 } });
  const box = { x: 0, y: 0, w: 200, h: 100 };
  const rowRect = { x: 0, y: 40, w: 400, h: 20 };
  const scroller = el({ rect: box, style: { overflowX: 'auto', overflowY: 'hidden' },
    clientWidth: 200, clientHeight: 100, offsetWidth: 200, offsetHeight: 100, clientLeft: 0, clientTop: 0 });
  let left = 0;
  Object.defineProperty(scroller, 'scrollLeft', { get: () => left, set: (v) => { left = Math.max(0, Math.min(200, v)); rowRect.x = -left; } });
  Object.defineProperty(scroller, 'scrollTop', { get: () => 0, set: () => {} });
  const intoView = [];
  const row = el({ tag: 'DIV', rect: rowRect, parentNode: scroller,
    // the browser's own element reveal: aligns the row's start (nearest) or centre
    scrollIntoView: (o) => { intoView.push(o); scroller.scrollLeft = o.inline === 'center' ? 100 : 0; } });
  scroller.parentNode = body;
  scroller.contains = (o) => o === scroller || o === row;
  const inside = (r, x, y) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
  const W = installHelpers({ viewport: { w: 800, h: 600 },
    elementFromPoint: (x, y) => (inside(box, x, y) ? (inside(rowRect, x, y) ? row : scroller) : body) });
  assert.equal(W.stateAt(row, { x: 380, y: 5 }).hit, false, 'clipped before');
  assert.equal(W.revealAt(row, { x: 380, y: 5 }), true);
  const hit = W.hitAt(row, { x: 380, y: 5 });
  assert.ok(hit, `the point is visible and hittable after the reveal (scrollLeft ${left})`);
  assert.equal(hit.x, rowRect.x + 380);
  assert.deepEqual(intoView, [], 'the element itself was not scrolled into view');
});

// SVG elements are not HTML elements: no offsetWidth/offsetHeight, and a nested
// <svg> can report clientWidth/clientHeight 0. With display:block the UA's
// svg:not(:root) { overflow: hidden } makes them clip, to their own box.
function svgScene({ svgRect, client, circleRect }) {
  const body = el({ tag: 'BODY', rect: { x: 0, y: 0, w: 800, h: 600 } });
  const svg = el({ tag: 'svg', rect: svgRect, style: { overflowX: 'hidden', overflowY: 'hidden' },
    clientWidth: client.w, clientHeight: client.h, clientLeft: 0, clientTop: 0 });
  const circle = el({ tag: 'circle', rect: circleRect, parentNode: svg });
  svg.parentNode = body;
  svg.contains = (o) => o === svg || o === circle;
  const inside = (r, x, y) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
  const W = installHelpers({ body, viewport: { w: 800, h: 600 },
    elementFromPoint: (x, y) => (inside(circleRect, x, y) ? circle : inside(svgRect, x, y) ? svg : body) });
  return { W, circle };
}

test('an inline <svg> reporting a 0x0 client box does not hide its children', () => {
  const { W, circle } = svgScene({ svgRect: { x: 10, y: 10, w: 100, h: 100 }, client: { w: 0, h: 0 }, circleRect: { x: 40, y: 40, w: 20, h: 20 } });
  assert.equal(W.stateAt(circle).hit, true);
  assert.ok(W.hitAt(circle, { x: 5, y: 5 }));
});

test('a scaled <svg> clips to its scaled box, not its unscaled client size', () => {
  // 100x50 svg under transform:scale(2): bounding rect 200x100, client box 100x50.
  const { W, circle } = svgScene({ svgRect: { x: 0, y: 0, w: 200, h: 100 }, client: { w: 100, h: 50 }, circleRect: { x: 150, y: 70, w: 20, h: 20 } });
  assert.equal(W.stateAt(circle).hit, true, 'a circle in the scaled outer part is visible');
  const v = W.visibleRect(circle);
  assert.deepEqual([v.l, v.t, v.r, v.b], [150, 70, 170, 90]);
});
