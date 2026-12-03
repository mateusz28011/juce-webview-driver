#!/usr/bin/env node
/*
 * run-live.mjs — run live node:test files and fail when a REQUIRED live run
 * executed zero tests.
 *
 *   node examples/node-test/run-live.mjs                   # optional: skips are fine
 *   node examples/node-test/run-live.mjs --require-live    # CI: zero executed tests fails
 *   REQUIRE_LIVE=1 node examples/node-test/run-live.mjs    # same, from the environment
 *
 * node:test reports a skipped test as passing and exits 0 when everything was
 * skipped, so "the app was not running" and "the app works" look the same. This
 * wrapper counts the tests that actually ran (passed or failed, not skipped or
 * todo) and turns "required, but none ran" into exit code 1.
 */
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const required = args.includes('--require-live') || process.env.REQUIRE_LIVE === '1';
const files = args.filter((a) => !a.startsWith('--'));

let executed = 0, failed = 0;
const stream = run({ files: files.length ? files.map((f) => path.resolve(f)) : [path.join(here, 'live.test.mjs')] });
stream.on('test:pass', (e) => { if (e.details.type !== 'suite' && !e.skip && !e.todo) executed++; });
stream.on('test:fail', (e) => { if (e.details.type !== 'suite') { executed++; failed++; } });
stream.compose(spec).pipe(process.stdout);
await new Promise((resolve) => stream.once('end', resolve));

if (failed) process.exitCode = 1;
else if (required && executed === 0) {
  console.error('\nrun-live: the live run is required, but no test executed (all skipped). Is the host running?');
  process.exitCode = 1;
} else console.error(`\nrun-live: ${executed} live test(s) executed${required ? ' (required)' : ''}`);
