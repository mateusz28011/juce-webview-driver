/*
 * meter-pixels.mjs — checks that a native screenshot of the demo's WebGL meter
 * really shows the meter at a known gain, not just that a PNG was written.
 *
 * The PNG is decoded by the WebView itself (createImageBitmap + a 2D canvas), so
 * no PNG decoder ships here. Only a few pixel rows (ROWS) come back to Node,
 * where checkMeterRows() judges them: a pure function, so it can be fed
 * synthetic rows.
 */
import fs from 'node:fs';

/**
 * Where the sampled rows sit, as fractions of the image height. The outer two
 * sit 12 CSS px inside the 80 px meter (clear of its 8 px corner radius), so a
 * crop shifted up or down by that much puts one of them off the meter.
 */
export const ROWS = [0.15, 0.5, 0.85];

// The page draws a teal bar (#2dd4bf) over a dark track (#161b22). Screenshots go
// through the display's colour space, so classify by shape, not by exact values.
// Both are opaque: a transparent pixel is not the meter, whatever its RGB says.
const isBar = (r, g, b, a) => a > 250 && g > 150 && b > 120 && r < 130 && g - r > 80;
// Dark, but not pure black: an empty or failed capture is black, the track is not.
const isTrack = (r, g, b, a) => a > 250 && Math.max(r, g, b) < 70 && Math.max(r, g, b) >= 12;

/**
 * Throws unless every row in `rows` (RGBA bytes, sampled at ROWS) shows the bar
 * from the left edge up to `gain` of the width and the track from there to the
 * right edge, and the image has the element's aspect ratio (`box` in CSS px).
 */
export function checkMeterRows({ width, height, rows }, { gain, box, tolerance = 0.04 }) {
  if (!(width > 0 && height > 0)) throw new Error(`meter screenshot is empty (${width}x${height})`);
  if (rows.length !== ROWS.length) throw new Error(`got ${rows.length} pixel rows, expected ${ROWS.length}`);

  // A native capture is at least 1 device px per CSS px: a thumbnail is no proof.
  if (width < Math.floor(box.w * 0.9) || height < Math.floor(box.h * 0.9))
    throw new Error(`screenshot is ${width}x${height}, too small for the ${box.w}x${box.h} meter`);

  // A crop of some other region rarely keeps the element's shape.
  const aspect = width / height, expectedAspect = box.w / box.h;
  if (Math.abs(aspect / expectedAspect - 1) > 0.1)
    throw new Error(`screenshot is ${width}x${height} (aspect ${aspect.toFixed(2)}), the meter is ${box.w}x${box.h} (aspect ${expectedAspect.toFixed(2)}): wrong crop`);

  rows.forEach((row, i) => checkRow(row, width, `row y=${Math.floor(height * ROWS[i])}`, { gain, tolerance }));
}

function checkRow(row, width, where, { gain, tolerance }) {
  if (row.length !== width * 4) throw new Error(`${where}: ${row.length} bytes, expected ${width * 4}`);

  const kind = [];
  for (let x = 0; x < width; x++) {
    const px = row.slice(x * 4, x * 4 + 4);
    kind.push(isBar(...px) ? 'bar' : isTrack(...px) ? 'track' : 'other');
  }
  const describe = (x) => `${where} x=${x} rgba(${row.slice(x * 4, x * 4 + 4).join(',')})`;

  // The bar starts at the left edge and is one unbroken run up to the boundary.
  const margin = Math.max(2, Math.round(width * 0.01));
  if (kind[margin] !== 'bar')
    throw new Error(`expected the teal bar at the left edge, got ${kind[margin]} at ${describe(margin)}`);
  let edge = margin;
  while (edge < width && kind[edge] === 'bar') edge++;
  const fraction = edge / width;
  if (Math.abs(fraction - gain) > tolerance)
    throw new Error(`${where}: teal bar ends at ${(fraction * 100).toFixed(1)}% of the width, expected ${(gain * 100).toFixed(0)}% for gain ${gain}`);

  // Past the boundary (allowing a few antialiased columns) it is all track.
  for (let x = edge + margin; x < width - margin; x++)
    if (kind[x] !== 'track')
      throw new Error(`expected the dark track right of the bar, got ${kind[x]} at ${describe(x)}`);
}

/** Decode `pngPath` in the page and return { width, height, rows } for the ROWS. */
export async function readMeterRows(page, pngPath) {
  const b64 = fs.readFileSync(pngPath).toString('base64');
  try {
    // Ship the PNG in slices so no single eval request gets large.
    await page.evaluate(`(window.__meterPng = '', true)`);
    for (let i = 0; i < b64.length; i += 30000)
      await page.evaluate(`(window.__meterPng += ${JSON.stringify(b64.slice(i, i + 30000))}, true)`);

    await page.evaluate(`(() => {
      window.__meterPx = null;
      const bytes = Uint8Array.from(atob(window.__meterPng), (c) => c.charCodeAt(0));
      createImageBitmap(new Blob([bytes], { type: 'image/png' })).then((bmp) => {
        const c = document.createElement('canvas');
        c.width = bmp.width; c.height = bmp.height;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(bmp, 0, 0);
        const rows = ${JSON.stringify(ROWS)}.map((f) =>
          Array.from(ctx.getImageData(0, Math.floor(bmp.height * f), bmp.width, 1).data));
        window.__meterPx = JSON.stringify({ width: bmp.width, height: bmp.height, rows });
        bmp.close();
      }).catch((e) => { window.__meterPx = JSON.stringify({ error: String(e) }); });
      return true;
    })()`);
    await page.waitForFunction(`window.__meterPx !== null`);
    const result = JSON.parse(await page.readBig(`window.__meterPx`));
    if (result.error) throw new Error(`the page could not decode ${pngPath}: ${result.error}`);
    return result;
  } finally {
    await page.evaluate(`(delete window.__meterPng, delete window.__meterPx, true)`).catch(() => {});
  }
}
