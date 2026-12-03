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
  // The displayed value is reset first, so only a fresh click can pass.
  const strip = `document.querySelector('[data-testid=presets]')`;
  await page.evaluate(`(${strip}.scrollLeft = 0, document.querySelector('[data-testid=preset-value]').textContent = 'none', true)`);
  const clipped = await page.evaluate(`(() => {
    const s = ${strip}.getBoundingClientRect();
    const b = document.querySelector('[data-testid=preset-6]').getBoundingClientRect();
    return b.left >= s.right && b.right <= innerWidth && b.bottom <= innerHeight;
  })()`);
  assert.equal(clipped, true, 'P6 starts clipped by the strip, inside the window');

  await page.getByTestId('preset-6').click();
  await expect(page.getByTestId('preset-value')).toHaveText('P6');
  assert.ok(await page.evaluate(`${strip}.scrollLeft`) > 0, 'the strip scrolled');
});

// Scroll containers that defeat a naive hit-test, built in the live page for this
// test only and removed afterwards: a transformed scroller (the containing block of
// its fixed and absolute children), a scroller whose thick border covers a row,
// and a smooth-scrolling list whose sticky header covers a row 'nearest' reveals.
test('clicks reach targets in tricky scroll containers', async () => {
  await page.evaluate(`(() => {
    const root = document.createElement('div');
    root.id = 'wvd-fixture';
    root.style.cssText = 'position:fixed;inset:0;z-index:1000;background:#0d1117;font:12px sans-serif';
    root.innerHTML =
      '<div id="t" style="position:absolute;left:10px;top:10px;width:120px;height:60px;overflow:auto;transform:translateZ(0)">' +
        '<div style="height:400px"></div>' +
        '<button id="fx" style="position:fixed;left:0;top:150px;width:100px;height:20px">fixed</button>' +
        '<button id="ab" style="position:absolute;left:0;top:190px;width:100px;height:20px">absolute</button></div>' +
      '<div id="bd" style="position:absolute;left:150px;top:10px;width:120px;height:20px;overflow:auto;border:40px solid #333;border-left-width:2px;border-right-width:2px">' +
        '<div style="height:30px"></div><button id="bdr" style="display:block;width:100px;height:20px">border</button><div style="height:60px"></div></div>' +
      '<div id="sm" style="position:absolute;left:290px;top:10px;width:120px;height:100px;overflow:auto;scroll-behavior:smooth">' +
        '<div style="position:sticky;top:0;height:30px;background:#444;z-index:1">header</div>' +
        Array.from({ length: 10 }, (_, i) => '<button id="r' + i + '" style="display:block;width:100px;height:24px">row ' + i + '</button>').join('') +
      '</div>';
    root.addEventListener('click', (e) => { if (e.target.id) root.dataset.clicked = e.target.id; });
    document.body.appendChild(root);
    document.getElementById('sm').style.scrollBehavior = 'auto';
    document.getElementById('sm').scrollTop = 1e6;
    document.getElementById('sm').style.scrollBehavior = 'smooth';
    return true;
  })()`);
  const offsets = () => page.evaluate(`['t', 'bd', 'sm'].map((id) => document.getElementById(id).scrollTop)`);
  try {
    for (const [id, scroller, why] of [['fx', 0, 'fixed child of a transformed scroller'],
                                       ['ab', 0, 'absolute child of a transformed scroller'],
                                       ['bdr', 1, 'row under a thick border'],
                                       ['r1', 2, 'row under a sticky header after a nearest scroll']]) {
      await page.evaluate(`(delete document.getElementById('wvd-fixture').dataset.clicked, true)`);
      const before = await offsets();
      await page.locator(`#${id}`).click({ timeout: 3000 });
      assert.equal(await page.evaluate(`document.getElementById('wvd-fixture').dataset.clicked || null`), id, why);
      const after = await offsets();
      assert.notEqual(after[scroller], before[scroller], `${why}: its container scrolled`);
    }
  } finally {
    await page.evaluate(`(document.getElementById('wvd-fixture')?.remove(), true)`);
  }
});

// html { overflow: hidden } makes a short, scrollable body its own scroll container
// (its overflow no longer belongs to the window). A button below the body's
// visible area but inside the window must scroll the body.
test('a click scrolls a body that is its own scroll container', async () => {
  await page.evaluate(`(() => {
    const de = document.documentElement, b = document.body;
    window.__wvdSaved = [de.style.cssText, b.style.cssText];
    de.style.overflow = 'hidden';
    b.style.cssText += ';display:block;height:100px;overflow:auto';
    const btn = document.createElement('button');
    btn.id = 'wvd-body-row';
    btn.textContent = 'body row';
    btn.addEventListener('click', () => { btn.dataset.clicked = 'yes'; });
    b.appendChild(btn);
    b.scrollTop = 0;
    return true;
  })()`);
  try {
    const where = await page.evaluate(`(() => { const r = document.getElementById('wvd-body-row').getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, h: innerHeight, clip: document.body.clientHeight }; })()`);
    assert.ok(where.top >= where.clip && where.bottom <= where.h, `clipped by the body, inside the window: ${JSON.stringify(where)}`);
    await page.locator('#wvd-body-row').click({ timeout: 3000 });
    assert.equal(await page.evaluate(`document.getElementById('wvd-body-row').dataset.clicked || null`), 'yes');
    assert.ok(await page.evaluate('document.body.scrollTop') > 0, 'the body scrolled');
  } finally {
    await page.evaluate(`(() => {
      document.getElementById('wvd-body-row')?.remove();
      const [de, b] = window.__wvdSaved || ['', ''];
      document.documentElement.style.cssText = de; document.body.style.cssText = b; delete window.__wvdSaved;
      return true;
    })()`);
  }
});

test('an expression whose value is undefined evaluates without hanging', async () => {
  // WebView2 serialises a top-level undefined as null; WKWebView and WebKitGTK keep it.
  const expected = (await page.capabilities()).platform === 'windows' ? null : undefined;
  assert.equal(await page.evaluate('void 0', { timeoutMs: 3000 }), expected);
  assert.equal(await page.evaluate('null'), null, 'null stays null');
  assert.equal(await page.evaluate('1 + 1'), 2);
});
