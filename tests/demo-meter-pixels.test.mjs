/*
 * demo-meter-pixels.test.mjs — the demo's screenshot check (examples/demo-plugin)
 * accepts a correct meter and rejects blank, mirrored, wrongly-cropped,
 * transparent and wrong-gain images. Synthetic pixels; no host app.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkMeterRows, ROWS } from '../examples/demo-plugin/test/meter-pixels.mjs';

const BAR = [45, 212, 191], TRACK = [22, 27, 34], BODY = [13, 17, 23], TEXT = [230, 237, 243];
const box = { w: 320, h: 80 };
const gain = 0.25;

// The sampled RGBA rows of a width x height image: colour(x, w, y) per pixel
// (RGB, or RGBA to set the alpha).
const image = (width, height, colour) => ({
  width, height,
  rows: ROWS.map((f) => Math.floor(height * f)).map((y) =>
    Array.from({ length: width }, (_, x) => { const c = colour(x, width, y); return c.length === 4 ? c : [...c, 255]; }).flat()),
});
const meter = (g) => (x, w) => (x < Math.round(w * g) ? BAR : TRACK);
// The same colours with a display-profile shift, as a real capture returns them.
const shifted = (colour) => (x, w) => colour(x, w).map((v, i) => Math.min(255, v + [12, -6, 9][i]));

test('accepts the meter at the expected gain, at 1x and 2x, with a colour shift', () => {
  checkMeterRows(image(320, 80, meter(gain)), { gain, box });
  checkMeterRows(image(640, 160, meter(gain)), { gain, box });
  checkMeterRows(image(640, 160, shifted(meter(gain))), { gain, box });
});

test('rejects a blank capture', () => {
  for (const colour of [[0, 0, 0], TRACK, [255, 255, 255]])
    assert.throws(() => checkMeterRows(image(640, 160, () => colour), { gain, box }), /left edge/);
  assert.throws(() => checkMeterRows({ width: 0, height: 0, rows: [] }, { gain, box }), /empty/);
});

test('rejects the bar on the wrong side', () => {
  const mirrored = (x, w) => meter(gain)(w - 1 - x, w);
  assert.throws(() => checkMeterRows(image(640, 160, mirrored), { gain, box }), /left edge/);
});

test('rejects a capture of the wrong gain', () => {
  assert.throws(() => checkMeterRows(image(640, 160, meter(0.8)), { gain, box }), /expected 25%/);
  // All bar: a meter that never cleared to the track.
  assert.throws(() => checkMeterRows(image(640, 160, () => BAR), { gain, box }), /expected 25%/);
});

test('rejects a wrong crop', () => {
  // Same size, but shifted right by 80 CSS px: page background, then the meter.
  const offset = (x, w) => (x < w / 4 ? BODY : meter(gain)(x - w / 4, w));
  assert.throws(() => checkMeterRows(image(640, 160, offset), { gain, box }), /left edge/);
  // Shifted left: the bar's start is cut off, so it ends too early.
  const cutLeft = (x, w) => meter(gain)(x + w / 8, w);
  assert.throws(() => checkMeterRows(image(640, 160, cutLeft), { gain, box }), /expected 25%/);
  // Wider than the meter: the track runs into the page and its text.
  const wide = (x, w) => (x < w * 0.8 ? meter(gain / 0.8)(x, w * 0.8) : x % 7 ? BODY : TEXT);
  assert.throws(() => checkMeterRows(image(800, 160, wide), { gain, box }), /aspect/);
  // Right shape, wrong place: the slider row, with its teal thumb in the middle.
  const slider = (x, w) => (Math.abs(x - w / 2) < 8 ? BAR : BODY);
  assert.throws(() => checkMeterRows(image(640, 160, slider), { gain, box }), /left edge/);
  // A whole-window shot instead of the element crop.
  assert.throws(() => checkMeterRows(image(800, 600, meter(gain)), { gain, box }), /aspect/);
  // Shifted 24 CSS px down or up (48 device px at 2x): page background above or
  // below the meter. The middle row alone would still look right.
  const down = (x, w, y) => (y < 48 ? BODY : meter(gain)(x, w));
  assert.throws(() => checkMeterRows(image(640, 160, down), { gain, box }), /y=24 /);
  const up = (x, w, y) => (y >= 160 - 48 ? BODY : meter(gain)(x, w));
  assert.throws(() => checkMeterRows(image(640, 160, up), { gain, box }), /y=136/);
});

test('rejects a transparent track', () => {
  const clear = (x, w) => (x < w * gain ? BAR : [0, 0, 0, 0]);
  assert.throws(() => checkMeterRows(image(640, 160, clear), { gain, box }), /dark track.*rgba\(0,0,0,0\)/);
});

test('rejects stray content inside the track', () => {
  const smudge = (x, w) => (Math.abs(x - w * 0.7) < 10 ? TEXT : meter(gain)(x, w));
  assert.throws(() => checkMeterRows(image(640, 160, smudge), { gain, box }), /dark track/);
});

test('rejects rows of the wrong length or count', () => {
  const img = image(640, 160, meter(gain));
  assert.throws(() => checkMeterRows({ ...img, rows: [img.rows[0], img.rows[1].slice(4), img.rows[2]] }, { gain, box }), /bytes/);
  assert.throws(() => checkMeterRows({ ...img, rows: img.rows.slice(1) }, { gain, box }), /pixel rows/);
});

test('rejects a thumbnail with the right shape', () => {
  assert.throws(() => checkMeterRows(image(40, 10, meter(gain)), { gain, box }), /too small/);
});

test('rejects a pure black track', () => {
  const black = (x, w) => (x < w * gain ? BAR : [0, 0, 0]);
  assert.throws(() => checkMeterRows(image(640, 160, black), { gain, box }), /dark track/);
});
