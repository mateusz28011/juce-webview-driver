/*
 * live.test.mjs — node:test cases that need a running host with the bridge.
 *
 * When no bridge is running, every case is SKIPPED, and a skipped run exits 0.
 * That keeps `npm test` green on a machine without the app, but it also means
 * a CI job meant to test the live app passes after testing nothing. Run these
 * through run-live.mjs, which fails a required live run that executed no test.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
// Inside this repo the client is imported from the checkout. In your own project:
//   import { connect, expect } from 'juce-webview-driver';
//   import { waitForInstance } from 'juce-webview-driver/shared';
import { connect, expect } from '../../tools/e2e.mjs';
import { waitForInstance } from '../../tools/shared.mjs';

// Pick the bridge to test. LIVE_LABEL narrows it to one embedder label when
// several hosts run at once; without it the lowest live port is used.
const selector = process.env.LIVE_LABEL ? { label: process.env.LIVE_LABEL } : {};
const instance = await waitForInstance(selector, { timeout: Number(process.env.LIVE_WAIT_MS ?? 0) }).catch(() => null);
const skip = instance ? false : 'no running bridge (start the Debug host first)';

const page = instance ? await connect({ instance, log: () => {} }) : null;
after(() => page?.close());

test('the bridge answers the handshake', { skip }, async () => {
  const caps = await page.capabilities();
  assert.ok(caps.ops.includes('eval'));
});

test('the page has a document', { skip }, async () => {
  await expect.poll(() => page.evaluate('document.readyState')).toSatisfy((s) => s === 'interactive' || s === 'complete');
});
