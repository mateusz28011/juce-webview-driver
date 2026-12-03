/*
 * demo.test.mjs — end-to-end test of the running WebView Driver Demo.
 *
 * Start the Debug standalone first, then:  node --test examples/demo-plugin/test/demo.test.mjs
 *
 * Every step runs against the real plugin: the page in its WebView, the APVTS
 * parameter in C++, and the window as the OS compositor draws it.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
// Inside this repo the client is imported from the checkout. In your own project:
//   import { connect, expect } from 'juce-webview-driver';
import { connect, expect } from '../../../tools/e2e.mjs';
import { checkMeterRows, readMeterRows } from './meter-pixels.mjs';

const page = await connect({ timeout: 5000, activate: 'WebView Driver Demo' }).catch((e) => {
  throw new Error(`Could not reach the demo. Is the Debug standalone running? (${e.message})`);
});
after(() => page.close());
// The page's module script attaches its handlers asynchronously; wait for it.
await page.waitForFunction(`document.documentElement.dataset.ready === 'true'`);

const near = (expected) => (value) => Math.abs(value - expected) < 0.005;

test('moving the slider in the WebView changes the C++ parameter', async () => {
  await page.getByTestId('gain').fill(0.8);

  await expect.poll(() => page.backend('getGain')).toSatisfy(near(0.8));
  await expect(page.getByTestId('gain-value')).toHaveText('0.80');
});

test('a change made in C++ shows up in the WebView', async () => {
  await page.backend('setGain', 0.25);

  await expect(page.getByTestId('gain')).toHaveValue('0.25');
  await expect(page.getByTestId('gain-value')).toHaveText('0.25');
});

test('a native screenshot captures the WebGL meter', async (t) => {
  if (!(await page.capabilities()).screenshotAvailable)
    return t.skip('native screenshots are not available on this platform');

  // A known gain, so the screenshot has a known picture: the teal bar fills the
  // left 60% of the width, the dark track the rest. Not the 0.25 the previous test
  // left behind, so setGain really changes the meter.
  const gain = 0.6;
  await page.backend('setGain', gain);
  await expect(page.getByTestId('gain-value')).toHaveText('0.60');
  // Two animation frames after the redraw, so the compositor has the new picture.
  await page.evaluate(`(window.__frames = false, requestAnimationFrame(() => requestAnimationFrame(() => { window.__frames = true; })), true)`);
  await page.waitForFunction(`window.__frames === true`);
  await page.evaluate(`(delete window.__frames, true)`);
  // The meter really drew with WebGL (a null context would leave it blank).
  await expect(page.locator('[data-testid=meter][data-rendered=true]')).toHaveCount(1);
  const box = await page.evaluate(`(() => { const r = document.querySelector('[data-testid=meter]').getBoundingClientRect(); return { w: r.width, h: r.height }; })()`);
  const png = await page.getByTestId('meter').screenshot();

  t.diagnostic(`meter screenshot: ${png}`);
  // data-rendered only says the page called WebGL. The pixels say the capture saw
  // it: a blank PNG or a crop of the wrong region fails here.
  checkMeterRows(await readMeterRows(page, png), { gain, box });
});

test('a click reaches a button its scroll container has clipped', async () => {
  // The preset strip scrolls sideways. P6 lies inside the window but outside the
  // strip's own box, so the click has to scroll the strip before it can land.
  await page.evaluate(`(document.querySelector('[data-testid=presets]').scrollLeft = 0, true)`);
  const clipped = await page.evaluate(`(() => {
    const strip = document.querySelector('[data-testid=presets]').getBoundingClientRect();
    const b = document.querySelector('[data-testid=preset-6]').getBoundingClientRect();
    return b.left >= strip.right && b.right <= innerWidth && b.bottom <= innerHeight;
  })()`);
  assert.equal(clipped, true, 'P6 starts clipped by the strip, inside the window');

  await page.getByTestId('preset-6').click();
  await expect(page.getByTestId('preset-value')).toHaveText('P6');
});

test('an expression whose value is undefined evaluates to undefined', async () => {
  assert.equal(await page.evaluate('void 0', { timeoutMs: 3000 }), undefined);
  assert.equal(await page.evaluate('1 + 1'), 2);
});
