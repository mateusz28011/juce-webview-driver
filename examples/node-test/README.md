# Example: a `node:test` live run that cannot pass empty

Live tests need a running host. The usual pattern skips them when no bridge is
running, so `npm test` stays green on a machine without the app. The catch:
`node:test` counts a skipped test as passing and exits 0 when every test was
skipped. A CI job meant to test the live app then passes after testing nothing.

[`run-live.mjs`](run-live.mjs) runs the live files through `node:test`'s `run()`
API, counts the tests that actually executed (passed or failed; skipped and todo
excluded), and exits 1 when the run is **required** and that count is zero. Only
leaf cases count: a file with no tests, a group whose cases all skipped and a case
cancelled by a failed setup hook do not. Whether the run failed comes from
`node:test`'s own summary, so a failed hook or a file that fails to load fails it
and an expected `todo` failure does not. On a Node release that emits no
`test:summary` event (an older 22.x), the runner instead fails the run on any
failed test that is not `todo`.

## Run it

```bash
# optional: green whether or not a host is running
node examples/node-test/run-live.mjs

# required (CI): fails with "no test executed" when no host is running
node examples/node-test/run-live.mjs --require-live
REQUIRE_LIVE=1 node examples/node-test/run-live.mjs

# several hosts at once: pick one by its instance label, wait up to 20 s for it
LIVE_LABEL="Synth A" LIVE_WAIT_MS=20000 node examples/node-test/run-live.mjs --require-live

# stop the whole run after 2 minutes, test workers included (or LIVE_TIMEOUT_MS)
node examples/node-test/run-live.mjs --require-live --timeout 120000
```

The files run in a child process that the runner supervises; on POSIX it leads
its own process group, which the `node:test` workers join. On timeout, or when the
runner itself gets SIGINT, SIGTERM or SIGHUP, the whole group gets SIGTERM.
Anything in it still running after `LIVE_KILL_GRACE_MS` (default 5000) gets
SIGKILL, and the runner checks that the group is empty 5 s later; the run fails
either way. On Windows `taskkill /T /F` ends the tree, which a worker cannot
ignore. The shutdown is bounded by these timers alone: it needs no process
listing and does not wait for the test stream to end. If that child crashes or
is killed, its workers outlive it in its process group; on POSIX the runner then
stops the group the same way before passing the child's exit status on. Windows
has no such group, and `taskkill /T` cannot find the tree of a process that is
gone, so there a crashed child can leave workers running.

Pass your own files as arguments: `node examples/node-test/run-live.mjs test/live/*.test.mjs --require-live`.

## Files

- `live.test.mjs` — two live cases that skip when `waitForInstance` finds no bridge
  (`INSTANCE_NOT_FOUND`), and connect to exactly the instance it selected. Several
  hosts matching `LIVE_LABEL`, or a malformed `LIVE_WAIT_MS`, fail the run instead.
- `run-live.mjs` — the runner. Copy it into your project; it has no dependencies
  beyond Node ≥ 22. It also exports `tally(stream, files)`, the counting logic
  over a `node:test` event stream, for tests of your own changes to it.

How many tests a suite must run, or which suites, is your project's call: extend
the check (for example, compare `executed` to a minimum) rather than this module.
