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
 * expected todo failure does not). Without a run summary (a Node release that
 * emits no test:summary) a failed, non-todo test fails it.
 *
 * The files run in a child process that this one supervises. On POSIX the child
 * leads its own process group, and the node:test workers it starts join it. On
 * timeout (or SIGINT/SIGTERM/SIGHUP to this process) the whole group gets
 * SIGTERM; if anything in it is still alive after a grace period
 * (LIVE_KILL_GRACE_MS, default 5000) it gets SIGKILL, and the run fails if the
 * group has not emptied 5 s later. On Windows `taskkill /T /F` ends the tree,
 * which no process can ignore. Only these timers bound the shutdown: it waits
 * neither for the test stream nor for a process listing. When the child itself
 * crashes or is killed, its workers stay behind in its group: on POSIX that
 * group gets the same bounded shutdown before the child's exit status is
 * passed on. Windows has no such group, and taskkill cannot find the tree of a
 * process that is gone, so there a crashed child can leave workers running.
 */
import { run } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { spec } from 'node:test/reporters';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
/** Set in the child that runs the files. */
const INNER = 'RUN_LIVE_INNER';
/** How long the process tree may take to go after SIGKILL (or taskkill). */
const KILL_WAIT_MS = 5000;

/** Count the leaf test cases that ran in a node:test event stream and decide
 *  whether the run passed. Resolves with `{ executed, success }` at `end`.
 *  `fileNames`: the absolute paths of the files run (file-level events). */
export function tally(stream, fileNames) {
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
  stream.on('test:pass', (e) => { if (ran(e)) executed++; });
  stream.on('test:fail', (e) => { if (ran(e)) executed++; if (!e.todo) failed++; });
  // The last summary, without a file, covers the whole run: whether it failed is
  // node:test's call (failed hooks, expected todo failures, cancellations).
  stream.on('test:summary', (e) => { if (e.file === undefined) summary = e; });
  // No summary (a Node release without test:summary): use the failures seen.
  return new Promise((resolve) => stream.once('end', () => resolve({ executed, success: summary ? summary.success : failed === 0 })));
}

function options(args) {
  const fail = (msg) => { console.error(`run-live: ${msg}`); process.exit(1); };
  const required = args.includes('--require-live') || process.env.REQUIRE_LIVE === '1';
  const at = args.indexOf('--timeout');
  if (at >= 0 && (args[at + 1] === undefined || args[at + 1].startsWith('--'))) fail('--timeout needs a value in ms');
  const timeoutArg = at >= 0 ? args[at + 1] : process.env.LIVE_TIMEOUT_MS;
  const timeoutMs = timeoutArg === undefined ? null : Number(timeoutArg);
  if (timeoutMs !== null && !(Number.isFinite(timeoutMs) && timeoutMs > 0))
    fail(`--timeout / LIVE_TIMEOUT_MS must be a positive number of ms, got ${JSON.stringify(timeoutArg ?? null)}`);
  const graceArg = process.env.LIVE_KILL_GRACE_MS;
  const graceMs = graceArg === undefined ? 5000 : Number(graceArg);
  if (!(Number.isFinite(graceMs) && graceMs >= 0))
    fail(`LIVE_KILL_GRACE_MS must be a non-negative number of ms, got ${JSON.stringify(graceArg)}`);
  const files = args.filter((a, i) => !a.startsWith('--') && !(at >= 0 && i === at + 1)).map((f) => path.resolve(f));
  if (!files.length) files.push(path.join(here, 'live.test.mjs'));
  return { required, timeoutMs, graceMs, files };
}

/** The child: run the files, print the report, set the exit code. */
async function runFiles({ required, files }) {
  const stream = run({ files });
  const result = tally(stream, new Set(files));
  const report = stream.compose(spec);
  report.pipe(process.stdout, { end: false });
  const [{ executed, success }] = await Promise.all([result, new Promise((r) => report.once('end', r))]);
  if (!success) {
    process.exitCode = 1;
    console.error(`\nrun-live: the run failed; ${executed} live test(s) executed`);
  } else if (required && executed === 0) {
    console.error('\nrun-live: the live run is required, but no test executed (all skipped). Is the host running?');
    process.exitCode = 1;
  } else console.error(`\nrun-live: ${executed} live test(s) executed${required ? ' (required)' : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** POSIX: is any process left in the child's process group? */
const groupAlive = (child) => { try { process.kill(-child.pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** End the child's whole process tree. Resolves true once it is gone. */
async function stopTree(child, graceMs) {
  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    const r = spawnSync(taskkill, ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: KILL_WAIT_MS });
    if (r.status !== 0) console.error(`run-live: taskkill could not end the test process tree of pid ${child.pid}`);
    return r.status === 0;
  }
  // The group outlives its leader: a worker that ignored SIGTERM keeps it alive.
  const signal = (sig) => { try { process.kill(-child.pid, sig); return true; } catch (e) { return e.code === 'EPERM'; } };
  const waitEmpty = async (ms) => {
    const until = Date.now() + ms;
    while (signal(0) && Date.now() < until) await sleep(Math.max(1, Math.min(50, until - Date.now())));
    return !signal(0);
  };
  signal('SIGTERM');
  if (await waitEmpty(graceMs)) return true;
  console.error(`\nrun-live: test processes outlived SIGTERM for ${graceMs}ms; sending SIGKILL`);
  signal('SIGKILL');
  if (await waitEmpty(KILL_WAIT_MS)) return true;
  console.error(`run-live: test processes in group ${child.pid} did not exit after SIGKILL`);
  return false;
}

/** The parent: run the child, and stop its whole tree on timeout or a signal. */
async function supervise({ timeoutMs, graceMs }) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: ['ignore', 'inherit', 'inherit'], detached: process.platform !== 'win32', env: { ...process.env, [INNER]: '1' } });
  const exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code: code ?? 1, signal }));
    child.once('error', (e) => { console.error(`run-live: could not start the run: ${e.message}`); resolve({ code: 1 }); });
  });
  let timer = null;
  const stop = new Promise((resolve) => {
    if (timeoutMs !== null) timer = setTimeout(() => resolve(`timed out after ${timeoutMs}ms`), timeoutMs);
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(sig, () => resolve(`stopped by ${sig}`));
  });
  const first = await Promise.race([exited, stop.then((reason) => ({ reason }))]);
  clearTimeout(timer);
  if (first.reason === undefined) {
    // A run that ends on its own has stopped its workers. One that crashed or was
    // killed may not have: they outlive it in its process group, so stop that
    // (bounded, as on timeout) before passing its exit status on.
    if (process.platform !== 'win32' && groupAlive(child)) {
      console.error(`\nrun-live: the test run ended (${first.signal ?? `exit code ${first.code}`}) with test processes still running`);
      if (!await stopTree(child, graceMs)) console.error('\nrun-live: test processes may still be running');
    }
    process.exit(first.code);
  }
  console.error(`\nrun-live: ${first.reason}`);
  const stopped = await stopTree(child, graceMs);
  console.error(`\nrun-live: the run failed${stopped ? '' : '; test processes may still be running'}`);
  process.exit(1);
}

// Run only when started as a script: a test imports tally() from here.
const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  const opts = options(process.argv.slice(2));
  if (process.env[INNER] === '1') await runFiles(opts);
  else await supervise(opts);
}
