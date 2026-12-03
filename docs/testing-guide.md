# Testing a JUCE WebView plugin: recipes and pitfalls

Patterns that hold up when tests drive a real plugin or app through the bridge.
API details are in [api.md](api.md); this page is about using them well.

## Start from a ready page

The DOM exists before a module script has attached its handlers, so an action
fired right after `connect()` can be lost. Have the page set a flag when it is
ready and wait for it first:

```js
const page = await connect();
await page.waitForFunction(`document.documentElement.dataset.ready === 'true'`);
```

After a reload (`navigation` event), wait for the flag again: the reload also
wiped any state your test injected.

## Assert on the effect, with a failing poll

A UI change usually lands a beat after the action (the host broadcasts state
back). Do not sleep; poll until the effect is there, and make the poll **fail**
when it never arrives:

```js
await page.getByTestId('gain').fill(0.8);
await expect.poll(() => page.backend('getGain')).toSatisfy((v) => Math.abs(v - 0.8) < 1e-3);
```

`page.poll(expr, pred)` returns the last value on timeout instead of throwing.
It suits "read until settled, then assert on the value yourself"; used on its
own it passes silently when the condition never held. Prefer
`expect.poll(() => page.evaluate(expr)).toSatisfy(pred)`, which rejects with the
last value it saw.

Parameters often come back as float32: compare with a tolerance, or use values
that are exact in binary (0.25, 0.5).

## Nested scroll containers

Rows of a list inside an `overflow: auto` panel can be clipped by the panel while
still lying inside the window. Pointer actions (`click`, `dblclick`, `hover`)
handle this: they scroll every scrollable ancestor until the target is visible,
hit-test only the part its scroll containers show (their padding boxes, along the
containing-block chain, so fixed and absolute elements are judged by the
containers that actually clip them), and dispatch at the point that hit-test
reached. When a re-render or an overlay takes that point away before the
dispatch, the action waits and retries. A scroll container that a 2D transform
mirrors (`scaleX(-1)`), rotates or skews clips on the side it is drawn on: the hit
point must lie inside its scrollport as drawn, and a target outside that quad,
even one inside the container's bounding box, is scrolled in first. The limits:
perspective and other 3D transforms are flattened, a transform on a box-less
ancestor (`display: contents`, an inline wrapper) is ignored as the browser
ignores it, and without `getBoxQuads` (WebKit and Chromium have none) the mapping
is composed from computed styles. These cases are pinned by the helper bundle's
tests against a scripted DOM; check an unusual layout in your own live test. Two
things remain yours:

- `fill`, `type`, `press` and the read-only probes do not scroll. A value the
  user could only reach by scrolling is still set; scroll first
  (`locator.hover()`, or `page.evaluate('el.scrollIntoView()')`) when the page
  reacts to visibility.
- Virtualised lists render only the visible rows. A row that is not rendered
  cannot be located; scroll the container programmatically
  (`page.evaluate("document.querySelector('.list').scrollTop = 4000")`), then
  locate the row. The client does not synthesise wheel events.

## `undefined` and other values JSON cannot carry

`page.evaluate` returns JSON. An expression whose value is `undefined` (a braced
arrow body without `return`, an assignment to an undefined property) resolves to
`undefined`; a function or a symbol does too. On Windows, where WebView2
serialises a top-level `undefined` as `null`, that holds for a script of one
expression statement; a script of several statements or a declaration resolves to
`null` there ([#30](https://github.com/mateusz28011/juce-webview-driver/issues/30)): do not tell "nothing" from `null` by the raw
result of such a script. Return what you need explicitly:

```js
const n = await page.evaluate(`(() => { const rows = document.querySelectorAll('.row'); return rows.length; })()`);
```

On macOS and Linux, hosts built against modules older than the fix for this
(0.8.x) reply with a line that is not JSON, and the client rejects such an eval
at once with `unparseable bridge line`; on Windows they return `null`.
Returning a value avoids both.

## Promises

`page.evaluate` does not await. For asynchronous page work use
`page.evaluateAsync`, which awaits the promise, bounds the wait, and turns a
rejection into an error:

```js
const decoded = await page.evaluateAsync(`(async () => {
  const bmp = await createImageBitmap(blob);
  return { w: bmp.width, h: bmp.height };
})()`, { timeout: 10000 });
```

The page cannot cancel a promise. A timeout frees the slot, but the work keeps
running page-side; keep long work idempotent.

## Large values

`evaluateJavascript` on WKWebView stalls on results over roughly 100 KB. Read
large values with `page.readBig(expr)` (or `evaluateAsync`, which reads through
it). Sending a large value **to** the page has the same ceiling in the other
direction: split it into evaluate calls of a few tens of KB.

```js
const state = JSON.parse(await page.readBig('JSON.stringify(window.store.getState())'));
```

## Resource routes for big native data

A native function (`page.backend`) returns through JUCE's completion event, and
very large results can stall it whatever the timeout. When the host owns the
data, serve it through the WebView's ResourceProvider instead and read it with
`page.fetchResource`:

```cpp
// host (sketch): in the WebBrowserComponent::Options::withResourceProvider callback
if (url == "/debug/state.json")
    return WebBrowserComponent::Resource { bytesOf (stateAsJson()), "application/json" };
```

```js
const state = await page.fetchResource('debug/state.json', { as: 'json' });
const png = await page.fetchResource('debug/thumbnail.png', { as: 'bytes' });
```

The path resolves against `juce://juce.backend/` (macOS, Linux) or
`https://juce.backend/` (Windows). When the page is served from elsewhere (a dev
server during development), pass `baseUrl`, and make sure that origin is allowed to
fetch the resource.

## Hidden and backgrounded windows

A host window that is not on screen makes the page report `document.hidden ===
true`, and many apps pause timers, animation and state sync on
`visibilitychange`. `eval` keeps working, so tests read stale state without an
error. Bring the window forward before asserting:

```js
const page = await connect({ activateHost: true }); // by the host's pid, macOS
```

`connect({ activate: 'App Name' })` (by name) is kept for older hosts; it cannot
tell two copies of one app apart. A window that is on screen but unfocused is not
hidden. Native screenshots need a window the compositor can capture (not
minimised), whatever the page reports.

## Several running instances

A DAW with two plugin instances, or a standalone and a plugin, publish one
discovery record each. `connect()` with no options takes the lowest live port,
which may not be the one under test. Select explicitly:

```js
import { waitForInstance } from 'juce-webview-driver/shared';

const t0 = Date.now();
launchHost();                                                         // your launcher
const rec = await waitForInstance({ processName: 'My Synth', startedAfter: t0 }, { timeout: 20000 });
const page = await connect({ instance: rec, activateHost: true });
```

- Give each editor a label (`setInstanceLabel`) when one process hosts several,
  and select by `label`; a pid alone is then ambiguous and is rejected.
- `startedAfter` skips a copy left running from an earlier run.
- `waitForInstance` only returns a record it has confirmed on its port (token
  accepted, same pid in `hello`), and `connect({ instance })` checks the pid again,
  so a reused port fails loudly instead of driving the wrong app. A host whose
  module predates the `hello` pid cannot be selected this way: connect by port.
- Skip a live test only on `INSTANCE_NOT_FOUND`; `INSTANCE_AMBIGUOUS` means the
  setup is wrong and should fail the run.
- `npx juce-webview-driver instances` lists what is running.

## Retrying gestures safely

A click or drag that did not take effect is tempting to repeat until the state
changes. A repeated gesture can apply twice (toggle twice, step a value twice,
open and close a menu), so:

- assert the precondition and the effect, not "something changed";
- repeat only gestures that are idempotent for your UI (selecting a tab, setting
  an absolute value), and stop as soon as the effect is observed;
- prefer setting the target state directly (`fill`, a native function) and
  keep the gesture test to one attempt with a clear failure.

## Live runs that cannot pass empty

Live tests usually skip when no host is running, and `node:test` exits 0 when
everything was skipped. For a CI job meant to test the live app, fail when no
test executed: [`examples/node-test`](https://github.com/mateusz28011/juce-webview-driver/tree/main/examples/node-test) shows a runner that
does this, and bounds the whole run with a timeout that also stops its workers.

## Out of reach by design

Everything is synthetic in-page input (`isTrusted === false`): native context
menus, file pickers, clipboard and fullscreen need a user gesture the client
cannot produce. A right-click dispatches the DOM `contextmenu` sequence, so a
page-drawn menu opens; the WebView's native menu does not. Network events are
observe-only: no interception or mocking.
