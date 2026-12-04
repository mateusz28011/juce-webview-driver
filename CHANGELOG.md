# Changelog

Notable user-facing changes are recorded here. Release artifacts and complete
commit comparisons are available from the linked GitHub Releases.

## [Unreleased]

## [0.9.1] - 2026-12-04

### Fixed

- On an engine without `:modal`, a pointer action on content slotted into a
  modeless `<dialog>` that the dialog's box hides no longer lands on the shadow
  host, and a target of a modeless dialog with only a few pixels showing
  inside the box that clips it is hit there again (as in 0.8.x). A pointer
  action with a `position` on content in a scroller of such a dialog under a
  mirrored or rotated ancestor is hit, and scrolled into view, where the
  dialog is drawn, as an action without a `position` already was; only a
  scroller is scrolled for it, never a box that hides the content
  (`overflow: hidden`).
- On Windows, an `eval_big` read cut short by `connect()` again is still
  cleaned up when `connect()` is called once more before the new evaluator
  completed the cleanup. On every platform, two bridges that evaluate in the
  same page no longer delete each other's `eval_big` values.
- On Windows, an evaluator replaced or stopped on another thread while JUCE
  refuses to post to the message thread (a quit is under way) no longer
  completes its pending evals, or sends an `eval_big` cleanup to the WebView,
  from that thread. They complete on the message thread, at the latest when
  JUCE shuts down, also when several are retired on threads at once. One
  retired when no message thread will run again (a bridge stopped after JUCE
  shut down, or a release lost during the shutdown) stays held, never
  completed on another thread; when JUCE starts again in the same binary (a
  plugin loaded again), its message thread completes it.
- `connect({ instance })` with a record that has no token (a host started with
  `allowUnauthenticatedLoopback`) now authenticates as well, so a port since
  taken by a bridge that requires a token is reported as port reuse, not as a
  module older than the client.
- A pointer action with a `position` outside the element's box no longer
  scrolls containers or the window on every retry.
- Undoing a window scroll that did not move a sticky target is instant, also
  under `html { scroll-behavior: smooth }`.
- The CLI's `hello` prints the bridge's `instanceId` (or `(not reported)`), as
  the skill describes.

## [0.9.0] - 2026-12-03

### Upgrading from 0.8.x

Nothing has to change. No export, public C++ header, CMake option of the module
or protocol version (still 2) changed, and a 0.8.x client and host keep working
together. What you may notice:

- **Client and host version.** A 0.9 client against a 0.8.x host connects,
  `connect({ activateHost: true })` included, but on macOS `page.activate()`
  returns `false` and activation emits a process warning
  (`WVD_HOST_PID_UNKNOWN`), because that host reports no pid in `hello`. `waitForInstance` and `connect({ instance })` cannot
  confirm such a host and say that its module is older. Update the module in
  the host to use them. A 0.8.x client against a 0.9 host ignores the new
  `hello` and discovery-record fields.
- **Pointer actions** (`click`, `hover`, `dblclick`) scroll a target clipped by
  a nested scroll container into view and send the events to a point the
  hit-test reached, not always the centre of the element's box. As in 0.8.x, a
  descendant or an ancestor under that point counts as a hit (an ancestor only
  when no probe reaches the element itself), so a `pointer-events: none` target
  is still clicked through its parent. A pointer action whose element was
  replaced between the check and the dispatch now retries until its timeout
  instead of failing at once. The window scrolls less: 0.8.x scrolled any
  target not wholly inside the viewport to its centre; now a target that is
  partly visible and hittable is not scrolled at all, and a clipped one is
  scrolled with `nearest` first and `center` only when that is not enough.
- **`evaluate` of `undefined`.** On macOS and Linux an eval whose value is
  `undefined` used to time out (the host's reply was not JSON); a 0.9 host
  answers it, to every client, so `page.evaluate` resolves to `undefined`.
  Against a 0.8.x macOS or Linux host a 0.9 client rejects such an eval at once
  with `unparseable bridge line`. On Windows,
  where WebView2 gives `null`, telling `undefined` apart is opt-in: an `eval`
  request asks for it with `keepUndefined: true`, and the 0.9 clients
  (`page.evaluate`, the CLI) always ask. A request without it, as a 0.8.x
  client sends, still gets `null`, as from a 0.8.x host. Even when asked, a
  script that is not one expression statement keeps `null`, as the
  [known limits](docs/api.md#known-limits-on-windows-webview2) describe.
- **Windows evals.** A request that does not ask for `undefined` (every 0.8.x
  client's, and `eval_big`'s) goes to WebView2 at once, as in 0.8.x, in one
  `ExecuteScript` call, with no deadline. The evals that ask run one at a time,
  in the order sent; a WebView2 request of theirs left unanswered for 30 s
  fails its eval and the asking evals queued behind it (those never ran). The
  limit is per request: such an eval that waited in the queue, or whose
  classification takes several requests, can take longer than 30 s in all, and
  one fails after at most 30 s of a single request even when its `timeoutMs` is
  longer. It costs one `ExecuteScript` call for a plain expression (two when it
  throws or its value serialises to `null`) and up to nine for a statement
  script. WebView2 runs scripts in the order they are submitted, so the
  requests that do not ask run in the order sent among themselves; one may run
  before an asking eval sent earlier that is still queued or being classified.
  A script whose request or `timeoutMs` ran out may still run later in the
  page.
- **Page helpers** (`window.__wvd`) carry a revision, `window.__wvd.v`. A client
  that finds no revision or an older one (a 0.8.x client injected its bundle
  after a reload) injects its own again before using it. Every name the 0.8.1
  bundle defines keeps 0.8.1's code in the 0.9 bundle, so a 0.8.x client on
  the same page acts as it did alone, whichever bundle installed last. A 0.9
  client calls new names for what changed (`revealAt`, `stateAt`, `hitAt`, and
  `bufInit`, `bufAt`, `bufFree` for the `readBig` fallback), so a 0.8.x client
  that injects its bundle, even mid-read, cannot swap them out.
- **`readBig({ timeoutMs })`** bounds the whole read, not each request.
- **Discovery records and `instanceId`.** Records and `hello` carry an
  `instanceId` (random per bridge start); a record whose `instanceId` is empty
  or not a string is refused, and `connect({ instance })` throws a `TypeError`
  for it. `startedAt` always uses `.` before the milliseconds.
- **JUCE.** 9.0.6 is the tested version; JUCE 8 is still supported (CI runs the
  unit tests against 8.0.12). `-DWVD_JUCE_TAG` and `-DWVD_HOSTED_TESTS=OFF`
  only matter if you build this repository's own tests: they now include a
  hosted WebView fixture that fails, never skips, when it cannot run.

### Added

- An `eval` request may carry `keepUndefined: true` (protocol version still 2;
  older hosts ignore it). Only then does a Windows host tell a value of
  `undefined` from `null`; the 0.9 clients always send it.
- `waitForInstance(selector, { timeout, signal })` in `./shared` resolves one
  running bridge by `pid`, `label`, `processName`, `startedAt` or
  `startedAfter`, waiting for it to appear. A record counts only once the bridge
  on its port accepts its token and reports its pid in `hello`. Failures are an
  `InstanceSelectionError` with code `INSTANCE_NOT_FOUND` or `INSTANCE_AMBIGUOUS`
  (an explicit selector that matches several, listed). `connect({ instance })`
  takes a selector (with `instanceTimeout`) or a selected record, uses that
  record's port and token together, and fails when the token is refused or the
  host on that port does not report the record's pid. `connect()` without
  `instance` is unchanged.
- The `hello` reply carries the host process id (`pid`; `page.caps.pid`; the CLI
  `hello` prints it).
- Each bridge start draws a random `instanceId`, published in its discovery
  record and its `hello` reply (`page.caps.instanceId`). `waitForInstance` and
  `connect({ instance })` require it to match the record's, so a later bridge of
  the same process on the same port (another editor, possibly running without a
  token) is no longer taken for the selected one. Records from hosts older than
  `instanceId` (no such field) get the pid check only, as before; a record whose
  `instanceId` is empty or not a string is never selected, and
  `connect({ instance })` rejects it.
- `page.activate()` and `connect({ activateHost: true })` bring the host to the
  front by that pid on macOS, so the right copy of an app that runs twice is
  raised. `$WEBVIEW_DRIVER_OSASCRIPT` swaps the `osascript` binary it runs, for
  tests. `activateApp(name)` and `connect({ activate })` are unchanged.
- `page.evaluateAsync(expr, { timeout })` awaits a promise-valued expression:
  one deadline covers the whole call, a rejection surfaces as an error, and a
  timeout or reload drops the pending page-side slot; a slot whose client
  disconnected is dropped by a page timer once nobody polls it for its lease
  (the call's timeout plus 5 s, at least 10 s). `page.evaluate` is unchanged.
- `page.fetchResource(path, { as, baseUrl })` reads text, JSON or bytes with the
  page's `fetch`, by default from the JUCE ResourceProvider root
  (`juce://juce.backend/` on macOS and Linux, `https://juce.backend/` on Windows);
  an absolute URL needs no root.
- `locator.click({ button: 'right', position })` and
  `locator.dblclick({ position })`. A position is in CSS px from the top-left of
  the element's bounding client rect; actionability hit-tests that exact point
  and the events are dispatched there. The right button dispatches the DOM
  `contextmenu` sequence; native menus stay out of reach.
- `docs/api.md`, a reference of the whole public API, and
  `docs/testing-guide.md`, recipes and pitfalls for testing a JUCE WebView
  plugin. Both ship in the npm package.
- `examples/node-test`: a `node:test` live run that fails when a required run
  executed no test. It counts leaf cases that ran, takes pass or fail from the
  `node:test` run summary, and has a `--timeout` that also stops its workers.
  The files run in a supervised child whose process group the workers join; on
  timeout or a signal to the runner the group gets SIGTERM, then SIGKILL after
  `LIVE_KILL_GRACE_MS` (default 5 s), and the run fails unless it empties (on
  Windows, `taskkill /T /F`). The shutdown needs no process listing and does
  not wait for the test stream. On a Node release without a run summary it
  uses the failures it saw.
- Pointer actions start over within their timeout when the element was replaced
  between the actionability check and the dispatch, as they already did for a
  covered hit point.

### Changed

- The decimal-comma `startedAt` case in `tests/Test_WebViewDriver.cpp` carries
  the hidden tag `[.locale]`, so a project that compiles the file into its own
  suite does not need that locale; this repo's ctest runs it explicitly.
- The C++ test build includes the hosted WebView fixture by default and never
  skips it: a missing WebView2 SDK or `node` fails the configure step, and a
  missing display or WebView fails the test. Configure with `-DWVD_HOSTED_TESTS=OFF` to
  build and run the unit tests only (it replaces `WVD_HOSTED_TESTS_REQUIRED`).
- The tests and the demo plugin fetch JUCE 9.0.6 (was 9.0.4); the module is
  verified with 9.0.6. JUCE 8 remains supported: CI builds and runs the unit
  tests against 8.0.12.
- `readBig({ timeoutMs })` now bounds the whole read, every slice and helper
  re-injection included, and the chunked fallback buffer has a lease, so a
  client that disconnects mid-read does not leave it in the page. The lease is
  `timeoutMs` plus 5 s, or the 15 s request timeout plus 5 s without one.

### Fixed

- Scroll containers under mirrored (`scaleX(-1)`), rotated or skewed 2D
  transforms clip on the side they are drawn on: their scrollport is mapped
  through the composed transform, and the hit point must lie inside it. A
  target outside that quad but inside its bounding box is scrolled in, and a
  positioned reveal scrolls such a container in its own direction. A
  `getBoxQuads` quad is used only when it spans the whole box, and transforms
  on box-less ancestors (`display: contents`, inline wrappers) are skipped.
  Perspective and 3D transforms are flattened.
- A pointer action no longer scrolls containers for a target that is already
  hittable though partly clipped, no longer scrolls the window for a fixed
  target, and undoes a window scroll that did not move a stuck sticky target.
  A fixed target whose containing block is a transformed `<html>` or `<body>`
  scrolls with the document, so a positioned action does scroll the window to
  reveal it.
- An action without a position finds a small visible corner of a target in a
  rotated or skewed scrollport (a few pixels in a 45deg one): after its
  earlier probes (centre, quarter points, grid), which keep their order, the
  hit-test probes the visible polygon's centre and the points halfway to each
  vertex.
- `examples/node-test`: when the inner runner crashes or is killed, its
  workers are stopped on POSIX with the same bounded shutdown as a timeout
  before its exit status is passed on (on Windows they can outlive it).
- A locator wait that times out after a retried dispatch reports the timeout it
  was given, not the time that was left.
- `evaluateAsync` and `fetchResource` no longer lose a live call when the page
  is busy for longer than 10 s between polls or the expression blocks
  synchronously; a lost slot reports `slot lost: page reloaded, or not polled
  within the lease`.
- `page.activate()` and `connect({ activateHost: true })` no longer fail
  against a host whose module is older than this client (0.8.x reports no pid
  in `hello`): activation is skipped with a process warning
  (`WVD_HOST_PID_UNKNOWN`) and `connect()` succeeds. `connect({ instance })`
  and `waitForInstance` still cannot confirm such a host, and now say that its
  module is older and must be upgraded.
- `startedAt` in the discovery record uses a `.` before the milliseconds under
  a decimal-comma C locale, and `startedAfter` accepts records from modules
  that wrote a comma.
- Links from the shipped docs to files outside the npm package point at GitHub.
- A modal `<dialog>`, an open popover or the fullscreen element inside a
  transformed (or `contain`, `container-type`) box with `overflow` clipping is
  hittable again, as in 0.8.1: it is drawn in the top layer, so no ancestor
  clips or transforms it, and pointer actions no longer time out on it. Its
  own overflow still clips its content. An engine without `:modal` cannot
  tell a modal `<dialog>` from a modeless one, so there every open `<dialog>`
  counts as top layer: a modal one is reachable wherever any part of it shows.
  The hit-test still decides what is clicked, and an ancestor outside such a
  dialog never counts as a hit, so content of a modeless dialog that its
  ancestors hide gets no event (nor does the box hiding it); the action waits
  until its timeout, and that content is not scrolled into view.
- A 0.9 client no longer calls helpers missing from a 0.8.x helper bundle that
  another client injected after a reload: it injects its own first.
- On Windows, a finished eval no longer keeps its callback and script (for
  `eval_big`, the result read so far) alive until its 30 s deadline. When
  `connect()` replaces the evaluator, the evals it still owes (an `eval_big`
  included) fail at once with `evaluator replaced` instead of never being
  answered, and a late WebView2 answer to one of them dispatches nothing. When
  the bridge stops, the connections close first; the evaluator's work is
  dropped the same way. Both hold when `connect()` or `stop()` runs off the
  message thread: the evaluator is retired before the call returns, and no
  request reaches its WebView after that; what it owed is failed, and it is
  released, on the message thread. An `eval_big` read that `connect()` cuts
  short frees its value in the page through the new evaluator, which after a
  reconnect talks to the same page. When the bridge stops mid-read, or the new
  evaluator serves another page, the value stays in the page until it
  navigates, as in 0.8.1. A read is never cut off for pausing between chunks.
- `eval_big` (so `readBig` on a host that has it) evaluates the expression in
  a function of its own that declares nothing: page globals named `v`, `s` or
  `g` are no longer shadowed by the host's helper function. As in 0.8.1 the
  expression still runs inside a function (`arguments` is empty, `new.target`
  is `undefined`, a direct `eval`'s `var` stays local).

- Debug builds that call `webview_driver::withCapture` no longer trip JUCE's
  ASCII-only `juce::String` assertion at launch: the capture script and the
  driver's `DBG` messages are plain ASCII, and the script is read as UTF-8
  (#24).
- Locator pointer actions (`click`, `hover`, `dblclick`) now reveal a target
  clipped by a nested scroll container, not only one outside the window, and
  dispatch the events at a point the hit-test reached instead of the element's
  centre. The hit-test only probes the part of the element that its scroll
  containers show (their scrollports, following the containing-block chain of
  fixed and absolute elements and slotted content), so a clipped row no longer
  counts as clickable because its container sits under the point. As before,
  the element, a descendant or an ancestor under a probed point counts as hit
  (a `pointer-events: none` target is hit through its parent); an ancestor
  only when no probe reaches the element itself. If the target
  stops being hittable between the check and the dispatch, the action waits
  and retries; `force` still dispatches on the element directly. Read-only
  calls never scroll.
- `eval` of an expression whose value is `undefined` no longer hangs until the
  request times out: the host omits `result` from the reply, so
  `page.evaluate` resolves to `undefined`. On Windows, where WebView2
  serialises a top-level `undefined` as `null`, this holds for a request that
  asks for it (`keepUndefined: true`; the 0.9 clients do; any other request
  keeps `null`) and a script that is one expression statement, with or without a trailing `;` and comments
  (HTML-like `<!--` and `-->` ones included), after any ECMAScript whitespace
  (`void 0`, `void 0; // done;`, `--n, void 0`, `f(";//"); // c`,
  `ok ? void 0 : f()`). The script still runs once and whole (only the
  whitespace and comments after its own `;` are left out), as a script of the
  page, in the order evaluations were sent, and works under a CSP without
  `'unsafe-eval'`. A script of several statements or a
  declaration (`var x = 1; void 0`) still resolves to `null` there. The Windows
  host now runs the evals that ask for `undefined` one at a time (any other
  request goes to WebView2 at once): a request that asks for `undefined` takes
  one WebView2 `ExecuteScript` call for a plain expression (two when it throws
  or its value serialises to `null`), up to nine for a statement script; any
  other request takes one. A request unanswered for 30 s fails its eval and the
  evals queued behind it, and later evals run as usual. See [Known limits on Windows](docs/api.md#known-limits-on-windows-webview2).

## [0.8.1] - 2026-10-13

### Fixed

- GitHub Releases created by the release script now carry the title `vX.Y.Z`
  instead of an empty title.

## [0.8.0] - 2026-10-13

### Added

- `examples/demo-plugin`: a minimal JUCE 9 WebView plugin with an end-to-end test
  that drives its slider, checks the C++ parameter both ways, and screenshots a
  WebGL meter. On macOS it can re-sign each build with a stable local identity
  (`LOCAL_CODESIGN_IDENTITY`) so the Screen Recording grant survives rebuilds.
- The module builds against JUCE 9 (verified with 9.0.4); JUCE 8 remains supported.

### Changed

- **Breaking:** the project is renamed from `juce-webview-agent-bridge` to
  `juce-webview-driver`. Module, clients and discovery files change together, so
  host and client must both be upgraded:
  - npm package and CLI: `juce-webview-agent-bridge` → `juce-webview-driver`;
    `tools/web-agent.mjs` → `tools/webview-driver.mjs`.
  - JUCE module: `juce_webview_agent_bridge` → `juce_webview_driver` (directory,
    module ID, header, `FetchContent` name).
  - C++: `web_agent::WebAgentBridge` → `webview_driver::WebViewDriver`;
    `WEB_AGENT_BRIDGE_ENABLED` / `WEB_AGENT_BRIDGE_VERSION` →
    `WEBVIEW_DRIVER_ENABLED` / `WEBVIEW_DRIVER_VERSION`.
  - Discovery: `~/.web_agent_bridge.json` and `~/.web_agent_bridge.d/` →
    `~/.juce_webview_driver.json` and `~/.juce_webview_driver.d/`.
  - Environment: `WEB_AGENT_PORT` / `WEB_AGENT_TOKEN` / `WAE_LOG_FILE` →
    `WEBVIEW_DRIVER_PORT` / `WEBVIEW_DRIVER_TOKEN` / `WEBVIEW_DRIVER_LOG_FILE`.
  - Page globals: `window.__webAgent*` → `window.__webviewDriver*`;
    `window.__wae` → `window.__wvd`; `Session.evalWae` → `Session.evalWvd`.

## [0.7.0] - 2026-09-25

### Added

- A successful `shot_stream` reply may carry a `warning` string (e.g. the stream
  stopped with an error after frames were written); `ok:true` replies never carry
  `error`.
- Fetch sink events carry `bodyOmitted: "event-stream" | "too-large"` when the
  response body was skipped instead of buffered.
- `onJsonLines` accepts an optional `{ onError, maxLineLength }` argument; new
  `MAX_JSON_LINE`, `JsonLineError`, and `JsonLinesOptions` exports.

### Changed

- Replies and sink frames are written by a per-connection write thread instead of
  the message thread. A client that accepts no bytes for 5 s is disconnected, and
  `setSinkLimits(queueMax)` now bounds each connection's backlog.
- `hello.ops` lists `shot_stream` only when a stream function is bound (by
  `connect()` on macOS, or by the embedder) and, on macOS, the OS is 14+; otherwise
  the op replies `SCREENSHOT_UNAVAILABLE`.
- Unknown-op replies echo the requested `op` instead of `"eval"`.
- `layerdebug` / `layertree` act only on the WebView bound by `connect()`, not on
  other WebViews in its window or the process, and report `LAYER_UNAVAILABLE`
  without one.
- `eval_big` and the `readBig` fallback share one value conversion: `undefined` /
  `null` → `''`, strings as-is, anything else `JSON.stringify`'d. `code` is wrapped
  as an expression, so a trailing `// comment` no longer breaks it.
- The CLI exits non-zero when a command fails (no pong, no element, op error, `logs`
  auth rejection or a host closing the stream before acknowledging auth) and 2 on
  usage errors, printing `error: …` to stderr.
- The CLI authenticates each connection with its own `{"op":"auth"}` line instead of
  adding the token to the request.
- The e2e client re-injects its page helpers automatically after a page reload.

### Fixed

- A client that stopped reading could hang the host's message thread or `stop()`.
- Windows: large replies were truncated and the connection dropped on a partial send.
- `eval_big` leaked each result, concurrent `eval_big` / `readBig` calls could mix
  each other's data, a chunk boundary could split an emoji, and a short chunk
  returned truncated output as success.
- CLI output over 64 KB was cut off when stdout was a pipe (macOS).
- `click` / `hover` / `dblclick` timed out on elements outside the viewport; they
  now scroll them into view first.
- `poll`, `pollStable`, and `readBig` rejected expressions such as `a || b`.
- Requests after the connection closed, and `waitForEvent` / `waitForResponse` /
  `captureStream` during a close, waited for the full timeout instead of failing.
- `--port` / `connect({ port })` could pick another instance's token, and discovery
  preferred stale records left by crashed hosts.
- `text=` selectors matched wrapper elements; `toHaveText` / `toHaveValue` with a
  `/g` or `/y` RegExp alternated between pass and fail; `type()` threw on numbers;
  locator waits overran their timeout on a stalled host; `drag` could leave the mouse
  pressed; `getByTestId` broke on quotes; `press()` sent the key as `code`.
- Capture script: reused XHRs emitted duplicate `net` events, subclasses of
  `WebSocket` / `EventSource` lost their methods, and streaming fetch responses were
  buffered without bound.
- `shot_stream` counted frames whose PNG failed to write; `stop()` now cancels active
  streams and waits for in-flight captures.
- Windows screenshots copy pixels by row and run at most two captures at once.

### Security

- The session token comes from the OS CSPRNG and is compared in constant time; a
  connection is closed after 3 failed auth attempts or 5 s without authenticating.
- Before auth, a line over 4 KB is parsed only if it carries the valid session
  token (checked without parsing); any other oversized unauthenticated line closes
  the connection. JSON nested deeper than 64 levels is rejected before parsing
  (previously a stack overflow could crash the host).
- Discovery files are created `0600` atomically, with no world-readable window, and
  `stop()` no longer deletes a discovery file another instance has overwritten.

## [0.6.0] - 2026-07-21

### Added

- New `shot_stream` op captures the host window at frame rate to a directory of
  PNGs via a persistent ScreenCaptureKit stream (macOS 14+), for measuring pixel
  motion / animation smoothness where the one-shot `shot` (~9 fps) is too slow. Each
  frame is announced as a `frame` sink event and the reply carries the count;
  `page.captureStream({fps, durationMs, clip})` drives it. Windows/Linux report it
  as unavailable for now (a follow-up).
- New `eval_big` op returns a large eval result in a single request. WKWebView's
  `evaluateJavascript` stalls on >~100KB single returns, so the host stringifies the
  value into a page global and reassembles it from sub-threshold slices itself —
  moving the chunk loop off the client (which used N synchronous socket round-trips).
  `page.readBig()` uses it automatically when the host advertises it, falling back to
  the old client-side chunk loop on older hosts.
- The sink stream now emits a `navigation` event (`data: {url, title}`) on every
  page (re)load, so a client can detect that a reload wiped its injected state
  (recorders, hooks, page globals) instead of the reload passing silently — the
  failure that otherwise looks exactly like "nothing happened". Consume it with
  `page.on('navigation')` / `page.waitForEvent('navigation')`, or the `logs` stream.
- `withCapture()` now takes a `CaptureOptions` argument selecting which page hooks
  the injected script installs — console, errors, resource timing, fetch, XHR,
  WebSocket, EventSource, and sendBeacon (all on by default) — so a host page whose
  own instrumentation collides with one of them can disable just that hook.
- Discovery records now carry instance identity — `pid`, `processName`,
  `startedAt`, and an optional `label` set via `setInstanceLabel()` — so several
  copies of the same plugin in a host can be told apart instead of guessing from
  the port. The npm client exports `listInstances()`, and `web-agent instances`
  lists every running bridge (port, label, process, pid) without connecting.
- `setMaxConnections()` caps simultaneously-connected clients (default 16; one
  blocking read thread runs per client), so a local process can no longer exhaust
  host threads by opening many connections — beyond the cap a connection is
  accepted and immediately closed. `setSinkLimits()` makes the sink broadcast
  queue and `sink_replay` history bounds tunable instead of compile-time constants.

### Changed

- **Breaking (protocol 2):** op-reply errors are now a structured object,
  `error: { code, message, details? }`, instead of a plain `error` string. `code`
  is a stable machine-readable enum (`AUTH_REQUIRED`, `UNKNOWN_OP`, `NO_WEBVIEW`,
  `EVAL_ERROR`, `SCREENSHOT_UNAVAILABLE`, `SCREENSHOT_FAILED`, `LAYER_UNAVAILABLE`)
  so clients branch on the error type instead of matching message text. The bridge
  advertises `protocolVersion: 2`; the npm clients now throw an exported
  `BridgeOpError` carrying `.code`. Sink `error` events are unaffected.
- GitHub Release notes are now filled automatically from the released
  `CHANGELOG.md` section (plus the comparison link) instead of GitHub's raw
  commit list, so the changelog is the single source of truth for release notes
  and there is no hand-written release body to drift or forget.

### Fixed

- A socket write larger than the OS send buffer (~150 KB) was truncated: the
  non-blocking send returned `EAGAIN` and the writer treated it as a dead peer.
  It now waits for the socket to drain and retries, so large op replies (e.g.
  `eval_big`) arrive intact. Small replies were never affected.

### Security

- The bridge now fails **closed** when it cannot publish the session token (its
  discovery file is unwritable): `start()` refuses to run and returns 0 instead
  of silently disabling authentication and accepting any loopback client — the
  old fail-open default was unsafe for a tool that executes arbitrary JavaScript.
  An embedder can opt back into an open, tokenless bridge with the new
  `start(..., allowUnauthenticatedLoopback: true)` argument.

## [0.5.2] - 2026-07-21

### Fixed

- The bridge no longer crashes the host process with `SIGPIPE` (exit 141) when a
  client disconnects while the bridge is writing to it — e.g. an agent that tears
  the socket down during a page reload. Writes to accepted client sockets now
  suppress `SIGPIPE` per socket (`SO_NOSIGPIPE` on macOS/BSD, `MSG_NOSIGNAL` on
  Linux) without touching the host process's global signal disposition, and a
  broken write reaps the connection instead of retrying it. Windows was
  unaffected.

## [0.5.1] - 2026-07-19

### Fixed

- The error raised when the host's module lacks a required op no longer tells
  you to bump a `FetchContent` `GIT_TAG`. Projects that embed the module as a
  git submodule or a vendored copy have no such pin, so the advice sent them
  looking for something their build does not contain.
- `scripts/release.sh` now refuses to release until `CHANGELOG.md` documents the
  version being released, checked before it modifies anything. v0.5.0 shipped
  with its entries still under `[Unreleased]` and comparison links pointing at
  the previous release; every other release step was already self-verifying.
  The release runbook is now written up in `docs/releasing.md`.

## [0.5.0] - 2026-07-19

### Added

- The `hello` reply now reports `moduleVersion`, the version of the C++ module
  the host embeds. `protocolVersion` only moves on a breaking change, so it
  could not identify a plugin built against an older module pin.
- Both clients now negotiate capabilities against the `hello` handshake. An API
  that needs an op the host does not provide fails immediately with an error
  naming the host module version, the client version, and the fix (bump the
  plugin's `GIT_TAG` and rebuild) instead of the host's bare `unknown op`.
  Connecting to a host that advertises a newer protocol major now fails outright
  rather than misbehaving later.

### Fixed

- `page.replayEvents()` now surfaces a failed `sink_replay` reply as an error
  instead of silently resolving with an undefined count.
- `connect()` now fails when the host rejects the page-helper injection, instead
  of returning a session whose every locator then failed for unclear reasons.
  A failed authentication also surfaces here rather than passing silently.
- `connect()` no longer leaves the connection open when initialization fails.

### Changed

- The CLI performs the handshake once per run, so a host advertising a newer
  protocol major is refused before the command runs rather than part-way through.
  `ping` and `hello` are exempt: they are the diagnostics you need in order to
  see a version mismatch at all.
- `page.capabilities()` returns the handshake taken during `connect()` (it
  cannot change within a connection) instead of issuing a second `hello`.
  `page.caps` exposes the same value, or `null` against a host too old to answer
  the handshake — in which case every capability guard stands down, so existing
  setups keep working unchanged.

## [0.4.0] - 2026-07-18

### Added

- Added a maintained project changelog and repository social preview.

### Changed

- Improved the npm package description and search keywords.
- Raised the supported Node.js floor from the end-of-life Node 18 to Node 22;
  CI now covers the supported Node 22 and 24 LTS lines.
- Added npm version and license badges to the README.

## [0.3.1] - 2026-07-18

### Changed

- Replaced long-lived npm publishing tokens with Trusted Publishing through
  GitHub Actions OIDC.
- Updated the official GitHub Actions to their Node 24-compatible releases.

There are no package API changes in this release.

## [0.3.0] - 2026-07-18

### Added

- Published the zero-runtime-dependency Node client as
  `juce-webview-agent-bridge`.
- Added strict TypeScript sources and declarations for the Playwright-shaped E2E
  API, shared discovery helpers, and CLI.
- Added package smoke tests covering clean installation, imports, declarations,
  and the canonical `npx juce-webview-agent-bridge` command.
- Added the root CMake entry point for JUCE consumers using `FetchContent`.
- Added the manually triggered, fully tested GitHub and npm release workflow.

## [0.2.2] - 2026-07-17

### Fixed

- Kept the native Windows screenshot backend compatible with the documented
  C++17 minimum when recent MSVC libraries include C++/WinRT coroutine headers.

## [0.2.1] - 2026-07-17

### Added

- Added native Windows 11 screenshots using Windows Graphics Capture and D3D11.
- Added full-window and selector-based captures with DPI-aware cropping.
- Advertised Windows screenshot support through the `hello` handshake.

## [0.2.0] - 2026-07-16

### Added

- Added the macOS `layerdebug` op and `page.layerDebug()` for WebKit compositing
  overlays.
- Added the macOS `layertree` op and `page.layerTree()` for programmatic CALayer
  inspection.
- Added `parseLayerTree()` for extracting layer geometry from tree dumps.

### Changed

- Expanded CI to require the C++ suite on Windows and Linux.
- Split detailed E2E and protocol documentation out of the README.

## [0.1.0] - 2026-07-13

### Added

- Initial debug-only JUCE WebView bridge with loopback discovery and session
  authentication.
- JavaScript evaluation, DOM interaction, console/error/network capture, event
  replay, and native macOS screenshots.
- Zero-dependency CLI, Playwright-shaped E2E client, agent skill, and standalone
  JavaScript and C++ test suites.

[Unreleased]: https://github.com/mateusz28011/juce-webview-driver/compare/v0.9.1...HEAD
[0.9.1]: https://github.com/mateusz28011/juce-webview-driver/releases/tag/v0.9.1
[0.9.0]: https://github.com/mateusz28011/juce-webview-driver/releases/tag/v0.9.0
[0.8.1]: https://github.com/mateusz28011/juce-webview-driver/releases/tag/v0.8.1
[0.8.0]: https://github.com/mateusz28011/juce-webview-driver/releases/tag/v0.8.0
[0.7.0]: https://github.com/mateusz28011/juce-webview-driver/releases/tag/v0.7.0
[0.6.0]: https://github.com/mateusz28011/juce-webview-driver/releases/tag/v0.6.0
[0.5.2]: https://github.com/mateusz28011/juce-webview-driver/releases/tag/v0.5.2
[0.5.1]: https://github.com/mateusz28011/juce-webview-driver/releases/tag/v0.5.1
[0.5.0]: https://github.com/mateusz28011/juce-webview-driver/releases/tag/v0.5.0
[0.4.0]: https://github.com/mateusz28011/juce-webview-driver/releases/tag/v0.4.0
[0.3.1]: https://github.com/mateusz28011/juce-webview-driver/releases/tag/v0.3.1
[0.3.0]: https://github.com/mateusz28011/juce-webview-driver/releases/tag/v0.3.0
[0.2.2]: https://github.com/mateusz28011/juce-webview-driver/releases/tag/v0.2.2
[0.2.1]: https://github.com/mateusz28011/juce-webview-driver/releases/tag/v0.2.1
[0.2.0]: https://github.com/mateusz28011/juce-webview-driver/releases/tag/v0.2.0
[0.1.0]: https://github.com/mateusz28011/juce-webview-driver/releases/tag/v0.1.0
