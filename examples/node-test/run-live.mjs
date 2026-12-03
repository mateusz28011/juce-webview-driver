#!/usr/bin/env node
/*
 * run-live.mjs — run live node:test files and fail when a REQUIRED live run
 * executed zero tests.
 *
 *   node examples/node-test/run-live.mjs                   # optional: skips are fine
 *   node examples/node-test/run-live.mjs --require-live    # CI: zero executed tests fails
 *   REQUIRE_LIVE=1 node examples/node-test/run-live.mjs    # same, from the environment
 *   node examples/node-test/run-live.mjs --timeout 60000   # stop the whole run after 60 s
 *                                                          # (or LIVE_TIMEOUT_MS=60000)
 *
 * node:test reports a skipped test as passing and exits 0 when everything was
 * skipped, so "the app was not running" and "the app works" look the same. This
 * wrapper counts the tests that actually ran (passed or failed, not skipped or
 * todo) and turns "required, but none ran" into exit code 1. A file with no
 * tests is reported by node:test as a passing test named after the file; that
 * is not a test that ran, nor is a group whose cases all skipped. Pass or fail
 * comes from node:test's own run summary (a failed setup hook fails the run, an
 * expected todo failure does not).
 * The timeout aborts the run from here, which also stops the test workers: they
 * get SIGTERM, and a worker still alive after a grace period (LIVE_KILL_GRACE_MS,
 * default 5000) gets SIGKILL; the run fails if one still does not exit.
 * Without a run summary (a Node release that emits no test:summary) a failed,
 * non-todo test fails it.
 */
import { run } from 'node:test';
import { spawnSync } from 'node:child_process';
import { spec } from 'node:test/reporters';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const required = args.includes('--require-live') || process.env.REQUIRE_LIVE === '1';
const at = args.indexOf('--timeout');
if (at >= 0 && (args[at + 1] === undefined || args[at + 1].startsWith('--'))) {
  console.error('run-live: --timeout needs a value in ms');
  process.exit(1);
}
const timeoutArg = at >= 0 ? args[at + 1] : process.env.LIVE_TIMEOUT_MS;
const timeoutMs = timeoutArg === undefined ? null : Number(timeoutArg);
if (timeoutMs !== null && !(Number.isFinite(timeoutMs) && timeoutMs > 0)) {
  console.error(`run-live: --timeout / LIVE_TIMEOUT_MS must be a positive number of ms, got ${JSON.stringify(timeoutArg ?? null)}`);
  process.exit(1);
}
const graceArg = process.env.LIVE_KILL_GRACE_MS;
const graceMs = graceArg === undefined ? 5000 : Number(graceArg);
if (!(Number.isFinite(graceMs) && graceMs >= 0)) {
  console.error(`run-live: LIVE_KILL_GRACE_MS must be a non-negative number of ms, got ${JSON.stringify(graceArg)}`);
  process.exit(1);
}
const files = args.filter((a, i) => !a.startsWith('--') && !(at >= 0 && i === at + 1)).map((f) => path.resolve(f));
if (!files.length) files.push(path.join(here, 'live.test.mjs'));
const fileNames = new Set(files);

const abort = new AbortController();
const timer = timeoutMs === null ? null : setTimeout(() => abort.abort(new Error(`run-live: timed out after ${timeoutMs}ms`)), timeoutMs);
// The node:test workers are this process's children. On abort node:test sends
// them SIGTERM, which a worker can ignore; so after the grace period every one
// still alive gets SIGKILL, and its exit is verified. (Windows: kill() cannot be
// ignored there, so there is nothing to escalate.)
const workers = () => {
  if (process.platform === 'win32') return [];
  const ps = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' });
  if (ps.status !== 0) return [];
  return ps.stdout.split('\n').map((l) => l.trim().split(/\s+/).map(Number))
    .filter(([pid, ppid]) => ppid === process.pid && pid > 0 && pid !== ps.pid).map(([pid]) => pid);
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let stopped = Promise.resolve(true);
abort.signal.addEventListener('abort', () => {
  const seen = workers();
  stopped = (async () => {
    const until = Date.now() + graceMs;
    while (Date.now() < until && seen.some(alive)) await sleep(Math.min(100, until - Date.now()));
    const left = [...new Set([...seen, ...workers()])].filter(alive);
    if (!left.length) return true;
    console.error(`\nrun-live: worker(s) ${left.join(', ')} outlived SIGTERM for ${graceMs}ms; sending SIGKILL`);
    for (const pid of left) try { process.kill(pid, 'SIGKILL'); } catch {}
    for (let t = 0; t < 50 && left.some(alive); t++) await sleep(100);
    const stuck = left.filter(alive);
    if (stuck.length) console.error(`run-live: worker(s) ${stuck.join(', ')} did not exit after SIGKILL`);
    return stuck.length === 0;
  })();
}, { once: true });
let executed = 0, failed = 0, summary = null;
// Children report before their parent, so a test is a leaf when no event one
// level deeper (in the same file) arrived since the last event at its level.
const childSeen = new Map();
const isLeaf = (e) => {
  const key = (n) => `${e.file ?? ''}\0${n}`;
  const leaf = !childSeen.get(key(e.nesting + 1));
  childSeen.set(key(e.nesting + 1), false);
  childSeen.set(key(e.nesting), true);
  return leaf;
};
// Counted: leaf test cases that ran. Not counted: suites, groups, skips, todos,
// cases cancelled before they ran (a failed setup hook), and file-level events
// (a file with no tests, or one that failed to load), named after the file.
const ran = (e) => isLeaf(e) && e.details.type !== 'suite' && !e.skip && !e.todo && !fileNames.has(e.name)
  && e.details.error?.failureType !== 'cancelledByParent';
const stream = run({ files, signal: abort.signal });
stream.on('test:pass', (e) => { if (ran(e)) executed++; });
stream.on('test:fail', (e) => { if (ran(e)) executed++; if (!e.todo) failed++; });
// The last summary, without a file, covers the whole run: whether it failed is
// node:test's call (failed hooks, expected todo failures, cancellations).
stream.on('test:summary', (e) => { if (e.file === undefined) summary = e; });
stream.compose(spec).pipe(process.stdout);
await new Promise((resolve) => stream.once('end', resolve));
if (timer) clearTimeout(timer);
if (abort.signal.aborted) console.error(`\n${abort.signal.reason.message}`);
const workersStopped = await stopped;
// No summary (a Node release without test:summary): use the failures seen.
const success = summary ? summary.success : failed === 0;

if (!success || abort.signal.aborted || !workersStopped) {
  process.exitCode = 1;
  console.error(`\nrun-live: the run failed; ${executed} live test(s) executed`);
} else if (required && executed === 0) {
  console.error('\nrun-live: the live run is required, but no test executed (all skipped). Is the host running?');
  process.exitCode = 1;
} else console.error(`\nrun-live: ${executed} live test(s) executed${required ? ' (required)' : ''}`);
