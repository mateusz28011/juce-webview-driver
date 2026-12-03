import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// Run npm through its JS entry (set by `npm test`) so Windows doesn't need to spawn
// npm.cmd — Node refuses to spawn .cmd/.bat without a shell (EINVAL).
const npm = (args, opts) => process.env.npm_execpath
  ? execFileSync(process.execPath, [process.env.npm_execpath, ...args], opts)
  : execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, { ...opts, shell: process.platform === 'win32' });

test('packed npm client supports root/subpath imports and the canonical CLI name', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-package-'));
  try {
    const packed = JSON.parse(npm(['pack', '--json', '--pack-destination', dir], {
      cwd: ROOT,
      encoding: 'utf8',
    }));
    assert.equal(packed[0].name, 'juce-webview-driver');
    const paths = new Set(packed[0].files.map((file) => file.path));
    for (const required of ['tools/e2e.mjs', 'tools/e2e.d.mts', 'tools/shared.mjs', 'tools/shared.d.mts', 'tools/webview-driver.mjs'])
      assert.ok(paths.has(required), `${required} is included in the tarball`);
    for (const doc of ['docs/api.md', 'docs/testing-guide.md'])
      assert.ok(paths.has(doc), `${doc} is included in the tarball`);
    assert.ok(![...paths].some((p) => p.endsWith('.png')), 'no images in the tarball');

    fs.writeFileSync(path.join(dir, 'package.json'), '{"private":true,"type":"module"}\n');
    npm(['install', '--ignore-scripts', '--no-audit', '--no-fund', packed[0].filename], {
      cwd: dir,
      stdio: 'pipe',
    });

    const output = execFileSync(process.execPath, ['--input-type=module', '--eval', `
      import { connect, expect, Page, Locator } from 'juce-webview-driver';
      import { connect as connectSubpath } from 'juce-webview-driver/e2e';
      import { DEFAULT_PORT } from 'juce-webview-driver/shared';
      console.log(JSON.stringify({
        root: [connect, expect, Page, Locator].every(x => typeof x === 'function'),
        subpath: connect === connectSubpath,
        port: DEFAULT_PORT,
      }));
    `], { cwd: dir, encoding: 'utf8' });
    assert.deepEqual(JSON.parse(output), { root: true, subpath: true, port: 8930 });

    const binDir = path.join(dir, 'node_modules', '.bin');
    const suffix = process.platform === 'win32' ? '.cmd' : '';
    assert.ok(fs.existsSync(path.join(binDir, `juce-webview-driver${suffix}`)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
