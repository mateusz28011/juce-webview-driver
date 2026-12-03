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
 * The timeout aborts the run from here, which also stops the test workers.
 */
import { run } from 'node:test';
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
const files = args.filter((a, i) => !a.startsWith('--') && !(at >= 0 && i === at + 1)).map((f) => path.resolve(f));
if (!files.length) files.push(path.join(here, 'live.test.mjs'));
const fileNames = new Set(files);

const abort = new AbortController();
const timer = timeoutMs === null ? null : setTimeout(() => abort.abort(new Error(`run-live: timed out after ${timeoutMs}ms`)), timeoutMs);
let executed = 0, summary = null;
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
stream.on('test:fail', (e) => { if (ran(e)) executed++; });
// The last summary, without a file, covers the whole run: whether it failed is
// node:test's call (failed hooks, expected todo failures, cancellations).
stream.on('test:summary', (e) => { if (e.file === undefined) summary = e; });
stream.compose(spec).pipe(process.stdout);
await new Promise((resolve) => stream.once('end', resolve));
if (timer) clearTimeout(timer);
if (abort.signal.aborted) console.error(`\n${abort.signal.reason.message}`);

if (!summary || !summary.success || abort.signal.aborted) {
  process.exitCode = 1;
  console.error(`\nrun-live: the run failed; ${executed} live test(s) executed`);
} else if (required && executed === 0) {
  console.error('\nrun-live: the live run is required, but no test executed (all skipped). Is the host running?');
  process.exitCode = 1;
} else console.error(`\nrun-live: ${executed} live test(s) executed${required ? ' (required)' : ''}`);
