#!/usr/bin/env node
/*
 * reveal-click.mjs — the client half of the hosted reveal case in
 * tests/Test_HostedWebView.cpp. The C++ test hosts a real WebView whose page has
 * a scroll container rotated by 45deg, and runs this script with the bridge's
 * discovery file. It drives that page with the real client (tools/e2e.mjs, or
 * the module named by WVD_E2E_MODULE), clicks two targets without a position,
 * and prints one JSON line of what it saw:
 *
 *   { corner: { clicks, scroll }, far: { clicks, scroll }, error? }
 *
 *   node tests/hosted/reveal-click.mjs <discovery.json>
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const watchdog = setTimeout(() => { console.log(JSON.stringify({ error: 'reveal-click.mjs timed out' })); process.exit(3); }, 30000);
const out = {};
let page = null;
try {
  const client = process.env.WVD_E2E_MODULE ? pathToFileURL(process.env.WVD_E2E_MODULE).href : new URL('../../tools/e2e.mjs', import.meta.url).href;
  const { connect } = await import(client);
  const { port, token } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  page = await connect({ port, token, timeout: 5000, log: () => {} });
  const state = () => page.evaluate("(() => { const s = document.getElementById('scroller'); return JSON.stringify({ clicks: window.clicks, scroll: [s.scrollLeft, s.scrollTop] }); })()").then(JSON.parse);
  // Only a small corner of #corner shows in the rotated scrollport.
  await page.locator('#corner').click({ timeout: 5000 });
  out.corner = await state();
  // #far is clipped away entirely: revealing it scrolls the rotated container.
  await page.locator('#far').click({ timeout: 5000 });
  out.far = await state();
} catch (e) {
  out.error = String(e && e.message || e);
} finally {
  page?.close();
  clearTimeout(watchdog);
}
console.log(JSON.stringify(out));
