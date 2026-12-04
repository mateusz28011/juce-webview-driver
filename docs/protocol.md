# Wire protocol, discovery & auth

The full contract between the host module and any client (the bundled ones or
your own). Consumed by third parties — changes are additive only; breaking
changes bump `protocolVersion` (see [CONTRIBUTING.md](https://github.com/mateusz28011/juce-webview-driver/blob/main/CONTRIBUTING.md)).

## Discovery & auth

On `start()` the host binds `127.0.0.1:8930` (scanning up to 8 ports on collision) and
writes the discovery record to **`~/.juce_webview_driver.json`** (deleted on
stop), `0600` so the plaintext token stays owner-only. It also registers a
per-instance file **`~/.juce_webview_driver.d/<port>.json`**, so several hosts (e.g.
multiple plugin instances in a DAW) don't clobber each other in the single legacy
file. The record is `{port, token, pid, processName, startedAt, instanceId, label?}`: beyond the
`port`/`token` needed to connect, it carries identity so a user can tell several
copies of the same plugin apart — `pid`/`processName`/`startedAt` are module-derived,
`label` is whatever the embedder passed to `setInstanceLabel()`. `instanceId` is 32 random
hex characters drawn at each `start()`, so a later bridge of the same process on the
same port (another editor) can be told from the one a client selected, even when it
runs without a token. `startedAt` is ISO-8601 with milliseconds and a `.` whatever the
host's C locale (modules before it could write a decimal comma). The client enumerates
that directory and picks the requested `--port` (or the lowest), falling back to the
legacy file for an older single-instance host; `juce-webview-driver instances` prints the full
list without connecting. The client reads it automatically — no need to know the port. A random
**session token** is required: a connection must present it (in any message, e.g.
`{"op":"auth","token":"…"}`) before any op runs or before it receives the sink
stream. The bundled client handles this transparently. (If the host can't publish the
token — its discovery file is unwritable — it fails **closed** by default: `start()`
refuses to run and returns 0, rather than accepting unauthenticated clients. An
embedder can opt into an open, tokenless loopback bridge with
`start(..., allowUnauthenticatedLoopback: true)`.)

**Auth hardening**, so a stray or hostile loopback connection can't sit around
consuming resources: a connection that doesn't authenticate within **~5 seconds**
is closed; **3 failed auth attempts** close the connection; a pre-auth line over
**~4 KB** is parsed only if it carries the valid `token` as a top-level string
member (checked before parsing) — any other oversized unauthenticated line closes
the connection; and JSON nesting deeper than **64 levels** is rejected. Only the
auth deadline, failure count, and 4 KB rule stop applying once a connection is
authenticated.

## Ops

Newline-delimited JSON over TCP. Requests carry an `id`; replies echo it. Until the
connection is authenticated, every request carries `token` — or, as the bundled
clients do, the client first sends a small `{"op":"auth","token":"…"}` line and then
its requests without it. Either works for any request size (see the pre-auth line
rule above). A client that sends its requests and then half-closes its side (e.g.
`nc -N`) still receives the replies: the host keeps the connection open for up to
~30 s (longer for a running `shot_stream`) while replies are outstanding.

| Request | Reply |
|---|---|
| `{"op":"auth","token"?:"…"}` | `{"op":"auth","ok":bool,"error"?}` — `token` is optional: without it, a host started with `allowUnauthenticatedLoopback` (no token) replies `ok`, and one that requires a token replies with error code `AUTH_REQUIRED` (as the bundled client's `connect({ instance })` does for a record without a token) |
| `{"id","op":"eval","code":"…","keepUndefined"?:true}` | `{"id","op":"eval","ok":bool,"result"?,"error"?}` — a successful eval whose value is `undefined` carries no `result` (clients read it as `undefined`); every other value, `null` included, is in `result`. On Windows, where WebView2's `ExecuteScript` serialises a top-level `undefined` as `null`, the host recovers `undefined` only for a request with `"keepUndefined":true` (since 0.9; older hosts ignore the field) and a script of one expression statement (a trailing `;` or comment is fine); a script of several statements or a declaration still arrives as `"result":null`. A request without the field runs its script as written, in one `ExecuteScript` call, and gets `"result":null` for `undefined`, as from a 0.8.x host. The Windows host submits a request without the field to WebView2 at once, as a 0.8.x host does, with no deadline. It runs the requests with the field one at a time, in arrival order; such an eval whose WebView2 request is unanswered for 30 s fails, with the ones with the field queued behind it (the limit is per request). WebView2 runs scripts in the order they are submitted, so requests without the field run in arrival order among themselves; one may run before a request with the field that arrived earlier and is still queued or being classified. The evals the host's evaluator still owes when it is replaced (`connect()` again) fail with `evaluator replaced`; when the bridge stops, the connections close first. |
| `{"id","op":"eval_big","code":"…"}` | `{"id","op":"eval_big","ok",result?,"error"?}` — like `eval` but for large results: the host stringifies the value into a page global and reassembles it from sub-threshold slices, so a >~100KB result doesn't stall WKWebView. One request instead of a client chunk-poll loop. `code` must be an **expression** (its value is what gets captured), not a statement or a block. The captured value is converted before being reassembled: `undefined`/`null` become `''`; a `string` is used as-is; anything else is `JSON.stringify`'d. The expression is evaluated inside a function with no parameters and no bindings of its own, as in 0.8.1 (`arguments` is empty, `new.target` is `undefined`, a direct `eval`'s `var` stays local), so no name of the host's helper shadows a page global. The host keeps the string in a page global between chunk reads, with no time limit, and deletes it after the last chunk or on an error; when the evaluator is replaced mid-read (`connect()` again) it deletes it through the new evaluator (or the next one, if that one is replaced before it completes the deletion), and when the bridge stops mid-read it stays until the page navigates. |
| `{"id","op":"shot","path"?,"rect"?}` | `{"id","op":"shot","ok",path,"error"?}` (PNG written by the host; `rect`={x,y,w,h} CSS px crops to a region) |
| `{"id","op":"shot_stream","dir"?,"fps"?,"durationMs"?,"rect"?}` | `{"id","op":"shot_stream","ok",dir,count,"warning"?,"error"?}` — frame-rate capture: writes one PNG per frame into `dir` for `durationMs` at ~`fps`, streaming each as a `frame` sink event; the reply carries the final `count`. Persistent SCStream, **macOS 14+ only** — on other platforms the op is not advertised in `hello.ops` and a request for it replies `SCREENSHOT_UNAVAILABLE`. `rect` crops like `shot`. |
| `{"id","op":"bounds"}` | `{"id","op":"bounds","ok",x,y,w,h}` (screen coords) |
| `{"id","op":"ping"}` | `{"id","op":"ping","ok":true}` |
| `{"id","op":"hello"}` | `{"id","op":"hello","ok",protocolVersion,moduleVersion,pid,instanceId,ops[],platform,screenshotAvailable,authRequired}` — `moduleVersion` is the host's C++ module version; `pid` is the host process id and `instanceId` the bridge's random per-start id, the same as in its discovery record (each absent on hosts predating it) |
| `{"id","op":"layerdebug","enabled"?}` | `{"id","op":"layerdebug","ok",enabled,"error"?}` — toggles WebKit compositing debug overlays (layer borders + repaint counters) on the WKWebView bound by `connect()` (not other WebViews in its window) via WKPreferences SPI; macOS only, Debug-only module. Overlays render into the window, so `shot` captures them. |
| `{"id","op":"layertree"}` | `{"id","op":"layertree","ok","text"?,"error"?}` — dumps the first WKWebView's UI-process (remote) CALayer tree as text via the `_caLayerTreeAsText` SPI: a programmatic compositing-layer census (count + geometry) with no screenshot needed; macOS only. |
| `{"id","op":"sink_replay","since"?}` | re-sends buffered `sink` frames with `seq` > `since`, then `{"id","op":"sink_replay","ok",count}` |

Each `"error"?` above is the object defined in **Errors** below — since protocol 2 it is
no longer a bare string. A **successful** reply (`"ok":true`) never carries an `error`
field; `shot_stream` is the one op that may additionally carry a `warning` field on a
success reply — set when frames were written but stopping the capture stream then
reported an error — an additive field, not a failure signal.

An unrecognized `op` replies `{"id","op":<the requested op>,"ok":false,"error":{"code":"UNKNOWN_OP",…}}` —
the reply echoes back whatever op was requested, not a fixed op name, so a client can
still correlate the failure with the request it sent.

`shot` and `shot_stream` write PNGs to a client-supplied `path`/`dir`. The
authenticated client can write files anywhere the host process has write access —
loopback + token is the trust boundary, not the destination path.

## Errors

A failed op reply (`"ok":false`) carries a structured `error` object, so clients branch
on a stable code instead of matching message text:

```json
{ "id": 7, "op": "eval", "ok": false,
  "error": { "code": "EVAL_ERROR", "message": "ReferenceError: x is not defined", "details"?: {} } }
```

`code` is a stable machine-readable enum; `message` is human-readable; `details` is
optional. Current codes: `AUTH_REQUIRED`, `UNKNOWN_OP`, `NO_WEBVIEW`, `EVAL_ERROR`,
`SCREENSHOT_UNAVAILABLE`, `SCREENSHOT_FAILED`, `LAYER_UNAVAILABLE`. The set grows
additively; treat an unknown code as a generic failure. This is the **op-reply** error
shape only — the sink `error` event kind (streamed page console/uncaught errors) is
unrelated and keeps its own `data` shape.

> **protocolVersion 2** introduced this object shape. In protocol 1, `error` was a
> plain string; that was a breaking wire change, hence the major bump.

## Version negotiation

The client and the host module version independently — a plugin pins a module
tag at build time, while the test host installs a client from npm — so equal
versions are not the goal and are not required. `hello` carries both halves of
the negotiation, with different jobs:

- **`ops`** is the capability list and the check that matters. It grows
  additively, so an older client against a newer host is fine by design. A
  client needing an op absent from this list should fail with a message naming
  `moduleVersion` and its own version, since the cause is a stale module pin in
  the host's build, not a client bug.
- **`protocolVersion`** is the coarse tripwire, moved ONLY by a breaking
  revision. A host advertising a higher one than the client knows is a host the
  client cannot speak to; refuse the connection rather than fail later.

A host too old to answer `hello` reports no capabilities at all. Treat that as
"unknown", not "unsupported", and leave the guards off — it must keep working.

## Sink stream

Unsolicited stream events: `{"op":"sink","seq":N,"event":{kind:"console"|"error"|"net"|"navigation"|"frame", t, data}}`.
`seq` is a monotonic per-host counter — clients dedup by it and detect gaps; a freshly
connected client can `sink_replay` (since a seq) to catch up on the **same** socket
instead of racing a page-backlog read against opening the stream.
A `navigation` event (`data: {url, title}`) fires whenever the page (re)loads — the
capture script re-injects at document-start and announces it — so a client can tell
that its injected state (recorders, hooks, page globals) was wiped instead of the
reload passing silently. Fires on the first load too.
A `frame` event (`data: {path, w, h}`) fires per captured frame during a `shot_stream`
run — the PNG path plus its pixel size.
For `net`, `data.kind` is one of `fetch` / `xhr` / `ws` / `sse` / `beacon` / `timing`;
request/response bodies + headers (and WS/SSE frame bodies) are only included while
response-body capture is armed (`capture on`). Sink events are fanned out to
per-connection outbound queues drained by each connection's write thread (never the
message/GUI thread); a client that stops reading is disconnected after 5 s without
progress, and a connection that falls `queueMax` frames behind drops its oldest
undelivered sink frames.
