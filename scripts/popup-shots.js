/**
 * ZenParty — captures d'écran de la popup (un PNG par onglet).
 *   xvfb-run -a node scripts/popup-shots.js
 * Écrit shots/popup-room.png, popup-sync.png, popup-options.png, popup-status.png.
 */
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const os = require('os');
const EXT = path.join(__dirname, '..', 'public', 'extension');
const BASE = 'http://localhost:3000';
const ROOM = 'ZEN-424';
(async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-shot-'));
  const ctx = await chromium.launchPersistentContext(profile, {
    headless: false, channel: 'chromium',
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-sandbox']
  });
  let worker = ctx.serviceWorkers()[0];
  if (!worker) worker = await ctx.waitForEvent('serviceworker', { timeout: 15000 });
  const id = new URL(worker.url()).host;
  const demo = await ctx.newPage();
  await demo.goto(BASE + '/demo.html?room=' + ROOM);
  await demo.waitForTimeout(800);
  const popup = await ctx.newPage();
  await popup.setViewportSize({ width: 340, height: 600 });
  await popup.goto(`chrome-extension://${id}/popup.html`);
  await popup.fill('#server', 'ws://localhost:3000');
  await popup.fill('#room', ROOM);
  await popup.fill('#name', 'Alex');
  await popup.click('.switch');
  await popup.click('.save');
  await popup.waitForTimeout(2200);
  await popup.evaluate(() => { const t = document.getElementById('toast'); if (t) t.hidden = true; });
  await popup.screenshot({ path: 'shots/popup-room.png', fullPage: true });
  for (const tab of ['sync', 'options', 'status']) {
    await popup.click(`.tab[data-tab="${tab}"]`);
    await popup.waitForTimeout(700);
    await popup.screenshot({ path: `shots/popup-${tab}.png`, fullPage: true });
  }
  await ctx.close();
})();
