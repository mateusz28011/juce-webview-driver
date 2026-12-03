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
 * is not a test that ran, and a file that fails to load is a failure, not a run.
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
let executed = 0, failed = 0;
const stream = run({ files, signal: abort.signal });
// A file-level event (a file with no tests, or one that failed to load) carries
// the file path, as passed to run(), as its name.
const isFile = (e) => fileNames.has(e.name);
stream.on('test:pass', (e) => { if (e.details.type !== 'suite' && !e.skip && !e.todo && !isFile(e)) executed++; });
stream.on('test:fail', (e) => {
  if (e.details.type === 'suite') return;
  failed++;
  if (!e.todo && !isFile(e)) executed++;
});
stream.compose(spec).pipe(process.stdout);
await new Promise((resolve) => stream.once('end', resolve));
if (timer) clearTimeout(timer);
if (abort.signal.aborted) console.error(`\n${abort.signal.reason.message}`);

if (failed) {
  process.exitCode = 1;
  console.error(`\nrun-live: ${executed} live test(s) executed, ${failed} failed`);
} else if (required && executed === 0) {
  console.error('\nrun-live: the live run is required, but no test executed (all skipped). Is the host running?');
  process.exitCode = 1;
} else console.error(`\nrun-live: ${executed} live test(s) executed${required ? ' (required)' : ''}`);
