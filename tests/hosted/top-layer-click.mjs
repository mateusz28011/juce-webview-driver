#!/usr/bin/env node
/*
 * top-layer-click.mjs — the client half of the hosted top-layer case in
 * tests/Test_HostedWebView.cpp. The C++ test hosts a real WebView whose page
 * puts a <dialog> and a popover inside a small transformed, overflow:hidden
 * box, and runs this script with the bridge's discovery file. It opens each in
 * the top layer, reads the probe's verdict and clicks a button inside, with the
 * real client (tools/e2e.mjs, or the module named by WVD_E2E_MODULE), and
 * prints one JSON line of what it saw:
 *
 *   { dialog: { hit, clicks }, popover: { supported, hit, clicks? }, error? }
 *
 *   node tests/hosted/top-layer-click.mjs <discovery.json>
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const watchdog = setTimeout(() => { console.log(JSON.stringify({ error: 'top-layer-click.mjs timed out' })); process.exit(3); }, 30000);
const out = {};
let page = null;
try {
  const client = process.env.WVD_E2E_MODULE ? pathToFileURL(process.env.WVD_E2E_MODULE).href : new URL('../../tools/e2e.mjs', import.meta.url).href;
  const { connect } = await import(client);
  const { port, token } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  page = await connect({ port, token, timeout: 5000, log: () => {} });
  const clicks = () => page.evaluate('JSON.stringify(window.clicks)').then(JSON.parse);
  const probe = async (opener, sel) => {
    await page.evaluate(opener);
    const hit = await page.evaluate(`window.__wvd.stateAt(document.querySelector(${JSON.stringify(sel)})).hit`);
    await page.locator(sel).click({ timeout: 5000 });
    return { hit, clicks: await clicks() };
  };
  out.dialog = await probe("document.getElementById('dlg').showModal()", '#in-dialog');
  await page.evaluate("document.getElementById('dlg').close()");
  // An engine without the Popover API (WebKit before 17) draws the popover as an
  // ordinary box inside the clipping frame: it must not report a hit there.
  const popovers = await page.evaluate("typeof HTMLElement.prototype.showPopover === 'function'");
  if (popovers) out.popover = { supported: true, ...await probe("document.getElementById('pop').showPopover()", '#in-popover') };
  else out.popover = { supported: false, hit: await page.evaluate("window.__wvd.stateAt(document.querySelector('#in-popover')).hit") };
} catch (e) {
  out.error = String(e && e.message || e);
} finally {
  page?.close();
  clearTimeout(watchdog);
}
console.log(JSON.stringify(out));
