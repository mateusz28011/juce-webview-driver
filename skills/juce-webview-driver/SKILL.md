---
name: juce-webview-driver
description: Test and drive the live WebView UI of a running JUCE plugin or app through juce_webview_driver (no CDP; WKWebView and WebView2). Use when writing end-to-end tests for a JUCE WebView UI, inspecting or debugging a running app's embedded web UI (eval, DOM, console/network, WebGL screenshots), or embedding the juce_webview_driver module in a host.
---

# juce webview driver

Drive the **real** embedded WebView of a running native app over a loopback JSON socket — the live runtime (native bridge, real state), not a dev-server copy in a separate browser. Works on WKWebView and WebView2 (no CDP). The app must embed the `juce_webview_driver` JUCE module (Debug builds only); if it doesn't yet, start at [Setting up a host](#setting-up-a-host).

Client: prefer the project's installed npm package (`npx juce-webview-driver <cmd>`), or run
`node <path-to>/tools/webview-driver.mjs <cmd>` from a checkout of
[juce-webview-driver](https://github.com/mateusz28011/juce-webview-driver).
The published client has zero runtime dependencies and requires Node ≥ 22.

## Setting up a host

Three calls in the editor that owns the `juce::WebBrowserComponent`, all compiled out unless `WEBVIEW_DRIVER_ENABLED` (Debug by default):

```cpp
#include <juce_webview_driver/juce_webview_driver.h>
driver  = std::make_shared<webview_driver::WebViewDriver>();
options = webview_driver::withCapture (std::move (options), driver); // before the WebView is created
webview_driver::connect (*driver, *webView, *this);                  // after it exists
driver->start();                                                     // 127.0.0.1:8930
driver->stop();                                                      // in the destructor, before the WebView dies
```

On macOS, set up stable signing at the same time: native screenshots need Screen Recording, macOS keys that grant to the app's code signature, and the default ad-hoc Debug signature changes on every rebuild. Add a `POST_BUILD` step that re-signs the Standalone with a fixed self-signed Code Signing identity (the demo's `CMakeLists.txt` has one, driven by `LOCAL_CODESIGN_IDENTITY`), and launch the `.app` through LaunchServices (`open`), not its inner binary.

Register C++ state the tests need as `withNativeFunction`s (e.g. `getGain`/`setGain`); tests reach them with `page.backend(...)`. `examples/demo-plugin` in the driver's repo is the complete reference: a JUCE 9 plugin with a slider relay, two native functions, a page readiness flag, a test, and macOS stable signing.

## Connecting

The client auto-discovers port + session token from `~/.juce_webview_driver.json` (written by the app on start) — no flags needed. Multiple instances each register `~/.juce_webview_driver.d/<port>.json`; the client picks the lowest port by default, `--port <n>` selects another. From code, select explicitly when more than one can run: `waitForInstance({ label | pid | processName | startedAfter }, { timeout })` from `juce-webview-driver/shared` returns one record it confirmed on its port (token accepted, same pid and `instanceId` in `hello`); it throws `InstanceSelectionError` with `code` `INSTANCE_NOT_FOUND` or `INSTANCE_AMBIGUOUS` (an explicit selector that matches several). `connect({ instance: rec })` connects with that record's own port and token and checks the host pid and `instanceId` from `hello` again (a later editor's bridge in the same process on the same port is refused; records from hosts older than `instanceId` get the pid check only). Hosts whose module predates the `hello` pid cannot be selected this way: connect by port. If `ping` gives no pong, or ops return `auth required`: the app isn't running, isn't a Debug build, or the bridge never started.

## Commands

- `ping` — liveness.
- `hello` — capabilities handshake: protocol version, `moduleVersion` (the C++ module the host embeds), `pid` (the host process), `instanceId` (random per bridge start), platform, ops, `screenshotAvailable`, `authRequired`. The npm client and the host module version independently, so both clients negotiate against this: an API needing an op the host lacks fails up front naming both versions and the fix (update the module the plugin builds against — FetchContent pin, git submodule, or vendored copy — and rebuild), rather than the host's bare `unknown op`.
- `eval "<js>"` — run JS, get JSON result. Read state, call app globals, mutate the page.
- `dom [selector]` — outerHTML (default `html`). For *inspection*, prefer `e2e.mjs` `ariaSnapshot()` (compact role/name tree, far fewer tokens).
- `click <selector>` — `el.click()`.
- `fill <selector> <value>` — React-safe value set + input/change events.
- `capture on|off` — toggle request+response bodies/headers, WebSocket/SSE frames, and beacon payloads on the network stream.
- `backlog` — dump the page ring buffer (events from before you connected).
- `logs [--backlog]` — live stream of console + errors + network (Ctrl-C to stop); `net` events carry `data.kind` ∈ `fetch`/`xhr`/`ws`/`sse`/`beacon`/`timing`. `--backlog` dumps the buffered history first, before streaming live.
- `shot [out.png] [selector]` — native compositor screenshot (macOS/Windows); a selector crops to that element's rect (much smaller PNG / fewer tokens). Prints the path.
- `layerdebug on|off` — WebKit compositing debug overlays (layer borders + repaint counters) on the live WKWebView via WKPreferences SPI (macOS only). The overlays render into the window, so `shot` captures them — attribute repaints without a Web Inspector session. Turn OFF before any pixel-comparison capture (the overlays are pixels too), and keep the page still (pause app animations/transport) or churn pollutes every counter.
- `layertree` — dump the WKWebView's remote CALayer tree as text (`_caLayerTreeAsText` SPI, macOS only): a programmatic compositing-layer census, no screenshot needed. Limits: geometry only — repaint COUNTS are drawn web-process-side into the backing, so per-layer repaint attribution still needs `layerdebug on` + `shot`.
- `instances` — list running bridge instances (port, label, process name, pid) without connecting to any of them; useful when several app copies/plugin instances are running at once and you need to pick one with `--port`.

A CLI command that fails (no matching element, no pong, an op reply with `ok:false`, …) exits **non-zero** — check the exit code in scripts instead of assuming success from the command having run.

## Playwright-style client (e2e.mjs)

For DOM-driving with auto-wait instead of raw `eval`, use `e2e.mjs` (sibling of `webview-driver.mjs`):

```js
import { connect, expect } from 'juce-webview-driver';
const page = await connect();                  // same auto-discovery (port + token)
await page.getByTestId('save').click();        // waits visible+stable+enabled+hit
await expect(page.locator('text=Done')).toBeVisible();
await expect(page.locator('.row')).toHaveCount(8);
page.close();
```

- **Selectors:** `css` (default), `text=<exact>`, `role=<role>[name="..."]`.
- **Locator:** `click`/`dblclick`/`hover`/`fill`/`type`/`press(key)`/`selectOption(v)`/`check`/`uncheck`/`focus`/`drag`/`screenshot({path})` (crops to the element's box)/`ariaSnapshot`/`textContent`/`getAttribute`/`count`/`isVisible`/`waitFor`/`nth`/`first`.
- **Page:** `getByTestId`/`evaluate`/`evaluateAsync(expr,{timeout})` (awaits a promise-valued expression; rejection → error; raw `evaluate` never awaits)/`fetchResource(path,{as:'text'|'json'|'bytes',baseUrl})` (page `fetch` against the JUCE ResourceProvider root — the way to move big native data)/`readBig`/`capabilities()` (the `hello` handshake, taken once at `connect()`; `page.caps` is the same value, `null` against a host too old to answer it)/`screenshot({path,clip})` (`clip:{x,y,w,h}` CSS px → region crop)/`ariaSnapshot()` (compact role/name tree — token-cheap inspection)/`waitForFunction(expr)`.
- **Settle primitives (no fixed sleeps):** `page.poll(expr, pred)` re-reads a small expression until `pred(value)` holds, returning the LAST value seen (a timeout surfaces as a normal assertion failure, not an exception); `page.pollStable(expr)` reads until consecutive reads settle — for values that ramp over several frames (a knob drag), so assertions see the settled value. Use these after any native round-trip instead of `sleep`.
- **Render-perf probe:** `page.measureRenderPerf({durationMs, motionSelector})` → React commits/s + rAF frame-gap `p50/p95/p99gap`/`maxGap` + refresh-relative dropped-frame counts (valid on any Hz). Canvas/Pixi/WebGL shares the main thread, so a high p99 gap IS a visible stutter; `motionSelector` reports whether matched elements actually moved (`motion`).
- **Foregrounding:** `connect({ activateHost: true })` (or `page.activate()`) raises THIS host by the pid from its `hello` (macOS) — the fix for the backgrounded-stale gotcha below, and right even when the app runs twice. `connect({ activate: '<App Name>' })` / `activateApp(name)` does it by name for hosts that report no pid.
- **Frame-rate capture:** `page.captureStream({fps,durationMs,clip})` runs a persistent SCStream (macOS 14+) writing one PNG/frame to a dir → `{dir,count,frames[]}`; frames also arrive live as `frame` events. For pixel-motion/smoothness measurement where one-shot `shot` (~9fps) is too slow.
- **Live events** (the bridge streams console/error/net/navigation/frame as they happen): `page.on(kind,fn)` (`'console'|'error'|'net'|'navigation'|'frame'|'*'`), `page.waitForResponse(url|pred)`, `page.waitForEvent(kind,pred)`, `page.replayEvents({since})` (catch up on the same socket — no backlog/stream race). Set the wait up **before** the action that triggers it. Observe-only (no interception). A `navigation` event (`data:{url,title}`) fires on every page (re)load — use it to detect that a reload wiped your injected state.
- **expect:** `toBeVisible`/`toBeHidden`/`toBeEnabled`/`toBeDisabled`/`toBeChecked`/`toHaveText`/`toContainText`/`toHaveValue`/`toHaveCount`, each also `expect(loc).not.*`; plus `expect.poll(fn).toBe(…)` (`.toEqual`/`.toBeGreaterThan`/`.toContain`/`.not`/…) for app state, e.g. over `backend()`.
- **click** dispatches a real pointer+mouse+click sequence (opens Radix/headless menus that a bare `.click()` misses). Pointer actions first scroll a target clipped by the viewport or a scroll container into view, then dispatch at a point the hit-test reached; scrollports are mapped through mirrored, rotated and skewed transforms, and an already hittable target is not scrolled. `click({force:true})` skips hit-testing and dispatches on the element itself — for a control under a decorative overlay. `click({position:{x,y}})` / `dblclick({position})` act at that point (CSS px from the top-left of the element's bounding client rect, after transforms; actionability checks that exact point). `click({button:'right'})` dispatches down/up/`contextmenu` with button 2 — page-drawn menus open, native menus never do. `fill(v,{enter:true})` presses Enter+blur so inputs that commit on Enter/blur (not on every change) persist.
- **drag** (`page.locator(sel).drag({dy:-60})`) presses on the element and moves across `document`, driving a widget's *own* drag handler — a custom knob/slider updates **for real** (its onChange fires). Mouse-only by default; `{pointer:true}` for pointer-event widgets (Radix sliders). Per-element duplicates (e.g. one knob per cached panel) make a testid non-unique — scope the selector to the visible container.
- **Large values:** `await page.readBig('JSON.stringify(window.bigState)')` gets a big string in ONE request via the host's `eval_big` op (falls back to a client-side chunk loop on older hosts) — raw `eval` stalls on returns >~100KB (see Gotchas).
- **Compositing instruments:** `page.layerDebug(true|false)` toggles the overlay borders/repaint counters; `page.layerTree()` returns the CALayer-tree text and the exported pure `parseLayerTree(text)` turns it into `[{x,y,width,height}, …]` — e.g. `parseLayerTree(await page.layerTree()).filter(l => l.width===400)` counts a specific surface's layers from a script.
- **JUCE native fns:** `await page.backend('name', ...args)` (await result) / `page.fireBackend('name', ...args)` (fire-and-forget), over the generic `__juce__invoke` bridge.
- **Action log:** `connect()` writes every action (click/fill/drag/backend/fire) to ONE file (`$WEBVIEW_DRIVER_LOG_FILE` / `connect({logFile})` / `<tmp>/webview_driver_e2e.log`) + echoes to stderr, so a live run shows progress. `page.logFile` is the path; `fileLogger(path)` is exported.
- **Typed failures:** a failed op rejects with `BridgeOpError` (exported) carrying `.code` — a `BridgeErrorCode` (`NO_WEBVIEW`/`EVAL_ERROR`/`SCREENSHOT_UNAVAILABLE`/`SCREENSHOT_FAILED`/`LAYER_UNAVAILABLE`/`AUTH_REQUIRED`/`UNKNOWN_OP`, or `'UNKNOWN'` / a newer host's own string) — plus `.message`. Branch on `e.code`, not message text.
- **Several instances:** never rely on the lowest-port default when a DAW or a second copy may be running; select with `waitForInstance` and `connect({ instance })`.
- **Assertions over app state:** `expect.poll(fn).toSatisfy(pred)` fails with the last value; `page.poll` returns the last value silently, so assert on its result.
- **Writing a test:** start each run with `await page.waitForFunction(<the page's readiness flag>)` — the DOM exists before a module script attaches its handlers, so an early `fill` can be lost. Assert the *effect* in C++ with `expect.poll(() => page.backend('getX'))`, not just the DOM. Parameters come back as float32: assert with `toSatisfy(v => Math.abs(v - 0.8) < 1e-3)`, or use exactly representable values (0.25, 0.5).
- Stays **app-agnostic** — put app-specific selectors / native-fn names / state getters in your *project* (thin wrappers over `backend`/`fireBackend`/`readBig`), never in `e2e.mjs`.

## Diagnostic techniques

- **Per-scenario jank isolation** — to prove *which specific side-effect* causes a one-shot frame hitch (a click/drag start, not a sustained stutter), don't guess: `page.evaluate` a self-contained probe that runs N reps of 4 scenarios back to back — `noop` (baseline), `suspected-effect-alone` (e.g. just a `document.body.style.cursor` write), `real-action` (the actual mousedown/click), and optionally the reverse/cleanup step — each rep recording the max gap across the next 3 `requestAnimationFrame` callbacks. If `suspected-effect-alone`'s median ≈ `real-action`'s median (both ≫ `noop`), the cause is proven in one probe run.
- **Push/event-pump aliveness** — when native calls return fast but the UI acts like nothing arrived, don't assume the backend is slow: install `window.addEventListener` on every push-channel event name *before* triggering an action, fire something cheap and known to dirty state, and check whether *any* listener fired. If none did, the delivery pump itself is dead (not the payload). The bridge's own `eval`/`backend()` calls ride the *same* `evaluateJavascript` channel as app pushes, so "bridge eval works" does not exonerate a dead push timer — only an observed push event (or the host's own stdout prints) does.

## Gotchas

- **Select by text, not index** — the DOM re-renders and indices shift: `[...document.querySelectorAll('button')].find(b=>b.innerText.trim()==='SAVE')`.
- **An `eval` result >~100KB stalls** WKWebView's `evaluateJavascript` (and head-of-line-blocks the socket → 15s timeout). Read big payloads in chunks via `e2e.mjs` `readBig`, or fetch only what you need.
- **Synthetic input is `isTrusted=false`** — only *user-gesture-gated browser APIs* are blocked (native file pickers, clipboard, fullscreen, HTML5 `dataTransfer` drag-drop). Ordinary component handlers fire fine, so a custom knob/slider drag, clicks, and typing DO work via `drag`/`click`/`fill` — don't assume "drag is impossible".
- **Backgrounded WebView reads stale/empty** — when the host window isn't on screen, `document.hidden===true` and many apps pause timers/polling/state-sync; `eval` still works but state is frozen. Connect with `connect({ activateHost: true })` (by the host pid; `connect({ activate: '<App Name>' })` on hosts without one) so the window is foregrounded before asserting.
- **`eval` can't return a Promise** — use `page.evaluateAsync(expr)` (e2e client), which awaits it with a bounded wait. An eval whose value is `undefined` (e.g. an arrow body with braces and no `return`) resolves to `undefined`; on Windows only a script of one expression statement does (a trailing `;` or comment is fine; the host does this only for a client that asks, as the 0.9 clients do), while a multi-statement script or a declaration still gives `null` (WebView2 serialises both as `null`); older hosts (0.8.x) reply on macOS and Linux with a line that is not JSON, which the client rejects at once with `unparseable bridge line`, and return `null` on Windows, so return something JSON-serializable when you need a value.
- **One driver at a time** — two clients driving the same app concurrently (a background probe plus an ad-hoc script) interleave their clicks/evals and corrupt both runs.
- **Synthetic clicks lie about click-handler cost** — frameworks that render synchronously inside *trusted* discrete events (React) defer their commit for a dispatched `.click()`, so a bridge click measuring "1ms" says nothing about the real click's cost. Verify interaction-latency work with a native inspector Timeline recording of physical clicks.
- **`eval` errors are invisible on WebView2** (a failure looks like `null`) — rely on the `logs`/error stream there.
- **`shot`** captures the window via the OS compositor, so WebGL/canvas IS included (unlike in-webview snapshots). On Windows 11 it uses Windows.Graphics.Capture and needs a compositor-capturable, non-minimized window. Linux capture is a TODO. Pass a selector (CLI) or `clip`/`locator.screenshot()` (e2e) to crop to a region — a much smaller PNG, so prefer it over full-window shots to save tokens.
- **macOS `-3801` is a permission state, not a UI bug.** `shot` needs the host app to hold Screen Recording, keyed to its code signature, so an ad-hoc Debug build loses it on every rebuild. On `-3801`: stop capturing, tell the user to grant it (and to sign builds with a stable identity), and keep verifying through DOM, bounds and `backend()` meanwhile. `ping`/`hello` succeeding says nothing about this grant. Full checklist: `docs/screen-recording.md`.

Reference in the driver's repo: `README.md` (install, integration, limits), `docs/api.md` (every export and signature), `docs/testing-guide.md` (recipes and pitfalls), `docs/e2e.md` (operational details), `docs/protocol.md` (wire protocol, discovery), `docs/screen-recording.md` (macOS capture setup), `examples/demo-plugin` (working host + test).
