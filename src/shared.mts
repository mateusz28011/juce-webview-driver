/*
 * shared.mjs — the facts both clients (webview-driver.mjs, e2e.mjs) must agree on:
 * bridge discovery and NDJSON wire framing. Single source of truth — the two
 * clients used to carry private copies of this logic, and the copies drifted
 * (the fill focus fix landed in one and not the other), so it now lives here.
 * Still zero third-party dependencies: bare Node >= 22 built-ins only.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { StringDecoder } from 'node:string_decoder';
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

/** Parse a discovery JSON file, or null if missing/unreadable/invalid. */
function readDiscoveryFile(p: string): Discovery | null {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) as Discovery; } catch { return null; }
}

/** True unless `pid` is known to be gone. `kill(pid, 0)` probes existence without
 *  signalling: ESRCH = no such process; EPERM = it exists but belongs to someone
 *  else (still alive). Anything unexpected counts as alive — never hide a live host. */
function pidAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return true; // no identity to check
  try { process.kill(pid, 0); return true; } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Enumerate every registered bridge instance — the per-port files under
 *  `<home>/.juce_webview_driver.d`, sorted by port. Each entry is the full discovery
 *  record (`{port, token, pid, processName, startedAt, label?}`), so a client can
 *  present a readable instance list instead of blindly picking the lowest port.
 *  Records whose `pid` no longer exists (a host that crashed without removing its
 *  file) are skipped, so a stale file is never picked over a live instance. */
export function listInstances(): InstanceRecord[] {
  const dir = path.join(os.homedir(), '.juce_webview_driver.d');
  try {
    return fs.readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => readDiscoveryFile(path.join(dir, f)))
      .filter((d): d is InstanceRecord => d !== null && typeof d.port === 'number')
      .filter((d) => pidAlive(d.pid))
      .sort((a, b) => a.port - b.port);
  } catch { return []; }
}

/** A discovery record known to name a port: what listInstances() and
 *  waitForInstance() return. Its `port` and `token` belong together — never
 *  pair one record's port with another's token. */
export type InstanceRecord = Discovery & { port: number };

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

const SELECTOR_KEYS = new Set(['pid', 'label', 'processName', 'startedAt', 'startedAfter']);

function selectorTime(v: Date | string | number): number {
  const t = v instanceof Date ? v.getTime() : typeof v === 'number' ? v : Date.parse(v);
  if (!Number.isFinite(t)) throw new TypeError(`instance selector: startedAfter is not a valid time: ${String(v)}`);
  return t;
}

const textMatches = (want: string | RegExp, got: unknown): boolean =>
  typeof got === 'string' && (want instanceof RegExp ? new RegExp(want.source, want.flags.replace(/[gy]/g, '')).test(got) : got === want);

/** A one-line description of a record, for selection errors. */
function describeInstance(r: InstanceRecord): string {
  const bits = [`port ${r.port}`];
  if (r.pid !== undefined) bits.push(`pid ${r.pid}`);
  if (r.label) bits.push(`label ${JSON.stringify(r.label)}`);
  if (r.processName) bits.push(`process ${JSON.stringify(r.processName)}`);
  if (r.startedAt) bits.push(`started ${r.startedAt}`);
  return bits.join(', ');
}

const describeSelector = (sel: InstanceSelector): string => JSON.stringify(sel, (_k, v: unknown) =>
  v instanceof RegExp ? String(v) : v);

/** Why waitForInstance() found no instance to hand back. Branch on `code`:
 *  - `'INSTANCE_NOT_FOUND'`: no confirmed running instance matched within the timeout;
 *  - `'INSTANCE_AMBIGUOUS'`: an explicit selector matched more than one. */
export class InstanceSelectionError extends Error {
  readonly code: 'INSTANCE_NOT_FOUND' | 'INSTANCE_AMBIGUOUS';
  constructor(code: 'INSTANCE_NOT_FOUND' | 'INSTANCE_AMBIGUOUS', message: string) {
    super(message);
    this.name = 'InstanceSelectionError';
    this.code = code;
  }
}

const isPort = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 65535;
const isPid = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;

/** A record waitForInstance() may consider at all: a valid port, a pid, and a
 *  string token when it has one. A record without a pid cannot be confirmed. */
const wellFormed = (r: InstanceRecord): boolean =>
  isPort(r.port) && isPid(r.pid) && (r.token === undefined || typeof r.token === 'string')
  && validInstanceId(r.instanceId);

/** A record's `instanceId` is either absent (an older host: the pid check is
 *  all there is) or a non-empty string. Anything else cannot be confirmed. */
export const validInstanceId = (v: unknown): boolean => v === undefined || (typeof v === 'string' && v !== '');

/** How long one confirmation round-trip may take, in ms: at most PROBE_TIMEOUT_MS,
 *  and no longer than the wait has left, but at least PROBE_MIN_MS so a check
 *  with `timeout: 0` can still be answered. Loopback answers in well under that;
 *  a listener that never answers is not the instance. */
const PROBE_TIMEOUT_MS = 1000;
const PROBE_MIN_MS = 100;

/** The record's `instanceId`, or null when it has none (an older host). */
const recordInstanceId = (r: Discovery): string | null =>
  typeof r.instanceId === 'string' && r.instanceId ? r.instanceId : null;

/** Confirm a record against the bridge listening on its port: authenticate with
 *  the record's token (when it has one) and require the `hello` reply to report
 *  the record's pid, and its `instanceId` when the record has one. Resolves
 *  `{ ok: true }` when confirmed; else `{ ok: false }` on any failure (refused
 *  connection, rejected token, another process on the port), with `old` set to
 *  the host's module version when its `hello` reports no pid (a module older
 *  than this client, which can never be confirmed). An abort ends it at once,
 *  closing its socket. */
type Probe = { ok: boolean; old?: string };
function probeInstance(r: InstanceRecord, timeoutMs: number, signal?: AbortSignal, host = '127.0.0.1'): Promise<Probe> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ ok: false });
    const sock = net.connect({ host, port: r.port });
    let done = false;
    const finish = (ok: boolean, old?: string) => {
      if (done) return;
      done = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); sock.destroy();
      resolve(old === undefined ? { ok } : { ok, old });
    };
    const onAbort = () => finish(false);
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.on('error', () => finish(false));
    sock.on('close', () => finish(false));
    const token = typeof r.token === 'string' && r.token ? r.token : null;
    onJsonLines(sock, (m) => {
      if (m.id === 1) {
        if (m.ok !== true) return finish(false);
        sock.write(JSON.stringify({ id: 2, op: 'hello' }) + '\n');
      } else if (m.id === 2) {
        const caps = parseHello(m), id = recordInstanceId(r);
        if (caps && caps.pid === undefined) return finish(false, caps.moduleVersion ?? 'of unknown version');
        finish(!!caps && caps.pid === r.pid && (id === null || caps.instanceId === id));
      }
    });
    sock.on('connect', () => {
      sock.write(token
        ? JSON.stringify({ id: 1, op: 'auth', token }) + '\n'
        : JSON.stringify({ id: 2, op: 'hello' }) + '\n');
    });
  });
}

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
export async function waitForInstance(selector: InstanceSelector = {}, { timeout = 10000, interval = 100, signal }: WaitForInstanceOptions = {}): Promise<InstanceRecord> {
  for (const k of Object.keys(selector)) {
    if (!SELECTOR_KEYS.has(k)) throw new TypeError(`unknown instance selector key "${k}" (use pid, label, processName, startedAt, startedAfter)`);
  }
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < 0)
    throw new TypeError(`waitForInstance(): timeout must be a finite number of ms >= 0, got ${String(timeout)}`);
  if (typeof interval !== 'number' || !Number.isFinite(interval) || interval <= 0)
    throw new TypeError(`waitForInstance(): interval must be a finite number of ms > 0, got ${String(interval)}`);
  const after = selector.startedAfter !== undefined ? selectorTime(selector.startedAfter) : null;
  const explicit = Object.values(selector).some((v) => v !== undefined);
  const match = (r: InstanceRecord): boolean => {
    if (selector.pid !== undefined && r.pid !== selector.pid) return false;
    if (selector.label !== undefined && !textMatches(selector.label, r.label)) return false;
    if (selector.processName !== undefined && !textMatches(selector.processName, r.processName)) return false;
    if (selector.startedAt !== undefined && r.startedAt !== selector.startedAt) return false;
    if (after !== null) {
      // A module older than the locale-independent format wrote the seconds
      // with the host's decimal separator, which can be a comma.
      const t = typeof r.startedAt === 'string' ? Date.parse(r.startedAt.replace(/(:\d{2}),(\d)/, '$1.$2')) : NaN;
      if (!(t >= after)) return false;
    }
    return true;
  };
  const deadline = Date.now() + timeout;
  // Ports whose host module is too old to be confirmed, and its version.
  const old = new Map<number, string>();
  const probe = async (r: InstanceRecord): Promise<boolean> => {
    const p = await probeInstance(r, budget(), signal);
    if (p.old !== undefined) old.set(r.port, p.old);
    return p.ok;
  };
  // Each probe gets what is left of the wait (see PROBE_MIN_MS) and stops on abort.
  const budget = () => Math.min(PROBE_TIMEOUT_MS, Math.max(PROBE_MIN_MS, deadline - Date.now()));
  for (;;) {
    signal?.throwIfAborted();
    const all = listInstances();
    const candidates = all.filter((r) => wellFormed(r) && match(r));
    let hits: InstanceRecord[];
    if (explicit) {
      const ok = await Promise.all(candidates.map(probe));
      hits = candidates.filter((_r, i) => ok[i]);
    } else {
      hits = [];
      // One scan always covers every current candidate (timeout 0 = one full
      // scan): an unconfirmable lower port must not hide a live higher one.
      // Each probe is bounded (see budget), so a spent wait still ends soon.
      for (const r of candidates) {
        if (signal?.aborted) break;
        if (await probe(r)) { hits.push(r); break; }
      }
    }
    signal?.throwIfAborted();
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) {
      throw new InstanceSelectionError('INSTANCE_AMBIGUOUS', `${hits.length} running instances match ${describeSelector(selector)}:\n`
        + hits.map((h) => `  ${describeInstance(h)}`).join('\n')
        + '\nnarrow the selector (pid, label, startedAfter) so it names one');
    }
    const left = deadline - Date.now();
    if (left <= 0) {
      throw new InstanceSelectionError('INSTANCE_NOT_FOUND', `no running instance matches ${describeSelector(selector)} within ${timeout}ms; `
        + (all.length ? `registered (a match must also be confirmed on its port):\n${all.map((h) => `  ${describeInstance(h)}`).join('\n')}` : 'no instance is running')
        + [...old].map(([port, v]) => `\nport ${port} runs juce_webview_driver module ${v}, which is older than this client: its hello `
          + 'reports no pid, so it is never confirmed. Upgrade the module in that host, or connect() to it by port').join(''));
    }
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, Math.min(interval, left));
      const onAbort = () => { clearTimeout(t); reject(signal!.reason); };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

/** The port the host tries first (it scans upward on collision); clients fall
 *  back to it when no discovery file exists. Mirrors WebViewDriver::start(). */
export const DEFAULT_PORT = 8930;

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
export const CLIENT_PROTOCOL_VERSION = 2;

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
export type BridgeErrorCode =
  | 'AUTH_REQUIRED'
  | 'UNKNOWN_OP'
  | 'NO_WEBVIEW'
  | 'EVAL_ERROR'
  | 'SCREENSHOT_UNAVAILABLE'
  | 'SCREENSHOT_FAILED'
  | 'LAYER_UNAVAILABLE';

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
export class BridgeOpError extends Error {
  readonly code: BridgeErrorCode | string;
  readonly details?: Record<string, unknown>;
  constructor(error: unknown, fallbackMessage: string) {
    const e = (error && typeof error === 'object' ? error : {}) as Partial<BridgeError>;
    super(typeof e.message === 'string' && e.message ? e.message : fallbackMessage);
    this.name = 'BridgeOpError';
    this.code = typeof e.code === 'string' ? e.code : 'UNKNOWN';
    if (e.details && typeof e.details === 'object') this.details = e.details;
  }
}

/** This npm client's own version, read from the package manifest so it cannot
 *  drift from what was published. Falls back to 'unknown' — a diagnostic string
 *  must never be the thing that throws. */
export function clientVersion(): string {
  try {
    const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string };
    return manifest.version ?? 'unknown';
  } catch { return 'unknown'; }
}

/** Normalize a `hello` reply into capabilities, or null when the reply is not a
 *  usable handshake — i.e. a host too old to answer `hello` at all, which must
 *  keep working with every guard standing down.
 *
 *  Deliberately total: it never throws and never inspects the transport. A
 *  TRANSPORT failure is not a legacy host, so callers must let that propagate
 *  rather than fold it into null — silently disabling the guards for the rest of
 *  a connection is exactly the failure this negotiation exists to prevent.
 *  Owning the parse here keeps the two clients from drifting apart. */
export function parseHello(reply: Record<string, unknown> | null | undefined): BridgeCapabilities | null {
  if (!reply || reply.ok !== true || !Array.isArray(reply.ops)) return null;
  return {
    protocolVersion: Number(reply.protocolVersion),
    platform: String(reply.platform),
    ops: reply.ops as string[],
    screenshotAvailable: reply.screenshotAvailable === true,
    authRequired: reply.authRequired === true,
    ...(typeof reply.moduleVersion === 'string' ? { moduleVersion: reply.moduleVersion } : {}),
    ...(typeof reply.pid === 'number' && Number.isInteger(reply.pid) && reply.pid > 0 ? { pid: reply.pid } : {}),
    ...(typeof reply.instanceId === 'string' && reply.instanceId ? { instanceId: reply.instanceId } : {}),
  };
}

/** Identify both halves of the pairing for an error message. */
function describePairing(caps: BridgeCapabilities): string {
  const host = caps.moduleVersion ?? 'version not reported (module predates moduleVersion)';
  return `host module ${host}, protocol ${caps.protocolVersion}, ${caps.platform}; `
    + `npm client ${clientVersion()}, protocol ${CLIENT_PROTOCOL_VERSION}`;
}

/** Throw when the host speaks a protocol major this client cannot. Called once
 *  per connection, right after the handshake. */
export function assertProtocolSupported(caps: BridgeCapabilities): void {
  if (!(caps.protocolVersion > CLIENT_PROTOCOL_VERSION)) return;
  throw new Error(
    `bridge protocol ${caps.protocolVersion} is newer than this client understands `
    + `(${CLIENT_PROTOCOL_VERSION}). The protocol major only moves on a BREAKING change, so this `
    + `npm client is too old for the host's module — upgrade juce-webview-driver.\n  ${describePairing(caps)}`);
}

/** Throw an actionable error when the host bridge lacks the op an API needs.
 *  Without this the host replies `unknown op: <x>`, which callers either surface
 *  raw or (for ops whose reply is not checked) swallow into silently wrong
 *  behaviour — neither of which points at the real cause: a stale module pin. */
export function requireOp(caps: BridgeCapabilities | null, op: string, api: string): void {
  if (caps === null || caps.ops.includes(op)) return; // null = handshake unavailable; stay out of the way
  throw new Error(
    `${api} needs the "${op}" op, which the host's juce_webview_driver module does not provide. `
    + `The plugin was built against an older module than this client expects — update the module it `
    + `builds against (FetchContent pin, git submodule, or vendored copy) and rebuild the plugin.`
    + `\n  ${describePairing(caps)}\n  host ops: ${caps.ops.join(', ')}`);
}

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
export function loadDiscovery(preferredPort?: number): Discovery {
  const home = os.homedir();
  const legacy = () => readDiscoveryFile(path.join(home, '.juce_webview_driver.json'));
  if (preferredPort) {
    const d = readDiscoveryFile(path.join(home, '.juce_webview_driver.d', `${preferredPort}.json`));
    if (d && (d.port === undefined || d.port === preferredPort)) return d;
    const l = legacy();
    return l && l.port === preferredPort ? l : {};
  }
  const insts = listInstances();
  if (insts.length) return insts[0];
  return legacy() || {};
}

/** The default cap on one NDJSON line (characters). A reply larger than this is a
 *  broken or hostile peer, not a result: the reader errors instead of buffering
 *  without bound. eval_big replies are the largest legitimate lines. */
export const MAX_JSON_LINE = 64 * 1024 * 1024;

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
export function onJsonLines(
  sock: Pick<Socket, 'on'> & Partial<Pick<Socket, 'destroy'>>,
  fn: (message: Record<string, unknown>) => void,
  { onError, maxLineLength = MAX_JSON_LINE }: JsonLinesOptions = {},
): void {
  let parts: string[] = [];
  let pending = 0;
  let dead = false;
  const dec = new StringDecoder('utf8');
  const deliver = (line: string) => {
    if (!line.trim()) return;
    let m: unknown;
    try { m = JSON.parse(line); } catch (e) {
      if (!onError) return;
      const err: JsonLineError = new Error(`unparseable bridge line: ${e instanceof Error ? e.message : String(e)}`);
      err.line = line.length > 200 ? line.slice(0, 200) + '…' : line;
      const id = /"id"\s*:\s*(-?\d+)/.exec(line);
      if (id) err.id = Number(id[1]);
      onError(err);
      return;
    }
    if (m && typeof m === 'object' && !Array.isArray(m)) fn(m as Record<string, unknown>);
  };
  sock.on('data', (d: Buffer) => {
    if (dead) return;
    const s = dec.write(d);
    let start = 0, nl;
    while ((nl = s.indexOf('\n', start)) >= 0) {
      parts.push(s.slice(start, nl));
      const line = parts.length === 1 ? parts[0] : parts.join('');
      parts = []; pending = 0; start = nl + 1;
      deliver(line);
      if (dead) return;
    }
    if (start < s.length) {
      parts.push(s.slice(start));
      pending += s.length - start;
      if (pending > maxLineLength) {
        dead = true; parts = []; pending = 0;
        const err: JsonLineError = new Error(`bridge line exceeds ${maxLineLength} characters; dropping the connection`);
        try { onError?.(err); } finally { sock.destroy?.(err); }
      }
    }
  });
}
