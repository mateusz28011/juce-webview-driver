#!/usr/bin/env node
/*
 * no-modal-click.mjs — the client half of the hosted "[top-layer]" case without
 * :modal in tests/Test_HostedWebView.cpp. The page makes :modal and
 * :popover-open throw, as an engine without them does, and holds:
 *   - #mless: a modeless dialog (show()) in a clipping, transformed box that
 *     hides its target #in-mless;
 *   - #mless2: a modeless dialog in a clipping box that is no containing block
 *     for its fixed child #fixed-child, drawn outside the box;
 *   - #strip: a modal dialog (showModal()) with only a 4 px strip on screen,
 *     its wide button #in-strip;
 *   - #mless3: a modeless dialog in a clipping, transformed box that shows
 *     only the top 4 px of its target #in-mless3;
 *   - #sdlg: a modeless dialog in such a box in the shadow root of #shost; its
 *     <slot> shows the host's child #in-slot, which the box hides.
 * It tries a click on each target with the real client (on the last two also
 * at a given position) and prints one JSON line:
 *
 *   { mless: { hit, result, clicks }, fixed: {...}, strip: {...}, strip4: {...},
 *     strip4At: {...}, slotted: {...}, slottedAt: {...}, error? }
 *
 * where clicks lists the ids of every element a click event reached (document
 * capture listener), so an event that lands on another element shows.
 *
 *   node tests/hosted/no-modal-click.mjs <discovery.json>
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const watchdog = setTimeout(() => { console.log(JSON.stringify({ error: 'no-modal-click.mjs timed out' })); process.exit(3); }, 30000);
const out = {};
let page = null;
try {
  const client = process.env.WVD_E2E_MODULE ? pathToFileURL(process.env.WVD_E2E_MODULE).href : new URL('../../tools/e2e.mjs', import.meta.url).href;
  const { connect } = await import(client);
  const { port, token } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  page = await connect({ port, token, timeout: 5000, log: () => {} });
  const probe = async (opener, sel, closer, position) => {
    await page.evaluate(`window.clicks = []; ${opener}`);
    const hit = await page.evaluate(`window.__wvd.stateAt(document.querySelector(${JSON.stringify(sel)})).hit`);
    let result = 'clicked';
    try { await page.locator(sel).click({ timeout: 1500, ...(position ? { position } : {}) }); } catch (e) { result = String(e && e.message || e).slice(0, 120); }
    const clicks = JSON.parse(await page.evaluate('JSON.stringify(window.clicks)'));
    await page.evaluate(closer);
    return { hit, result, clicks };
  };
  out.modalThrows = await page.evaluate("(function () { try { document.body.matches(':modal'); return false } catch (e) { return true } })()");
  out.mless = await probe("document.getElementById('mless').show()", '#in-mless', "document.getElementById('mless').close()");
  out.fixed = await probe("document.getElementById('mless2').show()", '#fixed-child', "document.getElementById('mless2').close()");
  out.strip = await probe("document.getElementById('strip').showModal()", '#in-strip', "document.getElementById('strip').close()");
  const m3 = ["document.getElementById('mless3').show()", '#in-mless3', "document.getElementById('mless3').close()"];
  out.strip4 = await probe(...m3);
  out.strip4At = await probe(...m3, { x: 5, y: 2 });
  const sd = "document.getElementById('shost').shadowRoot.getElementById('sdlg')";
  const sl = [`${sd}.show()`, '#in-slot', `${sd}.close()`];
  out.slotted = await probe(...sl);
  out.slottedAt = await probe(...sl, { x: 5, y: 5 });
} catch (e) {
  out.error = String(e && e.message || e);
} finally {
  page?.close();
  clearTimeout(watchdog);
}
console.log(JSON.stringify(out));
