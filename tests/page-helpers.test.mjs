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
function installHelpers({ qsa = new Map(), elementFromPoint = () => null, byId = {}, viewport = null, body, documentElement, globals = {}, windowProps = null, document: docProps = {} } = {}) {
  const document = {
    querySelectorAll: (s) => qsa.get(s) || [],
    elementFromPoint,
    getElementById: (id) => byId[id] || null,
    body,
    documentElement,
    ...docProps,
  };
  const win = { document, ...(viewport ? { innerWidth: viewport.w, innerHeight: viewport.h } : {}) };
  if (windowProps) Object.setPrototypeOf(win, windowProps);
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

test('stateAt: visible + enabled + editable + value/checked surface', () => {
  const input = el({ tag: 'INPUT', text: '', rect: { x: 10, y: 10, w: 100, h: 20 }, value: 'abc', checked: false });
  const W = installHelpers({ elementFromPoint: () => input });
  const s = W.stateAt(input);
  assert.equal(s.visible, true);
  assert.equal(s.enabled, true);
  assert.equal(s.editable, true, 'INPUT without readOnly is editable');
  assert.equal(s.value, 'abc');
  assert.deepEqual(JSON.parse(JSON.stringify(s.box)), { x: 10, y: 10, w: 100, h: 20 });

  const disabled = el({ tag: 'BUTTON', disabled: true });
  assert.equal(installHelpers({ elementFromPoint: () => disabled }).stateAt(disabled).enabled, false);
  const ariaDisabled = el({ tag: 'BUTTON', attrs: { 'aria-disabled': 'true' } });
  assert.equal(installHelpers({ elementFromPoint: () => ariaDisabled }).stateAt(ariaDisabled).enabled, false);
  const readOnly = el({ tag: 'INPUT', readOnly: true });
  assert.equal(installHelpers({ elementFromPoint: () => readOnly }).stateAt(readOnly).editable, false);
});

test('stateAt: display:none / zero-size / opacity:0 are not visible', () => {
  for (const style of [{ display: 'none' }, { visibility: 'hidden' }, { opacity: '0' }]) {
    const e = el({ style });
    assert.equal(installHelpers().stateAt(e).visible, false, JSON.stringify(style));
  }
  const zero = el({ rect: { x: 0, y: 0, w: 0, h: 0 } });
  assert.equal(installHelpers().stateAt(zero).visible, false, 'zero-size box');
});

test('stateAt: hit-test probes multiple points — a centre-only occluder does not block', () => {
  const target = el({ rect: { x: 0, y: 0, w: 100, h: 100 } });
  const occluder = el();
  // Occluder covers ONLY the centre point; the 4 quarter-points reach the target.
  const centreOnly = (x, y) => (x === 50 && y === 50 ? occluder : target);
  assert.equal(installHelpers({ elementFromPoint: centreOnly }).stateAt(target).hit, true,
    'reachable at a quarter point despite an occluded centre');
  // A real blocking overlay covers every probe point.
  assert.equal(installHelpers({ elementFromPoint: () => occluder }).stateAt(target).hit, false,
    'fully-covered element is not hittable');
  // Hitting a DESCENDANT of the target still counts (el.contains(top)).
  const child = el();
  const parent = el({ rect: { x: 0, y: 0, w: 100, h: 100 }, contains: (o) => o === child });
  assert.equal(installHelpers({ elementFromPoint: () => child }).stateAt(parent).hit, true);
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

test('revealAt: scrolls an off-viewport element into view, leaves a visible one alone', () => {
  const calls = [];
  const far = el({ rect: { x: 10, y: 2000, w: 50, h: 20 }, scrollIntoView: (o) => calls.push(o) });
  const near = el({ rect: { x: 10, y: 10, w: 50, h: 20 }, scrollIntoView: (o) => calls.push(o) });
  const W = installHelpers({ viewport: { w: 800, h: 600 } });
  assert.equal(W.revealAt(near), false);
  assert.equal(calls.length, 0);
  assert.equal(W.revealAt(far), true);
  // The stub never moves, so `nearest` leaves it clipped and the helper centres it.
  assert.deepEqual(JSON.parse(JSON.stringify(calls)),
    [{ block: 'nearest', inline: 'nearest', behavior: 'instant' }, { block: 'center', inline: 'center', behavior: 'instant' }]);
  const partly = el({ rect: { x: 790, y: 10, w: 50, h: 20 }, scrollIntoView: (o) => calls.push(o) });
  assert.equal(W.revealAt(partly), true, 'partly clipped counts as off-viewport');
  assert.equal(installHelpers().revealAt(far), false, 'no viewport size known -> no-op');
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

test('stateAt: a row clipped out of its scroll container is not hittable, though its ancestor is under the point', () => {
  const s = nestedScroller({ rowY: 300 });
  const W = installHelpers({ elementFromPoint: s.elementFromPoint, viewport: { w: 800, h: 600 } });
  assert.equal(W.stateAt(s.row).hit, false, 'only the container/body is under the row box');
  s.rowRect.y = 40;
  assert.equal(W.stateAt(s.row).hit, true, 'scrolled into the container: hittable');
});

test('revealAt: reveals a row clipped by a nested scroll container (nearest, then centre)', () => {
  const s = nestedScroller({ rowY: 300 });
  const W = installHelpers({ elementFromPoint: s.elementFromPoint, viewport: { w: 800, h: 600 } });
  assert.equal(W.revealAt(s.row), true, 'fits the viewport but the container clips it');
  assert.deepEqual(JSON.parse(JSON.stringify(s.calls)), [{ block: 'nearest', inline: 'nearest', behavior: 'instant' }],
    'nearest was enough: the row is visible and hittable afterwards');
  assert.equal(s.rowRect.y, 40);
  assert.equal(W.revealAt(s.row), false, 'idempotent once revealed');
  assert.equal(s.calls.length, 1);
});

test('revealAt: centres when nearest leaves the row unreachable', () => {
  // After a `nearest` scroll a sticky header sits over the row; only centring frees it.
  const s = nestedScroller({ rowY: 300, onScroll: (o, r) => { r.y = o.block === 'nearest' ? 80 : 40; } });
  const header = el();
  const efp = (x, y) => (y >= 75 && y < 100 ? header : s.elementFromPoint(x, y));
  const W = installHelpers({ elementFromPoint: efp, viewport: { w: 800, h: 600 } });
  assert.equal(W.revealAt(s.row), true);
  assert.deepEqual(JSON.parse(JSON.stringify(s.calls)),
    [{ block: 'nearest', inline: 'nearest', behavior: 'instant' }, { block: 'center', inline: 'center', behavior: 'instant' }]);
  assert.equal(W.stateAt(s.row).hit, true);
});

test('revealAt: an occluded but unclipped element is not scrolled', () => {
  const s = nestedScroller({ rowY: 40 });
  const W = installHelpers({ elementFromPoint: () => el(), viewport: { w: 800, h: 600 } });
  assert.equal(W.revealAt(s.row), false, 'an overlay is not a reason to scroll');
  assert.equal(s.calls.length, 0);
});

test('clipping ignores overflow ancestors a fixed or absolute element escapes', () => {
  // A position:fixed popover inside a small overflow:hidden container is drawn
  // outside it; the container must not count as clipping it.
  const s = nestedScroller({ rowY: 300 });
  s.row._style.position = 'fixed';
  const efp = (x, y) => (y >= 300 && y < 320 && x < 200 ? s.row : s.elementFromPoint(x, y));
  const W = installHelpers({ elementFromPoint: efp, viewport: { w: 800, h: 600 } });
  assert.equal(W.stateAt(s.row).hit, true);
  assert.equal(W.revealAt(s.row), false);
  // position:absolute whose containing block lies above the scroller escapes it too.
  s.row._style.position = 'absolute';
  assert.equal(W.stateAt(s.row).hit, true);
  assert.equal(W.revealAt(s.row), false);
  // ...but not when the scroller itself is positioned (it is the containing block).
  s.scroller._style.position = 'relative';
  assert.equal(W.stateAt(s.row).hit, false);
});
test('a transformed scroller clips fixed and absolute targets (it is their containing block)', () => {
  for (const position of ['fixed', 'absolute']) {
    const s = nestedScroller({ rowY: 300 });
    s.row._style.position = position;
    s.scroller._style.transform = 'translateZ(0)'; // static, but transformed
    const efp = (x, y) => (y >= 300 && y < 320 && x < 200 ? s.row : s.elementFromPoint(x, y));
    const W = installHelpers({ elementFromPoint: efp, viewport: { w: 800, h: 600 } });
    assert.equal(W.stateAt(s.row).hit, false, `${position}: clipped by the transformed scroller`);
    assert.equal(W.revealAt(s.row), true, `${position}: scrolled into it`);
  }
  // will-change / filter / contain establish the containing block too.
  for (const style of [{ willChange: 'transform' }, { filter: 'blur(1px)' }, { contain: 'paint' }]) {
    const s = nestedScroller({ rowY: 300 });
    s.row._style.position = 'fixed';
    Object.assign(s.scroller._style, style);
    const W = installHelpers({ elementFromPoint: () => s.row, viewport: { w: 800, h: 600 } });
    assert.equal(W.stateAt(s.row).hit, false, JSON.stringify(style));
  }
});

test('a top-layer element (modal dialog, open popover, fullscreen) escapes every clip above it', () => {
  // A modal <dialog>, an open popover or the fullscreen element is drawn in
  // the top layer: no ancestor clips it, not even a transformed (or contained)
  // scroller that would be the containing block of an ordinary fixed box.
  // A selector the engine does not know throws; that must not break the probe.
  const kinds = {
    modal: { matches: (s) => s === ':modal' },
    popover: { matches: (s) => { if (s === ':modal') throw new SyntaxError('unsupported'); return s === ':popover-open'; } },
    fullscreen: { fullscreen: true },
  };
  for (const [kind, opts] of Object.entries(kinds)) {
    for (const style of [{ transform: 'translateZ(0)' }, { containerType: 'inline-size' }]) {
      const s = nestedScroller({ rowY: 300 });
      s.row._style.position = 'fixed';
      Object.assign(s.scroller._style, style);
      if (opts.matches) s.row.matches = opts.matches;
      const efp = (x, y) => (y >= 300 && y < 320 && x < 200 ? s.row : s.elementFromPoint(x, y));
      const W = installHelpers({ elementFromPoint: efp, viewport: { w: 800, h: 600 },
        document: opts.fullscreen ? { fullscreenElement: s.row } : {} });
      const what = `${kind} ${JSON.stringify(style)}`;
      assert.equal(W.stateAt(s.row).hit, true, `${what}: viewport-contained, hittable`);
      assert.deepEqual(JSON.parse(JSON.stringify(W.visibleRect(s.row))), { l: 0, t: 300, r: 200, b: 320 }, what);
      assert.equal(W.revealAt(s.row), false, `${what}: nothing to scroll`);
    }
  }
});

test('a button inside a top-layer dialog is clipped by the dialog, not by the dialog\'s ancestors', () => {
  const body = el({ tag: 'BODY', rect: { x: 0, y: 0, w: 800, h: 600 } });
  const outer = el({ rect: { x: 0, y: 0, w: 200, h: 100 }, parentNode: body, style: { overflowX: 'hidden', overflowY: 'hidden', transform: 'scale(1)' } });
  const dialog = el({ tag: 'DIALOG', rect: { x: 0, y: 250, w: 300, h: 100 }, parentNode: outer,
    style: { position: 'fixed', overflowX: 'auto', overflowY: 'auto' }, matches: (s) => s === ':modal' });
  const btnRect = { x: 10, y: 300, w: 50, h: 20 };
  const btn = el({ tag: 'BUTTON', rect: btnRect, parentNode: dialog });
  const W = installHelpers({ elementFromPoint: () => btn, viewport: { w: 800, h: 600 } });
  assert.equal(W.stateAt(btn).hit, true, 'the transformed overflow:hidden ancestor does not clip the dialog');
  btnRect.y = 360; // below the dialog's own scrollport: the dialog clips it
  assert.equal(W.stateAt(btn).hit, false, 'the dialog still clips its own content');
});

test('without :modal an open dialog is never clipped by its ancestors, and only what is drawn on top is hit', () => {
  // The engine throws on :modal, so every open dialog counts as top layer. A
  // modal one is drawn above the clipping, transformed box: hittable. A
  // modeless one (show()) is clipped there: the probe finds the body, an
  // ancestor outside the dialog, which is no hit.
  const noModal = (sel) => { if (sel === ':modal' || sel === ':popover-open') throw new SyntaxError(sel); return false; };
  for (const modal of [true, false]) {
    const s = nestedScroller({ rowY: 300 });
    s.row.tagName = 'DIALOG';
    s.row.open = true;
    s.row.matches = noModal;
    s.row._style.position = modal ? 'fixed' : 'absolute';
    s.scroller._style.transform = 'translateZ(0)';
    const efp = (x, y) => (modal && y >= 300 && y < 320 && x < 200 ? s.row : s.elementFromPoint(x, y));
    const W = installHelpers({ elementFromPoint: efp, viewport: { w: 800, h: 600 } });
    assert.equal(W.stateAt(s.row).hit, modal, modal ? 'modal: top layer, hittable' : 'modeless: the body under it is no hit');
  }
  // A closed dialog is never top layer.
  const s = nestedScroller({ rowY: 300 });
  Object.assign(s.row, { tagName: 'DIALOG', open: false, matches: noModal });
  s.row._style.position = 'fixed';
  s.scroller._style.transform = 'translateZ(0)';
  const W = installHelpers({ elementFromPoint: () => s.row, viewport: { w: 800, h: 600 } });
  assert.equal(W.stateAt(s.row).hit, false);
});

// The clipping, transformed box of nestedScroller (x 0..200, y 0..100) holding an
// open <dialog> on an engine that throws on :modal. elementFromPoint mirrors a
// browser: where `drawn(x, y)` says the dialog is drawn, it finds `button` inside
// `buttonRect`, else the dialog; elsewhere the scroller's or body's own answer.
function dialogWithoutModal({ dialogRect, position, buttonRect, buttonStyle = {}, drawn }) {
  const s = nestedScroller({ rowY: 0 });
  s.scroller._style.transform = 'translateZ(0)';
  const noModal = (sel) => { if (sel === ':modal' || sel === ':popover-open') throw new SyntaxError(sel); return false; };
  const dialog = el({ tag: 'DIALOG', rect: dialogRect, parentNode: s.scroller, open: true, matches: noModal, style: { position } });
  const button = el({ tag: 'BUTTON', rect: buttonRect, parentNode: dialog, style: buttonStyle });
  dialog.contains = (o) => o === dialog || o === button;
  s.scroller.contains = (o) => o === s.scroller || o === dialog || o === button;
  const inside = (r, x, y) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
  const elementFromPoint = (x, y) => (inside(buttonRect, x, y) && drawn(x, y) ? button
    : inside(dialogRect, x, y) && drawn(x, y) ? dialog : s.elementFromPoint(x, y));
  return { dialog, button, scroller: s.scroller, elementFromPoint };
}

test('without :modal, no probe of a clipped modeless dialog\'s button reports the box or the body as a hit', () => {
  // show(): drawn in the box, which clips it at y 100; the button below that is
  // hidden. Probes there find the body or the box, ancestors outside the dialog.
  const d = dialogWithoutModal({ dialogRect: { x: 0, y: 20, w: 200, h: 120 }, position: 'absolute',
    buttonRect: { x: 10, y: 110, w: 50, h: 20 }, drawn: (x, y) => x < 200 && y < 100 });
  const W = installHelpers({ elementFromPoint: d.elementFromPoint, viewport: { w: 800, h: 600 } });
  assert.equal(W.hitAt(d.button), null, 'nothing to click: no event lands on another element');
  assert.equal(W.hitAt(d.button, { x: 5, y: 5 }), null, 'nor at a given point');
  assert.equal(W.stateAt(d.button).hit, false);
  // Where the dialog itself is drawn, it is hit.
  assert.equal(W.hitAt(d.dialog).top, d.dialog);
});

test('without :modal, a modeless dialog\'s button with a 4 px strip inside the clipping box is hit in that strip', () => {
  // show(): drawn in the box, which clips it at y 100; only y 96..100 of the
  // button shows. Probes from the clipped geometry find it there; elsewhere
  // they find the body, an ancestor outside the dialog, which is no hit.
  const d = dialogWithoutModal({ dialogRect: { x: 0, y: 20, w: 200, h: 120 }, position: 'absolute',
    buttonRect: { x: 10, y: 96, w: 50, h: 40 }, drawn: (x, y) => x < 200 && y < 100 });
  const W = installHelpers({ elementFromPoint: d.elementFromPoint, viewport: { w: 800, h: 600 } });
  const hit = W.hitAt(d.button);
  assert.ok(hit, 'hittable in the strip');
  assert.equal(hit.top, d.button);
  assert.ok(hit.y >= 96 && hit.y < 100, `in the strip: ${hit.y}`);
  assert.equal(W.stateAt(d.button).hit, true);
  assert.equal(W.revealAt(d.button), false, 'hittable as it is: nothing to scroll');
  assert.ok(W.hitAt(d.button, { x: 5, y: 2 }), 'a positioned point in the strip');
  assert.equal(W.hitAt(d.button, { x: 5, y: 10 }), null, 'a positioned point below it is not');
});

test('without :modal, slotted content of a modeless dialog in a shadow root never takes its shadow host as a hit', () => {
  // The host's shadow root holds a clipping, transformed frame with an open
  // modeless dialog whose <slot> shows the host's light-DOM button. The frame
  // hides the button: under it is the host, an ancestor outside the dialog in
  // the flat tree (button -> slot -> dialog -> frame -> host), though in the
  // DOM the button is the host's own child.
  const noModal = (sel) => { if (sel === ':modal' || sel === ':popover-open') throw new SyntaxError(sel); return false; };
  const body = el({ tag: 'BODY', rect: { x: 0, y: 0, w: 800, h: 600 } });
  const host = el({ tag: 'X-PANEL', rect: { x: 0, y: 0, w: 800, h: 600 }, parentNode: body });
  const shadowRoot = { nodeType: 11, host };
  const frame = el({ rect: { x: 0, y: 0, w: 200, h: 100 }, parentNode: shadowRoot, style: { overflowX: 'hidden', overflowY: 'hidden', transform: 'translateZ(0)' } });
  const dialog = el({ tag: 'DIALOG', rect: { x: 0, y: 0, w: 200, h: 160 }, parentNode: frame, open: true, matches: noModal, style: { position: 'absolute' } });
  const slot = el({ tag: 'SLOT', rect: { x: 0, y: 0, w: 0, h: 0 }, parentNode: dialog, style: { display: 'contents' } });
  const buttonRect = { x: 10, y: 110, w: 50, h: 20 };
  const button = el({ tag: 'BUTTON', rect: buttonRect, parentNode: host, assignedSlot: slot });
  host.contains = (o) => o === host || o === button;
  body.contains = (o) => o === body || o === host || o === button;
  const inside = (r, x, y) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
  const efp = (x, y) => (inside(buttonRect, x, y) && y < 100 ? button : inside(dialog.getBoundingClientRect(), x, y) && x < 200 && y < 100 ? dialog : host);
  const W = installHelpers({ body, elementFromPoint: efp, viewport: { w: 800, h: 600 } });
  assert.equal(W.hitAt(button), null, 'a default click finds only the host: no hit');
  assert.equal(W.hitAt(button, { x: 5, y: 5 }), null, 'nor a positioned one');
  assert.equal(W.stateAt(button).hit, false);
  buttonRect.y = 40; // inside the frame: drawn, hit
  assert.equal(W.hitAt(button).top, button);
  assert.equal(W.hitAt(button, { x: 5, y: 5 }).top, button);
});

test('without :modal, a fixed child of a modeless dialog is hit where it is drawn outside the box', () => {
  const d = dialogWithoutModal({ dialogRect: { x: 0, y: 20, w: 200, h: 60 }, position: 'absolute',
    buttonRect: { x: 300, y: 300, w: 50, h: 20 }, buttonStyle: { position: 'fixed' }, drawn: (x, y) => (x < 200 && y < 100) || x >= 300 });
  const W = installHelpers({ elementFromPoint: d.elementFromPoint, viewport: { w: 800, h: 600 } });
  assert.equal(W.stateAt(d.button).hit, true);
  assert.equal(W.hitAt(d.button).top, d.button);
});

test('without :modal, a modal dialog with a covered centre, an off-screen centre or a thin visible strip gets its button clicked', () => {
  const cases = {
    // Centre (400, 250) under another element; the button at (310, 210) is reachable.
    covered: { dialogRect: { x: 300, y: 200, w: 200, h: 100 }, buttonRect: { x: 310, y: 210, w: 50, h: 20 },
      drawn: (x, y) => !(x >= 350 && x < 450 && y >= 230 && y < 270) },
    // Centre (-50, 250) left of the viewport; the button at (10, 210), below the box, is reachable.
    offscreen: { dialogRect: { x: -150, y: 200, w: 200, h: 100 }, buttonRect: { x: 10, y: 210, w: 30, h: 20 },
      drawn: (x) => x >= 0 },
    // Only a 4 px strip of the dialog and its wide button shows at the left edge.
    strip: { dialogRect: { x: -196, y: 200, w: 200, h: 100 }, buttonRect: { x: -190, y: 210, w: 194, h: 20 },
      drawn: (x) => x >= 0 },
  };
  for (const [what, c] of Object.entries(cases)) {
    const d = dialogWithoutModal({ ...c, position: 'fixed' });
    const W = installHelpers({ elementFromPoint: d.elementFromPoint, viewport: { w: 800, h: 600 } });
    assert.equal(W.stateAt(d.button).hit, true, `${what}: top layer, the box does not clip it`);
    assert.equal(W.hitAt(d.button).top, d.button, what);
  }
});

test('inside a top-layer dialog under a mirrored ancestor, the inner scroller clips as drawn, without the mirror', () => {
  // The inner scroller's scrollport is its left half (a 50 px scrollbar on the
  // right). The mirrored (scale: -1 1), clipping ancestor does not apply to the
  // top layer: mapping the scrollport through it would show the right half.
  const body = el({ tag: 'BODY', rect: { x: 0, y: 0, w: 800, h: 600 } });
  const outer = el({ rect: { x: 0, y: 0, w: 20, h: 20 }, parentNode: body, style: { overflowX: 'hidden', overflowY: 'hidden', scale: '-1 1' } });
  const dialog = el({ tag: 'DIALOG', rect: { x: 0, y: 0, w: 100, h: 100 }, parentNode: outer,
    style: { position: 'fixed' }, matches: (sel) => sel === ':modal' });
  const inner = el({ rect: { x: 0, y: 0, w: 100, h: 100 }, parentNode: dialog, style: { overflowX: 'auto', overflowY: 'auto' },
    offsetWidth: 100, offsetHeight: 100, clientLeft: 0, clientTop: 0, clientWidth: 50, clientHeight: 100 });
  const left = el({ tag: 'BUTTON', rect: { x: 10, y: 10, w: 20, h: 20 }, parentNode: inner });
  const right = el({ tag: 'BUTTON', rect: { x: 70, y: 10, w: 20, h: 20 }, parentNode: inner });
  const efp = (x, y) => (y >= 10 && y < 30 ? (x >= 10 && x < 30 ? left : x >= 70 && x < 90 ? right : inner) : inner);
  const W = installHelpers({ elementFromPoint: efp, viewport: { w: 800, h: 600 } });
  assert.equal(W.stateAt(left).hit, true, 'in the scrollport as drawn');
  assert.equal(W.stateAt(right).hit, false, 'under the scrollbar: the inner clip applies');
});

test('without :modal, the scroller inside a modeless dialog under a mirrored ancestor clips on the side it is drawn on', () => {
  // A modeless dialog is drawn under the mirrored (scale: -1 1) clipping box,
  // so its inner scroller's scrollport (its left half, a 50 px scrollbar on
  // the right) shows on the right. The probes that take the dialog for an
  // ordinary box must map the scrollport through the mirror too.
  const noModal = (sel) => { if (sel === ':modal' || sel === ':popover-open') throw new SyntaxError(sel); return false; };
  const body = el({ tag: 'BODY', rect: { x: 0, y: 0, w: 800, h: 600 } });
  const outer = el({ rect: { x: 0, y: 0, w: 100, h: 100 }, parentNode: body, style: { overflowX: 'hidden', overflowY: 'hidden', scale: '-1 1' } });
  const dialog = el({ tag: 'DIALOG', rect: { x: 0, y: 0, w: 100, h: 100 }, parentNode: outer, open: true, matches: noModal, style: { position: 'absolute' } });
  const inner = el({ rect: { x: 0, y: 0, w: 100, h: 100 }, parentNode: dialog, style: { overflowX: 'auto', overflowY: 'auto' },
    offsetWidth: 100, offsetHeight: 100, clientLeft: 0, clientTop: 0, clientWidth: 50, clientHeight: 100 });
  const shown = el({ tag: 'BUTTON', rect: { x: 70, y: 10, w: 20, h: 20 }, parentNode: inner });
  dialog.contains = (o) => o === dialog || o === inner || o === shown;
  inner.contains = (o) => o === inner || o === shown;
  outer.contains = (o) => o === outer || dialog.contains(o);
  const efp = (x, y) => (x >= 70 && x < 90 && y >= 10 && y < 30 ? shown : x < 100 && y < 100 ? inner : body);
  const W = installHelpers({ body, elementFromPoint: efp, viewport: { w: 800, h: 600 } });
  const hit = W.hitAt(shown);
  assert.ok(hit, 'in the scrollport as drawn, through the mirror');
  assert.equal(hit.top, shown);
  assert.equal(W.stateAt(shown).hit, true);
});

test('without :modal, a positioned point in the scroller of a modeless dialog under a mirrored ancestor is hit where it is drawn', () => {
  // The layout above. The point (10, 10) of `shown` is (80, 20): inside the
  // scrollport as drawn through the mirror, where the call without a position
  // finds it. A positioned call must take the same geometry and scroll nothing.
  const noModal = (sel) => { if (sel === ':modal' || sel === ':popover-open') throw new SyntaxError(sel); return false; };
  const body = el({ tag: 'BODY', rect: { x: 0, y: 0, w: 800, h: 600 } });
  const outer = el({ rect: { x: 0, y: 0, w: 100, h: 100 }, parentNode: body, style: { overflowX: 'hidden', overflowY: 'hidden', scale: '-1 1' } });
  const dialog = el({ tag: 'DIALOG', rect: { x: 0, y: 0, w: 100, h: 100 }, parentNode: outer, open: true, matches: noModal, style: { position: 'absolute' } });
  const scrolled = [];
  const scrollBy = (o) => scrolled.push(o);
  const inner = el({ rect: { x: 0, y: 0, w: 100, h: 100 }, parentNode: dialog, style: { overflowX: 'auto', overflowY: 'auto' },
    offsetWidth: 100, offsetHeight: 100, clientLeft: 0, clientTop: 0, clientWidth: 50, clientHeight: 100, scrollBy });
  const shown = el({ tag: 'BUTTON', rect: { x: 70, y: 10, w: 20, h: 20 }, parentNode: inner });
  dialog.contains = (o) => o === dialog || o === inner || o === shown;
  inner.contains = (o) => o === inner || o === shown;
  outer.contains = (o) => o === outer || dialog.contains(o);
  const efp = (x, y) => (x >= 70 && x < 90 && y >= 10 && y < 30 ? shown : x < 100 && y < 100 ? inner : body);
  const W = installHelpers({ body, elementFromPoint: efp, viewport: { w: 800, h: 600 }, windowProps: { scrollBy } });
  const pos = { x: 10, y: 10 };
  const hit = W.hitAt(shown, pos);
  assert.ok(hit, 'the positioned point, as drawn through the mirror');
  assert.deepEqual([hit.x, hit.y, hit.top], [80, 20, shown]);
  assert.equal(W.stateAt(shown, pos).hit, true);
  assert.equal(W.revealAt(shown, pos), false, 'actionable as it is: nothing to scroll');
  assert.deepEqual(scrolled, [], 'no scroller moved');
});

test('without :modal, revealAt with a position scrolls the scroller of a modeless dialog under a mirrored ancestor as drawn', () => {
  // The layout above, with `shown` scrolled out: its point (10, 10) is drawn at
  // (120, 20), right of the mirrored box. Scrolling the inner scroller by dx
  // moves its content by -dx in its own coordinates, so by +dx as drawn.
  const noModal = (sel) => { if (sel === ':modal' || sel === ':popover-open') throw new SyntaxError(sel); return false; };
  const body = el({ tag: 'BODY', rect: { x: 0, y: 0, w: 800, h: 600 } });
  const outer = el({ rect: { x: 0, y: 0, w: 100, h: 100 }, parentNode: body, style: { overflowX: 'hidden', overflowY: 'hidden', scale: '-1 1' } });
  const dialog = el({ tag: 'DIALOG', rect: { x: 0, y: 0, w: 100, h: 100 }, parentNode: outer, open: true, matches: noModal, style: { position: 'absolute' } });
  const shownRect = { x: 110, y: 10, w: 20, h: 20 };
  const inner = el({ rect: { x: 0, y: 0, w: 100, h: 100 }, parentNode: dialog, style: { overflowX: 'auto', overflowY: 'auto' },
    offsetWidth: 100, offsetHeight: 100, clientLeft: 0, clientTop: 0, clientWidth: 50, clientHeight: 100,
    scrollBy: (o) => { shownRect.x += o.left; shownRect.y -= o.top; } });
  const shown = el({ tag: 'BUTTON', rect: shownRect, parentNode: inner });
  dialog.contains = (o) => o === dialog || o === inner || o === shown;
  inner.contains = (o) => o === inner || o === shown;
  outer.contains = (o) => o === outer || dialog.contains(o);
  const on = (x, y) => x >= shownRect.x && x < shownRect.x + shownRect.w && y >= shownRect.y && y < shownRect.y + shownRect.h;
  const efp = (x, y) => (x < 100 && y < 100 ? (on(x, y) ? shown : inner) : body);
  const W = installHelpers({ body, elementFromPoint: efp, viewport: { w: 800, h: 600 } });
  const pos = { x: 10, y: 10 };
  assert.equal(W.hitAt(shown, pos), null, 'scrolled out');
  assert.equal(W.revealAt(shown, pos), true);
  const hit = W.hitAt(shown, pos);
  assert.ok(hit, `revealed where it is drawn: shown at x ${shownRect.x}`);
  assert.equal(hit.top, shown);
});

test('without :modal, revealAt with a position scrolls a point hidden only where a modeless dialog under a mirrored ancestor is drawn', () => {
  // The mirrored layout: the point (10, 10) of `shown` is (20, 20). Taken for
  // top layer, the dialog's inner scrollport is x 0..50 and shows it; drawn
  // through the mirror it is x 50..100, and the scrollbar hides it there.
  const noModal = (sel) => { if (sel === ':modal' || sel === ':popover-open') throw new SyntaxError(sel); return false; };
  const body = el({ tag: 'BODY', rect: { x: 0, y: 0, w: 800, h: 600 } });
  const outer = el({ rect: { x: 0, y: 0, w: 100, h: 100 }, parentNode: body, style: { overflowX: 'hidden', overflowY: 'hidden', scale: '-1 1' } });
  const dialog = el({ tag: 'DIALOG', rect: { x: 0, y: 0, w: 100, h: 100 }, parentNode: outer, open: true, matches: noModal, style: { position: 'absolute' } });
  const shownRect = { x: 10, y: 10, w: 20, h: 20 };
  const inner = el({ rect: { x: 0, y: 0, w: 100, h: 100 }, parentNode: dialog, style: { overflowX: 'auto', overflowY: 'auto' },
    offsetWidth: 100, offsetHeight: 100, clientLeft: 0, clientTop: 0, clientWidth: 50, clientHeight: 100,
    scrollBy: (o) => { shownRect.x += o.left; shownRect.y -= o.top; } });
  const shown = el({ tag: 'BUTTON', rect: shownRect, parentNode: inner });
  dialog.contains = (o) => o === dialog || o === inner || o === shown;
  inner.contains = (o) => o === inner || o === shown;
  outer.contains = (o) => o === outer || dialog.contains(o);
  const on = (x, y) => x >= shownRect.x && x < shownRect.x + shownRect.w && y >= shownRect.y && y < shownRect.y + shownRect.h;
  // Left of x 50 the mirrored box shows what lies under it: the body.
  const efp = (x, y) => (x >= 50 && x < 100 && y < 100 ? (on(x, y) ? shown : inner) : body);
  const W = installHelpers({ body, elementFromPoint: efp, viewport: { w: 800, h: 600 } });
  const pos = { x: 10, y: 10 };
  assert.equal(W.hitAt(shown, pos), null, 'under the scrollbar as drawn');
  assert.equal(W.revealAt(shown, pos), true, 'scrolls');
  const hit = W.hitAt(shown, pos);
  assert.ok(hit, `revealed where it is drawn: shown at x ${shownRect.x}`);
  assert.equal(hit.top, shown);
});

test('without :modal, revealAt with a position scrolls an ancestor that clips a modeless dialog', () => {
  // A scrolling ancestor (y 0..100) clips a modeless dialog: the point at y 210
  // is hidden there, though taken for top layer nothing clips it.
  const noModal = (sel) => { if (sel === ':modal' || sel === ':popover-open') throw new SyntaxError(sel); return false; };
  const body = el({ tag: 'BODY', rect: { x: 0, y: 0, w: 800, h: 600 } });
  const shownRect = { x: 10, y: 200, w: 50, h: 20 };
  const dialogRect = { x: 0, y: 0, w: 200, h: 300 };
  const outer = el({ rect: { x: 0, y: 0, w: 200, h: 100 }, parentNode: body, style: { position: 'relative', overflowX: 'auto', overflowY: 'auto' },
    offsetWidth: 200, offsetHeight: 100, clientLeft: 0, clientTop: 0, clientWidth: 200, clientHeight: 100,
    scrollBy: (o) => { shownRect.y -= o.top; shownRect.x -= o.left; dialogRect.y -= o.top; } });
  const dialog = el({ tag: 'DIALOG', rect: dialogRect, parentNode: outer, open: true, matches: noModal, style: { position: 'absolute' } });
  const shown = el({ tag: 'BUTTON', rect: shownRect, parentNode: dialog });
  dialog.contains = (o) => o === dialog || o === shown;
  outer.contains = (o) => o === outer || dialog.contains(o);
  const on = (x, y) => x >= shownRect.x && x < shownRect.x + shownRect.w && y >= shownRect.y && y < shownRect.y + shownRect.h;
  const efp = (x, y) => (x < 200 && y < 100 ? (on(x, y) ? shown : dialog) : body);
  const W = installHelpers({ body, elementFromPoint: efp, viewport: { w: 800, h: 600 } });
  const pos = { x: 5, y: 10 };
  assert.equal(W.hitAt(shown, pos), null, 'clipped by the ancestor');
  assert.equal(W.revealAt(shown, pos), true, 'scrolls');
  const hit = W.hitAt(shown, pos);
  assert.ok(hit, `revealed: shown at y ${shownRect.y}`);
  assert.equal(hit.top, shown);
});

test('without :modal, revealAt with a position leaves a box that hides a modeless dialog\'s target as it is', () => {
  // As the scroller above, but the ancestor is overflow:hidden: it hides the
  // point where the modeless dialog is drawn. Without a position nothing is
  // scrolled there, and with one neither: the target is not clicked.
  const noModal = (sel) => { if (sel === ':modal' || sel === ':popover-open') throw new SyntaxError(sel); return false; };
  const body = el({ tag: 'BODY', rect: { x: 0, y: 0, w: 800, h: 600 } });
  const scrolled = [];
  const frame = el({ rect: { x: 0, y: 0, w: 60, h: 20 }, parentNode: body, style: { position: 'absolute', overflowX: 'hidden', overflowY: 'hidden', transform: 'translate(0, 0)' },
    offsetWidth: 60, offsetHeight: 20, clientLeft: 0, clientTop: 0, clientWidth: 60, clientHeight: 20, scrollBy: (o) => scrolled.push(o) });
  const dialog = el({ tag: 'DIALOG', rect: { x: 0, y: 0, w: 300, h: 40 }, parentNode: frame, open: true, matches: noModal, style: { position: 'absolute' } });
  const target = el({ tag: 'DIV', rect: { x: 100, y: 5, w: 120, h: 30 }, parentNode: dialog });
  dialog.contains = (o) => o === dialog || o === target;
  frame.contains = (o) => o === frame || dialog.contains(o);
  const efp = (x, y) => (x < 60 && y < 20 ? dialog : body);
  const W = installHelpers({ body, elementFromPoint: efp, viewport: { w: 800, h: 600 } });
  assert.equal(W.hitAt(target), null);
  assert.equal(W.revealAt(target), false, 'without a position: nothing to scroll');
  assert.equal(W.hitAt(target, { x: 5, y: 5 }), null);
  assert.equal(W.revealAt(target, { x: 5, y: 5 }), false, 'with one: nothing scrolled either');
  assert.deepEqual(scrolled, []);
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
  assert.equal(W.stateAt(row).hit, false);
});

test('clipping uses the scrollport, not the border box: a row under a thick border is clipped', () => {
  // 40px top and bottom borders: the scrollport is y 40..60 of the 0..100 box.
  const s = nestedScroller({ rowY: 10 });
  Object.assign(s.scroller, { clientLeft: 0, clientTop: 40, clientWidth: 200, clientHeight: 20, offsetWidth: 200, offsetHeight: 100 });
  const W = installHelpers({ elementFromPoint: (x, y) => (y >= 40 && y < 60 ? s.elementFromPoint(x, y) : s.scroller), viewport: { w: 800, h: 600 } });
  assert.equal(W.stateAt(s.row).hit, false, 'the scroller border is under every point of the row');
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
  assert.equal(W.stateAt(row).hit, false, 'clipped by the body');
  assert.equal(W.revealAt(row), true, 'scrolls the body');
  assert.ok(calls.length > 0);
  // With the root's overflow visible, the body's overflow belongs to the viewport.
  html._style.overflowX = html._style.overflowY = 'visible';
  const W2 = installHelpers({ elementFromPoint: () => row, viewport: { w: 800, h: 600 }, body, documentElement: html });
  assert.equal(W2.stateAt(row).hit, true, 'the viewport, not the body, clips');
});

test('hitPoint: the target, its composed descendants and its ancestors count, an unrelated element does not', () => {
  const s = nestedScroller({ rowY: 40 });
  // An ancestor under a visible point (0.8.1's rule): the pointer reaches the
  // row through it. A clipped row is never probed (see the clipped-row test).
  const W = installHelpers({ elementFromPoint: () => s.scroller, viewport: { w: 800, h: 600 } });
  assert.equal(W.hitPoint(s.row).top, s.scroller, 'the container under a visible point of the row');
  assert.equal(installHelpers({ elementFromPoint: () => el(), viewport: { w: 800, h: 600 } }).hitPoint(s.row), null,
    'an unrelated element over the row');
  // A node inside the row's own shadow root (retargeting aside) is the row's.
  const inner = { parentNode: { nodeType: 11, host: s.row } };
  assert.ok(installHelpers({ elementFromPoint: () => inner, viewport: { w: 800, h: 600 } }).hitPoint(s.row));
});

test('revealAt: a scroll-behavior:smooth scroller is scrolled instantly', () => {
  // The stub only moves for an instant scroll, as a smooth scroll lands later.
  const s = nestedScroller({ rowY: 300, onScroll: (o, r) => { r.y = o.behavior === 'instant' ? 40 : 300; } });
  s.scroller._style.scrollBehavior = 'smooth';
  const W = installHelpers({ elementFromPoint: s.elementFromPoint, viewport: { w: 800, h: 600 } });
  assert.equal(W.revealAt(s.row), true);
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
  assert.ok(W.hitPoint(target, { x: 5, y: 15 }), 'an ancestor under an explicit point counts, as at an unpositioned one');
  top = el();
  assert.equal(W.hitPoint(target, { x: 5, y: 15 }), null, 'an unrelated element under the point does not');
  top = target;
  assert.equal(W.hitPoint(target, { x: 40, y: 5 }), null, 'x == width is outside the box');
  assert.equal(W.hitPoint(target, { x: 5, y: -1 }), null);
  assert.equal(W.stateAt(target, { x: 5, y: 15 }).hit, true);
  assert.equal(W.stateAt(target, { x: 50, y: 15 }).hit, false, 'state() reports the hit at that point');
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
  W.bufInit('abandonedBuf', 'y'.repeat(1000), 40);
  W.bufInit('readBuf', 'zz', 40);
  await settle();
  assert.equal(W._async.abandoned.s, 1, 'settled within its lease');
  const t0 = Date.now();
  while (Date.now() - t0 < 200) {
    assert.equal(W.asyncPoll('polled'), 0);
    assert.equal(W.bufAt('readBuf', 0, 1), 'z');
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal('abandoned' in W._async, false, 'an abandoned settled slot is dropped with no further call');
  assert.equal(W.bufAt('abandonedBuf', 0, 1), null, 'an abandoned transfer buffer too');
  assert.equal(W.asyncPoll('polled'), 0, 'a polled slot survives');
  assert.equal(W.bufAt('readBuf', 1, 1), 'z', 'a buffer being read survives');
  W.asyncFree('polled'); W.bufFree('readBuf');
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

// ---- scrollports under non-axis-aligned and negative-scale transforms -------------

const inRect = (r, x, y) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
const plain = (o) => JSON.parse(JSON.stringify(o));

/** A scroll container with the given computed transform, bounding rect and client box. */
function transformedScroller({ transform, rect, offset, client, style = {} }) {
  const body = el({ tag: 'BODY', rect: { x: 0, y: 0, w: 800, h: 600 } });
  const scroller = el({ rect, parentNode: body, style: { overflowX: 'hidden', overflowY: 'auto', transform, ...style },
    offsetWidth: offset.w, offsetHeight: offset.h,
    clientLeft: client.l, clientTop: client.t, clientWidth: client.w, clientHeight: client.h });
  const child = (r, props = {}) => { const c = el({ tag: 'BUTTON', rect: r, parentNode: scroller, ...props }); return c; };
  return { body, scroller, child };
}

test('a mirrored scroller (scaleX(-1)) with a thick left border clips on the mirrored side', () => {
  // 200 px wide, 40 px left border. Mirrored, the border is drawn at x 160..200
  // and the scrollport at x 0..160.
  const s = transformedScroller({ transform: 'matrix(-1, 0, 0, 1, 0, 0)', rect: { x: 0, y: 0, w: 200, h: 100 },
    offset: { w: 200, h: 100 }, client: { l: 40, t: 0, w: 160, h: 100 } });
  const visible = s.child({ x: 0, y: 40, w: 40, h: 20 });
  const underBorder = s.child({ x: 165, y: 40, w: 30, h: 20 });
  const efp = (x, y) => (inRect({ x: 0, y: 40, w: 40, h: 20 }, x, y) ? visible : x < 160 ? s.scroller : underBorder);
  const W = installHelpers({ elementFromPoint: efp, viewport: { w: 800, h: 600 } });
  assert.deepEqual(plain(W.visibleRect(visible)), { l: 0, t: 40, r: 40, b: 60 });
  assert.equal(W.stateAt(visible).hit, true, 'the visible button is hittable');
  assert.equal(W.stateAt(underBorder).hit, false, 'under the mirrored border nothing is visible, whatever is topmost');
});

test('a rotated scroller (90deg) maps its scrollport through the rotation', () => {
  // 200x100 box, 40 px top border, rotated 90deg clockwise: drawn 100 wide and
  // 200 tall, local (x, y) at viewport (100 - y, x). The border is x 60..100.
  const s = transformedScroller({ transform: 'matrix(0, 1, -1, 0, 0, 0)', rect: { x: 0, y: 0, w: 100, h: 200 },
    offset: { w: 200, h: 100 }, client: { l: 0, t: 40, w: 200, h: 60 } });
  const inside = s.child({ x: 10, y: 10, w: 40, h: 20 });
  const underBorder = s.child({ x: 65, y: 10, w: 30, h: 20 });
  const W = installHelpers({ elementFromPoint: (x, y) => (x < 60 ? inside : underBorder), viewport: { w: 800, h: 600 } });
  assert.equal(W.stateAt(inside).hit, true);
  assert.deepEqual(plain(W.visibleRect(inside)), { l: 10, t: 10, r: 50, b: 30 });
  assert.equal(W.stateAt(underBorder).hit, false);
});

test('a scroller rotated 45deg: only points inside its scrollport quad count', () => {
  // 100x100, rotated 45deg: a diamond with vertices (70.7, 0), (141.4, 70.7),
  // (70.7, 141.4), (0, 70.7); its bounding box is 141.4 square.
  const c = Math.SQRT1_2, d = 100 * Math.SQRT2;
  const inDiamond = (x, y) => Math.abs(x - d / 2) + Math.abs(y - d / 2) <= d / 2;
  const s = transformedScroller({ transform: `matrix(${c}, ${c}, ${-c}, ${c}, 0, 0)`, rect: { x: 0, y: 0, w: d, h: d },
    offset: { w: 100, h: 100 }, client: { l: 0, t: 0, w: 100, h: 100 } });
  const corner = s.child({ x: 0, y: 0, w: 30, h: 30 });
  const strip = s.child({ x: 0, y: 0, w: 60, h: 20 });
  const big = s.child({ x: 0, y: 0, w: d, h: d });
  for (const target of [corner, strip, big]) {
    const W = installHelpers({ elementFromPoint: () => target, viewport: { w: 800, h: 600 } });
    const hit = W.hitPoint(target);
    if (target === corner) assert.equal(hit, null, 'a box entirely outside the diamond is clipped away');
    else { assert.ok(hit, 'a partly visible box is found'); assert.ok(inDiamond(hit.x, hit.y), `the hit point ${hit.x},${hit.y} is visible`); }
  }
  const W = installHelpers({ elementFromPoint: () => big, viewport: { w: 800, h: 600 } });
  assert.equal(W.hitAt(big, { x: 5, y: 5 }), null, 'a position in the clipped corner is not actionable');
  assert.ok(W.hitAt(big, { x: 70, y: 70 }));
});

test('revealAt with a position scrolls a mirrored scroller in its own direction', () => {
  // Mirrored 200 px horizontal scroller, 400 px row: local x maps to viewport
  // 200 - x, so scrolling right in local space moves content left-to-right.
  const box = { x: 0, y: 0, w: 200, h: 100 };
  const s = transformedScroller({ transform: 'matrix(-1, 0, 0, 1, 0, 0)', rect: box,
    offset: { w: 200, h: 100 }, client: { l: 0, t: 0, w: 200, h: 100 }, style: { overflowX: 'auto', overflowY: 'hidden' } });
  let left = 0;
  const rowRect = { x: -200, y: 40, w: 400, h: 20 };
  Object.defineProperty(s.scroller, 'scrollLeft', { get: () => left, set: (v) => { left = Math.max(0, Math.min(200, v)); rowRect.x = left - 200; } });
  Object.defineProperty(s.scroller, 'scrollTop', { get: () => 0, set: () => {} });
  const row = s.child(rowRect);
  row.getBoundingClientRect = () => ({ x: rowRect.x, y: rowRect.y, width: rowRect.w, height: rowRect.h, left: rowRect.x, top: rowRect.y });
  const W = installHelpers({ viewport: { w: 800, h: 600 },
    elementFromPoint: (x, y) => (inRect(box, x, y) ? (inRect(rowRect, x, y) ? row : s.scroller) : s.body) });
  assert.equal(W.hitAt(row, { x: 10, y: 5 }), null, 'clipped before');
  assert.equal(W.revealAt(row, { x: 10, y: 5 }), true);
  assert.ok(W.hitAt(row, { x: 10, y: 5 }), `visible after the reveal (scrollLeft ${left})`);
});

test('revealAt leaves a partly clipped but hittable target alone', () => {
  const s = nestedScroller({ rowY: 90 }); // 90..110 in a 0..100 scroller
  const W = installHelpers({ elementFromPoint: s.elementFromPoint, viewport: { w: 800, h: 600 } });
  assert.equal(W.revealAt(s.row), false, 'already actionable: no container is scrolled');
  assert.equal(W.revealAt(s.row, { x: 10, y: 5 }), false);
  assert.equal(s.calls.length, 0);
});

test('revealAt with a position outside the element\'s box scrolls nothing', () => {
  // The point lies beyond the row's 400 px: no scroll can show it, and a poll
  // that keeps asking must not keep scrolling the container or the window.
  const body = el({ tag: 'BODY', rect: { x: 0, y: 0, w: 800, h: 600 } });
  const box = { x: 0, y: 0, w: 200, h: 100 };
  const rowRect = { x: 0, y: 40, w: 400, h: 20 };
  const scroller = el({ rect: box, style: { overflowX: 'auto', overflowY: 'hidden' },
    clientWidth: 200, clientHeight: 100, offsetWidth: 200, offsetHeight: 100, clientLeft: 0, clientTop: 0 });
  const scrolled = [];
  Object.defineProperty(scroller, 'scrollLeft', { get: () => 0, set: (v) => { scrolled.push(['left', v]); } });
  Object.defineProperty(scroller, 'scrollTop', { get: () => 0, set: (v) => { scrolled.push(['top', v]); } });
  const row = el({ tag: 'DIV', rect: rowRect, parentNode: scroller, scrollIntoView: (o) => scrolled.push(['intoView', o]) });
  scroller.parentNode = body;
  scroller.contains = (o) => o === scroller || o === row;
  const windowProps = { scrollX: 0, scrollY: 0, scrollBy: (o) => scrolled.push(['window', o]), scrollTo: (...a) => scrolled.push(['windowTo', a]) };
  const W = installHelpers({ viewport: { w: 800, h: 600 }, windowProps, elementFromPoint: () => row });
  for (const pos of [{ x: 500, y: 5 }, { x: 5, y: 40 }, { x: -1, y: 5 }]) {
    assert.equal(W.revealAt(row, pos), false, JSON.stringify(pos));
    assert.equal(W.hitAt(row, pos), null, JSON.stringify(pos));
  }
  assert.deepEqual(scrolled, []);
});

test('the undo of a window scroll that did not move a sticky point is instant', () => {
  // Under html { scroll-behavior: smooth } a plain scrollTo(x, y) animates.
  const calls = [];
  const windowProps = { scrollX: 0, scrollY: 0,
    scrollBy: (o) => { calls.push(['by', o]); windowProps.scrollY += o.top; },
    scrollTo: (...a) => { calls.push(['to', ...a]); windowProps.scrollY = typeof a[0] === 'object' ? a[0].top : a[1]; } };
  const sticky = el({ tag: 'BUTTON', rect: { x: 10, y: 700, w: 50, h: 20 }, style: { position: 'sticky' } });
  const W = installHelpers({ viewport: { w: 800, h: 600 }, windowProps });
  W.revealAt(sticky, { x: 5, y: 5 });
  const undo = calls.find((c) => c[0] === 'to');
  assert.ok(undo, JSON.stringify(calls));
  assert.deepEqual(JSON.parse(JSON.stringify(undo[1])), { left: 0, top: 0, behavior: 'instant' });
  assert.equal(windowProps.scrollY, 0);
});

test('revealAt does not scroll the window for a fixed target, nor when the point does not move', () => {
  const scrolls = [];
  const windowProps = { scrollX: 0, scrollY: 0,
    scrollBy: (o) => { scrolls.push(['by', o.left, o.top]); windowProps.scrollY += o.top; },
    scrollTo: (o) => { scrolls.push(['to', o.left, o.top]); windowProps.scrollY = o.top; } };
  // position:fixed below the viewport: scrolling the window never brings it in.
  const fixed = el({ tag: 'BUTTON', rect: { x: 10, y: 700, w: 50, h: 20 }, style: { position: 'fixed' } });
  const W = installHelpers({ viewport: { w: 800, h: 600 }, windowProps });
  assert.equal(W.revealAt(fixed, { x: 5, y: 5 }), true, 'clipped, so it reports a reveal attempt');
  assert.deepEqual(scrolls, [], 'the window is not scrolled for a fixed target');
  // A stuck sticky element: in flow, but its point does not move with the window.
  const sticky = el({ tag: 'BUTTON', rect: { x: 10, y: 700, w: 50, h: 20 }, style: { position: 'sticky' } });
  W.revealAt(sticky, { x: 5, y: 5 });
  W.revealAt(sticky, { x: 5, y: 5 });
  assert.equal(windowProps.scrollY, 0, 'a window scroll that did not move the point is undone');
});

test('asyncStart: a slow synchronous expression or a late settlement does not lose a live slot', async () => {
  const W = installHelpers();
  let now = 1000;
  W._now = () => now;
  // The expression blocks the page for longer than the lease before it returns.
  W.asyncStart('slow', () => { now += 6000; return Promise.resolve('done'); }, 5000);
  await settle();
  assert.equal(W.asyncPoll('slow'), 1, 'the lease runs from when the expression returned');
  // Settled just before its lease ran out: the client's next poll still finds it.
  let resolve;
  W.asyncStart('late', () => new Promise((r) => { resolve = r; }), 5000);
  now += 4900;
  resolve('v');
  await settle();
  now += 4900;
  assert.equal(W.asyncPoll('late'), 1, 'settling refreshes the lease');
  assert.throws(() => W.asyncValue('gone'), /slot lost: page reloaded, or not polled within the lease/);
});

test('an unpositioned click reveals a target in the corner of a rotated scroller\'s bounding box', () => {
  // The 45deg diamond of the test above: a target at (0..30, 0..30) lies in
  // its bounding box but outside the scrollport itself, so it is clipped.
  const c = Math.SQRT1_2, d = 100 * Math.SQRT2;
  const inDiamond = (x, y) => Math.abs(x - d / 2) + Math.abs(y - d / 2) <= d / 2;
  const s = transformedScroller({ transform: `matrix(${c}, ${c}, ${-c}, ${c}, 0, 0)`, rect: { x: 0, y: 0, w: d, h: d },
    offset: { w: 100, h: 100 }, client: { l: 0, t: 0, w: 100, h: 100 } });
  const r = { x: 0, y: 0, w: 30, h: 30 };
  const calls = [];
  const corner = s.child(r, { scrollIntoView: (o) => { calls.push(o.block); r.x = 55; r.y = 55; } });
  corner.getBoundingClientRect = () => ({ x: r.x, y: r.y, width: r.w, height: r.h, left: r.x, top: r.y });
  const W = installHelpers({ viewport: { w: 800, h: 600 },
    elementFromPoint: (x, y) => (inDiamond(x, y) ? (inRect(r, x, y) ? corner : s.scroller) : s.body) });
  assert.equal(W.hitAt(corner), null, 'clipped before');
  assert.equal(W.revealAt(corner), true, 'the scrollport quad clips it, so it is revealed');
  assert.deepEqual(calls, ['nearest']);
  assert.ok(W.hitAt(corner), 'actionable after the reveal');
  assert.equal(W.revealAt(corner), false, 'idempotent once revealed');
});

test('a display:contents ancestor\'s transform does not mirror the scroller below it', () => {
  // A transform on a box-less wrapper applies to nothing (CSS Transforms:
  // only transformable elements). The scroller is drawn unmirrored: its 40 px
  // left border at x 0..40 and its scrollport at x 40..200.
  for (const display of ['contents', 'inline']) {
    const body = el({ tag: 'BODY', rect: { x: 0, y: 0, w: 800, h: 600 } });
    const wrapper = el({ tag: 'SPAN', parentNode: body, style: { display, transform: 'matrix(-1, 0, 0, 1, 0, 0)' } });
    const scroller = el({ rect: { x: 0, y: 0, w: 200, h: 100 }, parentNode: wrapper, style: { overflowX: 'hidden', overflowY: 'auto' },
      offsetWidth: 200, offsetHeight: 100, clientLeft: 40, clientTop: 0, clientWidth: 160, clientHeight: 100 });
    const right = el({ tag: 'BUTTON', rect: { x: 165, y: 40, w: 30, h: 20 }, parentNode: scroller });
    const W = installHelpers({ viewport: { w: 800, h: 600 }, elementFromPoint: () => right });
    assert.deepEqual(plain(W.visibleRect(right)), { l: 165, t: 40, r: 195, b: 60 }, display);
    assert.equal(W.stateAt(right).hit, true, `${display}: the button inside the scrollport is hittable`);
  }
});

test('getBoxQuads is used only when its quad spans the whole bounding rect', () => {
  // The scroller has no computed transform, so the fallback sees it unmirrored
  // (scrollport x 40..200); a quad that spans the box mirrors it (x 0..160).
  const quads = {
    full: { p1: { x: 200, y: 0 }, p2: { x: 0, y: 0 }, p3: { x: 0, y: 100 }, p4: { x: 200, y: 100 } },
    // A first fragment: same left/top as the bounding rect, half its width.
    fragment: { p1: { x: 100, y: 0 }, p2: { x: 0, y: 0 }, p3: { x: 0, y: 100 }, p4: { x: 100, y: 100 } },
  };
  for (const [kind, quad] of Object.entries(quads)) {
    const s = transformedScroller({ transform: 'none', rect: { x: 0, y: 0, w: 200, h: 100 },
      offset: { w: 200, h: 100 }, client: { l: 40, t: 0, w: 160, h: 100 } });
    s.scroller.getBoxQuads = () => [quad];
    const right = s.child({ x: 165, y: 40, w: 30, h: 20 });
    const W = installHelpers({ viewport: { w: 800, h: 600 }, elementFromPoint: () => right });
    assert.equal(W.stateAt(right).hit, kind === 'fragment', kind === 'full'
      ? 'a quad that matches the box is accepted: the scroller is mirrored'
      : 'a fragment quad is ignored: the unmirrored fallback applies');
  }
});

test('revealAt scrolls the window for a fixed target whose containing block is a transformed <html> or <body>', () => {
  // A transform on the root or the body makes it the fixed box's containing
  // block: the box then scrolls with the document, so scrolling the window
  // reveals it. Without such a transform the viewport is the containing block
  // and the window is left alone.
  for (const where of ['html', 'body', null]) {
    let scrollY = 0;
    const scrolls = [];
    const windowProps = { scrollX: 0, get scrollY() { return scrollY; },
      scrollBy: (o) => { scrolls.push(o.top); scrollY += o.top; },
      scrollTo: (x, y) => { scrolls.push(['to', y]); scrollY = y; } };
    const html = el({ tag: 'HTML', rect: { x: 0, y: 0, w: 800, h: 2000 }, style: where === 'html' ? { transform: 'matrix(1, 0, 0, 1, 0, 0)' } : {} });
    const body = el({ tag: 'BODY', rect: { x: 0, y: 0, w: 800, h: 2000 }, parentNode: html,
      style: where === 'body' ? { transform: 'translateZ(0)' } : {} });
    const r = { x: 10, y: 700, w: 50, h: 20 };
    const fixed = el({ tag: 'BUTTON', rect: r, parentNode: body, style: { position: 'fixed' } });
    // A fixed box in a transformed root moves with the document; one in the
    // viewport does not.
    fixed.getBoundingClientRect = () => {
      const y = where ? r.y - scrollY : r.y;
      return { x: r.x, y, width: r.w, height: r.h, left: r.x, top: y };
    };
    const W = installHelpers({ viewport: { w: 800, h: 600 }, windowProps, body, documentElement: html,
      elementFromPoint: (x, y) => { const b = fixed.getBoundingClientRect(); return inRect({ x: b.x, y: b.y, w: b.width, h: b.height }, x, y) ? fixed : body; } });
    assert.equal(W.hitAt(fixed, { x: 5, y: 5 }), null, `${where}: clipped by the viewport before`);
    assert.equal(W.revealAt(fixed, { x: 5, y: 5 }), true);
    if (where) {
      assert.ok(scrolls.length > 0 && scrollY > 0, `${where}: the window was scrolled (${JSON.stringify(scrolls)})`);
      assert.ok(W.hitAt(fixed, { x: 5, y: 5 }), `${where}: the point is actionable after the reveal`);
    } else assert.deepEqual(scrolls, [], 'untransformed: the viewport is the containing block, the window is not scrolled');
  }
});

test('an unpositioned hit finds a small visible corner of a target in a 45deg scrollport', () => {
  // The 45deg diamond again (its upper-left edge is x + y = 70.7). A 38 px
  // target at the top-left shows only a right triangle with 5.3 px legs at
  // its bottom-right corner, between every probe of a uniform grid.
  const c = Math.SQRT1_2, d = 100 * Math.SQRT2;
  const inDiamond = (x, y) => Math.abs(x - d / 2) + Math.abs(y - d / 2) <= d / 2;
  const s = transformedScroller({ transform: `matrix(${c}, ${c}, ${-c}, ${c}, 0, 0)`, rect: { x: 0, y: 0, w: d, h: d },
    offset: { w: 100, h: 100 }, client: { l: 0, t: 0, w: 100, h: 100 } });
  const r = { x: 0, y: 0, w: 38, h: 38 };
  const target = s.child(r);
  const probes = [];
  const W = installHelpers({ viewport: { w: 800, h: 600 },
    elementFromPoint: (x, y) => { probes.push([x, y]); return inDiamond(x, y) ? (inRect(r, x, y) ? target : s.scroller) : s.body; } });
  assert.ok(W.hitAt(target, { x: 36, y: 36 }), 'the positioned hit at the visible corner succeeds');
  probes.length = 0;
  const hit = W.hitAt(target);
  assert.ok(hit, 'so does the unpositioned one');
  assert.ok(inDiamond(hit.x, hit.y) && inRect(r, hit.x, hit.y), `the hit point ${hit.x},${hit.y} is on the visible corner`);
  // Before it, every probe of the bounds alone (centre, quarter points, grid)
  // that lies in the diamond, in that order: those reach whatever they reached before.
  const bounds = [[0.5, 0.5], [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]];
  for (let gx = 0.1; gx < 1; gx += 0.2) for (let gy = 0.1; gy < 1; gy += 0.2) bounds.push([gx, gy]);
  const first = bounds.map(([fx, fy]) => [38 * fx, 38 * fy]).filter(([x, y]) => inDiamond(x, y));
  assert.deepEqual(probes.slice(0, first.length), first, 'the probes of the bounds come first');
  assert.equal(probes.length, first.length + 1, 'then the polygon probes, the first of which hits');
  assert.equal(W.stateAt(target).hit, true);
  // A target wholly outside the diamond is still not hittable.
  const out = s.child({ x: 0, y: 0, w: 30, h: 30 });
  assert.equal(installHelpers({ viewport: { w: 800, h: 600 }, elementFromPoint: () => out }).hitAt(out), null);
});

test('an unpositioned hit in a 45deg scrollport still probes the centre and quarter points first', () => {
  // A 100x60 target at the top-left of the diamond is cut by its upper-left
  // edge. An occluder covers all of it but a 1 px square at the (0.75, 0.25)
  // quarter point of its visible bounds, (75, 15), which lies inside the
  // diamond: the first probes find it there, before any polygon or grid point.
  const c = Math.SQRT1_2, d = 100 * Math.SQRT2;
  const inDiamond = (x, y) => Math.abs(x - d / 2) + Math.abs(y - d / 2) <= d / 2;
  const s = transformedScroller({ transform: `matrix(${c}, ${c}, ${-c}, ${c}, 0, 0)`, rect: { x: 0, y: 0, w: d, h: d },
    offset: { w: 100, h: 100 }, client: { l: 0, t: 0, w: 100, h: 100 } });
  const target = s.child({ x: 0, y: 0, w: 100, h: 60 });
  const occluder = el();
  const probes = [];
  const W = installHelpers({ viewport: { w: 800, h: 600 }, elementFromPoint: (x, y) => {
    probes.push([x, y]);
    return !inDiamond(x, y) ? s.body : inRect({ x: 74.5, y: 14.5, w: 1, h: 1 }, x, y) ? target : occluder;
  } });
  const hit = W.hitAt(target);
  assert.ok(hit, `the exposed quarter point is hit (probed ${JSON.stringify(probes)})`);
  assert.deepEqual([hit.x, hit.y], [75, 15]);
  const quarter = [[50, 30], [25, 15], [75, 15], [25, 45], [75, 45]].filter(([x, y]) => inDiamond(x, y));
  assert.deepEqual(probes.slice(0, probes.length), quarter.slice(0, probes.length), 'the centre and quarter points come first, in order');
});

test('an ancestor under the point counts as a hit, as in 0.8.1: a pointer-events:none target, a target under its parent', () => {
  // A pointer-events:none target is never what elementFromPoint returns: its
  // parent is, there. Likewise a target under its parent's ::after overlay.
  // Both were clickable in 0.8.1 and the events go to that parent, as with a
  // real pointer.
  for (const style of [{ pointerEvents: 'none' }, {}]) {
    const body = el({ tag: 'BODY', rect: { x: 0, y: 0, w: 800, h: 600 } });
    const parent = el({ tag: 'LABEL', rect: { x: 0, y: 0, w: 200, h: 100 }, parentNode: body });
    const target = el({ tag: 'SPAN', rect: { x: 10, y: 10, w: 50, h: 20 }, parentNode: parent, style });
    parent.contains = (o) => o === parent || o === target;
    body.contains = (o) => o === body || o === parent || o === target;
    const W = installHelpers({ body, viewport: { w: 800, h: 600 }, elementFromPoint: () => parent });
    const hit = W.hitAt(target);
    assert.ok(hit, JSON.stringify(style));
    assert.equal(hit.top, parent, 'the events go to the element under the point');
    assert.deepEqual([hit.x, hit.y], [35, 20], 'at the centre, as before');
    assert.equal(W.stateAt(target).hit, true);
    assert.ok(W.hitAt(target, { x: 5, y: 5 }), 'a positioned hit too');
    assert.equal(W.revealAt(target), false, 'nothing to reveal');
    // An unrelated element over it still blocks it.
    assert.equal(installHelpers({ body, viewport: { w: 800, h: 600 }, elementFromPoint: () => el() }).hitAt(target), null);
  }
});

test('a filter on <html> does not contain a fixed target: revealAt leaves the window alone', () => {
  // Filter Effects: filter and backdrop-filter on the root element do not
  // establish a containing block (and so neither does will-change for them).
  // The fixed target stays fixed to the viewport, so no window scroll can
  // reveal it, and none may be tried.
  for (const style of [{ filter: 'brightness(0.8)' }, { backdropFilter: 'blur(2px)' }, { webkitBackdropFilter: 'blur(2px)' }, { willChange: 'filter' }]) {
    const scrolls = [];
    const windowProps = { scrollX: 0, scrollY: 0,
      scrollBy: (o) => scrolls.push(['by', o.left, o.top]), scrollTo: (x, y) => scrolls.push(['to', x, y]) };
    const html = el({ tag: 'HTML', rect: { x: 0, y: 0, w: 800, h: 2000 }, style });
    const body = el({ tag: 'BODY', rect: { x: 0, y: 0, w: 800, h: 2000 }, parentNode: html });
    const fixed = el({ tag: 'BUTTON', rect: { x: 10, y: 700, w: 50, h: 20 }, parentNode: body, style: { position: 'fixed' } });
    const W = installHelpers({ viewport: { w: 800, h: 600 }, windowProps, body, documentElement: html, elementFromPoint: () => body });
    W.revealAt(fixed, { x: 5, y: 5 });
    assert.deepEqual(scrolls, [], `${JSON.stringify(style)}: no window scroll`);
  }
  // On <body> a filter does contain it (the body is not the root).
  const scrolls = [];
  const windowProps = { scrollX: 0, scrollY: 0, scrollBy: (o) => scrolls.push(o.top), scrollTo: () => {} };
  const html = el({ tag: 'HTML', rect: { x: 0, y: 0, w: 800, h: 2000 } });
  const body = el({ tag: 'BODY', rect: { x: 0, y: 0, w: 800, h: 2000 }, parentNode: html, style: { filter: 'brightness(0.8)' } });
  const fixed = el({ tag: 'BUTTON', rect: { x: 10, y: 700, w: 50, h: 20 }, parentNode: body, style: { position: 'fixed' } });
  installHelpers({ viewport: { w: 800, h: 600 }, windowProps, body, documentElement: html, elementFromPoint: () => body }).revealAt(fixed, { x: 5, y: 5 });
  assert.ok(scrolls.length > 0, 'a filtered body contains it: the window is scrolled');
});
