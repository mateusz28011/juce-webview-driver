/*
 * e2e.mjs — a tiny Playwright-shaped E2E client for the juce_webview_driver.
 *
 * There is no CDP/WebDriver for an embedded WKWebView, so this drives the live
 * WebView purely through the bridge's `eval` op: every locator query and action
 * compiles to a JS snippet, and the auto-wait/retry loop runs HERE (Node side),
 * replicating Playwright's "wait until actionable" ergonomics over a persistent
 * loopback connection.
 *
 *   import { connect, expect } from './e2e.mjs';
 *   const page = await connect();                  // auto-discovers port + token
 *   await page.locator('text=Save').click();       // waits for visible+stable+enabled+hit
 *   await page.locator('input[name=email]').fill('a@b.c');
 *   await expect(page.locator('role=button[name="Submit"]')).toBeVisible();
 *   await expect(page.locator('.row')).toHaveCount(8);
 *   page.close();
 *
 * App-agnostic: knows DOM + (for JUCE hosts) the generic __juce__invoke bridge —
 * never any specific app's selectors, native-function names, or page globals.
 * Build those as thin wrappers over page.backend()/fireBackend()/readBig() in your
 * own project layer.
 *
 * Selector engines:  css (default) | text=<exact text> | role=<role>[name="<accessible name>"]
 *
 * Hard ceiling (inherent to driving via in-page JS, same as the bridge):
 *   - clicks/keys are synthetic (isTrusted=false) — gesture-gated APIs won't fire;
 *   - no native dialogs / file pickers; no request interception; single page only.
 */

import { execFile } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Socket } from 'node:net';

import { BridgeOpError, DEFAULT_PORT, assertProtocolSupported, loadDiscovery, onJsonLines, parseHello, requireOp, validInstanceId, waitForInstance } from './shared.mjs';
import type { BridgeCapabilities, InstanceRecord, InstanceSelector } from './shared.mjs';
export { BridgeOpError } from './shared.mjs';
export type { BridgeError, BridgeErrorCode } from './shared.mjs';

type ProtocolMessage = Record<string, unknown>;
type LogFn = (message: string) => void;
type TimeoutOptions = { timeout?: number };
type RequestOptions = { timeoutMs?: number };
type PollOptions = TimeoutOptions & { interval?: number };

export type LayerBounds = { x: number; y: number; width: number; height: number };
export type ClipRect = { x: number; y: number; w: number; h: number };
export type AriaNode = {
  role: string;
  name?: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  children?: AriaNode[];
};
export type SinkEvent<T = unknown> = { kind: string; t: number; data: T; seq?: number };
export type NetworkEventData = { kind?: string; url?: string; method?: string; status?: number; [key: string]: unknown };
/** The `hello` handshake. Shape owned by shared.mts (both clients negotiate
    against it); re-exported here under the name this client has always used. */
export type Capabilities = BridgeCapabilities;
export type { BridgeCapabilities };
export type RenderPerfResult = {
  durMs: number; commitsPerSec: number; p50gap: number; p95gap: number; p99gap: number;
  maxGap: number; framesOver24: number; framesOver50: number; measuredHz: number;
  frameBudgetMs: number; framesDroppedRel: number; framesDropped2x: number;
  p99Frames: number; motion: boolean;
};
export type ConnectOptions = {
  host?: string; port?: number; token?: string; timeout?: number; interval?: number;
  log?: LogFn; logFile?: string; logEcho?: boolean; backendTimeoutMs?: number;
  /** Foreground the app with this name before connecting (macOS; see activateApp). */
  activate?: string;
  /** Which running bridge to connect to: a selector (resolved with waitForInstance
      from ./shared) or a record it returned. Its port and token are used together;
      `port`/`token` and $WEBVIEW_DRIVER_PORT/$WEBVIEW_DRIVER_TOKEN must not be mixed
      in. The host's pid in `hello` must match the record's, or connect() fails. */
  instance?: InstanceSelector | InstanceRecord;
  /** How long a selector `instance` may wait for its bridge to appear, in ms
      (default 0: it must already be running). */
  instanceTimeout?: number;
  /** After authenticating (and confirming the instance), foreground the host
      process by its pid — see page.activate(). macOS only; elsewhere a no-op. */
  activateHost?: boolean;
};
export type LocatorState = {
  visible: boolean; enabled: boolean; editable: boolean; hit: boolean;
  box: ClipRect; text: string; value: string | null; checked: boolean;
};
export type LocatorProbe = { n: number; state: LocatorState | null };
export type ActionOptions = TimeoutOptions & { force?: boolean };
/** A point in CSS px from the top-left corner of the element's bounding client
    rect — the axis-aligned box after CSS transforms, as getBoundingClientRect()
    reports it. Under `scale(2)`, `{ x: 20 }` is 10 px of the element's own
    layout; under a rotation, the box corners lie outside the element. */
export type Position = { x: number; y: number };
export type ClickOptions = ActionOptions & {
  /** 'left' (default) clicks; 'right' dispatches the DOM contextmenu sequence. */
  button?: 'left' | 'right';
  /** Click at this point instead of a hit-tested one (see Position). */
  position?: Position;
};
export type DblclickOptions = ActionOptions & { position?: Position };
export type FillOptions = TimeoutOptions & { enter?: boolean };
export type DragOptions = TimeoutOptions & {
  dx?: number; dy?: number; steps?: number; settleMs?: number; stepMs?: number; pointer?: boolean;
};
/** `timeout`: how long to wait for the promise to settle, in ms (default: the
    connect() `timeout`). */
export type EvaluateAsyncOptions = TimeoutOptions;
/** How fetchResource() reads the response body. */
export type ResourceBodyType = 'text' | 'json' | 'bytes';
export type FetchResourceOptions = TimeoutOptions & {
  /** 'text' (default) -> string, 'json' -> parsed value, 'bytes' -> Uint8Array. */
  as?: ResourceBodyType;
  /** Resolve `path` against this URL instead of the JUCE ResourceProvider root. */
  baseUrl?: string;
};
export type WaitForOptions = TimeoutOptions & { state?: 'attached' | 'detached' | 'visible' | 'hidden' };
export type PollExpectOptions = PollOptions & { message?: string };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
let readBigSeq = 0;
let asyncSeq = 0;
/** WebBrowserComponent::getResourceProviderRoot() per host platform (the same
    split JUCE's own getBackendResourceAddress() makes on the page side). */
const RESOURCE_ROOTS: Record<string, string> = {
  mac: 'juce://juce.backend/', linux: 'juce://juce.backend/', windows: 'https://juce.backend/',
};
/** Minimum per-probe request timeout, so the last probe before a deadline still
    gets a realistic round-trip instead of an instant self-inflicted timeout. */
const PROBE_FLOOR_MS = 200;
/** How long one bridge request waits for its reply unless told otherwise. */
const REQUEST_TIMEOUT_MS = 15000;
/** The shortest page-side lease of an evaluateAsync slot or readBig buffer (see expireLater). */
const ASYNC_LEASE_MS = 10000;
/** Added to a call's own timeout for its lease, so a poll delayed by a busy page
    (or a slow synchronous expression) never loses a call that is still live. */
const ASYNC_LEASE_MARGIN_MS = 5000;
/** How long a fire-and-forget page-side cleanup (async slot, readBig buffer) may take. */
const ASYNC_FREE_TIMEOUT_MS = 2000;
/** The time left before the absolute deadline `end`, for the next request.
    Throws the request-timeout error once it is spent, so no request is sent
    after the deadline. */
function remaining(end: number): number {
  const left = end - Date.now();
  if (left <= 0) throw new Error('bridge request timeout');
  return left;
}
// JSON-read a small page expression. Parenthesized so `a || b` / `a, b` stay one
// operand (bare `a || b ?? null` is a SyntaxError); `?? 'null'` covers values
// JSON.stringify drops (functions/undefined) — an undefined eval result hangs WKWebView.
// Newlines around the operand keep a trailing `// comment` from swallowing the rest.
const jsonExpr = (expr: string) => `(JSON.stringify((\n${expr}\n) ?? null) ?? 'null')`;

/** Bring the host app's window to the foreground (macOS, best-effort; resolves
 *  false elsewhere). A backgrounded WebView reports document.hidden === true and
 *  many apps pause timers/polling/state-sync — an agent then reads stale or empty
 *  state even though eval works. Foregrounding the REAL window (not faking the
 *  visibility signal) reproduces the user-visible condition, so tests assert on
 *  live state. connect({ activate: '<App Name>' }) calls this for you. */
export function activateApp(appName?: string): Promise<boolean> {
  return new Promise((resolve) => {
    if (process.platform !== 'darwin' || !appName) return resolve(false);
    execFile('osascript', ['-e', `tell application ${JSON.stringify(appName)} to activate`], (err) =>
      resolve(!err));
  });
}

/** Bring the app with process id `pid` to the foreground (macOS; resolves false
 *  elsewhere, or when no app has that pid). JXA's Application(pid) addresses the
 *  process itself and activates it with an Apple event, like activateApp(name)
 *  does by name; NSRunningApplication activation from a background helper is
 *  ignored by recent macOS. Unlike activateApp(name) it cannot pick the wrong
 *  copy of an app that runs twice. page.activate() calls it with the host's pid. */
function activatePid(pid: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (process.platform !== 'darwin') return resolve(false);
    const script = `Application(${Math.trunc(pid)}).activate(); 'ok'`;
    // $WEBVIEW_DRIVER_OSASCRIPT swaps the binary, so tests can check the exact
    // command without raising a real window.
    execFile(process.env.WEBVIEW_DRIVER_OSASCRIPT || 'osascript', ['-l', 'JavaScript', '-e', script], (err, stdout) => resolve(!err && String(stdout).trim() === 'ok'));
  });
}

/** A logger that appends timestamped action lines to ONE file and (by default)
 *  echoes them to stderr so a live run shows progress instead of going silent.
 *  Generic/agnostic: it records whatever the caller logs. connect() wires one up
 *  automatically (override via { log } or { logFile }, or $WEBVIEW_DRIVER_LOG_FILE). */
/** Parse a `layertree` op dump (the `_caLayerTreeAsText` format) into a flat
    array of layer bounds `{ x, y, width, height }` — the programmatic
    compositing-layer census. Pure; pairs with `page.layerTree()`:

      const layers = parseLayerTree(await page.layerTree());
      const canvases = layers.filter(l => l.width === 398 && l.height === 209);

    The dump nests layers as parenthesized blocks; for a census the flat list
    of `(layer bounds [x: … y: … width: … height: …])` entries is what counts,
    so nesting is deliberately ignored. */
export function parseLayerTree(text: string): LayerBounds[] {
  const layers: LayerBounds[] = [];
  const re = /\(layer bounds \[x: (-?[\d.]+) y: (-?[\d.]+) width: (-?[\d.]+) height: (-?[\d.]+)\]\)/g;
  for (const m of String(text ?? '').matchAll(re)) {
    layers.push({ x: Number(m[1]), y: Number(m[2]), width: Number(m[3]), height: Number(m[4]) });
  }
  return layers;
}

export function fileLogger(file: string, { echo = true }: { echo?: boolean } = {}): LogFn {
  const stamp = () => new Date().toISOString().slice(11, 23);
  return (msg) => {
    const line = `${stamp()} ${msg}\n`;
    try { fs.appendFileSync(file, line); } catch { /* logging must never break a run */ }
    if (echo) process.stderr.write(line);
  };
}
const defaultLogFile = () => process.env.WEBVIEW_DRIVER_LOG_FILE || path.join(os.tmpdir(), 'webview_driver_e2e.log');

// ---- page-side helpers, injected once per session -------------------------
// The revision of the page helper bundle (PAGE_HELPERS), stamped on it as window.__wvd.v.
// Raise it whenever this client starts calling a helper an earlier bundle lacks:
// a bundle with no stamp (0.8.x) or an older one is injected again before use.
// Helpers are only ever added, never renamed or removed, so an older client
// still finds its own in a newer bundle.
const WVD_REVISION = 2;

// Defines window.__wvd.{resolveAll, resolve, state}. resolveAll returns matches
// for a selector; state(el) reports everything the actionability loop needs in
// ONE round-trip (WKWebView eval is synchronous and does not await promises, so
// cross-frame "stability" is judged client-side across two polls instead).
// Exported for tests/page-helpers.test.mjs, which runs this page-side bundle
// under node:vm against a stubbed DOM — the selector engine, actionability
// probe, and aria snapshot are behaviourally pinned there, not just by name.
export const PAGE_HELPERS: string = `(() => {
  // Reuse any existing helper object (the WebView persists across client runs) and
  // always re-define methods so a client upgrade takes effect without a reload;
  // persistent state (_calls/_beHooked/the completion listener) is preserved below.
  var W = window.__wvd || {};
  W.resolveAll = function (sel) {
    try {
      if (sel.indexOf('text=') === 0) {
        const t = sel.slice(5).trim();
        const hits = Array.prototype.slice.call(document.querySelectorAll('body *')).filter(function (e) {
          return (e.textContent || '').trim() === t;
        });
        // A wrapper whose only content is the matching element has the same
        // textContent; keep the innermost match so actions hit the real target.
        return hits.filter(function (e) {
          return !hits.some(function (o) { return o !== e && typeof e.contains === 'function' && e.contains(o); });
        });
      }
      if (sel.indexOf('role=') === 0) {
        const m = sel.slice(5).match(/^([a-zA-Z]+)(?:\\[name=(?:"([^"]*)"|'([^']*)')\\])?$/);
        if (!m) return [];
        const role = m[1], name = m[2] != null ? m[2] : m[3];
        const map = { button: ['button'], link: ['a[href]'], textbox: ['input:not([type=hidden])', 'textarea'],
                      checkbox: ['input[type=checkbox]'], heading: ['h1','h2','h3','h4','h5','h6'] };
        const sels = (map[role] || []).concat('[role=' + role + ']');
        let els = [];
        sels.forEach(function (s) { try { els = els.concat(Array.prototype.slice.call(document.querySelectorAll(s))); } catch (e) {} });
        els = els.filter(function (e, i) { return els.indexOf(e) === i; });
        if (name != null) els = els.filter(function (e) { return ((e.getAttribute('aria-label') || e.textContent || '').trim()) === name; });
        return els;
      }
      return Array.prototype.slice.call(document.querySelectorAll(sel));
    } catch (e) { return []; }
  };
  W.resolve = function (sel) { const a = W.resolveAll(sel); return a.length ? a[a.length - 1] : null; };
  W.pick = function (sel, idx) { var a = W.resolveAll(sel); if (!a.length) return null; return (idx === null || idx === undefined || idx < 0) ? a[a.length - 1] : a[idx]; };
  // Flat-tree parent: a slotted node's slot, a shadow root's host, else the parent
  // node; null at the document. Clipping ancestors can live inside a shadow root.
  var flatParent = W.flatParent = function (n) {
    if (n.assignedSlot) return n.assignedSlot;
    var p = n.parentNode;
    if (!p || p.nodeType === 9) return null;
    return p.nodeType === 11 ? (p.host || null) : p;
  };
  // n is el or one of its composed (shadow-including) descendants.
  var owns = W.owns = function (el, n) {
    if (n === el || (typeof el.contains === 'function' && el.contains(n))) return true;
    for (var x = n; x; x = x.parentNode || x.host) if (x === el) return true;
    return false;
  };
  // Does a pointer at a point where n is topmost reach el? n is el, one of its
  // composed descendants, or one of its composed ancestors (as in 0.8.1): a
  // pointer-events:none target, or one under its parent's own hit area (a
  // ::before/::after overlay), gets the events through that ancestor, as a
  // real pointer's would. Points outside the part of el its containers show
  // are never probed, so a clipping container under a clipped row is no hit.
  var reaches = function (el, n) {
    if (owns(el, n)) return true;
    if (!owns(n, el)) return false;
    // n is an ancestor: not one outside a dialog only assumed to be top layer.
    // The walk follows the flat tree, as clipping does: slotted content is
    // inside the dialog its slot is in, not inside its shadow host's parent.
    for (var x = el; x && x !== n; x = flatParent(x)) if (unproven(x)) return false;
    return true;
  };
  // Is n in the top layer (a modal <dialog>, an open popover, the fullscreen
  // element)? It is drawn above everything, positioned against the viewport:
  // no ancestor clips or transforms it. A selector this engine does not know
  // throws (an older WebKit has no :popover-open); that one does not apply.
  // An engine with modal dialogs but no :modal cannot tell a modal dialog from
  // a modeless one: there every open <dialog> counts (see unproven), so a modal
  // one is never clipped by its ancestors. A modeless one is then probed where
  // its ancestors may hide it, and also where they show it (hitAt probes the
  // geometry clipped as if it were not top layer as well); the hit-test there
  // finds what is really on top, and an ancestor outside such a dialog never
  // counts as a hit (see reaches), so no event lands on the box that clips it.
  var TOP_LAYER = [':modal', ':popover-open', ':fullscreen'];
  var openDialog = function (n) { return /^dialog$/i.test(n.tagName || '') && !!n.open; };
  var unproven = function (n) {
    if (typeof n.matches !== 'function' || !openDialog(n)) return false;
    try { n.matches(':modal'); return false; } catch (e) { return true; }
  };
  var topLayer = function (n) {
    try { if (n === document.fullscreenElement || n === document.webkitFullscreenElement) return true; } catch (e) {}
    if (typeof n.matches !== 'function') return false;
    var knowsModal = false;
    for (var i = 0; i < TOP_LAYER.length; i++) {
      try { if (n.matches(TOP_LAYER[i])) return true; if (i === 0) knowsModal = true; } catch (e) {}
    }
    return !knowsModal && openDialog(n);
  };
  // Does this style make the element a containing block for position:fixed (and
  // therefore also position:absolute) descendants? root: the element is the
  // document's root, where filter and backdrop-filter (and will-change for
  // them) do not (Filter Effects); a transform there does.
  var fixedContainer = function (cs, root) {
    var set = function (v) { return !!v && v !== 'none'; };
    return set(cs.transform) || set(cs.translate) || set(cs.rotate) || set(cs.scale) || set(cs.perspective)
      || (!root && (set(cs.filter) || set(cs.backdropFilter) || set(cs.webkitBackdropFilter)))
      || /paint|layout|strict|content/.test(cs.contain || '') || (root ? /transform|perspective/ : /transform|perspective|filter/).test(cs.willChange || '')
      || (!!cs.containerType && cs.containerType !== 'normal');
  };
  // The 2x2 linear part [a, b, c, d] (as in matrix(a, b, c, d, e, f)) of one
  // element's own transform: its translate/rotate/scale properties, then its
  // transform list. Translations drop out; 3D parts are projected onto the page.
  var mul = function (m, n) {
    return [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3]];
  };
  var angle = function (t) {
    var m = /^(-?[\\d.e+-]+)(deg|rad|turn|grad)?$/.exec(t); if (!m) return 0;
    var v = parseFloat(m[1]);
    return m[2] === 'rad' ? v : m[2] === 'turn' ? v * 2 * Math.PI : m[2] === 'grad' ? v * Math.PI / 200 : v * Math.PI / 180;
  };
  var ownLinear = function (cs) {
    var m = [1, 0, 0, 1], set = function (v) { return !!v && v !== 'none'; }, n;
    if (set(cs.rotate)) {
      var parts = String(cs.rotate).trim().split(/\\s+/), th = angle(parts[parts.length - 1]), k = [0, 0, 1];
      if (parts.length === 2) k = parts[0] === 'x' ? [1, 0, 0] : parts[0] === 'y' ? [0, 1, 0] : k;
      else if (parts.length === 4) { k = parts.slice(0, 3).map(parseFloat); var len = Math.hypot(k[0], k[1], k[2]) || 1; k = k.map(function (x) { return x / len; }); }
      var co = Math.cos(th), si = Math.sin(th);
      m = mul(m, [co + (1 - co) * k[0] * k[0], si * k[2] + (1 - co) * k[0] * k[1], -si * k[2] + (1 - co) * k[0] * k[1], co + (1 - co) * k[1] * k[1]]);
    }
    if (set(cs.scale)) {
      var sc = String(cs.scale).trim().split(/\\s+/).map(function (x) { return /%$/.test(x) ? parseFloat(x) / 100 : parseFloat(x); });
      m = mul(m, [sc[0], 0, 0, sc.length > 1 ? sc[1] : sc[0]]);
    }
    if (set(cs.transform)) {
      var t = String(cs.transform), g = /^matrix(3d)?\\(([^)]*)\\)$/.exec(t);
      if (g) { n = g[2].split(',').map(parseFloat); m = mul(m, g[1] ? [n[0], n[1], n[4], n[5]] : [n[0], n[1], n[2], n[3]]); }
      else if (typeof DOMMatrix === 'function') { try { var dm = new DOMMatrix(t); m = mul(m, [dm.a, dm.b, dm.c, dm.d]); } catch (e) {} }
    }
    return m.every(isFinite) ? m : [1, 0, 0, 1];
  };
  // Does a transform on n apply? Only to a transformable element (CSS
  // Transforms): not to a box-less one (display:contents/none), an inline
  // non-replaced one, or a table column.
  var transformable = function (n, cs) {
    var d = cs.display || '';
    if (d === 'contents' || d === 'none' || d === 'table-column' || d === 'table-column-group') return false;
    return d !== 'inline' || /^(IMG|VIDEO|CANVAS|IFRAME|EMBED|OBJECT|AUDIO|INPUT|SELECT|TEXTAREA)$/i.test(n.tagName || '');
  };
  // How p's border box (local CSS px, origin at its top-left) maps to the
  // viewport: [a, b, c, d, e, f], viewport = (a x + c y + e, b x + d y + f).
  // getBoxQuads gives it directly where a browser has it; else the linear part
  // is composed from p's and its ancestors' computed transforms, scaled to match
  // the bounding rect (page zoom), and the offset solved from that rect.
  // through: compose past an open dialog only assumed to be top layer (see
  // clippers), whose ancestors' transforms then apply to it.
  var frameOf = function (p, pr, w, h, through) {
    if (typeof p.getBoxQuads === 'function') {
      try {
        var q = p.getBoxQuads({ box: 'border' })[0];
        if (q && w && h) {
          var fq = [(q.p2.x - q.p1.x) / w, (q.p2.y - q.p1.y) / w, (q.p4.x - q.p1.x) / h, (q.p4.y - q.p1.y) / h, q.p1.x, q.p1.y];
          var xs = [q.p1.x, q.p2.x, q.p3.x, q.p4.x], ys = [q.p1.y, q.p2.y, q.p3.y, q.p4.y];
          // Only a quad that spans the whole bounding rect is p's border box: a
          // first fragment can share its top-left and cover less.
          if (Math.abs(Math.min.apply(null, xs) - pr.left) < 1 && Math.abs(Math.min.apply(null, ys) - pr.top) < 1
              && Math.abs(Math.max.apply(null, xs) - (pr.left + pr.width)) < 1
              && Math.abs(Math.max.apply(null, ys) - (pr.top + pr.height)) < 1) return fq;
        }
      } catch (e) {}
    }
    var L = [1, 0, 0, 1];
    for (var n = p; n && n.nodeType !== 9; n = flatParent(n)) {
      var cs = null; try { cs = getComputedStyle(n); } catch (e) {}
      if (cs && transformable(n, cs)) L = mul(ownLinear(cs), L);
      if (topLayer(n) && !(through && unproven(n))) break;
    }
    var span = function (m) {
      var xs = [0, m[0] * w, m[2] * h, m[0] * w + m[2] * h], ys = [0, m[1] * w, m[3] * h, m[1] * w + m[3] * h];
      return { x0: Math.min.apply(null, xs), x1: Math.max.apply(null, xs), y0: Math.min.apply(null, ys), y1: Math.max.apply(null, ys) };
    };
    var sp = span(L);
    var kx = sp.x1 - sp.x0 > 0 ? pr.width / (sp.x1 - sp.x0) : 1, ky = sp.y1 - sp.y0 > 0 ? pr.height / (sp.y1 - sp.y0) : 1;
    L = [L[0] * kx, L[1] * ky, L[2] * kx, L[3] * ky];
    sp = span(L);
    return [L[0], L[1], L[2], L[3], pr.left - sp.x0, pr.top - sp.y0];
  };
  // The box an overflow container clips to: its scrollport (padding box minus
  // scrollbars) in its own border-box coordinates, with the frame that maps
  // them to the viewport (see frameOf), so a mirrored, rotated or skewed
  // container clips on the side it is drawn on. through: see frameOf.
  var scrollport = function (p, through) {
    var pr = p.getBoundingClientRect();
    // Only an HTML element has a scrollport. A non-HTML clipper (an <svg> with
    // display:block gets overflow:hidden from the UA sheet) has no offset box
    // and may report a 0x0 client box: it clips to its own border box.
    if (typeof p.clientWidth !== 'number' || typeof p.clientHeight !== 'number'
        || typeof p.offsetWidth !== 'number' || typeof p.offsetHeight !== 'number')
      return { m: [1, 0, 0, 1, 0, 0], box: { l: pr.left, t: pr.top, r: pr.left + pr.width, b: pr.top + pr.height } };
    var l = p.clientLeft || 0, t = p.clientTop || 0;
    return { m: frameOf(p, pr, p.offsetWidth, p.offsetHeight, through), box: { l: l, t: t, r: l + p.clientWidth, b: t + p.clientHeight } };
  };
  // A viewport point in a frame's local coordinates; null for a degenerate frame.
  var toLocal = function (m, x, y) {
    var det = m[0] * m[3] - m[1] * m[2]; if (!det) return null;
    var dx = x - m[4], dy = y - m[5];
    return { x: (m[3] * dx - m[2] * dy) / det, y: (-m[1] * dx + m[0] * dy) / det };
  };
  var EPS = 1e-6;
  // Is the viewport point inside every clipper's scrollport, on its clipped axes?
  var inClips = function (cl, x, y) {
    for (var i = 0; i < cl.length; i++) {
      var sp = scrollport(cl[i].p, cl.through), lp = toLocal(sp.m, x, y);
      if (!lp) return false;
      if (cl[i].x && !(lp.x > sp.box.l - EPS && lp.x < sp.box.r + EPS)) return false;
      if (cl[i].y && !(lp.y > sp.box.t - EPS && lp.y < sp.box.b + EPS)) return false;
    }
    return true;
  };
  // The part of the viewport rect v inside every clipper's scrollport, on its
  // clipped axes: a convex polygon [[x, y], ...], exact under any 2D transform
  // (visibleRect only bounds a rotated or skewed scrollport). Each scrollport
  // edge is a half-plane, affine in viewport coordinates, cut off in turn.
  // poly.cut: whether any clipper cut into v. Empty for a degenerate frame.
  var clipPolygon = function (v, cl) {
    var poly = [[v.l, v.t], [v.r, v.t], [v.r, v.b], [v.l, v.b]], cut = false;
    var keep = function (f) {
      var out = [];
      for (var i = 0; i < poly.length; i++) {
        var a = poly[i], b = poly[(i + 1) % poly.length], fa = f(a), fb = f(b);
        if (fa >= 0) out.push(a); else cut = true;
        if ((fa >= 0) !== (fb >= 0)) { var k = fa / (fa - fb); out.push([a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k]); }
      }
      poly = out;
    };
    for (var i = 0; i < cl.length && poly.length; i++) {
      var sp = scrollport(cl[i].p, cl.through), m = sp.m, bx = sp.box;
      if (!toLocal(m, 0, 0)) return [];
      var lx = function (pt) { return toLocal(m, pt[0], pt[1]).x; }, ly = function (pt) { return toLocal(m, pt[0], pt[1]).y; };
      if (cl[i].x) { keep(function (pt) { return lx(pt) - bx.l; }); keep(function (pt) { return bx.r - lx(pt); }); }
      if (cl[i].y) { keep(function (pt) { return ly(pt) - bx.t; }); keep(function (pt) { return bx.b - ly(pt); }); }
    }
    poly.cut = cut;
    return poly;
  };
  // The overflow ancestors that clip el, innermost first, and on which axes.
  // An ancestor clips el only if it contains el's containing block: walking up
  // the flat tree, a position:fixed box skips ancestors until one that
  // establishes a containing block for it (transform, filter, contain, ...), an
  // absolute box until a positioned one or such an ancestor. The walk ends at
  // a top-layer element: nothing above it clips it, and a fixed one stays put
  // when the window scrolls, whatever its ancestors' transforms.
  // through: walk on past an open dialog only assumed to be top layer (see
  // unproven), as past any other box. out.unproven: the walk ended at one.
  // out.through: through, which the scrollports of out then follow too.
  var clippers = function (el, through) {
    var de = document.documentElement, out = [];
    out.through = !!through;
    var pos = getComputedStyle(el).position;
    var mode = pos === 'fixed' ? 'fixed' : pos === 'absolute' ? 'abs' : 'flow';
    var ends = function (n) {
      if (!topLayer(n)) return false;
      var assumed = unproven(n);
      if (through && assumed) return false;
      out.fixed = mode === 'fixed';
      out.unproven = assumed;
      return true;
    };
    if (ends(el)) return out;
    // The root element's overflow always applies to the viewport (clipped above).
    // So does the body's, unless the root's own overflow is not visible: then the
    // body is a scroll container of its own and clips like any other.
    var bodyPropagates = function () {
      if (!de) return true;
      var rs = getComputedStyle(de);
      return (!rs.overflowX || rs.overflowX === 'visible') && (!rs.overflowY || rs.overflowY === 'visible');
    };
    for (var p = flatParent(el); p && p !== de; p = flatParent(p)) {
      if (p === document.body && bodyPropagates()) break;
      var cs = getComputedStyle(p);
      if (mode === 'abs' && ((!!cs.position && cs.position !== 'static') || fixedContainer(cs))) mode = 'flow';
      else if (mode === 'fixed' && fixedContainer(cs)) mode = 'flow';
      if (mode === 'flow') {
        var clipX = !!cs.overflowX && cs.overflowX !== 'visible', clipY = !!cs.overflowY && cs.overflowY !== 'visible';
        if ((clipX || clipY) && cs.display !== 'inline' && cs.display !== 'contents') out.push({ p: p, x: clipX, y: clipY });
        if (cs.position === 'absolute') mode = 'abs';
        else if (cs.position === 'fixed') mode = 'fixed';
      }
      if (ends(p)) return out;
    }
    // The walk stops at a body whose overflow belongs to the viewport, or at the
    // root: neither clips here, but either can still be the containing block of
    // a fixed box (a transform on it), which then scrolls with the document.
    for (; mode === 'fixed' && p; p = p === de ? null : flatParent(p)) if (fixedContainer(getComputedStyle(p), p === de)) mode = 'flow';
    // Still fixed at the root: the viewport is its containing block, so
    // scrolling the window does not move it.
    out.fixed = mode === 'fixed';
    return out;
  };
  var viewportSize = function () {
    var de = document.documentElement;
    return { w: window.innerWidth || (de && de.clientWidth) || 0, h: window.innerHeight || (de && de.clientHeight) || 0 };
  };
  // The part of el's box a user can see: its rect clipped by the viewport and by
  // the scrollport of every overflow container that clips it (a nested scroll
  // container hides rows outside it even when they lie inside the viewport).
  // Axis-aligned: the bounds of a container's scrollport as drawn (mirrored and
  // quarter-turned ones included). A rotated or skewed one clips this rect by
  // those bounds only when it clips both axes; inClips() is the exact test.
  // through: see clippers.
  var visibleRect = W.visibleRect = function (el, through) {
    var vp = viewportSize();
    var r = el.getBoundingClientRect();
    var v = { l: r.left, t: r.top, r: r.left + r.width, b: r.top + r.height };
    if (vp.w && vp.h) { v.l = Math.max(v.l, 0); v.t = Math.max(v.t, 0); v.r = Math.min(v.r, vp.w); v.b = Math.min(v.b, vp.h); }
    var cl = clippers(el, through);
    for (var i = 0; i < cl.length; i++) {
      var sp = scrollport(cl[i].p, cl.through), m = sp.m, bx = sp.box;
      var xs = [], ys = [], cs = [[bx.l, bx.t], [bx.r, bx.t], [bx.l, bx.b], [bx.r, bx.b]];
      for (var j = 0; j < 4; j++) { xs.push(m[0] * cs[j][0] + m[2] * cs[j][1] + m[4]); ys.push(m[1] * cs[j][0] + m[3] * cs[j][1] + m[5]); }
      var q = { l: Math.min.apply(null, xs), r: Math.max.apply(null, xs), t: Math.min.apply(null, ys), b: Math.max.apply(null, ys) };
      var straight = Math.abs(m[1]) < EPS && Math.abs(m[2]) < EPS, swapped = Math.abs(m[0]) < EPS && Math.abs(m[3]) < EPS;
      var clipVX = straight ? cl[i].x : swapped ? cl[i].y : cl[i].x && cl[i].y;
      var clipVY = straight ? cl[i].y : swapped ? cl[i].x : cl[i].x && cl[i].y;
      if (clipVX) { v.l = Math.max(v.l, q.l); v.r = Math.min(v.r, q.r); }
      if (clipVY) { v.t = Math.max(v.t, q.t); v.b = Math.min(v.b, q.b); }
    }
    return v;
  };
  // Is the viewport point (x, y) on the visible part of el? (v: visibleRect(el,
  // through); through: see clippers)
  var shows = function (el, v, x, y, through) {
    return x >= v.l && x < v.r && y >= v.t && y < v.b && inClips(clippers(el, through), x, y);
  };
  // As shows(), in either geometry when the walk ends at a dialog only assumed
  // to be top layer (see unproven): a modeless one is drawn where its
  // ancestors put it.
  var showsAny = function (el, x, y) {
    if (shows(el, visibleRect(el), x, y)) return true;
    return !!clippers(el).unproven && shows(el, visibleRect(el, true), x, y, true);
  };
  // Scroll so the point pos of el is visible: each clipping container, innermost
  // first, centres the point in its scrollport on the axes where it is outside
  // (in the container's own coordinates, which is what its scroll offsets
  // move), then the viewport does the same: not for a fixed target, which the
  // window does not move, and undone when the point did not move (stuck sticky).
  // Instant, so a scroll-behavior:smooth container has arrived before the re-check.
  var scrollBy = function (target, dx, dy) {
    if (!dx && !dy) return;
    if (typeof target.scrollBy === 'function') target.scrollBy({ left: dx, top: dy, behavior: 'instant' });
    else { target.scrollLeft += dx; target.scrollTop += dy; }
  };
  // through: see clippers; then only an axis a user can scroll (overflow
  // auto or scroll) is scrolled, and the window is left alone: a box that
  // hides an open dialog's content (overflow hidden or clip) is not one a
  // click may scroll on the mere assumption that the dialog is modeless.
  // Returns whether a container was asked to scroll.
  var revealPoint = function (el, pos, through) {
    var at = function () { var r = el.getBoundingClientRect(); return { x: r.left + pos.x, y: r.top + pos.y }; };
    var cl = clippers(el, through), moved = false;
    var scrollable = function (o) { return o === 'auto' || o === 'scroll'; };
    for (var i = 0; i < cl.length; i++) {
      var p = cl[i].p, sp = scrollport(p, cl.through), pt = at(), lp = toLocal(sp.m, pt.x, pt.y), b = sp.box;
      if (!lp) continue;
      var cs = through ? getComputedStyle(p) : null;
      var sx = cl[i].x && (!through || scrollable(cs.overflowX)), sy = cl[i].y && (!through || scrollable(cs.overflowY));
      var dx = sx && (lp.x < b.l || lp.x >= b.r) ? lp.x - (b.l + b.r) / 2 : 0;
      var dy = sy && (lp.y < b.t || lp.y >= b.b) ? lp.y - (b.t + b.b) / 2 : 0;
      if (dx || dy) moved = true;
      scrollBy(p, dx, dy);
    }
    if (through) return moved;
    var vp = viewportSize(), q = at();
    if (!vp.w || !vp.h || cl.fixed) return;
    var dwx = q.x < 0 || q.x >= vp.w ? q.x - vp.w / 2 : 0, dwy = q.y < 0 || q.y >= vp.h ? q.y - vp.h / 2 : 0;
    if (!dwx && !dwy) return;
    var sx0 = window.scrollX || window.pageXOffset || 0, sy0 = window.scrollY || window.pageYOffset || 0;
    scrollBy(window, dwx, dwy);
    var q2 = at();
    if (q2.x === q.x && q2.y === q.y && typeof window.scrollTo === 'function') window.scrollTo({ left: sx0, top: sy0, behavior: 'instant' });
  };
  // The points hitAt probes without a position, in order, for el's box bb,
  // the visible bounds v and the clippers cl (see hitAt).
  var probePoints = function (bb, v, cl) {
    var w = v.r - v.l, h = v.b - v.t;
    if (!(w > 0 && h > 0)) return [];
    // The centre and the quarter points of the visible bounds first, in this
    // order. A rotated or skewed scroll container shows a polygon, not a
    // rect: a probe outside it is skipped, and when one was (or a clipper cut
    // into the rect), a grid over the bounds follows. Then the centre and
    // quarter points of the whole box (0.8.x probed those) where they are
    // visible. Last, the visible polygon's centre and the points halfway from
    // there to each vertex, so even a small visible corner between the grid
    // points is probed.
    // The first probe where el or a descendant is topmost wins: every point
    // the visible-bounds probes alone would reach comes first, in the same
    // order. An ancestor on top (see reaches) is kept only as a fallback, for
    // when no probe reaches el itself: an ancestor's overlay over part of a
    // button must not take the click from the button.
    var quarters = [[0.5, 0.5], [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]];
    var pts = quarters.map(function (f) { return [v.l + w * f[0], v.t + h * f[1]]; });
    var skipped = pts.some(function (p) { return !inClips(cl, p[0], p[1]); });
    var poly = clipPolygon(v, cl), n = poly.length;
    if (skipped || poly.cut) for (var gx = 0.1; gx < 1; gx += 0.2) for (var gy = 0.1; gy < 1; gy += 0.2) pts.push([v.l + w * gx, v.t + h * gy]);
    quarters.forEach(function (f) {
      var bx = bb.left + bb.width * f[0], by = bb.top + bb.height * f[1];
      if (bx >= v.l && bx < v.r && by >= v.t && by < v.b) pts.push([bx, by]);
    });
    if (n >= 3) {
      var cx = 0, cy = 0;
      for (var k = 0; k < n; k++) { cx += poly[k][0] / n; cy += poly[k][1] / n; }
      pts.push([cx, cy]);
      for (var k2 = 0; k2 < n; k2++) pts.push([(cx + poly[k2][0]) / 2, (cy + poly[k2][1]) / 2]);
    }
    return pts;
  };
  // Hit-test several points across the VISIBLE part of the element box, not just
  // the exact centre. In dense layouts (compact columns, a Radix indicator span, a
  // focus ring) a thin occluder over the centre pixel would otherwise read as
  // not-clickable even though the control is fully reachable. A real blocking
  // overlay covers the whole box, so every probe point fails the same way. The
  // element, a composed descendant or a composed ancestor counts as a hit (see
  // reaches; without a position, an ancestor only when no probe reaches el
  // itself); anything else under the point means the pointer would land there.
  // Returns the first reachable point and the element under it, or null.
  // With pos ({x, y}: CSS px from the top-left of el's bounding client rect, i.e.
  // after transforms) ONLY that point is tested: it must lie in the visible part
  // of the box (in either geometry for a dialog only assumed to be top layer,
  // as without a position), and what is topmost there must reach el (see reaches).
  // The generated action code calls hitAt/revealAt/stateAt: closures over this
  // bundle's own functions, so an older client that re-injects its bundle (and
  // so replaces hitPoint/visibleRect/state with versions that ignore pos) cannot
  // turn this client's positioned action into a centre one. W.hitPoint stays
  // for page-side callers; W.scrollIntoViewIfNeeded and W.state are 0.8.1's (below).
  var hitAt = W.hitAt = W.hitPoint = function (el, pos) {
    try {
      var v = visibleRect(el), cl = clippers(el);
      if (pos) {
        var b = el.getBoundingClientRect();
        if (!(pos.x >= 0 && pos.y >= 0 && pos.x < b.width && pos.y < b.height)) return null;
        var px = b.left + pos.x, py = b.top + pos.y;
        if (!showsAny(el, px, py)) return null;
        var at = document.elementFromPoint(px, py);
        return at && reaches(el, at) ? { x: px, y: py, top: at } : null;
      }
      // On an engine without :modal, a dialog only assumed to be top layer
      // may be a modeless one its ancestors clip: its visible part is then
      // probed too, after the probes that take it for top layer.
      var geoms = [{ v: v, cl: cl }];
      if (cl.unproven) geoms.push({ v: visibleRect(el, true), cl: clippers(el, true) });
      var bb = el.getBoundingClientRect(), probes = [];
      geoms.forEach(function (g) {
        probePoints(bb, g.v, g.cl).forEach(function (p) { probes.push([p[0], p[1], g.cl]); });
      });
      var fallback = null;
      for (var i = 0; i < probes.length; i++) {
        var x = probes[i][0], y = probes[i][1];
        if (!inClips(probes[i][2], x, y)) continue;
        var top = document.elementFromPoint(x, y);
        if (!top) continue;
        if (owns(el, top)) return { x: x, y: y, top: top };
        if (!fallback && reaches(el, top)) fallback = { x: x, y: y, top: top };
      }
      return fallback;
    } catch (e) {}
    return null;
  };
  // Bring el into view when the viewport or a scroll container clips it: the
  // hit-test (elementFromPoint) is viewport-relative, so a clipped control would
  // otherwise never become actionable. 'nearest' first (the smallest move), then
  // 'center' when that still leaves it clipped or unreachable (e.g. under a sticky
  // header). scrollIntoView scrolls every scrollable ancestor; 'instant' so a
  // scroll-behavior:smooth container has arrived before the re-check. Idempotent
  // once revealed; an occluded but unclipped element is left alone. pos: the
  // explicit action point, if any (see hitPoint): then only that point counts.
  W.revealAt = function (el, pos) {
    try {
      var de = document.documentElement;
      var vw = window.innerWidth || (de && de.clientWidth) || 0, vh = window.innerHeight || (de && de.clientHeight) || 0;
      if (!vw || !vh) return false;
      // Already actionable (perhaps partly clipped): leave every container,
      // overflow:hidden ones included, where it is.
      if (hitAt(el, pos)) return false;
      // With pos, only that point has to be visible, and it is that point that
      // is scrolled into view: revealing the whole element can leave the point
      // clipped (a row wider than its scrollport) or move it away.
      // With pos: is the point hidden in one geometry (through: see clippers)?
      // A point outside the box is never hit (see hitAt): no scroll helps.
      var hiddenIn = function (through) {
        var r = el.getBoundingClientRect();
        return pos.x >= 0 && pos.y >= 0 && pos.x < r.width && pos.y < r.height
          && !shows(el, visibleRect(el, through), r.left + pos.x, r.top + pos.y, through);
      };
      if (pos) {
        // Each geometry on its own: under a dialog only assumed to be top
        // layer (see unproven), the point may be shown taken for top layer and
        // hidden where a modeless one is drawn, or the other way round.
        // Taken for a modeless one, only a scroller a user can scroll is
        // scrolled (see revealPoint): a box that hides the point stays as it
        // is, as without a position, and the point is not clicked.
        var unprovenTop = !!clippers(el).unproven;
        var hidden = hiddenIn(false);
        if (!hidden && !(unprovenTop && hiddenIn(true))) return false;
        if (hidden) revealPoint(el, pos);
        var moved = unprovenTop && !hitAt(el, pos) && hiddenIn(true) && revealPoint(el, pos, true);
        return hidden || !!moved;
      }
      var clipped = function () {
        var r = el.getBoundingClientRect(), v = visibleRect(el);
        if (v.l > r.left + 0.5 || v.t > r.top + 0.5 || v.r < r.left + r.width - 0.5 || v.b < r.top + r.height - 0.5) return true;
        // visibleRect bounds a rotated or skewed scrollport by its bounding rect:
        // the box is unclipped only if its corners (as drawn, half a pixel in)
        // lie inside every scrollport quad.
        var cl = clippers(el);
        if (!cl.length) return false;
        var w = el.offsetWidth, h = el.offsetHeight, m = null;
        if (typeof w === 'number' && typeof h === 'number' && w > 1 && h > 1) m = frameOf(el, r, w, h);
        else { w = r.width; h = r.height; m = [1, 0, 0, 1, r.left, r.top]; }
        var ins = [[0.5, 0.5], [w - 0.5, 0.5], [0.5, h - 0.5], [w - 0.5, h - 0.5]];
        for (var i = 0; i < 4; i++) {
          var lx = ins[i][0], ly = ins[i][1];
          if (!inClips(cl, m[0] * lx + m[2] * ly + m[4], m[1] * lx + m[3] * ly + m[5])) return true;
        }
        return false;
      };
      if (!clipped()) return false;
      if (typeof el.scrollIntoView !== 'function') return false;
      el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      if (!clipped() && hitAt(el, pos)) return true;
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      return true;
    } catch (e) { return false; }
  };
  W.stateAt = function (el, pos) {
    const cs = getComputedStyle(el), r = el.getBoundingClientRect();
    const visible = r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0;
    const disabled = el.disabled === true || el.getAttribute('aria-disabled') === 'true';
    const tag = el.tagName;
    const editable = (tag === 'INPUT' || tag === 'TEXTAREA' || el.isContentEditable === true) && !el.readOnly;
    return { visible: visible, enabled: !disabled, editable: editable, hit: !!hitAt(el, pos),
             box: { x: r.x, y: r.y, w: r.width, h: r.height }, text: (el.textContent || '').trim(),
             value: (el.value != null ? String(el.value) : null), checked: el.checked === true };
  };
  // --- 0.8.1's scrollIntoViewIfNeeded and state, verbatim. A 0.8.x client on the
  //     same page calls them by these names after this bundle loads, and must
  //     get what its own bundle gave (centre scroll, five-point hit test). This
  //     client calls revealAt/stateAt instead. Every other name a 0.8.1 bundle
  //     defines is 0.8.1's text too (tests/e2e.test.mjs checks). ---
  W.scrollIntoViewIfNeeded = function (el) {
    try {
      var de = document.documentElement;
      var vw = window.innerWidth || (de && de.clientWidth) || 0, vh = window.innerHeight || (de && de.clientHeight) || 0;
      if (!vw || !vh || typeof el.scrollIntoView !== 'function') return false;
      var r = el.getBoundingClientRect();
      if (r.x >= 0 && r.y >= 0 && r.x + r.width <= vw && r.y + r.height <= vh) return false;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      return true;
    } catch (e) { return false; }
  };
  W.state = function (el) {
    const cs = getComputedStyle(el), r = el.getBoundingClientRect();
    const visible = r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0;
    const disabled = el.disabled === true || el.getAttribute('aria-disabled') === 'true';
    const tag = el.tagName;
    const editable = (tag === 'INPUT' || tag === 'TEXTAREA' || el.isContentEditable === true) && !el.readOnly;
    // Hit-test several points across the element box, not just the exact centre.
    // In dense layouts (compact columns, a Radix indicator span, a focus ring) a
    // thin occluder over the centre pixel would otherwise read as not-clickable
    // even though the control is fully reachable. A real blocking overlay covers
    // the whole box, so every probe point fails the same way — only a small
    // centre-only occluder is bypassed, which is exactly the false negative to fix.
    let hit = false;
    try {
      const pts = [[0.5, 0.5], [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]];
      hit = pts.some(function (p) {
        const top = document.elementFromPoint(r.x + r.width * p[0], r.y + r.height * p[1]);
        return !!top && (top === el || el.contains(top) || top.contains(el));
      });
    } catch (e) {}
    return { visible: visible, enabled: !disabled, editable: editable, hit: hit,
             box: { x: r.x, y: r.y, w: r.width, h: r.height }, text: (el.textContent || '').trim(),
             value: (el.value != null ? String(el.value) : null), checked: el.checked === true };
  };
  // --- backend (native fn) bridge: mirrors the app's juceInterop pattern ---
  W._calls = W._calls || {}; W._rid = W._rid || 100000; W._beHooked = W._beHooked || false;
  W._hookBackend = function () {
    if (W._beHooked) return true;
    var b = window.__JUCE__ && window.__JUCE__.backend; if (!b) return false;
    b.addEventListener('__juce__complete', function (p) {
      var id = p && p.promiseId; id = (typeof id === 'string') ? parseInt(id, 10) : id;
      if (W._calls[id] !== undefined) W._calls[id] = { done: true, value: p.result };
    });
    W._beHooked = true; return true;
  };
  W.invoke = function (name, params) {
    if (!W._hookBackend()) return -1;
    var id = ++W._rid; W._calls[id] = { done: false };
    window.__JUCE__.backend.emitEvent('__juce__invoke', { name: name, params: params || [], resultId: id });
    return id;
  };
  W.callDone = function (id) { var c = W._calls[id]; return c ? (c.done ? 1 : 0) : -1; };
  // Native results often arrive already-JSON-stringified; pass strings through
  // verbatim (no double-encode) and stringify everything else.
  W.callFree = function (id) { delete W._calls[id]; return 1; };
  W.callJson = function (id) { var c = W._calls[id]; var v = c ? c.value : null; if (v === undefined) v = null; if (typeof v === 'string') return v; try { return JSON.stringify(v); } catch (e) { return String(v); } };
  W.fire = function (name, params) {
    var b = window.__JUCE__ && window.__JUCE__.backend; if (!b) return false;
    b.emitEvent('__juce__invoke', { name: name, params: params || [], resultId: -1 }); return true;
  };
  // --- chunked transfer: WKWebView evaluateJavascript stalls on large returns
  //     (>~100KB), so big values are read in <=32KB slices instead. ---
  //     Legacy single-buffer pair (kept for older clients sharing this page):
  W.chunkInit = function (s) { W.__chunk = (s == null ? '' : String(s)); return W.__chunk.length; };
  W.chunkAt = function (off, n) { return W.__chunk.substr(off, n); };
  //     Keyed buffers, one per readBig call so concurrent reads never clobber each
  //     other. Same value/boundary contract as the host's eval_big op:
  //     undefined/null -> ''; string as-is; else JSON.stringify (undefined -> '');
  //     a slice never ends on a high surrogate (the pair stays whole).
  // Leases: a client that disconnects mid-read never frees its buffer or slot,
  // and never calls again, so each leased entry has its own timer. It drops the
  // entry once nobody has touched it (read a slice, polled) for \`lease\` ms.
  W._now = W._now || function () { return Date.now(); };
  var overdue = function (rec) { return rec.lease > 0 && W._now() - rec.seen > rec.lease; };
  var expireLater = function (store, key, rec, drop) {
    if (!(rec.lease > 0) || typeof setTimeout !== 'function') return;
    var check = function () {
      if (store[key] !== rec) return; // freed or replaced
      if (overdue(rec)) { drop(); return; }
      setTimeout(check, rec.lease - (W._now() - rec.seen) + 1);
    };
    setTimeout(check, rec.lease + 1);
  };
  //     0.8.x clients' trio, unchanged from 0.8.1 (no lease):
  W._big = W._big || {};
  W.bigInit = function (key, v) {
    var s = (v == null) ? '' : (typeof v === 'string' ? v : JSON.stringify(v));
    if (s === undefined) s = '';
    W._big[key] = s; return s.length;
  };
  W.bigAt = function (key, off, n) {
    var s = W._big[key]; if (typeof s !== 'string') return null;
    var end = Math.min(off + n, s.length);
    if (end < s.length && end - off > 1) { var c = s.charCodeAt(end - 1); if (c >= 0xD800 && c <= 0xDBFF) end--; }
    return s.slice(off, end);
  };
  W.bigFree = function (key) { delete W._big[key]; return 1; };
  //     This client's trio, with a lease, under names and a store no 0.8.x
  //     bundle writes: an older client that injects its bundle mid-read (it
  //     reuses window.__wvd and redefines its own names) cannot swap them out.
  W._buf = W._buf || {};
  W._bufLease = W._bufLease || {};
  W.bufInit = function (key, v, lease) {
    var s = (v == null) ? '' : (typeof v === 'string' ? v : JSON.stringify(v));
    if (s === undefined) s = '';
    W._buf[key] = s;
    var rec = { seen: W._now(), lease: +lease || 0 };
    if (rec.lease > 0) {
      W._bufLease[key] = rec;
      expireLater(W._bufLease, key, rec, function () { delete W._buf[key]; delete W._bufLease[key]; });
    } else delete W._bufLease[key];
    return s.length;
  };
  W.bufAt = function (key, off, n) {
    var s = W._buf[key]; if (typeof s !== 'string') return null;
    var rec = W._bufLease[key]; if (rec) rec.seen = W._now();
    var end = Math.min(off + n, s.length);
    if (end < s.length && end - off > 1) { var c = s.charCodeAt(end - 1); if (c >= 0xD800 && c <= 0xDBFF) end--; }
    return s.slice(off, end);
  };
  W.bufFree = function (key) { delete W._buf[key]; delete W._bufLease[key]; return 1; };
  // --- evaluateAsync slots: eval is synchronous (WKWebView does not await a
  //     returned promise), so a promise is parked in a keyed slot and polled.
  //     State: 0 pending, 1 resolved (value = JSON text, '' for undefined),
  //     2 rejected (value = message); a missing slot (-1) means a reload or a
  //     free dropped it. A settlement after the slot was freed is ignored.
  //     With a lease (see above) a slot nobody polls is dropped by its timer,
  //     when it settles, or when a later call starts. Without a lease a slot
  //     lives until freed. ---
  W._async = W._async || {};
  var asyncOverdue = overdue;
  var asyncTouch = function (key) { var r = W._async[key]; if (r) r.seen = W._now(); return r; };
  W.asyncStart = function (key, thunk, lease) {
    for (var k in W._async) if (asyncOverdue(W._async[k])) delete W._async[k];
    var rec = { s: 0, v: '', seen: W._now(), lease: +lease || 0 }; W._async[key] = rec;
    expireLater(W._async, key, rec, function () { delete W._async[key]; });
    var why = function (e) { return (e && typeof e === 'object' && 'message' in e) ? (e.name ? e.name + ': ' : '') + e.message : String(e); };
    // A settlement refreshes the lease, so a client still polling finds it.
    var settle = function (s, v) {
      if (W._async[key] !== rec) return;
      if (asyncOverdue(rec)) { delete W._async[key]; return; }
      rec.s = s; rec.v = v; rec.seen = W._now();
    };
    try {
      var started = thunk();
      // The lease runs from when the expression returned: a synchronous one can
      // hold the page (and so the client's polls) for longer than the lease.
      rec.seen = W._now();
      Promise.resolve(started).then(function (v) {
        var j;
        try { j = JSON.stringify(v); } catch (e) { settle(2, 'the result is not JSON-serialisable: ' + why(e)); return; }
        settle(1, j === undefined ? '' : j);
      }, function (e) { settle(2, why(e)); });
    } catch (e) { rec.seen = W._now(); settle(2, why(e)); }
    return 1;
  };
  W.asyncPoll = function (key) { var r = asyncTouch(key); return r ? r.s : -1; };
  W.asyncError = function (key) { var r = asyncTouch(key); return r && r.s === 2 ? String(r.v) : ''; };
  W.asyncValue = function (key) {
    var r = asyncTouch(key);
    if (!r || r.s !== 1) throw new Error('evaluateAsync slot lost: page reloaded, or not polled within the lease');
    return r.v;
  };
  W.asyncFree = function (key) { delete W._async[key]; return 1; };
  // --- structured accessibility snapshot: a compact role/name tree (generic
  //     containers flattened away) — far cheaper to read back than outerHTML, and
  //     it surfaces what an agent acts on (roles, names, values, state). ---
  W.ariaSnapshot = function (root) {
    var ROLE_BY_TAG = { A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox',
      H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading',
      NAV: 'navigation', MAIN: 'main', HEADER: 'banner', FOOTER: 'contentinfo',
      UL: 'list', OL: 'list', LI: 'listitem', IMG: 'img', TABLE: 'table', FORM: 'form', LABEL: 'label' };
    function vis(e) {
      try { var cs = getComputedStyle(e), r = e.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0;
      } catch (_) { return false; }
    }
    function roleOf(e) {
      var ar = e.getAttribute && e.getAttribute('role'); if (ar) return ar;
      if (e.tagName === 'INPUT') { var t = (e.getAttribute('type') || 'text').toLowerCase();
        if (t === 'hidden') return null; if (t === 'checkbox') return 'checkbox'; if (t === 'radio') return 'radio';
        if (t === 'button' || t === 'submit' || t === 'reset') return 'button'; return 'textbox'; }
      return ROLE_BY_TAG[e.tagName] || null;
    }
    function nameOf(e) {
      var al = e.getAttribute && e.getAttribute('aria-label'); if (al && al.trim()) return al.trim();
      var lb = e.getAttribute && e.getAttribute('aria-labelledby');
      if (lb) { var s = lb.trim().split(' ').map(function (id) { var n = id && document.getElementById(id); return n ? (n.textContent || '') : ''; }).join(' ').trim(); if (s) return s; }
      if (e.tagName === 'IMG') return (e.getAttribute('alt') || '').trim();
      if (e.tagName === 'INPUT' || e.tagName === 'TEXTAREA') { var ph = e.getAttribute('placeholder'); if (ph && ph.trim()) return ph.trim(); }
      var own = ''; for (var i = 0; i < e.childNodes.length; i++) { var c = e.childNodes[i]; if (c.nodeType === 3) own += c.nodeValue; }
      own = own.trim(); if (own) return own.length > 100 ? own.slice(0, 100) : own;
      var tx = (e.textContent || '').trim(); return tx.length > 100 ? tx.slice(0, 100) : tx;
    }
    function build(e) {
      if (!vis(e)) return null;
      var r = roleOf(e), node = null;
      if (r) {
        node = { role: r };
        var nm = nameOf(e); if (nm) node.name = nm;
        if ((e.tagName === 'INPUT' || e.tagName === 'TEXTAREA' || e.tagName === 'SELECT') && e.type !== 'checkbox' && e.type !== 'radio' && e.value != null && e.value !== '') node.value = String(e.value);
        if (e.type === 'checkbox' || e.type === 'radio' || (e.getAttribute && e.getAttribute('aria-checked'))) node.checked = e.checked === true || (e.getAttribute && e.getAttribute('aria-checked') === 'true');
        if (e.disabled === true || (e.getAttribute && e.getAttribute('aria-disabled') === 'true')) node.disabled = true;
      }
      var kids = [];
      for (var j = 0; j < e.children.length; j++) { var ch = build(e.children[j]); if (ch) { if (Array.isArray(ch)) kids = kids.concat(ch); else kids.push(ch); } }
      if (node) { if (kids.length) node.children = kids; return node; }
      return kids.length ? kids : null; // generic container -> flatten its children up
    }
    var out = build(root || document.body);
    return out || [];
  };
  W.v = ${WVD_REVISION};
  window.__wvd = W;
  return 'ok';
})()`;

const idxArg = (idx: number | null | undefined): string => (idx == null ? 'null' : String(idx));

const posArg = (pos: Position | null | undefined): string => (pos ? JSON.stringify({ x: pos.x, y: pos.y }) : 'null');

const probeCode = (sel: string, idx: number | null, scroll = false, pos: Position | null = null) => `JSON.stringify((() => {
  const a = window.__wvd.resolveAll(${JSON.stringify(sel)});
  const el = window.__wvd.pick(${JSON.stringify(sel)}, ${idxArg(idx)});
  const pos = ${posArg(pos)};
  ${scroll ? 'if (el) window.__wvd.revealAt(el, pos);' : ''}
  return { n: a.length, state: el ? window.__wvd.stateAt(el, pos) : null };
})())`;

/** Returned (instead of evaluating the snippet) when window.__wvd is gone — a page
    reload wipes it — or older than this client (another, older client injected
    it after a reload). The session re-injects PAGE_HELPERS and retries once. */
const WVD_MISSING = '__wvd_helpers_missing__';
const needWvd = (code: string) =>
  `(window.__wvd && window.__wvd.v >= ${WVD_REVISION} ? (\n${code}\n) : ${JSON.stringify(WVD_MISSING)})`;

/** CSS double-quoted string literal (for attribute selectors built from data). */
const cssString = (s: string) => '"' + String(s).replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\a ').replace(/\r/g, '\\d ') + '"';

/** KeyboardEvent.code for a KeyboardEvent.key, as a US-layout keyboard reports it. */
const PUNCT_CODES: Record<string, string> = {
  '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight', '\\': 'Backslash', ';': 'Semicolon',
  "'": 'Quote', ',': 'Comma', '.': 'Period', '/': 'Slash', '`': 'Backquote', ' ': 'Space',
};
const MODIFIER_CODES: Record<string, string> = { Shift: 'ShiftLeft', Control: 'ControlLeft', Alt: 'AltLeft', Meta: 'MetaLeft' };
function keyToCode(key: string): string {
  if (/^[a-z]$/i.test(key)) return 'Key' + key.toUpperCase();
  if (/^[0-9]$/.test(key)) return 'Digit' + key;
  if (key in PUNCT_CODES) return PUNCT_CODES[key];
  if (key in MODIFIER_CODES) return MODIFIER_CODES[key];
  if (/^[A-Z][A-Za-z0-9]+$/.test(key)) return key; // Enter, Tab, Escape, ArrowUp, F5, ...
  return '';
}

// Shared preamble for the pointer-sequence actions (click / hover / dblclick):
// resolve + scroll into view, take the point the hit-test verified (if none is
// reachable any more, report 'not-hittable' so the caller waits and retries),
// pick the dispatch target, and
// define ptr()/mse() dispatch helpers. isTrusted is still false (in-page JS), so
// user-gesture-gated APIs remain out of reach — this only makes ordinary
// interactions faithful for pointer-driven UIs (Radix, headless menus) that a
// bare el.click() silently misses.
// onEl (force): dispatch on the element itself at its centre (or at pos),
// bypassing any overlay; otherwise hit the topmost element at the verified point
// like a real cursor. pos: an explicit point (see W.hitAt); the probe verified
// that same point, and it is re-verified here.
// ptr(type, buttons, button) / mse(type, buttons, detail, button): button defaults
// to 0 (primary).
const pointerPreamble = (sel: string, idx: number | null, onEl: boolean, pos: Position | null = null) => `
  const el = window.__wvd.pick(${JSON.stringify(sel)}, ${idxArg(idx)});
  if (!el) return 'gone';
  const pos = ${posArg(pos)};
  window.__wvd.revealAt(el, pos);
  ${onEl
    ? `const r = el.getBoundingClientRect();
  const cx = r.left + (pos ? pos.x : r.width / 2), cy = r.top + (pos ? pos.y : r.height / 2);
  const target = el;`
    : `const hp = window.__wvd.hitAt(el, pos);
  if (!hp) return 'not-hittable';
  const cx = hp.x, cy = hp.y, target = hp.top;`}
  const PE = window.PointerEvent;
  const common = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, view: window };
  const ptr = (type, buttons, button) => { if (PE) target.dispatchEvent(new PE(type, Object.assign({ pointerId: 1, pointerType: 'mouse', isPrimary: true }, common, { buttons, button: button || 0 }))); };
  const mse = (type, buttons, detail, button) => target.dispatchEvent(new MouseEvent(type, Object.assign({}, common, { buttons, detail, button: button || 0 })));`;

const clickCode = (sel: string, idx: number | null, onEl: boolean, pos: Position | null = null) => `(() => {${pointerPreamble(sel, idx, onEl, pos)}
  ptr('pointerover', 0); ptr('pointerenter', 0); mse('mouseover', 0); mse('mousemove', 0);
  ptr('pointerdown', 1); mse('mousedown', 1);
  ptr('pointerup', 0); mse('mouseup', 0);
  mse('click', 0);
  return 'ok';
})()`;

// Right click: the secondary button (button 2, buttons mask 2) goes down and up,
// then a DOM contextmenu event; no click (browsers fire none for it). Platforms
// order contextmenu differently (macOS on press, Windows on release); this uses
// the release order. A page's own contextmenu handler runs; the native WebView
// context menu does not open (synthetic events never reach the OS).
const contextClickCode = (sel: string, idx: number | null, onEl: boolean, pos: Position | null = null) => `(() => {${pointerPreamble(sel, idx, onEl, pos)}
  ptr('pointerover', 0); ptr('pointerenter', 0); mse('mouseover', 0); mse('mousemove', 0);
  ptr('pointerdown', 2, 2); mse('mousedown', 2, 1, 2);
  ptr('pointerup', 0, 2); mse('mouseup', 0, 1, 2);
  mse('contextmenu', 0, 1, 2);
  return 'ok';
})()`;

const fillCode = (sel: string, val: string | number, idx: number | null) => `(() => {
  const el = window.__wvd.pick(${JSON.stringify(sel)}, ${idxArg(idx)});
  if (!el) return 'gone';
  if (!(el instanceof window.HTMLInputElement || el instanceof window.HTMLTextAreaElement)) return 'not-input';
  // Focus BEFORE mutating the value (like a real edit, and like typeCode). Some
  // controlled inputs gate their commit on focus->change->blur ordering — e.g. a
  // draft flag set on change and reset on focus, so onBlur only commits when focus
  // preceded change. A value-then-focus order (which fill({enter}) would otherwise
  // produce, since pressKeyCode focuses before blur) silently drops that commit.
  if (typeof el.focus === 'function') el.focus();
  const proto = el instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(val)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return 'ok';
})()`;

// Dispatch a key on an element — e.g. Enter to commit inputs that only persist on
// keydown/blur (not on every change). blur=true also blurs so onBlur-commit inputs
// fire too (used by fill({enter})); plain Locator.press keeps focus (blur=false).
const pressKeyCode = (sel: string, key: string, idx: number | null, blur: boolean) => `(() => {
  const el = window.__wvd.pick(${JSON.stringify(sel)}, ${idxArg(idx)});
  if (!el) return 'gone';
  if (typeof el.focus === 'function') el.focus();
  const opt = { key: ${JSON.stringify(key)}, code: ${JSON.stringify(keyToCode(key))}, bubbles: true, cancelable: true };
  el.dispatchEvent(new KeyboardEvent('keydown', opt));
  el.dispatchEvent(new KeyboardEvent('keyup', opt));
  ${blur ? 'if (typeof el.blur === "function") el.blur();' : ''}
  return 'ok';
})()`;

// Hover: realistic pointer+mouse over-sequence at the element centre (opens menus/
// tooltips that arm on pointerover/mouseover). onEl bypasses an overlay like click.
const hoverCode = (sel: string, idx: number | null, onEl: boolean) => `(() => {${pointerPreamble(sel, idx, onEl)}
  ptr('pointerover', 0); ptr('pointerenter', 0);
  mse('mouseover', 0); mse('mousemove', 0);
  return 'ok';
})()`;

// Double click: the full single-click sequence twice, then a dblclick (detail tracks
// the click ordinal, as a real device reports). Mirrors clickCode's overlay handling.
const dblclickCode = (sel: string, idx: number | null, onEl: boolean, pos: Position | null = null) => `(() => {${pointerPreamble(sel, idx, onEl, pos)}
  ptr('pointerover', 0); mse('mouseover', 0); mse('mousemove', 0);
  for (let i = 1; i <= 2; i++) { ptr('pointerdown', 1); mse('mousedown', 1, i); ptr('pointerup', 0); mse('mouseup', 0, i); mse('click', 0, i); }
  mse('dblclick', 0, 2);
  return 'ok';
})()`;

// Type char-by-char: keydown/keyup per char, appending to the value (React-safe
// native setter + input) for input/textarea; for other elements, key events only.
const typeCode = (sel: string, val: string | number, idx: number | null) => `(() => {
  const el = window.__wvd.pick(${JSON.stringify(sel)}, ${idxArg(idx)});
  if (!el) return 'gone';
  if (typeof el.focus === 'function') el.focus();
  const text = ${JSON.stringify(String(val))};
  const isField = el instanceof window.HTMLInputElement || el instanceof window.HTMLTextAreaElement;
  let setter = null;
  if (isField) { const proto = el instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype; setter = Object.getOwnPropertyDescriptor(proto, 'value').set; }
  for (const ch of text) {
    const opt = { key: ch, bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent('keydown', opt));
    if (setter) { setter.call(el, el.value + ch); el.dispatchEvent(new Event('input', { bubbles: true })); }
    el.dispatchEvent(new KeyboardEvent('keyup', opt));
  }
  if (setter) el.dispatchEvent(new Event('change', { bubbles: true }));
  return 'ok';
})()`;

// Select an <option> by value, then by visible label/text. Fires input+change.
const selectOptionCode = (sel: string, val: string, idx: number | null) => `(() => {
  const el = window.__wvd.pick(${JSON.stringify(sel)}, ${idxArg(idx)});
  if (!el) return 'gone';
  if (el.tagName !== 'SELECT') return 'not-select';
  const want = ${JSON.stringify(val)};
  let matched = false;
  for (const o of Array.prototype.slice.call(el.options)) {
    if (o.value === want || (o.label || o.textContent || '').trim() === want) { el.value = o.value; matched = true; break; }
  }
  if (!matched) return 'no-option';
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return 'ok';
})()`;

// Check/uncheck a checkbox (or check a radio) via a real click so React's onChange
// fires; a no-op when already in the desired state. Returns 'failed' if it couldn't.
const checkCode = (sel: string, idx: number | null, desired: boolean) => `(() => {
  const el = window.__wvd.pick(${JSON.stringify(sel)}, ${idxArg(idx)});
  if (!el) return 'gone';
  if (el.type !== 'checkbox' && el.type !== 'radio') return 'not-checkbox';
  ${desired ? 'if (!el.checked) el.click();' : 'if (el.checked) el.click();'}
  return el.checked === ${desired ? 'true' : 'false'} ? 'ok' : 'failed';
})()`;

// Focus an element (native el.focus() dispatches the focus event itself).
const focusCode = (sel: string, idx: number | null) => `(() => {
  const el = window.__wvd.pick(${JSON.stringify(sel)}, ${idxArg(idx)});
  if (!el) return 'gone';
  if (typeof el.focus !== 'function') return 'not-focusable';
  el.focus();
  return 'ok';
})()`;

const attrCode = (sel: string, name: string, idx: number | null) => `(() => {
  const el = window.__wvd.pick(${JSON.stringify(sel)}, ${idxArg(idx)});
  return el ? el.getAttribute(${JSON.stringify(name)}) : null;
})()`;

// --- drag: press on the element, move across the document, release. Drives the
// real component handlers (custom knobs/sliders that compute a value from a mouse
// or pointer drag) — isTrusted is false, so only user-gesture-gated APIs are out
// of reach; ordinary drag handlers fire normally. mousedown is dispatched on the
// element; move/up go to `document`, where such widgets attach their listeners.
const evObj = (x: number, y: number, b: number) => `{ bubbles:true, cancelable:true, composed:true, clientX:${x}, clientY:${y}, button:0, buttons:${b}, view:window }`;
const ptrLine = (target: string, type: string, x: number, y: number, b: number) => `if (window.PointerEvent) ${target}.dispatchEvent(new PointerEvent(${JSON.stringify(type)}, Object.assign({ pointerId:1, pointerType:'mouse', isPrimary:true }, ${evObj(x, y, b)})));`;
// Mouse-only by default. Pointer events are opt-in (ptr): some widgets (Radix
// sliders) need them, but others — e.g. a knob whose ancestor starts a drag-to-
// connect on pointerdown — break under synthetic pointer events, so plain mouse
// drag is the safe default for value drags.
const dragDownCode = (sel: string, idx: number | null, x: number, y: number, ptr: boolean) => `(() => {
  const el = window.__wvd.pick(${JSON.stringify(sel)}, ${idxArg(idx)});
  if (!el) return 'gone';
  // Dispatch the press on the resolved element itself (not elementFromPoint): the
  // grab must reach the widget's own handler even if another panel visually overlaps
  // it in the current layout. Subsequent move/up go to document, where drag widgets
  // attach their listeners. Still the real component path (real onChange).
  ${ptr ? ptrLine('el', 'pointerdown', x, y, 1) : ''}
  el.dispatchEvent(new MouseEvent('mousedown', ${evObj(x, y, 1)}));
  return 'ok';
})()`;
const dragMoveCode = (x: number, y: number, ptr: boolean) => `(() => {
  ${ptr ? ptrLine('document', 'pointermove', x, y, 1) : ''}
  document.dispatchEvent(new MouseEvent('mousemove', ${evObj(x, y, 1)}));
  return 'ok';
})()`;
const dragUpCode = (x: number, y: number, ptr: boolean) => `(() => {
  ${ptr ? ptrLine('document', 'pointerup', x, y, 0) : ''}
  document.dispatchEvent(new MouseEvent('mouseup', ${evObj(x, y, 0)}));
  return 'ok';
})()`;

// ---- transport: one persistent socket, replies routed by id ---------------
/** The persistent bridge connection behind a Page. Exposed as `page.session` for
    advanced callers, but its shape is an implementation detail.
    @internal */
class Session {
  readonly sock: Socket;
  readonly token: string;
  readonly pending = new Map<number, { resolve: (value: ProtocolMessage) => void; reject: (error: unknown) => void }>();
  private _id = 0;
  readonly sinkListeners = new Set<(event: SinkEvent<any>) => void>();
  private readonly closeListeners = new Set<(error: Error) => void>();
  /** Set once the socket errored or closed: every later request rejects with it. */
  private closedError: Error | null = null;

  constructor(sock: Socket, token: string) {
    this.sock = sock; this.token = token;
    onJsonLines(sock, (m) => {
      if (m.op === 'sink') { this._emitSink(m.event as SinkEvent<any>); return; } // console/network/error stream
      const id = Number(m.id);
      const p = this.pending.get(id);
      if (p) { this.pending.delete(id); p.resolve(m); }
    }, {
      // An unparseable reply fails the request it belongs to instead of leaving it
      // to time out; an over-long line destroys the socket (-> close -> _failAll).
      onError: (e) => {
        const p = e.id !== undefined ? this.pending.get(e.id) : undefined;
        if (p && e.id !== undefined) { this.pending.delete(e.id); p.reject(e); }
      },
    });
    sock.on('error', (e) => this._failAll(e));
    sock.on('close', () => this._failAll(new Error('bridge connection closed')));
  }
  /** True once the connection has errored or closed. */
  get closed(): boolean { return this.closedError !== null; }
  // Subscribe to the unsolicited sink stream (the same frames the CLI `logs`
  // command prints). Returns an unsubscribe fn. A listener must never throw.
  onSink(fn: (event: SinkEvent<any>) => void): () => void { this.sinkListeners.add(fn); return () => this.sinkListeners.delete(fn); }
  /** Called once with the reason when the connection goes away (immediately if it
      already has). Returns an unsubscribe fn. */
  onClose(fn: (error: Error) => void): () => void {
    if (this.closedError) { const e = this.closedError; queueMicrotask(() => fn(e)); return () => {}; }
    this.closeListeners.add(fn); return () => this.closeListeners.delete(fn);
  }
  private _emitSink(event: SinkEvent<any>) {
    if (!event) return;
    for (const fn of this.sinkListeners) { try { fn(event); } catch { /* a listener must not break the stream */ } }
  }
  private _failAll(err: unknown) {
    if (!this.closedError) this.closedError = err instanceof Error ? err : new Error(String(err));
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    const e = this.closedError;
    for (const fn of [...this.closeListeners]) { try { fn(e); } catch { /* must not break teardown */ } }
    this.closeListeners.clear();
  }
  request(obj: ProtocolMessage, { timeoutMs = REQUEST_TIMEOUT_MS }: RequestOptions = {}): Promise<ProtocolMessage> {
    if (this.closedError) return Promise.reject(this.closedError);
    return new Promise((resolve, reject) => {
      const id = ++this._id;
      const timer = setTimeout(() => { if (this.pending.delete(id)) reject(new Error('bridge request timeout')); }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.sock.write(JSON.stringify({ ...obj, id, ...(this.token ? { token: this.token } : {}) }) + '\n', (err) => {
        if (!err) return;
        const p = this.pending.get(id);
        if (p) { this.pending.delete(id); p.reject(this.closedError ?? err); }
      });
    });
  }
  async evalRaw<T = unknown>(code: string, opts?: RequestOptions): Promise<T> {
    // keepUndefined: ask the host to report a value of `undefined` as such (a
    // missing `result`). Opt-in, so a 0.8.x client keeps WebView2's `null`; a host
    // older than 0.9 ignores the field.
    const r = await this.request({ op: 'eval', code, keepUndefined: true }, opts);
    if (!r.ok) throw new BridgeOpError(r.error, 'eval failed');
    return r.result as T;
  }
  /** (Re-)inject the page-side helper bundle (window.__wvd). */
  async injectHelpers(opts?: RequestOptions): Promise<void> {
    const injected = await this.request({ op: 'eval', code: PAGE_HELPERS }, opts);
    // An unchecked injection hands back a Page whose every locator then fails
    // cryptically; a failed auth also surfaces here rather than silently.
    if (!injected.ok) {
      const he = (injected.error && typeof injected.error === 'object' ? injected.error : {}) as { code?: unknown; message?: unknown };
      throw new BridgeOpError(
        { code: he.code, message: `bridge rejected the page helpers: ${typeof he.message === 'string' ? he.message : 'unknown error'}` },
        'bridge rejected the page helpers');
    }
  }
  /** Eval a snippet that needs window.__wvd. A page reload wipes the helpers, so
      when they are missing the snippet is not run; the bundle is re-injected and
      the snippet retried once — no stale-helper failures after a navigation.
      `opts.timeoutMs` bounds the whole exchange, re-injection and retry included. */
  async evalWvd<T = unknown>(code: string, opts?: RequestOptions): Promise<T> {
    const end = opts?.timeoutMs !== undefined ? Date.now() + opts.timeoutMs : undefined;
    const left = (): RequestOptions | undefined => (end === undefined ? opts : { ...opts, timeoutMs: remaining(end) });
    const r = await this.evalRaw<T>(needWvd(code), opts);
    if (r !== WVD_MISSING) return r;
    await this.injectHelpers(left());
    return this.evalRaw<T>(needWvd(code), left());
  }
  close() {
    if (!this.closedError) this._failAll(new Error('bridge connection closed'));
    try { this.sock.destroy(); } catch {}
  }
}

/** Run the `hello` handshake and validate the protocol major.
    Null means "capabilities unknown" — a host too old to answer `hello` must
    stay usable exactly as before, so every guard stands down.

    A transport failure is NOT folded into null: the reference host always
    answers unknown ops with `ok:false`, so an exception here means the
    connection is broken, and swallowing it would silently disable the guards
    for the rest of the session. Validating here (rather than at the call site)
    keeps the retry in capabilities() from returning an unvalidated host. */
async function handshake(session: Session): Promise<BridgeCapabilities | null> {
  const caps = parseHello(await session.request({ op: 'hello' }));
  if (caps) assertProtocolSupported(caps);
  return caps;
}

// ---- public API -----------------------------------------------------------
export async function connect({ host = '127.0.0.1', port, token, timeout = 5000, interval = 50, log, logFile, logEcho, backendTimeoutMs = 10000, activate, instance, instanceTimeout = 0, activateHost = false }: ConnectOptions = {}): Promise<Page> {
  if (instance && (port !== undefined || token !== undefined))
    throw new TypeError('connect(): pass either `instance` or `port`/`token`, not both — a port must be used with its own record\'s token');
  // Foreground the host window first (see activateApp) so polling/timers are live
  // by the time state is read; the brief wait lets visibilitychange handlers run.
  if (activate) { await activateApp(activate); await sleep(300); }
  let resolvedPort: number, resolvedToken: string, selected: InstanceRecord | null = null;
  if (instance) {
    selected = typeof (instance as InstanceRecord).port === 'number'
      ? instance as InstanceRecord
      : await waitForInstance(instance as InstanceSelector, { timeout: instanceTimeout });
    if (!validInstanceId(selected.instanceId))
      throw new TypeError('connect(): the instance record\'s instanceId must be a non-empty string, or absent for a host that predates it');
    resolvedPort = selected.port;
    resolvedToken = typeof selected.token === 'string' ? selected.token : '';
  } else {
    const portHint = port ?? (process.env.WEBVIEW_DRIVER_PORT ? Number(process.env.WEBVIEW_DRIVER_PORT) : undefined);
    const disc = loadDiscovery(portHint);
    resolvedPort = portHint ?? disc.port ?? DEFAULT_PORT;
    resolvedToken = token ?? process.env.WEBVIEW_DRIVER_TOKEN ?? disc.token ?? '';
  }

  // Resolve the action logger: an explicit log fn wins; otherwise log to ONE file
  // (logFile / $WEBVIEW_DRIVER_LOG_FILE / a default in tmp) so every run leaves a trace.
  const file = (typeof log === 'function') ? null : (logFile || defaultLogFile());
  const logger = (typeof log === 'function') ? log : fileLogger(file!, { echo: logEcho ?? true });

  const sock = await new Promise<Socket>((resolve, reject) => {
    const s = net.connect({ host, port: resolvedPort }, () => resolve(s));
    s.on('error', reject);
  });
  sock.unref(); // the persistent client socket must not, by itself, keep node alive
  const session = new Session(sock, resolvedToken);
  // Every failure past this point must close the socket before rethrowing:
  // unref() keeps the client socket from holding Node open on its own, but an
  // abandoned connection still pins the host's server handle.
  let caps: BridgeCapabilities | null;
  let page: Page;
  try {
    // A selected instance always opens with an auth line, tokenless when its
    // record has no token (as the CLI does): a bridge that took the port and
    // wants a token refuses it, which is then reported as port reuse rather
    // than as an older module whose hello reported nothing.
    if (resolvedToken || selected) {
      const auth = await session.request(resolvedToken ? { op: 'auth', token: resolvedToken } : { op: 'auth' });
      // A selected instance must be the bridge that issued the record: a refused
      // token means the port now belongs to someone else. (Legacy connect() keeps
      // going, as it always has, and fails later on the first op.)
      if (selected && auth.ok !== true)
        throw new Error(`port ${resolvedPort} rejected the instance's token; the instance exited or its port was reused — select the instance again`);
    }
    // Negotiate up front (one loopback round-trip): the client and the host's C++
    // module version independently, so this is what turns a stale module pin into
    // a named mismatch instead of a late `unknown op` or an unchecked reply.
    caps = await handshake(session);
    // A record names a process as well as a port. Confirm that process against
    // the authenticated `hello` reply, or say why it cannot be confirmed, instead
    // of driving the wrong app.
    if (selected) {
      if (typeof selected.pid !== 'number')
        throw new Error(`the selected instance record has no pid, so port ${resolvedPort} cannot be confirmed as that instance`);
      if (caps?.pid === undefined)
        throw new Error(`the bridge on port ${resolvedPort} runs juce_webview_driver module ${caps?.moduleVersion ?? 'of unknown version'}, `
          + 'which is older than this client: its hello reports no pid, so it cannot be confirmed as the selected instance. '
          + 'Upgrade the module in the host, or connect by port');
      if (caps.pid !== selected.pid)
        throw new Error(`port ${resolvedPort} is served by pid ${caps.pid}, not the selected instance's pid ${selected.pid} `
          + '(the instance exited and its port was reused); select the instance again');
      // Same process, same port, and (without a token) any token accepted: only
      // the per-start id tells a later editor's bridge from the selected one.
      // A record from an older host has no id; then the pid check is all there is.
      const id = typeof selected.instanceId === 'string' && selected.instanceId ? selected.instanceId : null;
      if (id !== null && caps.instanceId !== id)
        throw new Error(`port ${resolvedPort} is served by another bridge instance (instanceId ${caps.instanceId ?? 'not reported'}, `
          + `not ${id}) in the same process: the selected instance stopped and its port was reused; select the instance again`);
    }
    requireOp(caps, 'eval', 'connect()'); // the helpers below, and every locator, ride on it
    await session.injectHelpers(); // once here; evalWvd re-injects after a page reload
    page = new Page(session, { defaultTimeout: timeout, interval, log: logger, backendTimeoutMs, caps });
    page.logFile = file; // where actions are being written (null if a custom log fn was passed)
    if (activateHost && await page.activate()) await sleep(300);
  } catch (e) { session.close(); throw e; }
  return page;
}

export class Page {
  readonly session: Session;
  readonly defaultTimeout: number;
  readonly interval: number;
  readonly backendTimeoutMs: number;
  readonly log: LogFn;
  /** The `hello` handshake taken at connect(), or null when the host could not
      answer it. Immutable for the life of the connection (one host process). */
  readonly caps: BridgeCapabilities | null;
  logFile: string | null = null;
  // opts.log?: (msg) => void — when given, every action (click/fill/drag/backend/
  // fire) emits a concise progress line as it runs. Off by default (no-op).
  constructor(session: Session, { defaultTimeout, interval, log, backendTimeoutMs = 10000, caps = null }: { defaultTimeout: number; interval: number; log: LogFn; backendTimeoutMs?: number; caps?: BridgeCapabilities | null }) {
    this.session = session; this.defaultTimeout = defaultTimeout; this.interval = interval;
    this.backendTimeoutMs = backendTimeoutMs;
    this.caps = caps;
    this.log = typeof log === 'function' ? log : () => {};
  }
  locator(selector: string): Locator { return new Locator(this, selector); }
  /** Locate by `data-testid`. The id is quoted as a CSS string, so quotes and
      backslashes in it match literally. */
  getByTestId(id: string): Locator { return new Locator(this, `[data-testid=${cssString(id)}]`); }
  /** Escape hatch: run arbitrary JS in the page and get the result (small results). */
  evaluate<T = unknown>(code: string, opts?: RequestOptions): Promise<T> { return this.session.evalRaw<T>(code, opts); }

  /** Evaluate a promise-valued expression and wait for it to settle.

      `expr` is ONE JavaScript expression; its value is awaited (a plain value
      works too). For statements, wrap them: `(async () => { ...; return x; })()`.
      The resolved value comes back through JSON (read with readBig, so large
      values are fine): a value JSON drops (`undefined`, a function) resolves to
      `undefined`; a value it cannot encode (a BigInt, a cycle) rejects.

      Rejects when the page-side promise rejects (with its message), when it has
      not settled within `timeout` ms (default: the connect() `timeout`), when a
      page reload drops it, or when the connection closes. The page cannot
      cancel a promise: on timeout the slot is freed and a late result is
      ignored. Raw `evaluate` is unchanged and still does not await anything. */
  async evaluateAsync<T = unknown>(expr: string, { timeout }: EvaluateAsyncOptions = {}): Promise<T> {
    const ms = timeout ?? this.defaultTimeout;
    const deadline = Date.now() + ms;
    const key = JSON.stringify(`ea${Date.now().toString(36)}_${(++asyncSeq).toString(36)}_${Math.random().toString(36).slice(2, 8)}`);
    const timedOut = (cause?: unknown) => new Error(`evaluateAsync timed out after ${ms}ms`, cause ? { cause } : undefined);
    // One deadline for the whole call: every request gets what is left of it.
    const req = () => {
      const left = deadline - Date.now();
      if (left <= 0) throw timedOut();
      return { timeoutMs: left };
    };
    // A slot nobody polls for this long is dropped page-side, so a client that
    // disconnects mid-call cannot pin a (possibly large) late result. It outlasts
    // the call's own timeout, so a live call is never dropped for a late poll.
    const lease = Math.max(ASYNC_LEASE_MS, ms + ASYNC_LEASE_MARGIN_MS, 4 * this.interval);
    this.log(`evaluateAsync ${expr.length > 80 ? expr.slice(0, 77) + '...' : expr}`);
    try {
      const started = await this.session.evalWvd(`window.__wvd.asyncStart(${key}, () => (\n${expr}\n), ${lease})`, req());
      // asyncStart returns 1. Anything else means the snippet never ran: a host
      // that reports a script error as a null result (WebView2), not as EVAL_ERROR.
      if (started !== 1)
        throw new Error(`evaluateAsync could not start the expression (the page returned ${safeJson(started)}); `
          + 'check that it is ONE valid expression — wrap statements in (async () => { ... })()');
      for (;;) {
        const s = await this.session.evalWvd<unknown>(`window.__wvd.asyncPoll(${key})`, req());
        if (s === 1) break;
        if (s === 2) {
          const why = await this.session.evalWvd<unknown>(`window.__wvd.asyncError(${key})`, req());
          throw new Error(`evaluateAsync: the promise rejected: ${String(why)}`);
        }
        if (s !== 0) throw new Error('evaluateAsync slot lost: page reloaded, or not polled within the lease');
        const left = deadline - Date.now();
        if (left <= 0) throw timedOut();
        await sleep(Math.min(this.interval, left));
      }
      const raw = await this.readBig(`window.__wvd.asyncValue(${key})`, req());
      return (raw === '' ? undefined : JSON.parse(raw)) as T;
    } catch (e) {
      if (e instanceof Error && e.message === 'bridge request timeout') throw timedOut(e);
      throw e;
    } finally {
      // Not awaited: the call's deadline does not stretch for the cleanup, which
      // has its own bound (and the lease covers a cleanup that never lands).
      if (!this.session.closed)
        this.session.evalRaw(`(window.__wvd && window.__wvd.asyncFree ? window.__wvd.asyncFree(${key}) : 0)`, { timeoutMs: ASYNC_FREE_TIMEOUT_MS }).catch(() => {});
    }
  }

  /** Fetch a resource from the page with the page's own `fetch`, and return its body.

      `path` resolves against `baseUrl` when given, else against the JUCE
      ResourceProvider root of the host platform (`juce://juce.backend/` on macOS
      and Linux, `https://juce.backend/` on Windows), so a host that serves data
      through WebBrowserComponent::Options::withResourceProvider can hand large
      values to a test without a native-function round trip. An absolute URL is
      used as is. `as`: 'text' (default) -> string, 'json' -> the parsed value,
      'bytes' -> Uint8Array. A non-2xx status rejects. Built on evaluateAsync,
      so `timeout` bounds the fetch the same way. */
  fetchResource(path: string, options?: FetchResourceOptions & { as?: 'text' }): Promise<string>;
  fetchResource<T = unknown>(path: string, options: FetchResourceOptions & { as: 'json' }): Promise<T>;
  fetchResource(path: string, options: FetchResourceOptions & { as: 'bytes' }): Promise<Uint8Array>;
  /** Options whose `as` is only known at run time: the body type follows `as`. */
  fetchResource(path: string, options?: FetchResourceOptions): Promise<unknown>;
  async fetchResource(path: string, { as = 'text', baseUrl, timeout }: FetchResourceOptions = {}): Promise<unknown> {
    if (as !== 'text' && as !== 'json' && as !== 'bytes')
      throw new TypeError(`fetchResource: as must be 'text', 'json' or 'bytes', got ${safeJson(as)}`);
    let url: string;
    if (/^[a-z][a-z0-9+.-]*:/i.test(path)) url = new URL(path).href; // absolute: needs no root
    else {
      const base = baseUrl ?? (this.caps ? RESOURCE_ROOTS[this.caps.platform] : undefined);
      if (!base)
        throw new Error(`fetchResource: no JUCE ResourceProvider root is known for platform ${safeJson(this.caps?.platform ?? null)}; pass { baseUrl }`);
      url = new URL(path, base).href;
    }
    this.log(`fetchResource ${url} (${as})`);
    const body = await this.evaluateAsync<string | unknown>(`fetch(${JSON.stringify(url)}).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status + ' fetching ' + ${JSON.stringify(url)});
      var as = ${JSON.stringify(as)};
      if (as === 'text') return r.text();
      if (as === 'json') return r.json();
      return r.arrayBuffer().then(function (b) {
        var u = new Uint8Array(b), s = '';
        for (var i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
        return btoa(s);
      });
    })`, { timeout });
    if (as === 'bytes') return new Uint8Array(Buffer.from(String(body), 'base64'));
    return body;
  }

  /** Read a large JS value as a string without tripping WKWebView's
      evaluateJavascript stall on big (>~100KB) returns.

      Value contract (identical on both paths): `undefined`/`null` -> `''`; a string
      is returned as-is; anything else is `JSON.stringify`-ed (a value that
      stringifies to `undefined`, e.g. a function, -> `''`). `expr` is evaluated
      once, as a parenthesized expression.

      Hosts advertising the `eval_big` op assemble the value host-side in one
      request. Older hosts fall back to a client-side loop over page-side slices;
      `chunk` (default 32000 UTF-16 units) sizes those slices and applies ONLY to
      that fallback — `eval_big` picks its own. A slice never splits a surrogate
      pair, so emoji survive either path intact. */
  async readBig(expr: string, { chunk = 32000, timeoutMs: total }: { chunk?: number; timeoutMs?: number } = {}): Promise<string> {
    // `timeoutMs` bounds the whole read: each request gets what is left of it,
    // and none is sent once it is spent.
    const end = total !== undefined ? Date.now() + total : undefined;
    const left = () => (end === undefined ? undefined : remaining(end));
    if (this.caps?.ops.includes('eval_big')) {
      const run = () => this.session.request({ op: 'eval_big', code: needWvd(`(\n${expr}\n)`) }, { timeoutMs: left() });
      let r = await run();
      if (r.ok && r.result === WVD_MISSING) { await this.session.injectHelpers({ timeoutMs: left() }); r = await run(); }
      if (!r.ok) throw new BridgeOpError(r.error, 'eval_big failed');
      if (r.result == null) return ''; // older hosts reply with no result for an empty value
      if (typeof r.result !== 'string') throw new Error(`eval_big returned a ${typeof r.result}, expected a string`);
      return r.result;
    }
    const size = Math.max(2, Math.floor(chunk)); // >= 2 so a surrogate pair always fits
    // The buffer outlives the longest gap between two slice reads: a whole
    // `timeoutMs`, or without one a request's own default timeout, plus a margin.
    const key = `rb${Date.now().toString(36)}_${(++readBigSeq).toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const len = await this.session.evalWvd<unknown>(`window.__wvd.bufInit(${JSON.stringify(key)}, (\n${expr}\n), ${Math.max(ASYNC_LEASE_MS, (total ?? REQUEST_TIMEOUT_MS) + ASYNC_LEASE_MARGIN_MS, 4 * this.interval)})`, { timeoutMs: left() });
    if (typeof len !== 'number' || !Number.isFinite(len) || len < 0) throw new Error(`readBig: bad length ${safeJson(len)}`);
    try {
      let out = '';
      for (let off = 0; off < len;) {
        const piece = await this.session.evalRaw<unknown>(`window.__wvd.bufAt(${JSON.stringify(key)}, ${off}, ${size})`, { timeoutMs: left() });
        if (typeof piece !== 'string' || piece.length === 0)
          throw new Error(`readBig: buffer lost at offset ${off}/${len}: page reloaded, or not read within the lease`);
        out += piece;
        off += piece.length; // a slice may be one short (surrogate boundary): advance by what came back
      }
      return out;
    } finally {
      // Sent on its own bound, not awaited: freeing must not stretch the read.
      if (!this.session.closed)
        this.session.evalRaw(`(window.__wvd && window.__wvd.bufFree ? window.__wvd.bufFree(${JSON.stringify(key)}) : 0)`, { timeoutMs: ASYNC_FREE_TIMEOUT_MS }).catch(() => {});
    }
  }

  /** Structured accessibility snapshot of the page (or a subtree) — a compact
      role/name tree with value/checked/disabled, generic containers flattened away.
      Token-cheap vs outerHTML. Read via readBig so a large tree doesn't stall. */
  async ariaSnapshot(): Promise<AriaNode | AriaNode[]> {
    const raw = await this.readBig(`JSON.stringify(window.__wvd.ariaSnapshot(document.body))`);
    return JSON.parse(raw);
  }

  /** Invoke a JUCE native function (registered via withNativeFunction) by name and
      await its result. Good for small/medium results. Very large results (>~100KB)
      stall JUCE's C->JS completion delivery regardless of timeout — that ceiling is
      WKWebView's, not the bridge's, so a longer wait will not help. For bulk state,
      have the host serve it through its WebBrowserComponent ResourceProvider and
      fetch that resource from the page, or stash the value in a page variable and
      pull it with readBig(). Requires a JUCE WebView host. The completion-poll deadline is the
      connect() `backendTimeoutMs` option (default 10s). */
  async backend<T = unknown>(name: string, ...params: unknown[]): Promise<T> {
    this.log(`backend ${name}(${params.map((p) => JSON.stringify(p)).join(', ')})`);
    const id = await this.session.evalWvd<unknown>(`window.__wvd.invoke(${JSON.stringify(name)}, ${JSON.stringify(params)})`);
    if (id === -1) throw new Error('JUCE backend unavailable (window.__JUCE__.backend missing)');
    if (typeof id !== 'number') throw new Error(`backend("${name}"): unexpected invoke id ${safeJson(id)}`);
    try {
      const deadline = Date.now() + this.backendTimeoutMs;
      for (;;) {
        const done = await this.session.evalWvd<unknown>(`window.__wvd.callDone(${id})`);
        if (done === 1) break;
        // -1: the call record is gone — the page reloaded under the pending call.
        if (done === -1) throw new Error(`backend("${name}") lost: the page reloaded before it completed`);
        if (Date.now() >= deadline) throw new Error(`backend("${name}") timed out`);
        await sleep(this.interval);
      }
      const raw = await this.readBig(`window.__wvd.callJson(${id})`);
      try { return JSON.parse(raw) as T; } catch { return raw as T; } // tolerate plain-string results
    } finally {
      // Drop the page-side call record (a late completion is then ignored).
      if (!this.session.closed)
        await this.session.evalRaw(`(window.__wvd && window.__wvd.callFree ? window.__wvd.callFree(${id}) : 0)`).catch(() => {});
    }
  }
  /** Fire a JUCE native function without awaiting a result (resultId = -1). */
  fireBackend(name: string, ...params: unknown[]): Promise<boolean> {
    this.log(`fire ${name}(${params.map((p) => JSON.stringify(p)).join(', ')})`);
    return this.session.evalWvd<boolean>(`window.__wvd.fire(${JSON.stringify(name)}, ${JSON.stringify(params)})`);
  }

  // ---- live page event stream (console / network / error) -----------------
  // The bridge broadcasts captured console/network/error events as sink frames
  // on this same authenticated socket. The capture lives in the host's injected
  // script (withCapture), so a freshly-connected client only sees events from
  // *now on* — set up a wait BEFORE the action that triggers it, Playwright-style:
  //   const [resp] = await Promise.all([page.waitForResponse('/api/save'), button.click()]);

  /** Subscribe to live page events. kind: 'console' | 'error' | 'net' | 'navigation' | 'frame' | '*'.
      The handler receives the raw sink event { kind, t, data }. Returns an
      unsubscribe fn. (data shapes mirror the CLI `logs` output.) A 'navigation'
      event fires whenever the page (re)loads — the capture script re-injects and
      announces it — so a client can tell that its injected state was wiped. A
      'frame' event (`data:{path,w,h}`) fires per captured frame during captureStream(). */
  on<T = unknown>(kind: 'console' | 'error' | 'net' | 'navigation' | 'frame' | '*', handler: (event: SinkEvent<T>) => void): () => void {
    return this.session.onSink((ev) => { if (kind === '*' || ev.kind === kind) { try { handler(ev); } catch {} } });
  }

  /** Resolve with the first sink event of `kind` (optionally matching predicate),
      or reject on timeout or when the bridge connection closes. predicate
      receives the raw event { kind, t, data }. */
  waitForEvent<T = unknown>(kind: 'console' | 'error' | 'net' | 'navigation' | 'frame' | '*', predicate?: ((event: SinkEvent<T>) => boolean) | TimeoutOptions, { timeout }: TimeoutOptions = {}): Promise<SinkEvent<T>> {
    if (typeof predicate === 'object' && predicate !== null) { timeout = predicate.timeout; predicate = undefined; }
    const ms = timeout ?? this.defaultTimeout;
    this.log(`waitForEvent ${kind}`);
    return new Promise((resolve, reject) => {
      let off = () => {}, offClose = () => {};
      const done = () => { clearTimeout(timer); off(); offClose(); };
      const timer = setTimeout(() => { done(); reject(new Error(`waitForEvent(${kind}) timed out after ${ms}ms`)); }, ms);
      off = this.session.onSink((ev: SinkEvent<T>) => {
        if (kind !== '*' && ev.kind !== kind) return;
        if (predicate) { let ok = false; try { ok = !!predicate(ev); } catch {} if (!ok) return; }
        done(); resolve(ev);
      });
      offClose = this.session.onClose((e) => { done(); reject(new Error(`waitForEvent(${kind}) aborted: ${e.message}`, { cause: e })); });
    });
  }

  /** Resolve with the network event `data` for the first fetch/XHR whose URL
      contains `urlOrPredicate` (string) or for which predicate(data) is true.
      Mirrors Playwright's page.waitForResponse over the observe-only net stream. */
  waitForResponse<T extends NetworkEventData = NetworkEventData>(urlOrPredicate: string | ((data: T) => boolean), opts: TimeoutOptions = {}): Promise<T> {
    const match = typeof urlOrPredicate === 'function'
      ? (ev: SinkEvent<T>) => { try { return !!urlOrPredicate(ev.data); } catch { return false; } }
      : (ev: SinkEvent<T>) => typeof ev.data.url === 'string' && ev.data.url.includes(urlOrPredicate);
    this.log(`waitForResponse ${typeof urlOrPredicate === 'function' ? '<predicate>' : urlOrPredicate}`);
    return this.waitForEvent<T>('net', match, opts).then((ev) => ev.data);
  }

  /** Ask the host to re-send buffered sink events with seq > since (default 0) on
      THIS socket — catch-up without the read-backlog / open-stream race. Replayed
      events flow through the same on()/waitForEvent listeners (each carries a
      monotonic `seq` for dedup). Resolves with the number of events replayed. */
  async replayEvents({ since = 0 }: { since?: number } = {}): Promise<number> {
    requireOp(this.caps, 'sink_replay', 'page.replayEvents()');
    const r = await this.session.request({ op: 'sink_replay', since });
    if (!r.ok) throw new BridgeOpError(r.error, 'sink_replay failed');
    if (typeof r.count !== 'number') throw new Error(`sink_replay returned a non-numeric count: ${safeJson(r.count)}`);
    return r.count;
  }

  /** Poll a JS boolean expression in the page until it is truthy (or time out).
      `expr` is evaluated as `!!(expr)`; exceptions count as not-yet-true. */
  async waitForFunction(expr: string, { timeout, interval }: PollOptions = {}): Promise<void> {
    const deadline = Date.now() + (timeout ?? this.defaultTimeout);
    const code = `(() => { try { return !!(${expr}); } catch (e) { return false; } })()`;
    for (;;) {
      if (await this.session.evalRaw(code) === true) return;
      if (Date.now() >= deadline) throw new Error(`waitForFunction timed out after ${timeout ?? this.defaultTimeout}ms: ${expr}`);
      await sleep(interval ?? this.interval);
    }
  }

  /** Evaluate a small JS expression repeatedly until pred(value) holds (or timeout).
      Settle primitive — replaces fixed sleeps after an action. Unlike waitForFunction
      it returns the LAST VALUE seen (never throws on timeout), so the caller asserts
      on it and a timeout surfaces as a normal assertion failure with the real value. */
  async poll<T = unknown>(expr: string, pred: (value: T) => boolean, { timeout, interval = 100 }: PollOptions = {}): Promise<T> {
    const deadline = Date.now() + (timeout ?? this.defaultTimeout);
    let v;
    for (;;) {
      v = JSON.parse(await this.session.evalRaw<string>(jsonExpr(expr))) as T;
      if (pred(v)) return v;
      if (Date.now() >= deadline) return v;
      await sleep(interval);
    }
  }

  /** Read a small expression until it stops changing (`settles` equal reads in a row)
      or timeout — for values that ramp over several frames (a knob drag updates via
      rAF + a native round-trip), so assertions see the SETTLED value, not a mid-ramp
      one. Returns the last value read. */
  async pollStable<T = unknown>(expr: string, { timeout, interval = 120, settles = 2 }: PollOptions & { settles?: number } = {}): Promise<T> {
    const deadline = Date.now() + (timeout ?? this.defaultTimeout);
    let last = await this.session.evalRaw<string>(jsonExpr(expr));
    let stable = 0;
    for (;;) {
      await sleep(interval);
      const cur = await this.session.evalRaw<string>(jsonExpr(expr));
      if (cur === last) {
        if (++stable >= settles) return JSON.parse(cur) as T;
      } else {
        stable = 0;
        last = cur;
      }
      if (Date.now() >= deadline) return JSON.parse(cur) as T;
    }
  }

  /** Main-thread render-perf probe. Over durationMs, measures React commit rate
      (via the DevTools onCommitFiberRoot hook, when present) and rAF frame-gap
      percentiles — the UI thread any canvas/Pixi/WebGL animation shares, so a high
      p99 gap IS a visible stutter. Gap thresholds are refresh-relative (median gap
      = the monitor's frame period), so numbers are valid on 60/120/144Hz alike.
      Pass { motionSelector } (a querySelectorAll selector) to also report `motion`:
      whether any matched element's `d`/`transform`/`style` changed during the
      window (e.g. "did the modulated knobs actually move"). */
  async measureRenderPerf({ durationMs = 5000, motionSelector = null }: { durationMs?: number; motionSelector?: string | null } = {}): Promise<RenderPerfResult> {
    this.log(`measureRenderPerf ${durationMs}ms`);
    const sigExpr = motionSelector
      ? `[...document.querySelectorAll(${JSON.stringify(motionSelector)})].map(e=>(e.getAttribute('d')||'')+(e.getAttribute('transform')||'')+(e.getAttribute('style')||'')).join('|')`
      : `''`;
    // The probe stops itself page-side after maxMs even if this client never comes
    // back to read it (crash, closed socket), so an abandoned run cannot leave a rAF
    // loop and a DevTools-hook wrapper running forever. A still-running earlier probe
    // is stopped first, and the hook is unwrapped to its original before wrapping,
    // so wrappers never stack.
    const maxMs = durationMs + 10000;
    await this.session.evalRaw(`(function(){
      const P=window.__wvdPerfProbe;if(P&&P.stop)P.stop();
      const J={running:true,frames:0,maxGap:0,last:performance.now(),t0:performance.now(),gaps:[],commits:0,n24:0,n50:0,maxMs:${maxMs}};
      window.__wvdPerfProbe=J;
      J.sig0=${sigExpr};
      const h=window.__REACT_DEVTOOLS_GLOBAL_HOOK__;
      J.stop=function(){if(!J.running)return;J.running=false;J.t1=performance.now();if(h&&J.wrap&&h.onCommitFiberRoot===J.wrap)h.onCommitFiberRoot=J.orig;};
      if(h&&h.onCommitFiberRoot){let base=h.onCommitFiberRoot;while(base&&base.__wvdOrig)base=base.__wvdOrig;J.orig=base;
        J.wrap=function(){if(J.running)J.commits++;return J.orig.apply(this,arguments);};J.wrap.__wvdOrig=base;h.onCommitFiberRoot=J.wrap;}
      function t(){if(!J.running)return;const n=performance.now();if(n-J.t0>J.maxMs){J.stop();return;}const g=n-J.last;J.last=n;J.frames++;if(J.frames>2){if(g>J.maxGap)J.maxGap=g;if(g>24)J.n24++;if(g>50)J.n50++;J.gaps.push(g);}requestAnimationFrame(t);}
      requestAnimationFrame(t);return 1;
    })()`);
    await sleep(durationMs);
    return JSON.parse(await this.readBig(`(function(){
      const J=window.__wvdPerfProbe;if(!J)throw new Error('render-perf probe missing (page reloaded?)');J.stop();
      const d=(J.t1||performance.now())-J.t0;const g=J.gaps.slice().sort((a,b)=>a-b);const p=q=>Math.round(g[Math.floor(g.length*q)]||0);
      const sig=${sigExpr};
      const med=g[Math.floor(g.length*0.5)]||16.7;const hz=Math.round(1000/med);
      const dropRel=g.filter(x=>x>med*1.5).length;const drop2x=g.filter(x=>x>med*2).length;
      return JSON.stringify({durMs:Math.round(d),commitsPerSec:Math.round(J.commits/(d/1000)),p50gap:p(.5),p95gap:p(.95),p99gap:p(.99),maxGap:Math.round(J.maxGap),framesOver24:J.n24,framesOver50:J.n50,measuredHz:hz,frameBudgetMs:Math.round(med*100)/100,framesDroppedRel:dropRel,framesDropped2x:drop2x,p99Frames:Math.round((p(.99)/med)*100)/100,motion:sig!==J.sig0});
    })()`)) as RenderPerfResult;
  }

  /** Capabilities handshake: { protocolVersion, platform, ops, screenshotAvailable,
      authRequired, moduleVersion? }. Lets a caller branch on what the host supports
      (e.g. skip screenshots when screenshotAvailable is false) without probing
      op-by-op. Returns the handshake connect() already took — it cannot change
      within a connection — and only asks again if that one did not land. */
  async capabilities(): Promise<Capabilities> {
    if (this.caps) return this.caps;
    const caps = await handshake(this.session);
    if (!caps) throw new Error('bridge did not answer the hello handshake');
    return caps;
  }

  /** Toggle WebKit's compositing debug overlays (layer borders + repaint
      counters) on the host's WKWebView via the bridge `layerdebug` op. The
      overlays render into the window, so `screenshot()` captures them — count
      layers / attribute repaints from a script, no Web Inspector session.
      macOS-only; throws where the backend has no such SPI. Remember to turn it
      OFF before any pixel-comparison capture: the overlays are pixels too. */
  async layerDebug(enabled = true): Promise<true> {
    requireOp(this.caps, 'layerdebug', 'page.layerDebug()');
    this.log(`layerdebug ${enabled ? 'on' : 'off'}`);
    const r = await this.session.request({ op: 'layerdebug', enabled }, { timeoutMs: 10000 });
    if (!r.ok) throw new BridgeOpError(r.error, 'layerdebug unavailable');
    return true;
  }

  /** Dump the WKWebView's remote CALayer tree as text via the bridge
      `layertree` op — the programmatic counterpart of layerDebug(): parse it
      to census compositing layers (count, geometry) from a script instead of
      reading overlay pixels off a screenshot. macOS-only; throws elsewhere. */
  async layerTree(): Promise<string> {
    requireOp(this.caps, 'layertree', 'page.layerTree()');
    this.log('layertree');
    const r = await this.session.request({ op: 'layertree' }, { timeoutMs: 10000 });
    if (!r.ok) throw new BridgeOpError(r.error, 'layertree unavailable');
    if (typeof r.text !== 'string') throw new Error('layertree reply carried no text');
    return r.text;
  }

  /** Native screenshot of the host window (incl. WebGL) via the bridge `shot` op.
      Writes a PNG host-side and returns its path. Pass { path } to choose where, and
      { clip: {x,y,w,h} } (CSS px) to crop to a UI region for a much smaller PNG. */
  async screenshot({ path, clip }: { path?: string; clip?: ClipRect } = {}): Promise<string> {
    requireOp(this.caps, 'shot', 'page.screenshot()');
    this.log(`screenshot${clip ? ' (region)' : ''}${path ? ' ' + path : ''}`);
    const r = await this.session.request(
      { op: 'shot', ...(path ? { path } : {}), ...(clip ? { rect: clip } : {}) }, { timeoutMs: 30000 });
    if (!r.ok) throw new BridgeOpError(r.error, 'native screenshot failed');
    if (typeof r.path !== 'string') throw new Error('shot reply carried no path');
    return r.path;
  }

  /** Frame-rate capture of the host window to a directory of PNGs via the `shot_stream`
      op (persistent SCStream; macOS-only for now). Runs for `durationMs` at ~`fps`,
      writing one PNG per frame. Returns the directory, frame count, and the collected
      frame descriptors; frames also arrive live as `frame` sink events
      (`page.on('frame')`). `clip: {x,y,w,h}` (CSS px) crops to a UI region.
      Rejects if the bridge connection closes mid-capture. */
  async captureStream({ fps, durationMs, clip, dir, timeout }:
    { fps?: number; durationMs?: number; clip?: ClipRect; dir?: string } & TimeoutOptions = {}):
    Promise<{ dir: string; count: number; frames: Array<{ path: string; t: number; w: number; h: number }> }> {
    requireOp(this.caps, 'shot_stream', 'page.captureStream()');
    this.log(`captureStream${clip ? ' (region)' : ''} fps=${fps ?? 30} dur=${durationMs ?? 1000}ms`);
    const frames: Array<{ path: string; t: number; w: number; h: number }> = [];
    const off = this.on<{ path: string; w: number; h: number }>('frame',
      (ev) => frames.push({ path: ev.data.path, t: ev.t, w: ev.data.w, h: ev.data.h }));
    try {
      const r = await this.session.request(
        { op: 'shot_stream', ...(dir ? { dir } : {}), ...(fps ? { fps } : {}), ...(durationMs ? { durationMs } : {}), ...(clip ? { rect: clip } : {}) },
        { timeoutMs: timeout ?? (durationMs ?? 1000) + 30000 });
      if (!r.ok) throw new BridgeOpError(r.error, 'shot_stream failed');
      const count = Number(r.count) || 0;
      // `frame` events broadcast asynchronously, so a few may still be in flight when
      // the reply lands — give stragglers a moment to reach the reported count.
      const deadline = Date.now() + 1000;
      while (frames.length < count && Date.now() < deadline && !this.session.closed) await sleep(20);
      return { dir: String(r.dir ?? ''), count, frames };
    } finally { off(); }
  }

  /** Bring THIS host's window to the foreground, targeting the process id the
      host reported in its authenticated `hello` reply — so with several copies of
      an app running, the one this page drives is the one raised (activateApp(name)
      cannot tell them apart). macOS only: resolves false on other platforms
      (before any pid check), and when the app could not be activated. On macOS,
      a host whose module is older than this feature reports no pid: then nothing
      is activated, it resolves false and emits a process warning
      (`WVD_HOST_PID_UNKNOWN`), so connect({ activateHost: true }), which calls it
      right after the handshake, still connects. */
  async activate(): Promise<boolean> {
    if (process.platform !== 'darwin') return false; // a documented no-op elsewhere
    const pid = this.caps?.pid;
    if (typeof pid !== 'number') {
      const msg = `page.activate(): the host's juce_webview_driver module (${this.caps?.moduleVersion ?? 'version not reported'}) `
        + 'reports no pid in its hello reply, so activation is skipped. Upgrade the module in the host, or call activateApp(name)';
      this.log(msg);
      process.emitWarning(msg, { code: 'WVD_HOST_PID_UNKNOWN' });
      return false;
    }
    this.log(`activate pid ${pid}`);
    return activatePid(pid);
  }

  close() { this.session.close(); }
}

export class Locator {
  readonly page: Page;
  readonly selector: string;
  readonly index: number | null;

  constructor(page: Page, selector: string, index: number | null = null) { this.page = page; this.selector = selector; this.index = index; }
  /** Narrow to the i-th match (0-based); negative or null = last match. */
  nth(i: number): Locator { return new Locator(this.page, this.selector, i); }
  first(): Locator { return this.nth(0); }

  /** One actionability probe round-trip. `scroll` first scrolls the element into
      the viewport if needed (pointer actions hit-test viewport coordinates).
      @internal */
  async _probe(opts?: RequestOptions & { scroll?: boolean; position?: Position | null }): Promise<LocatorProbe> {
    const r = await this.page.session.evalWvd<unknown>(probeCode(this.selector, this.index, !!opts?.scroll, opts?.position ?? null), opts);
    const p = typeof r === 'string' ? JSON.parse(r) as unknown : r;
    if (!p || typeof p !== 'object' || typeof (p as LocatorProbe).n !== 'number')
      throw new Error(`locator(${JSON.stringify(this.selector)}): malformed probe reply ${safeJson(r)}`);
    return p as LocatorProbe;
  }
  async count(): Promise<number> { return (await this._probe()).n; }
  async isVisible(): Promise<boolean> { const p = await this._probe(); return !!(p.state && p.state.visible); }
  async textContent(): Promise<string | null> { const p = await this._probe(); return p.state ? p.state.text : null; }
  async getAttribute(name: string): Promise<string | null> { return this.page.session.evalWvd<string | null>(attrCode(this.selector, name, this.index)); }

  // Actionability wait shared by the pointer actions: visible (+ enabled + hit
  // unless relaxed) AND a box that held still across two consecutive polls.
  // force skips hit-testing + stability entirely (visible is enough) — for a
  // control sitting under a (often decorative) overlay that a centre-point
  // hit-test would otherwise see as occluded.
  // Probes scroll the target into view first (Playwright-style): the hit-test is
  // viewport-relative, so an off-screen control would otherwise never pass.
  private _waitStable({ needEnabled = true, force, timeout, what, position = null, deadline }: ActionOptions & { needEnabled?: boolean; what: string; position?: Position | null; deadline?: number }): Promise<LocatorProbe> {
    let prevBox: ClipRect | null = null;
    return this._waitUntil((p) => {
      if (force) return !!(p.state && p.state.visible);
      const ok = p.state && p.state.visible && (!needEnabled || p.state.enabled) && p.state.hit;
      const box = p.state && p.state.box;
      const stable = box && prevBox && box.x === prevBox.x && box.y === prevBox.y && box.w === prevBox.w && box.h === prevBox.h;
      prevBox = box;
      return !!(ok && stable);
    }, timeout, what, { scroll: true, position, deadline });
  }

  // Wait until actionable, then dispatch. The dispatch re-checks the hit point (the
  // explicit `position`, when given); if the target stopped being hittable in
  // between (a re-render, an overlay), it reports 'not-hittable', or 'gone' when
  // the element itself was replaced, and the wait starts over until the timeout.
  private async _pointerAction(what: string, code: (onEl: boolean) => string,
                               { needEnabled = true, force, timeout, position = null }: ActionOptions & { needEnabled?: boolean; position?: Position | null }): Promise<void> {
    const deadline = Date.now() + (timeout ?? this.page.defaultTimeout);
    for (;;) {
      // The wait keeps the caller's timeout for its message; the deadline is shared.
      await this._waitStable({ needEnabled, force, timeout, what, position, deadline });
      const r = await this.page.session.evalWvd(code(!!force));
      if (r === 'ok') return;
      // Both outcomes come before any event is dispatched, so the gesture can
      // safely start over: the hit point vanished, or a rerender replaced the
      // element between the actionability check and the dispatch.
      if ((r !== 'not-hittable' && r !== 'gone') || Date.now() >= deadline) throw new Error(`${what} failed on ${JSON.stringify(this.selector)}: ${r}`);
    }
  }

  /** Click the element: pointer + mouse events at a point the hit-test reached
      (see Position for `position`). `button: 'right'` dispatches pointerdown,
      mousedown, pointerup, mouseup and contextmenu with button 2 — the page's
      own contextmenu handlers run; native menus are out of reach (isTrusted is
      false and nothing goes through the OS). */
  async click({ timeout, force, button = 'left', position }: ClickOptions = {}): Promise<void> {
    if (button !== 'left' && button !== 'right') throw new TypeError(`click: button must be 'left' or 'right', got ${safeJson(button)}`);
    const pos = checkPosition('click', position);
    const what = button === 'right' ? 'click:right' : 'click';
    this.page.log(`${what} ${this.selector}${this.index != null ? `[${this.index}]` : ''}${pos ? ` at ${pos.x},${pos.y}` : ''}${force ? ' (force)' : ''}`);
    await this._pointerAction(what, (onEl) => (button === 'right'
      ? contextClickCode(this.selector, this.index, onEl, pos)
      : clickCode(this.selector, this.index, onEl, pos)), { force, timeout, position: pos });
  }

  // enter: after setting the value, press Enter + blur so inputs that commit on
  // keydown/blur (not on every change) actually persist.
  async fill(value: string | number, { timeout, enter }: FillOptions = {}): Promise<void> {
    this.page.log(`fill ${this.selector} = ${JSON.stringify(value)}${enter ? ' ⏎' : ''}`);
    await this._waitUntil((p) => !!(p.state && p.state.visible && p.state.enabled && p.state.editable), timeout, 'fill');
    const r = await this.page.session.evalWvd(fillCode(this.selector, value, this.index));
    if (r !== 'ok') throw new Error(`fill failed on ${JSON.stringify(this.selector)}: ${r}`);
    if (enter) await this.page.session.evalWvd(pressKeyCode(this.selector, 'Enter', this.index, true));
  }

  // ---- more element-level actions (all wait for actionability first) ------

  /** Hover the element centre (pointerover/mouseover) — opens hover menus/tooltips.
      Hover doesn't require enabled: tooltips on disabled controls are legitimate. */
  async hover({ timeout, force }: ActionOptions = {}): Promise<void> {
    this.page.log(`hover ${this.selector}${force ? ' (force)' : ''}`);
    await this._pointerAction('hover', (onEl) => hoverCode(this.selector, this.index, onEl), { needEnabled: false, force, timeout });
  }

  /** Double click (full single-click sequence twice + dblclick), optionally at
      `position` (see Position). */
  async dblclick({ timeout, force, position }: DblclickOptions = {}): Promise<void> {
    const pos = checkPosition('dblclick', position);
    this.page.log(`dblclick ${this.selector}${pos ? ` at ${pos.x},${pos.y}` : ''}${force ? ' (force)' : ''}`);
    await this._pointerAction('dblclick', (onEl) => dblclickCode(this.selector, this.index, onEl, pos), { force, timeout, position: pos });
  }

  /** Type char-by-char (per-key events) — for inputs that react to keydown, not
      just value changes. Use fill() for a one-shot set; type() for keystroke fidelity. */
  async type(value: string | number, { timeout }: TimeoutOptions = {}): Promise<void> {
    this.page.log(`type ${this.selector} = ${JSON.stringify(value)}`);
    await this._waitUntil((p) => !!(p.state && p.state.visible && p.state.enabled), timeout, 'type');
    const r = await this.page.session.evalWvd(typeCode(this.selector, value, this.index));
    if (r !== 'ok') throw new Error(`type failed on ${JSON.stringify(this.selector)}: ${r}`);
  }

  /** Press a single key on the element (keydown+keyup), keeping focus. */
  async press(key: string, { timeout }: TimeoutOptions = {}): Promise<void> {
    this.page.log(`press ${this.selector} ${key}`);
    await this._waitUntil((p) => !!(p.state && p.state.visible && p.state.enabled), timeout, 'press');
    const r = await this.page.session.evalWvd(pressKeyCode(this.selector, key, this.index, false));
    if (r !== 'ok') throw new Error(`press failed on ${JSON.stringify(this.selector)}: ${r}`);
  }

  /** Select an <option> by value (then by visible label/text). */
  async selectOption(value: string, { timeout }: TimeoutOptions = {}): Promise<void> {
    this.page.log(`selectOption ${this.selector} = ${JSON.stringify(value)}`);
    await this._waitUntil((p) => !!(p.state && p.state.visible && p.state.enabled), timeout, 'selectOption');
    const r = await this.page.session.evalWvd(selectOptionCode(this.selector, value, this.index));
    if (r !== 'ok') throw new Error(`selectOption failed on ${JSON.stringify(this.selector)}: ${r}`);
  }

  /** Ensure a checkbox/radio is checked (no-op if already). */
  async check({ timeout }: TimeoutOptions = {}): Promise<void> { await this._setChecked(true, timeout); }
  /** Ensure a checkbox is unchecked (no-op if already). */
  async uncheck({ timeout }: TimeoutOptions = {}): Promise<void> { await this._setChecked(false, timeout); }
  private async _setChecked(desired: boolean, timeout?: number): Promise<void> {
    const what = desired ? 'check' : 'uncheck';
    this.page.log(`${what} ${this.selector}`);
    await this._waitUntil((p) => !!(p.state && p.state.visible && p.state.enabled), timeout, what);
    const r = await this.page.session.evalWvd(checkCode(this.selector, this.index, desired));
    if (r !== 'ok') throw new Error(`${what} failed on ${JSON.stringify(this.selector)}: ${r}`);
  }

  /** Focus the element. */
  async focus({ timeout }: TimeoutOptions = {}): Promise<void> {
    this.page.log(`focus ${this.selector}`);
    await this._waitUntil((p) => !!(p.state && p.state.visible), timeout, 'focus');
    const r = await this.page.session.evalWvd(focusCode(this.selector, this.index));
    if (r !== 'ok') throw new Error(`focus failed on ${JSON.stringify(this.selector)}: ${r}`);
  }

  /** Structured accessibility snapshot rooted at this element (see Page.ariaSnapshot). */
  async ariaSnapshot({ timeout }: TimeoutOptions = {}): Promise<AriaNode | AriaNode[] | null> {
    await this._waitUntil((p) => !!(p.state && p.state.visible), timeout, 'ariaSnapshot');
    const expr = `JSON.stringify((() => { const el = window.__wvd.pick(${JSON.stringify(this.selector)}, ${idxArg(this.index)}); return el ? window.__wvd.ariaSnapshot(el) : null; })())`;
    const raw = await this.page.readBig(expr);
    return JSON.parse(raw);
  }

  /** Native screenshot cropped to this element's bounding box (a small PNG — only
      the element's pixels, so far cheaper to read back than a full-window shot). */
  async screenshot({ path, timeout }: TimeoutOptions & { path?: string } = {}): Promise<string> {
    this.page.log(`screenshot ${this.selector}`);
    const p = await this._waitUntil((q) => !!(q.state && q.state.visible), timeout, 'screenshot');
    const b = p.state!.box;
    const clip = { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.w), h: Math.round(b.h) };
    return this.page.screenshot({ path, clip });
  }

  /** Press at the element's centre and drag by (dx, dy) px (default vertical, for
      knobs/sliders). steps interpolates the move; settleMs lets the component
      attach its document move/up listeners (a React effect) after mousedown. */
  async drag({ dx = 0, dy = 0, steps = 10, settleMs = 160, stepMs = 16, pointer = false, timeout }: DragOptions = {}): Promise<void> {
    this.page.log(`drag ${this.selector} dx=${dx} dy=${dy}`);
    // Require visible + enabled, but NOT hit-testing: the press is dispatched on
    // the resolved element directly (dragDownCode), so an overlapping panel in the
    // current layout doesn't block grabbing the real widget.
    let cx = 0, cy = 0;
    await this._waitUntil((p) => {
      const ok = p.state && p.state.visible && p.state.enabled;
      if (ok) { const b = p.state!.box; cx = b.x + b.w / 2; cy = b.y + b.h / 2; }
      return !!ok;
    }, timeout, 'drag');
    const r = await this.page.session.evalWvd(dragDownCode(this.selector, this.index, cx, cy, pointer));
    if (r !== 'ok') throw new Error(`drag mousedown failed on ${JSON.stringify(this.selector)}: ${r}`);
    // Once pressed, ALWAYS release: a failed move must not leave the widget in a
    // dragging state (it would swallow every later pointer event). The release is
    // best-effort so the original failure is what surfaces.
    let moved = false;
    try {
      await sleep(settleMs); // let the widget's onMouseDown effect attach its document listeners
      for (let s = 1; s <= steps; s++) {
        await this.page.session.evalRaw(dragMoveCode(cx + (dx * s) / steps, cy + (dy * s) / steps, pointer));
        if (stepMs) await sleep(stepMs);
      }
      moved = true;
    } finally {
      const up = this.page.session.evalRaw(dragUpCode(cx + dx, cy + dy, pointer));
      if (moved) await up; else await up.catch(() => {});
    }
  }

  async waitFor({ state = 'visible', timeout }: WaitForOptions = {}): Promise<void> {
    await this._waitUntil((p) => {
      if (state === 'attached') return p.n > 0;
      if (state === 'detached') return p.n === 0;
      if (state === 'hidden') return !(p.state && p.state.visible);
      return !!(p.state && p.state.visible); // 'visible'
    }, timeout, `waitFor:${state}`);
  }

  /** Poll the probe until pred(probe) holds, or throw a descriptive timeout.
      Each probe gets the time left (floored at PROBE_FLOOR_MS) as its request
      timeout, so a stalled host cannot stretch the wait past `timeout` (or the
      shared `deadline` a retrying action passes).
      @internal */
  async _waitUntil(pred: (probe: LocatorProbe) => boolean, timeout: number | undefined, what: string, { scroll = false, position = null, deadline: until }: { scroll?: boolean; position?: Position | null; deadline?: number } = {}): Promise<LocatorProbe> {
    const ms = timeout ?? this.page.defaultTimeout;
    // `until`: an absolute deadline a retrying caller shares across waits; `ms`
    // stays the caller's own timeout, for the message.
    const deadline = until ?? Date.now() + ms;
    const notReady = (last: LocatorProbe | null, cause?: unknown) => new Error(
      `locator(${JSON.stringify(this.selector)}) not ready for "${what}" within ${ms}ms `
      + (last ? `(n=${last.n}, state=${JSON.stringify(last.state)})` : '(no probe reply)'), cause ? { cause } : undefined);
    let last: LocatorProbe | null = null;
    for (;;) {
      try {
        last = await this._probe({ timeoutMs: Math.max(deadline - Date.now(), PROBE_FLOOR_MS), scroll, position });
      } catch (e) {
        // A probe that ran out the clock is the locator's timeout, not a transport bug.
        if (e instanceof Error && e.message === 'bridge request timeout') throw notReady(last, e);
        throw e;
      }
      if (pred(last)) return last;
      const left = deadline - Date.now();
      if (left <= 0) throw notReady(last);
      await sleep(Math.min(this.page.interval, left));
    }
  }
}

/** Validate an action `position`; null when none was given. */
function checkPosition(what: string, pos: Position | undefined): Position | null {
  if (pos === undefined) return null;
  if (!pos || typeof pos !== 'object' || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || pos.x < 0 || pos.y < 0)
    throw new TypeError(`${what}: position must be { x, y } with finite, non-negative CSS px, got ${safeJson(pos)}`);
  return { x: pos.x, y: pos.y };
}

const safeJson = (v: unknown): string => { try { return JSON.stringify(v); } catch { return String(v); } };

export interface LocatorAssertionMatchers {
  toBeVisible(options?: TimeoutOptions): Promise<LocatorProbe>;
  toBeHidden(options?: TimeoutOptions): Promise<LocatorProbe>;
  toBeEnabled(options?: TimeoutOptions): Promise<LocatorProbe>;
  toBeDisabled(options?: TimeoutOptions): Promise<LocatorProbe>;
  toBeChecked(options?: TimeoutOptions): Promise<LocatorProbe>;
  toHaveCount(count: number, options?: TimeoutOptions): Promise<LocatorProbe>;
  toHaveText(expected: string | RegExp, options?: TimeoutOptions): Promise<LocatorProbe>;
  toContainText(expected: string, options?: TimeoutOptions): Promise<LocatorProbe>;
  toHaveValue(expected: string | RegExp, options?: TimeoutOptions): Promise<LocatorProbe>;
}
export interface LocatorAssertions extends LocatorAssertionMatchers { readonly not: LocatorAssertionMatchers }

// A /g or /y RegExp carries lastIndex between test() calls, so polling one would
// alternate match/no-match on identical text. Test against a stateless copy.
const matches = (expected: string | RegExp, actual: string): boolean =>
  expected instanceof RegExp
    ? new RegExp(expected.source, expected.flags.replace(/[gy]/g, '')).test(actual)
    : actual === expected;

function expectLocator(locator: Locator): LocatorAssertions {
  // make(invert) builds the matcher set; expect(loc).not.* reuses it with the
  // predicate negated (each matcher auto-retries until it holds, or times out).
  const make = (invert: boolean): LocatorAssertionMatchers => {
    const wait = (pred: (probe: LocatorProbe) => boolean, what: string, opts?: TimeoutOptions) =>
      locator._waitUntil((p) => pred(p) !== invert, opts && opts.timeout, (invert ? 'not.' : '') + what);
    return {
      toBeVisible: (o) => wait((p) => !!(p.state && p.state.visible), 'toBeVisible', o),
      toBeHidden: (o) => wait((p) => !(p.state && p.state.visible), 'toBeHidden', o),
      toBeEnabled: (o) => wait((p) => !!(p.state && p.state.enabled), 'toBeEnabled', o),
      toBeDisabled: (o) => wait((p) => !!(p.state && !p.state.enabled), 'toBeDisabled', o),
      toBeChecked: (o) => wait((p) => !!(p.state && p.state.checked), 'toBeChecked', o),
      toHaveCount: (n, o) => wait((p) => p.n === n, `toHaveCount:${n}`, o),
      toHaveText: (expected, o) => wait(
        (p) => !!(p.state && matches(expected, p.state.text)),
        `toHaveText:${expected}`, o),
      toContainText: (sub, o) => wait((p) => !!(p.state && p.state.text.includes(sub)), `toContainText:${sub}`, o),
      toHaveValue: (expected, o) => wait(
        (p) => !!(p.state && p.state.value != null && matches(expected, p.state.value)),
        `toHaveValue:${expected}`, o),
    };
  };
  return { ...make(false), not: make(true) };
}

/** Value-level polling assertion (escape hatch for app state, e.g. over backend()):
      await expect.poll(() => page.backend('getBpm')).toBe(128);
      await expect.poll(async () => (await page.backend('getRows')).length).toBeGreaterThan(0);
    `fn` is re-invoked every `interval` ms until the matcher holds or `timeout` ms
    elapse; a throwing `fn` counts as "not yet". `.not` inverts any matcher. */
export interface PollAssertionMatchers<T> {
  toBe(expected: T): Promise<T>;
  toEqual(expected: T): Promise<T>;
  toBeTruthy(): Promise<T>;
  toBeFalsy(): Promise<T>;
  toContain(expected: unknown): Promise<T>;
  toBeGreaterThan(expected: number): Promise<T>;
  toBeGreaterThanOrEqual(expected: number): Promise<T>;
  toBeLessThan(expected: number): Promise<T>;
  toBeLessThanOrEqual(expected: number): Promise<T>;
  toSatisfy(predicate: (value: T) => boolean): Promise<T>;
}
export interface PollAssertions<T> extends PollAssertionMatchers<T> { readonly not: PollAssertionMatchers<T> }
export interface ExpectFunction {
  (locator: Locator): LocatorAssertions;
  poll<T>(fn: () => T | Promise<T>, options?: PollExpectOptions): PollAssertions<T>;
}

const pollExpect = <T,>(fn: () => T | Promise<T>, { timeout = 5000, interval = 50, message }: PollExpectOptions = {}): PollAssertions<T> => {
  const make = (invert: boolean): PollAssertionMatchers<T> => {
    const run = (check: (value: T | undefined) => boolean, desc: string): Promise<T> => (async () => {
      const deadline = Date.now() + timeout;
      let last;
      for (;;) {
        try { last = await fn(); } catch { last = undefined; }
        if (check(last) !== invert) return last as T;
        if (Date.now() >= deadline)
          throw new Error(`${message ? message + ': ' : ''}expect.poll ${invert ? 'not ' : ''}${desc} not met within ${timeout}ms (last=${safeJson(last)})`);
        await sleep(interval);
      }
    })();
    return {
      toBe: (v) => run((x) => x === v, `toBe(${safeJson(v)})`),
      toEqual: (v) => run((x) => safeJson(x) === safeJson(v), `toEqual(${safeJson(v)})`),
      toBeTruthy: () => run((x) => !!x, 'toBeTruthy'),
      toBeFalsy: () => run((x) => !x, 'toBeFalsy'),
      toContain: (s) => run((x) => x != null && (Array.isArray(x) ? x.includes(s) : String(x).includes(String(s))), `toContain(${safeJson(s)})`),
      toBeGreaterThan: (n) => run((x) => Number(x) > n, `toBeGreaterThan(${n})`),
      toBeGreaterThanOrEqual: (n) => run((x) => Number(x) >= n, `toBeGreaterThanOrEqual(${n})`),
      toBeLessThan: (n) => run((x) => Number(x) < n, `toBeLessThan(${n})`),
      toBeLessThanOrEqual: (n) => run((x) => Number(x) <= n, `toBeLessThanOrEqual(${n})`),
      toSatisfy: (pred) => run((x) => !!pred(x as T), 'toSatisfy(<predicate>)'),
    };
  };
  return { ...make(false), not: make(true) };
};

export const expect: ExpectFunction = Object.assign(expectLocator, { poll: pollExpect });
