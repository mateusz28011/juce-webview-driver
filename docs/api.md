# API reference

The npm package `juce-webview-driver` has three entry points and a CLI:

| Import | What it is |
|---|---|
| `juce-webview-driver` (root) | The Playwright-style client: `connect`, `Page`, `Locator`, `expect`. Same module as `./e2e`. |
| `juce-webview-driver/e2e` | The same client under an explicit name. |
| `juce-webview-driver/shared` | What every client agrees on: discovery, instance selection, the `hello` handshake, NDJSON framing. |
| `npx juce-webview-driver <cmd>` | One-shot CLI ([CLI](#cli)). |

Everything is ES modules for Node ≥ 22, with TypeScript declarations
(`tools/*.d.mts`). Recipes and pitfalls live in [testing-guide.md](testing-guide.md),
operational detail in [e2e.md](e2e.md), the wire format in [protocol.md](protocol.md).

Conventions used below:

- **Timeouts** are milliseconds. `timeout` on a locator action, assertion or wait
  defaults to the connect() `timeout` (5000).
- **Errors.** A failed bridge op rejects with a [`BridgeOpError`](#bridgeoperror)
  carrying a machine-readable `code`. Client-side failures (an element that never
  became actionable, a timeout, a bad argument) are plain `Error`s or `TypeError`s
  with a descriptive message. Transport failures reject with
  `bridge connection closed` or `bridge request timeout`.
- **Synthetic input.** Everything the client dispatches is in-page JavaScript, so
  events carry `isTrusted === false`. Ordinary handlers run; user-gesture-gated
  browser APIs (file pickers, clipboard, fullscreen) and native menus do not.

---

## Root and `./e2e`

### `connect(options?)`

Open one persistent, authenticated connection to a running bridge and return a
[`Page`](#page).

```js
import { connect } from 'juce-webview-driver';
const page = await connect();                                   // lowest live port, its token
const page2 = await connect({ instance: { label: 'Synth B' } }); // a specific running instance
```

`ConnectOptions`:

| Option | Default | Meaning |
|---|---|---|
| `host` | `'127.0.0.1'` | Bridge host. |
| `port`, `token` | discovered | Explicit port/token. `$WEBVIEW_DRIVER_PORT` / `$WEBVIEW_DRIVER_TOKEN` override discovery. |
| `instance` | — | An [`InstanceSelector`](#instanceselector) or an [`InstanceRecord`](#instancerecord). Uses that record's port **and** token; cannot be combined with `port`/`token` (`TypeError`), and the environment overrides are ignored. |
| `instanceTimeout` | `0` | How long a selector `instance` waits for its bridge to appear ([`waitForInstance`](#waitforinstanceselector-options)). |
| `timeout` | `5000` | Default timeout of locator actions, assertions and waits on this page. |
| `interval` | `50` | Poll interval of those waits. |
| `backendTimeoutMs` | `10000` | Completion deadline of [`page.backend`](#pagebackendname-params). |
| `activate` | — | Foreground the app with this name before connecting ([`activateApp`](#activateappname)). |
| `activateHost` | `false` | After the handshake, foreground the host by its pid ([`page.activate`](#pageactivate)). macOS only; a no-op elsewhere. |
| `log` | file logger | `(line) => void` called for every action. |
| `logFile` | `$WEBVIEW_DRIVER_LOG_FILE` or `<tmp>/webview_driver_e2e.log` | Where the default logger writes. |
| `logEcho` | `true` | Whether the default logger echoes to stderr. |

Errors: the socket cannot connect (`ECONNREFUSED`); the host speaks a newer
protocol major; the host lacks the `eval` op. With `instance`, also: no instance
matches or several match an explicit selector
([`InstanceSelectionError`](#instanceselectionerror)); the bridge refuses the
record's token (`port N rejected the instance's token`); the record has no pid, or
the host's module is older than the client and reports no pid in `hello` (`runs
juce_webview_driver module 0.8.1, which is older than this client … Upgrade the
module in the host`), so it cannot be confirmed; or the `hello` pid differs from the record's (`port N is served by
pid A, not the selected instance's pid B`) — the record's host exited and its port
was reused; or the record has an `instanceId` and the `hello` reports another or
none (`port N is served by another bridge instance`) — in the same process, the
selected bridge stopped and another took its port (another editor, perhaps without
a token, so it accepted the stale one). A record from a host older than
`instanceId` has none, and then the pid check is all there is; a record whose
`instanceId` is present but empty or not a string is refused (`TypeError`), and
`waitForInstance` never selects one. Without `instance`, `connect()` checks none of these, as before. Any
failure, `activateHost` included, closes the socket before rejecting.

### `activateApp(name)`

`activateApp(name?: string): Promise<boolean>` — bring the app with that name to
the front (macOS, `osascript`). Resolves `false` elsewhere or on failure. It
cannot tell two copies of the same app apart; prefer
[`page.activate()`](#pageactivate) once connected.

### `fileLogger(file, { echo })`

`fileLogger(file: string, { echo = true }?): (line: string) => void` — the
logger `connect()` uses: appends timestamped lines to one file and echoes them to
stderr. Never throws.

### `parseLayerTree(text)`

`parseLayerTree(text: string): LayerBounds[]` — parse a
[`page.layerTree()`](#pagelayertree) dump into a flat list of
`LayerBounds` (`{ x, y, width, height }`). Pure.

```js
const layers = parseLayerTree(await page.layerTree());
```

### `PAGE_HELPERS`

`PAGE_HELPERS: string` — the page-side helper bundle (`window.__wvd`) the client
injects at connect and re-injects after a reload. Exported for tests that run it
under `node:vm`; you do not need to inject it yourself.

### `expect`

`expect: ExpectFunction` — auto-retrying assertions. Each matcher re-checks until
it holds or its timeout passes, then rejects with the last state seen.

**Locator assertions** — `expect(locator)` returns `LocatorAssertions`
(`LocatorAssertionMatchers` plus `.not`). Each takes `{ timeout }` and resolves
with the last [`LocatorProbe`](#locatorprobe-and-locatorstate):

| Matcher | Holds when |
|---|---|
| `toBeVisible()` / `toBeHidden()` | The element is (not) visible (size > 0, not `display:none` / `visibility:hidden` / `opacity:0`). |
| `toBeEnabled()` / `toBeDisabled()` | Neither `disabled` nor `aria-disabled="true"` (or the opposite). |
| `toBeChecked()` | `checked` is true. |
| `toHaveCount(n)` | The selector matches `n` elements. |
| `toHaveText(s \| RegExp)` | The trimmed `textContent` equals `s` or matches the RegExp. |
| `toContainText(s)` | The text contains `s`. |
| `toHaveValue(s \| RegExp)` | The `value` equals `s` or matches the RegExp. |

```js
await expect(page.locator('.row')).toHaveCount(8);
await expect(page.getByTestId('status')).not.toHaveText('Busy', { timeout: 2000 });
```

**Value polling** — `expect.poll(fn, { timeout = 5000, interval = 50, message })`
re-runs `fn` (sync or async; a throw counts as "not yet") and returns
`PollAssertions` (`PollAssertionMatchers` plus `.not`): `toBe`, `toEqual` (JSON
equality), `toBeTruthy`, `toBeFalsy`, `toContain`, `toBeGreaterThan`,
`toBeGreaterThanOrEqual`, `toBeLessThan`, `toBeLessThanOrEqual`,
`toSatisfy(predicate)`. Each resolves with the matching value or rejects with the
last one. Options type: `PollExpectOptions`.

```js
await expect.poll(() => page.backend('getGain')).toSatisfy((v) => Math.abs(v - 0.8) < 1e-3);
```

### `BridgeOpError`

`class BridgeOpError extends Error` — a bridge op replied `{ ok: false }`.

- `code: BridgeErrorCode | string` — `AUTH_REQUIRED`, `UNKNOWN_OP`, `NO_WEBVIEW`,
  `EVAL_ERROR`, `SCREENSHOT_UNAVAILABLE`, `SCREENSHOT_FAILED`, `LAYER_UNAVAILABLE`,
  a newer host's own string, or `'UNKNOWN'` when the reply had no structured error.
- `details?: Record<string, unknown>` — extra fields from the host.

The wire shape is `BridgeError` (`{ code, message, details? }`); both
`BridgeError` and `BridgeErrorCode` are exported types.

```js
try { await page.screenshot(); }
catch (e) { if (e instanceof BridgeOpError && e.code === 'SCREENSHOT_UNAVAILABLE') t.skip(); else throw e; }
```

---

## Page

A connection to one host WebView. Created by `connect()`; `page.close()` closes it.

Properties: `caps` (the `hello` handshake taken at connect, a
[`BridgeCapabilities`](#bridgecapabilities), or `null` for a host too old to
answer it), `defaultTimeout`, `interval`, `backendTimeoutMs`, `log` (the action
logger), `logFile` (its file, or `null` with a custom `log`), and `session` (the
underlying connection; its shape is internal).

### Locating

- `page.locator(selector): Locator` — `selector` is CSS (default), `text=<exact
  trimmed text>` (innermost match), or `role=<role>[name="<accessible name>"]`.
- `page.getByTestId(id): Locator` — `[data-testid="<id>"]`, with `id` quoted as a
  CSS string.

### `page.evaluate(code, { timeoutMs })`

`evaluate<T>(code: string, { timeoutMs = 15000 }?): Promise<T>` — run raw
JavaScript and return its (small) JSON value. It does **not** await a promise:
what comes back for one depends on the platform and is never its value (use
[`evaluateAsync`](#pageevaluateasyncexpr-options)). A value
of `undefined` resolves to `undefined` everywhere when `code` is one expression
statement (`void 0`, `f()`, `void 0; // done`); on Windows a script of several
statements or a declaration still resolves to `null`, since WebView2 serialises a
top-level `undefined` as `null` ([#30](https://github.com/mateusz28011/juce-webview-driver/issues/30)).
On Windows this is opt-in: the client asks for it in each request
(`keepUndefined`, see [the protocol](protocol.md)), and a request that does not
ask, as a 0.8.x client sends, keeps `null`. Against a host built with a 0.8.x
module an `undefined` value is rejected at once on macOS and Linux (`unparseable
bridge line`: that host's reply is not JSON) and is `null` on Windows. On Windows a single WebView2 request of an eval that asks also fails
after 30 s whatever `timeoutMs` says (see the known limits below). Values over ~100 KB stall WKWebView: use
[`readBig`](#pagereadbigexpr-options). Rejects with `BridgeOpError` (`EVAL_ERROR`)
on a thrown error (WKWebView; WebView2 reports `null`).

#### Known limits on Windows (WebView2)

`undefined` is recovered only for a script the host classifies as one
expression statement; anything else keeps WebView2's `null`. Such a script runs
inside a wrapper (and, if it ends with `;` and comments, cut before them), so
line numbers in its stack traces count from the wrapper: the script's first
line is not reported as line 1. A statement script (`f(); // done`) may take up
to nine WebView2 requests to classify (a plain expression one, two when it
throws or its value serialises to `null`); a request that does not ask for
`undefined` takes one. For the same result on every platform, end the script
with the expression whose value you need, or return JSON
(`JSON.stringify(...)`).

Evals that ask for `undefined` (every eval of a 0.9 client) run one at a time,
in the order sent. A WebView2 request of theirs left unanswered for 30 s fails
its eval and every asking eval queued behind it (those never ran). The limit is
per request, not per eval: an eval that waited in the queue, or whose
classification takes several requests, can take longer than 30 s in all, and a
single request fails after 30 s even when `timeoutMs` is longer. A request that
does not ask (a 0.8.x client's, `eval_big`'s) goes to WebView2 at once, as in
0.8.x, with no deadline and behind nothing. WebView2 runs scripts in the order
they are submitted, so those requests run in the order sent among themselves;
one may run before an asking eval sent earlier that is still queued or being
classified. A script whose request or `timeoutMs` ran out may still run in the
page afterwards: the host cannot withdraw it from WebView2.

### `page.evaluateAsync(expr, options?)`

`evaluateAsync<T>(expr: string, { timeout }?: EvaluateAsyncOptions): Promise<T>` —
evaluate a promise-valued expression and wait for it to settle.

- `expr` is **one expression**; its value is awaited (a plain value works too).
  Wrap statements: `(async () => { …; return x; })()`.
- The value returns through JSON (read with `readBig`, so size is not a problem).
  A value JSON drops (`undefined`, a function) resolves to `undefined` on every
  platform, WebView2 included; one it cannot encode (a BigInt, a cycle) rejects.
- Rejects with `evaluateAsync: the promise rejected: <name>: <message>` when the
  page-side promise rejects; `evaluateAsync timed out after <ms>ms` when it has not
  settled within `timeout` (default: the page timeout; it bounds the whole call,
  helper re-injection and the value transfer included); `evaluateAsync slot lost:
  page reloaded, or not polled within the lease` when the page-side slot is gone
  (a reload); `bridge connection
  closed` on disconnect. A syntax error in `expr` rejects with `BridgeOpError`
  (`EVAL_ERROR`), or, on a host that reports script errors as a `null` result
  (WebView2), with `evaluateAsync could not start the expression`.
- The page cannot cancel a promise: on timeout its slot is freed and a late result
  is dropped. The free is sent without waiting for its reply, so it does not
  extend the call. A slot nobody polls for its lease is dropped page-side as well,
  by a page timer, so a client that disconnects mid-call does not leave its result
  in the page. The lease is the call's `timeout` plus 5 s (at least 10 s, and at
  least four poll intervals); it runs from when the expression returned, and a
  settlement renews it, so a busy page or a slow synchronous expression does not
  lose a live call.

```js
const rows = await page.evaluateAsync(`(async () => {
  const r = await fetch('juce://juce.backend/rows.json');
  return (await r.json()).length;
})()`, { timeout: 10000 });
```

### `page.fetchResource(path, options?)`

`fetchResource(path, { as = 'text', baseUrl, timeout }?: FetchResourceOptions)` —
fetch `path` with the page's own `fetch` and return the body: a `string` for
`as: 'text'`, the parsed value for `'json'` (`fetchResource<T>`), a `Uint8Array` for
`'bytes'` (`ResourceBodyType` is that union). Options typed as plain
`FetchResourceOptions`, whose `as` is only known at run time, return `unknown`.

`path` resolves against `baseUrl` when given, else against the JUCE ResourceProvider
root for the host platform — `juce://juce.backend/` on macOS and Linux,
`https://juce.backend/` on Windows (WebView2), the value of
`WebBrowserComponent::getResourceProviderRoot()`. An absolute URL (one with a
scheme) is used as is and needs no root. A non-2xx status rejects (`HTTP 404
fetching …`). For a relative path on a host whose platform has no known root (or
that did not answer `hello`) pass `baseUrl`. Built on
`evaluateAsync`, so `timeout` and the error cases are the same.

```js
const state = await page.fetchResource('state.json', { as: 'json' }); // served by withResourceProvider
const png = await page.fetchResource('snapshot.png', { as: 'bytes' });
```

### `page.readBig(expr, options?)`

`readBig(expr: string, { chunk = 32000, timeoutMs }?): Promise<string>` — read a
large value as a string without WKWebView's ~100 KB eval stall. `undefined`/`null`
→ `''`, a string as is, anything else `JSON.stringify`. Uses the host's `eval_big`
op when advertised (one request), else client-side slices of `chunk` UTF-16 units.
`timeoutMs` bounds the whole read, every slice and a helper re-injection included:
no request is sent once it is spent, and the read rejects with `bridge request
timeout`. The fallback buffer is freed without waiting for the reply, and the page
drops one nobody reads for its lease (a client that disconnected mid-read):
`timeoutMs` plus 5 s, or without `timeoutMs` the 15 s per-request timeout plus
5 s, so a slow slice reply never finds the buffer gone.

```js
const state = JSON.parse(await page.readBig('JSON.stringify(window.store)'));
```

### `page.ariaSnapshot()`

`ariaSnapshot(): Promise<AriaNode | AriaNode[]>` — a compact role/name tree of the
page (`AriaNode`: `role`, `name?`, `value?`, `checked?`, `disabled?`,
`children?`), generic containers flattened away. Far cheaper than `outerHTML`.

### `page.backend(name, ...params)`

`backend<T>(name: string, ...params: unknown[]): Promise<T>` — invoke a JUCE native
function (`withNativeFunction`) through `window.__JUCE__.backend` and await its
result (JSON-parsed when it is JSON). Rejects when the backend is missing, after
`backendTimeoutMs`, or when a reload drops the call. Very large results stall
JUCE's completion delivery: serve bulk data through a resource route instead
([`fetchResource`](#pagefetchresourcepath-options)).

### `page.fireBackend(name, ...params)`

`fireBackend(name, ...params): Promise<boolean>` — invoke a native function without
waiting for a result. Resolves `false` when the JUCE backend is missing.

### Events

The host streams the page's `console`, `error`, `net` (fetch/XHR/WebSocket/SSE/beacon),
`navigation` (every page load) and `frame` (captureStream) events. A
`SinkEvent<T>` is `{ kind, t, data, seq? }`; network `data` is `NetworkEventData`.
Only events from after the connection are seen; set a wait up **before** the
action that triggers it.

- `page.on(kind, handler): () => void` — subscribe (`kind` or `'*'`); returns the
  unsubscribe function.
- `page.waitForEvent(kind, predicate?, { timeout }?): Promise<SinkEvent>` — the
  first matching event. Rejects on timeout or disconnect.
- `page.waitForResponse(urlOrPredicate, { timeout }?): Promise<NetworkEventData>` —
  the first network event whose URL contains the string, or that the predicate
  accepts.
- `page.replayEvents({ since = 0 }?): Promise<number>` — re-send buffered events
  with `seq > since` through the same listeners; resolves with the count.

```js
const [res] = await Promise.all([page.waitForResponse('/api/save'), page.getByTestId('save').click()]);
```

### Waiting

- `page.waitForFunction(expr, { timeout, interval }?): Promise<void>` — poll
  `!!(expr)` until true (a throw counts as false); rejects on timeout.
- `page.poll(expr, pred, { timeout, interval = 100 }?): Promise<T>` — re-read a
  small expression until `pred(value)` holds and return the **last value seen**;
  it never throws on timeout. To fail on timeout, use
  `expect.poll(() => page.evaluate(expr)).toSatisfy(pred)`.
- `page.pollStable(expr, { timeout, interval = 120, settles = 2 }?): Promise<T>` —
  read until `settles` consecutive reads agree; returns the last value.

### `page.activate()`

`activate(): Promise<boolean>` — bring **this** host to the front by the process
id it reported in its authenticated `hello` (macOS, an Apple event to that process).
Resolves `false` on other platforms (a no-op, before any pid check) or when
activation failed. A host whose module is older than the feature reports no pid:
then nothing is activated, it resolves `false` and emits a process warning
(`WVD_HOST_PID_UNKNOWN`, naming the module version), so `connect({ activateHost:
true })` still connects; use `activateApp(name)` for such a host. Use it, or
`connect({ activateHost: true })`, instead of `activateApp(name)` when several
copies of an app run. It runs `osascript -l JavaScript -e "Application(<pid>).activate(); 'ok'"`;
`$WEBVIEW_DRIVER_OSASCRIPT` names another binary to run in its place, so a test
can check the command without raising a window. Whether the window really comes
to the front is not yet checked by the module (issue #30).

### `page.capabilities()`

`capabilities(): Promise<Capabilities>` — the `hello` handshake
(`Capabilities` is an alias of [`BridgeCapabilities`](#bridgecapabilities)). Returns
`page.caps` when connect() got one; rejects when the host cannot answer `hello`.

### Screenshots and compositing

- `page.screenshot({ path, clip }?): Promise<string>` — native screenshot of the
  host window (macOS 14+, Windows 11), WebGL included. `clip` is a `ClipRect`
  `{ x, y, w, h }` in CSS px. Resolves with the PNG path (written host-side).
  `BridgeOpError` codes: `SCREENSHOT_UNAVAILABLE`, `SCREENSHOT_FAILED` (macOS
  `-3801` = no Screen Recording grant).
- `page.captureStream({ fps, durationMs, clip, dir, timeout }?)` — frame-rate
  capture to a directory of PNGs (macOS 14+); resolves
  `{ dir, count, frames: [{ path, t, w, h }] }`.
- `page.layerDebug(enabled = true): Promise<true>` — WebKit layer borders and
  repaint counters (macOS).
- `page.layerTree(): Promise<string>` — the CALayer tree as text (macOS); see
  [`parseLayerTree`](#parselayertreetext).

### `page.measureRenderPerf(options?)`

`measureRenderPerf({ durationMs = 5000, motionSelector = null }?): Promise<RenderPerfResult>` —
React commit rate and rAF frame-gap percentiles over `durationMs`
(`RenderPerfResult`: `durMs`, `commitsPerSec`, `p50gap`, `p95gap`, `p99gap`,
`maxGap`, `framesOver24`, `framesOver50`, `measuredHz`, `frameBudgetMs`,
`framesDroppedRel`, `framesDropped2x`, `p99Frames`, `motion`).

### `page.close()`

Close the connection. Pending requests reject with `bridge connection closed`.

---

## Locator

A lazy reference to the element(s) a selector matches; nothing is resolved until
an action or assertion runs. Properties: `page`, `selector`, `index` (`null` = the
last match).

Pointer actions (`click`, `dblclick`, `hover`) wait until the element is visible,
enabled (not for `hover`), hit-testable, and its box held still across two polls.

- **Hit-testing** probes points across the part of the element its scroll
  containers show, in order: the centre and four quarter points of that part,
  a 5×5 grid over it when a rotated or skewed container cuts into it, the centre and quarter
  points of the whole box where they are visible, and the visible polygon's
  centre with a point halfway to each of its vertices. The shown part is
  usually a rectangle, clipped or not: 15 points. A rotated or skewed
  container that cuts into it adds the grid and more polygon points (40 or
  more). The first point that reaches the element wins. The part shown is bounded by the viewport and
  the scrollport (padding box) of every overflow container on its
  containing-block chain, so `position: fixed` and `absolute` boxes skip the
  containers they escape, slotted content follows the flat tree, a `body` that
  is its own scroll container clips too, and the chain ends at a top-layer
  element (a modal `<dialog>`, an open popover, the fullscreen element), which
  no ancestor clips. An engine without `:modal` cannot tell a modal `<dialog>`
  from a modeless one, so there every open `<dialog>` counts as top layer: a
  modal one is reachable wherever it shows. A modeless one's content that its
  ancestors hide is probed all the same, but the hit-test finds what is really
  on top there, and an ancestor outside the dialog does not count as a hit, so
  no event lands on another element; the action waits until its timeout, and
  such content is not scrolled into view. The
  element, one of its composed descendants or one of its composed ancestors
  counts as hit (so a `pointer-events: none` target, or one under its parent's
  `::after`, is hit through that ancestor, as in 0.8.x); anything else under
  the point does not. Without a `position`, an ancestor's point is used only when
  no probe reaches the element itself, so an ancestor's overlay over part of a
  button does not take the click from the button. A point outside the part its containers show is never
  probed, so the container of a clipped row is not a hit. A container's
  scrollport is mapped through its composed transform (`getBoxQuads` where the
  browser has it, else the computed transforms of it and its ancestors), so a
  mirrored (`scaleX(-1)`), rotated or skewed container clips on the side it is
  drawn on, and a point must lie inside its quad. A `getBoxQuads` quad counts
  only when it spans the whole bounding rect (a first fragment does not), and a
  transform on an ancestor without a transformable box (`display: contents`,
  inline non-replaced) is skipped. Perspective and 3D transforms are projected
  flat.
- **Scrolling.** A clipped target is scrolled into view first (`nearest`, then
  `center`, with `behavior: 'instant'` so a smooth-scrolling container has
  arrived before the re-check). A target that is already hittable, even partly
  clipped, is not scrolled. With a `position`, only that point counts: it is
  scrolled into view in each clipping container (in the container's own,
  transformed, coordinates) and then the viewport, except for a fixed target,
  and a window scroll that did not move the point (a stuck sticky target) is
  undone. Read-only calls never scroll.
- **Dispatch** happens at the point the hit-test reached, re-verified in the same
  evaluation. If the target stopped being hittable in between (a re-render, an
  overlay), the action waits and tries again until its timeout.

Options common to them (`ActionOptions`): `timeout`, and `force: true` to skip
hit-testing and dispatch on the element itself, at its centre (for a control
under a decorative overlay). A target that never becomes actionable rejects with
`locator("<sel>") not ready for "<action>" within <ms>ms (n=…, state=…)`.

### `locator.click(options?)`

`click({ timeout, force, button = 'left', position }?: ClickOptions): Promise<void>`

- Left: `pointerover`, `pointerenter`, `mouseover`, `mousemove`, `pointerdown`,
  `mousedown`, `pointerup`, `mouseup`, `click`.
- `button: 'right'`: the same approach with `button: 2` (`buttons: 2` while
  pressed), then a DOM `contextmenu` event after `mouseup`; no `click`. The
  page's own `contextmenu` handlers run. Native context menus and anything that
  needs trusted input are out of scope: nothing reaches the OS.
- `position` ([`Position`](#position)): click at that point instead of a
  hit-tested one. Actionability hit-tests **exactly** that point (it must be in
  the visible part of the box, with the element, a composed descendant or a
  composed ancestor on top),
  the dispatch re-verifies it and retries like any pointer action, and the events
  are dispatched there. With `force`, the events go to the element itself at that
  point.

```js
await page.locator('.clip').click({ button: 'right' });
await page.getByTestId('xy-pad').click({ position: { x: 10, y: 40 } });
```

Errors: `TypeError` for a button other than `'left'`/`'right'` or a malformed
position; the not-ready timeout above.

### `locator.dblclick(options?)`

`dblclick({ timeout, force, position }?: DblclickOptions)` — the click sequence
twice (`detail` 1 and 2), then `dblclick`. `position` as for `click`.

### `Position`

`{ x: number; y: number }` — CSS px from the top-left corner of the element's
**bounding client rect**: the axis-aligned box after CSS transforms, as
`getBoundingClientRect()` reports it. Under `transform: scale(2)`, `{ x: 20 }` is
10 px of the element's own layout. Under a rotation the box corners lie outside
the element, and a point there is not actionable. Coordinates must be ≥ 0 and
inside the box.

### Other actions

| Method | Waits for | Does |
|---|---|---|
| `hover({ timeout, force })` | visible, hit, stable | `pointerover`/`pointerenter`/`mouseover`/`mousemove`. |
| `fill(value, { timeout, enter })` (`FillOptions`) | visible, enabled, editable | Focus, set the value through the native setter (React-safe), `input` + `change`. `enter: true` then presses Enter and blurs. |
| `type(value, { timeout })` | visible, enabled | `keydown`/value/`input`/`keyup` per character, then `change`. |
| `press(key, { timeout })` | visible, enabled | `keydown` + `keyup` with `key` and its US-layout `code`; keeps focus. |
| `selectOption(value, { timeout })` | visible, enabled | Select the `<option>` by value, then by label; `input` + `change`. |
| `check()` / `uncheck()` | visible, enabled | Real `click()` when the state differs; rejects if it did not change. |
| `focus({ timeout })` | visible | `el.focus()`. |
| `drag({ dx, dy, steps = 10, settleMs = 160, stepMs = 16, pointer = false, timeout })` (`DragOptions`) | visible, enabled | Press at the centre, move across `document` in `steps`, release (always, even on failure). `pointer: true` adds pointer events. |

Actions reject with `<action> failed on "<sel>": <reason>` when the element vanished
(`gone`) or is the wrong kind (`not-input`, `not-select`, `no-option`,
`not-checkbox`, `not-focusable`, `failed`). Pointer actions (click, dblclick,
hover) first start over within their timeout when the element was replaced or its
hit point covered between the check and the dispatch, since no event was sent yet.

### Reading

- `count(): Promise<number>`, `isVisible(): Promise<boolean>`,
  `textContent(): Promise<string | null>`, `getAttribute(name): Promise<string | null>`
  — one probe, no waiting.
- `waitFor({ state = 'visible', timeout }?: WaitForOptions)` — `state` is
  `'attached' | 'detached' | 'visible' | 'hidden'`.
- `ariaSnapshot({ timeout }?)` — the role/name tree rooted at this element.
- `screenshot({ path, timeout }?): Promise<string>` — a native screenshot cropped to
  the element's box.
- `nth(i): Locator` (negative = last), `first(): Locator`.

### `LocatorProbe` and `LocatorState`

What one actionability probe returns (and what locator assertions resolve with):
`LocatorProbe` is `{ n, state }`, `n` the match count and `state` a `LocatorState`
(`visible`, `enabled`, `editable`, `hit`, `box: ClipRect`, `text`, `value`,
`checked`) or `null` when nothing matched.

---

## `./shared`

### `waitForInstance(selector?, options?)`

`waitForInstance(selector?: InstanceSelector, { timeout = 10000, interval = 100, signal }?: WaitForInstanceOptions): Promise<InstanceRecord>`
— resolve the running bridge the selector names, waiting for it to appear.

- A record counts only once confirmed: it has a valid port and a live pid, and
  the bridge on that port accepts the record's token and reports the same pid in
  `hello`, and the record's `instanceId` when it has one. A stale file, a reused port or pid, a malformed record and a host whose
  module predates the `hello` pid are never selected, nor a later bridge of the
  same process on the same port (it reports another `instanceId`). The legacy single file is
  not consulted.
- An explicit selector that matches more than one confirmed instance rejects at
  once with [`InstanceSelectionError`](#instanceselectionerror) code
  `INSTANCE_AMBIGUOUS`, listing them (`2 running instances match {…}: port …, pid …`).
  An empty selector resolves to the lowest confirmed port.
- Rejects with code `INSTANCE_NOT_FOUND` on timeout (`no running instance matches
  {…} within <ms>ms; registered …`, plus a line for each port whose host module
  is too old to report its pid: `port N runs juce_webview_driver module 0.8.1,
  which is older than this client … Upgrade the module in that host`); with `TypeError` on an unknown selector key, an
  invalid time, a `timeout` that is not a finite number `>= 0` or an `interval`
  that is not a finite number `> 0`; and with the signal's reason when `signal` aborts.
- A confirmation round-trip gets what is left of `timeout` (at least 100 ms, at
  most 1 s); an abort stops it at once and closes its socket.
- `connect({ instance })` checks the pid (and `instanceId`) in the authenticated `hello` again, since
  the instance can exit between selection and connection.

```js
import { waitForInstance } from 'juce-webview-driver/shared';
const t0 = Date.now();
launchHost();
const rec = await waitForInstance({ processName: 'My Synth', startedAfter: t0 }, { timeout: 20000 });
const page = await connect({ instance: rec, activateHost: true });
```

### `InstanceSelectionError`

`class InstanceSelectionError extends Error` — thrown by `waitForInstance` (and so
by `connect({ instance })`). Branch on `code`:

| `code` | Meaning |
|---|---|
| `INSTANCE_NOT_FOUND` | No confirmed running instance matched within the timeout. |
| `INSTANCE_AMBIGUOUS` | An explicit selector matched more than one; narrow it. |

### `InstanceSelector`

Every given field must match:

| Field | Matches |
|---|---|
| `pid` | The host process id. One process can host several bridges (two editors in one DAW); add `label`. |
| `label` | `string` (exact) or `RegExp` — the embedder's `setInstanceLabel()` text. |
| `processName` | `string` (exact) or `RegExp` — the host executable's name. |
| `startedAt` | The bridge start time exactly as published. |
| `startedAfter` | `Date`, ISO string or epoch ms: started at or after it. A record without `startedAt` never matches. |

### `InstanceRecord`

`Discovery & { port: number }` — a discovery record that names a port. Its `port`
and `token` belong together.

### `listInstances()`

`listInstances(): InstanceRecord[]` — every live per-port record under
`~/.juce_webview_driver.d/`, sorted by port. Records whose `pid` is gone are skipped.

### `loadDiscovery(preferredPort?)`

`loadDiscovery(preferredPort?: number): Discovery` — `{port, token, …}` for
`preferredPort` (its own record only, never another instance's), else the lowest
live instance, else the legacy `~/.juce_webview_driver.json`, else `{}`.
`Discovery` fields: `port?`, `token?`, `pid?`, `processName?`, `startedAt?`,
`label?`, `instanceId?` (random per bridge start; absent on older hosts).
`validInstanceId(v): boolean` — whether a record's `instanceId` is usable: absent,
or a non-empty string. `waitForInstance` and `connect({ instance })` refuse any
other value.

### `DEFAULT_PORT`

`8930` — the port a host tries first (it scans upward on collision).

### Handshake

- `BridgeCapabilities` — `{ protocolVersion, platform ('mac' | 'windows' | 'linux' |
  'other'), ops, screenshotAvailable, authRequired, moduleVersion?, pid?, instanceId? }`.
  `pid` is the host process id, `instanceId` the bridge's random per-start id, as in
  its discovery record (each absent on modules that predate it).
- `parseHello(reply): BridgeCapabilities | null` — normalise a `hello` reply; `null`
  when it is not a usable handshake. Never throws.
- `CLIENT_PROTOCOL_VERSION` — the protocol major this client speaks (`2`).
- `assertProtocolSupported(caps)` — throws when the host's protocol major is newer.
- `requireOp(caps, op, api)` — throws a named error when the host lacks `op`
  (a stale module pin); does nothing when `caps` is `null`.
- `clientVersion(): string` — this package's version, or `'unknown'`.

### Wire framing

- `onJsonLines(socket, fn, options?: JsonLinesOptions)` — attach an NDJSON reader:
  calls `fn` with each parsed object line. `onError` receives a `JsonLineError`
  (`line?`, `id?`) for an unparseable line, or an over-long line (the socket is
  then destroyed); `maxLineLength` defaults to `MAX_JSON_LINE` (64 Mi characters).

---

## CLI

`npx juce-webview-driver <command> [args] [--port <n>] [--host <h>] [--token <t>]`.
Port and token are discovered like `connect()`; `$WEBVIEW_DRIVER_PORT` /
`$WEBVIEW_DRIVER_TOKEN` override them. A failing command exits non-zero; a usage
mistake exits 2.

| Command | Does |
|---|---|
| `ping` | Liveness check. |
| `hello` | Print the capabilities handshake. |
| `instances` | List running bridges (port, label, process, pid) without connecting. |
| `eval "<js>"` | Run JS, print the result or error. |
| `dom [selector]` | `outerHTML` of the selector (default `html`). |
| `click <selector>` | `element.click()`. |
| `fill <selector> <value>` | React-safe value set + `input`/`change`. |
| `capture on\|off` | Include request/response bodies in network events. |
| `backlog` | Dump the page's buffered events. |
| `logs [--backlog]` | Stream console/error/network events (Ctrl-C to stop). |
| `shot [out.png] [selector]` | Native screenshot; a selector crops to that element. |
| `layerdebug [on\|off]` | WebKit compositing overlays (macOS). |
| `layertree` | Dump the CALayer tree (macOS). |
