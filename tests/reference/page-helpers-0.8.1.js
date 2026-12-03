// window.__wvd helper bundle of v0.8.1 (PAGE_HELPERS in tools/e2e.mjs at tag v0.8.1),
// verbatim, for tests of a 0.8.x client sharing a page with this one.
(() => {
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
        const m = sel.slice(5).match(/^([a-zA-Z]+)(?:\[name=(?:"([^"]*)"|'([^']*)')\])?$/);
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
  // Scroll el to the viewport centre unless it is already fully inside it — the
  // hit-test (elementFromPoint) is viewport-relative, so an off-screen control
  // would otherwise never become actionable. Idempotent once centred.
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
  window.__wvd = W;
  return 'ok';
})()
