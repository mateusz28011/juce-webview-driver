import type { Socket } from 'node:net';
export interface Discovery {
    port?: number;
    token?: string;
    /** Instance identity (added by the host so several copies of the same plugin can
     *  be told apart). `pid`/`processName`/`startedAt` are module-derived; `label` is
     *  whatever the embedder set via setInstanceLabel(). All absent on older hosts. */
    pid?: number;
    processName?: string;
    startedAt?: string;
    label?: string;
    /** Random per bridge start, so two bridges of one process on the same port
     *  (one editor closed, another took its port) are told apart. Absent on
     *  hosts whose module predates it. */
    instanceId?: string;
    [key: string]: unknown;
}
/** Enumerate every registered bridge instance — the per-port files under
 *  `<home>/.juce_webview_driver.d`, sorted by port. Each entry is the full discovery
 *  record (`{port, token, pid, processName, startedAt, label?}`), so a client can
 *  present a readable instance list instead of blindly picking the lowest port.
 *  Records whose `pid` no longer exists (a host that crashed without removing its
 *  file) are skipped, so a stale file is never picked over a live instance. */
export declare function listInstances(): InstanceRecord[];
/** A discovery record known to name a port: what listInstances() and
 *  waitForInstance() return. Its `port` and `token` belong together — never
 *  pair one record's port with another's token. */
export type InstanceRecord = Discovery & {
    port: number;
};
/** Which running bridge to pick, over the fields hosts already publish. Every
 *  given field must match. An empty selector means "any instance" and keeps the
 *  default pick (the lowest live port).
 *  - `pid`: the host process id (one process can host several bridges, e.g. two
 *    editors in one DAW: add `label` to tell those apart);
 *  - `label`: the embedder's setInstanceLabel() text, exact string or RegExp;
 *  - `processName`: the host executable's name, exact string or RegExp;
 *  - `startedAt`: the bridge start time exactly as published (ISO-8601);
 *  - `startedAfter`: the bridge started at or after this time (a record without
 *    `startedAt` never matches). Take `Date.now()` before launching a host, then
 *    wait with `{ startedAfter }` to get that launch and not an older copy. */
export interface InstanceSelector {
    pid?: number;
    label?: string | RegExp;
    processName?: string | RegExp;
    startedAt?: string;
    startedAfter?: Date | string | number;
}
export interface WaitForInstanceOptions {
    /** How long to wait for a match, in ms (default 10000). 0 checks once. */
    timeout?: number;
    /** Re-scan interval while waiting, in ms (default 100). */
    interval?: number;
    /** Abort the wait; the promise rejects with the signal's reason. */
    signal?: AbortSignal;
}
/** Why waitForInstance() found no instance to hand back. Branch on `code`:
 *  - `'INSTANCE_NOT_FOUND'`: no confirmed running instance matched within the timeout;
 *  - `'INSTANCE_AMBIGUOUS'`: an explicit selector matched more than one. */
export declare class InstanceSelectionError extends Error {
    readonly code: 'INSTANCE_NOT_FOUND' | 'INSTANCE_AMBIGUOUS';
    constructor(code: 'INSTANCE_NOT_FOUND' | 'INSTANCE_AMBIGUOUS', message: string);
}
/** A record's `instanceId` is either absent (an older host: the pid check is
 *  all there is) or a non-empty string. Anything else cannot be confirmed. */
export declare const validInstanceId: (v: unknown) => boolean;
/** Resolve the running bridge `selector` names, waiting up to `timeout` ms for it
 *  to appear. Resolves with ONE discovery record (port and token together).
 *
 *  - A record counts only once it is confirmed: it names a live pid, and the
 *    bridge on its port accepts its token and reports that same pid in `hello`
 *    (and the record's `instanceId`, when the record carries one: a bridge
 *    without a token accepts any, so the pid alone cannot tell a later editor
 *    of the same process on the same port from the one that was selected).
 *    So a stale file, a reused port or pid, and a host whose module predates the
 *    `hello` pid are never selected. The legacy single file is not consulted.
 *  - An explicit selector that matches more than one instance rejects at once
 *    (InstanceSelectionError, code `'INSTANCE_AMBIGUOUS'`), naming them — narrow
 *    it rather than get an arbitrary one. An empty selector resolves to the
 *    lowest confirmed port.
 *  - Nothing confirmed within `timeout`: InstanceSelectionError, code
 *    `'INSTANCE_NOT_FOUND'`. A bad selector or option: TypeError.
 *
 *    const t = Date.now();
 *    launchHost();
 *    const rec = await waitForInstance({ startedAfter: t, label: 'Synth A' }, { timeout: 20000 });
 *    const page = await connect({ instance: rec }); */
export declare function waitForInstance(selector?: InstanceSelector, { timeout, interval, signal }?: WaitForInstanceOptions): Promise<InstanceRecord>;
/** The port the host tries first (it scans upward on collision); clients fall
 *  back to it when no discovery file exists. Mirrors WebViewDriver::start(). */
export declare const DEFAULT_PORT = 8930;
/** The protocol major these clients speak.
 *
 *  The npm client and the C++ module version independently: the plugin pins a
 *  module tag in its build, the test host installs a client from npm, and the
 *  two drift. Equal versions are NOT the goal — the protocol is additive, so an
 *  older client against a newer module is fine by design. What matters is
 *  capability negotiation, and the `hello` reply carries both halves of it:
 *    - `ops`             — the fine-grained capability list (grows additively);
 *    - `protocolVersion` — the coarse tripwire, moved ONLY by a breaking change.
 *  So a host advertising a HIGHER protocolVersion is one this client predates.
 *
 *  v2 introduced the structured op-reply error shape (`error: {code, message}`),
 *  a breaking wire change from the v1 plain-string `error`. */
export declare const CLIENT_PROTOCOL_VERSION = 2;
/** The `hello` handshake. `moduleVersion` is absent on hosts built against a
 *  module older than the release that started reporting it. */
export interface BridgeCapabilities {
    protocolVersion: number;
    platform: string;
    ops: string[];
    screenshotAvailable: boolean;
    authRequired: boolean;
    moduleVersion?: string;
    /** The host process id, from the authenticated `hello` reply. Absent on hosts
     *  built against a module older than the release that started reporting it. */
    pid?: number;
    /** The bridge's per-start random id (as in its discovery record). Absent on
     *  hosts built against a module older than the release that started reporting it. */
    instanceId?: string;
}
/** Stable machine-readable codes for op-reply errors (`{ok:false, error:{code,message}}`).
 *  Branch on `code`, never the human `message`. Mirrors the C++ makeError() sites and
 *  docs/protocol.md. This is the OP-REPLY error taxonomy ONLY — sink `error` events
 *  (streamed page console/uncaught errors) are a different thing entirely. */
export type BridgeErrorCode = 'AUTH_REQUIRED' | 'UNKNOWN_OP' | 'NO_WEBVIEW' | 'EVAL_ERROR' | 'SCREENSHOT_UNAVAILABLE' | 'SCREENSHOT_FAILED' | 'LAYER_UNAVAILABLE';
/** The `error` object on a failed op reply. `code` is typed wide (union | string) so a
 *  newer host's code never fails this client's parse. */
export interface BridgeError {
    code: BridgeErrorCode | string;
    message: string;
    details?: Record<string, unknown>;
}
/** Thrown when an op reply is `{ok:false}`. Carries the structured `code` (and optional
 *  `details`) so callers branch on the type instead of matching message text:
 *
 *    try { await page.click('#x'); }
 *    catch (e) { if (e instanceof BridgeOpError && e.code === 'NO_WEBVIEW') ...; }
 *
 *  `code` falls back to the sentinel `'UNKNOWN'` (deliberately outside BridgeErrorCode)
 *  when a `{ok:false}` reply carries no structured error object. */
export declare class BridgeOpError extends Error {
    readonly code: BridgeErrorCode | string;
    readonly details?: Record<string, unknown>;
    constructor(error: unknown, fallbackMessage: string);
}
/** This npm client's own version, read from the package manifest so it cannot
 *  drift from what was published. Falls back to 'unknown' — a diagnostic string
 *  must never be the thing that throws. */
export declare function clientVersion(): string;
/** Normalize a `hello` reply into capabilities, or null when the reply is not a
 *  usable handshake — i.e. a host too old to answer `hello` at all, which must
 *  keep working with every guard standing down.
 *
 *  Deliberately total: it never throws and never inspects the transport. A
 *  TRANSPORT failure is not a legacy host, so callers must let that propagate
 *  rather than fold it into null — silently disabling the guards for the rest of
 *  a connection is exactly the failure this negotiation exists to prevent.
 *  Owning the parse here keeps the two clients from drifting apart. */
export declare function parseHello(reply: Record<string, unknown> | null | undefined): BridgeCapabilities | null;
/** Throw when the host speaks a protocol major this client cannot. Called once
 *  per connection, right after the handshake. */
export declare function assertProtocolSupported(caps: BridgeCapabilities): void;
/** Throw an actionable error when the host bridge lacks the op an API needs.
 *  Without this the host replies `unknown op: <x>`, which callers either surface
 *  raw or (for ops whose reply is not checked) swallow into silently wrong
 *  behaviour — neither of which points at the real cause: a stale module pin. */
export declare function requireOp(caps: BridgeCapabilities | null, op: string, api: string): void;
/** Locate a running bridge's {port, token}.
 *  The host writes them on start so clients never guess: each instance registers
 *  <home>/.juce_webview_driver.d/<port>.json (so several hosts — e.g. multiple
 *  plugin instances in a DAW — don't clobber each other), plus the single legacy
 *  <home>/.juce_webview_driver.json for older single-instance hosts.
 *
 *  With `preferredPort`, ONLY a record for that port is returned (its per-port
 *  file, else the legacy file when it names that port), otherwise {} — never
 *  another instance's record, whose token would be presented to the wrong host.
 *  Without it, the lowest-port live instance wins, then the legacy file.
 *  Returns {} when nothing is found. */
export declare function loadDiscovery(preferredPort?: number): Discovery;
/** The default cap on one NDJSON line (characters). A reply larger than this is a
 *  broken or hostile peer, not a result: the reader errors instead of buffering
 *  without bound. eval_big replies are the largest legitimate lines. */
export declare const MAX_JSON_LINE: number;
/** Error surfaced by onJsonLines for a line it could not deliver: an unparseable
 *  line (`line` set, and `id` when a numeric `"id"` could be recovered from it so the
 *  caller can fail exactly that pending request) or an over-long line. */
export interface JsonLineError extends Error {
    line?: string;
    id?: number;
}
export interface JsonLinesOptions {
    /** Called for a line that could not be delivered. Without it, unparseable lines
     *  are skipped (the historical behaviour); an over-long line always destroys the socket. */
    onError?: (error: JsonLineError) => void;
    /** Maximum characters buffered for one line (default MAX_JSON_LINE). */
    maxLineLength?: number;
}
/** Attach an NDJSON reader to a socket: reassembles newline-delimited JSON
 *  lines across TCP chunks (multi-byte-safe via StringDecoder) and calls fn
 *  with each parsed message. Blank lines are skipped; an unparseable line or one
 *  over `maxLineLength` goes to `onError` (see JsonLinesOptions). Each byte is
 *  scanned for a newline once, so a large reply split into many chunks stays linear. */
export declare function onJsonLines(sock: Pick<Socket, 'on'> & Partial<Pick<Socket, 'destroy'>>, fn: (message: Record<string, unknown>) => void, { onError, maxLineLength }?: JsonLinesOptions): void;
