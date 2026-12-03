/*
 * node-test-example.test.mjs — examples/node-test/run-live.mjs fails a required
 * live run that executed no test, and only then. Runs with an empty temporary
 * HOME, so no bridge on this machine is ever found.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../examples/node-test/run-live.mjs', import.meta.url));

function runLive(args, env = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-live-'));
  try {
    // The runner must not inherit this test's node:test context, or run() refuses
    // to recurse and reports nothing.
    const { NODE_TEST_CONTEXT: _ctx, REQUIRE_LIVE: _req, ...base } = process.env;
    const r = spawnSync(process.execPath, [runner, ...args], {
      encoding: 'utf8', timeout: 60000, env: { ...base, HOME: home, USERPROFILE: home, ...env },
    });
    return { code: r.status, out: r.stdout + r.stderr, home };
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

test('an optional live run with no host skips and exits 0', () => {
  const r = runLive([]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /skipped 2/, 'both live cases ran as skips');
  assert.match(r.out, /0 live test\(s\) executed/);
});

test('a required live run with no host fails: zero tests executed', () => {
  for (const r of [runLive(['--require-live']), runLive([], { REQUIRE_LIVE: '1' })]) {
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /no test executed/);
  }
});

test('a required run that executed tests passes, and a failing test still fails it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-live-files-'));
  try {
    const ok = path.join(dir, 'ok.test.mjs'), bad = path.join(dir, 'bad.test.mjs');
    fs.writeFileSync(ok, "import { test } from 'node:test'; test('ran', () => {}); test('skipped', { skip: true }, () => {});\n");
    fs.writeFileSync(bad, "import { test } from 'node:test'; test('broken', () => { throw new Error('x'); });\n");
    const pass = runLive([ok, '--require-live']);
    assert.equal(pass.code, 0, pass.out);
    assert.match(pass.out, /1 live test\(s\) executed \(required\)/);
    assert.equal(runLive([bad]).code, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
