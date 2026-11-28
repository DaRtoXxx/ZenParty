'use strict';

/**
 * Test de l'extension MV3 (Chromium + Xvfb).
 *   xvfb-run -a node scripts/extension-test.js
 */
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const os = require('os');

const EXT = path.join(__dirname, '..', 'public', 'extension');
const BASE = 'http://localhost:3000';
const ROOM = 'ZEN-' + String(Math.floor(100 + Math.random() * 800));

(async () => {
  let failures = 0;
  const check = (label, condition, detail) => {
    console.log((condition ? '  ✓ ' : '  ✗ ') + label + (detail ? '  ' + detail : ''));
    if (!condition) failures += 1;
  };

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-ext-'));
  const context = await chromium.launchPersistentContext(profile, {
    headless: false,
    channel: 'chromium',
    args: [
      `--disable-extensions-except=${EXT}`,
      `--load-extension=${EXT}`,
      '--autoplay-policy=no-user-gesture-required',
      '--no-sandbox'
    ]
  });

  let worker = context.serviceWorkers()[0];
  if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 15000 });
  const extensionId = new URL(worker.url()).host;
  console.log('✓ extension chargée :', extensionId);

  const errors = [];
  context.on('page', (page) => {
    page.on('pageerror', (err) => errors.push(err.message));
  });

  // Page vidéo
  const demo = await context.newPage();
  await demo.goto(BASE + '/demo.html');
  await demo.waitForFunction(() => document.getElementById('demoVideo').readyState >= 1, null, { timeout: 10000 });
  console.log('✓ page de démonstration ouverte');

  // Popup
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await popup.fill('#server', 'ws://localhost:3000');
  await popup.fill('#room', ROOM);
  await popup.click('.switch');
  await popup.click('.save');
  await popup.waitForTimeout(1200);
  const popupStatus = await popup.textContent('#status');
  console.log('popup status     :', popupStatus.replace(/\s+/g, ' ').trim());
  check('popup connecté', /Connecté/.test(popupStatus), popupStatus.replace(/\s+/g, ' ').trim());
  await popup.screenshot({ path: path.join(__dirname, '..', 'shots', 'popup.png') });

  // La pastille doit apparaître sur la page vidéo
  await demo.waitForSelector('#zenparty-extension-root', { timeout: 10000 });
  await demo.waitForTimeout(800);
  const pill = await demo.evaluate(() => {
    const root = document.querySelector('#zenparty-extension-root');
    const el = root.shadowRoot.querySelector('.pill');
    return el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
  });
  check('pastille sur la page', pill.includes(ROOM), JSON.stringify(pill));
  check('pastille connectée', pill.includes('Connecté'), JSON.stringify(pill));

  // Télécommande depuis le site
  const controller = await context.newPage();
  await controller.goto(BASE + '/?room=' + ROOM);
  await controller.waitForSelector('#liveView:not([hidden])', { timeout: 10000 });
  await controller.waitForTimeout(1200);
  await controller.click('#playPauseBtn');
  await demo.waitForTimeout(2500);

  const state = await demo.evaluate(() => {
    const v = document.getElementById('demoVideo');
    return { paused: v.paused, t: v.currentTime };
  });
  check('extension applique la lecture', state.paused === false, `t=${state.t.toFixed(2)}s`);

  await controller.click('#fwdBtn');
  await demo.waitForTimeout(2500);
  const state2 = await demo.evaluate(() => {
    const v = document.getElementById('demoVideo');
    return { paused: v.paused, t: v.currentTime };
  });
  check('extension applique le seek', state2.t > 5, `t=${state2.t.toFixed(2)}s`);

  // Pause depuis la vidéo → le site doit suivre
  await demo.evaluate(() => document.getElementById('demoVideo').pause());
  await controller.waitForTimeout(1200);
  const controllerState = (await controller.textContent('#stateLabel')).trim();
  check('action locale remontée au site', controllerState === 'En pause', controllerState);

  // ---------------------------------------------------------------
  //  Onglets de la popup
  // ---------------------------------------------------------------
  const tabChecks = [];
  for (const [tab, panel] of [['sync', 'panel-sync'], ['options', 'panel-options'], ['status', 'panel-status'], ['room', 'panel-room']]) {
    await popup.click(`.tab[data-tab="${tab}"]`);
    await popup.waitForTimeout(120);
    const visible = await popup.evaluate((id) => {
      const el = document.getElementById(id);
      return !!el && !el.hidden && el.getClientRects().length > 0;
    }, panel);
    const selected = await popup.getAttribute(`.tab[data-tab="${tab}"]`, 'aria-selected');
    tabChecks.push(visible && selected === 'true');
  }
  check('4 onglets de la popup', tabChecks.every(Boolean), tabChecks.join(','));
  await popup.screenshot({ path: path.join(__dirname, '..', 'shots', 'popup.png') });

  // Le panneau Statut doit exposer la latence mesurée
  await popup.click('.tab[data-tab="status"]');
  await popup.waitForTimeout(300);
  const rtt = (await popup.textContent('#stRtt')).trim();
  check('latence affichée', /\d+ ms/.test(rtt), rtt);

  // ---------------------------------------------------------------
  //  Décalage personnel (+2 s)
  // ---------------------------------------------------------------
  await popup.click('.tab[data-tab="sync"]');
  const before = await demo.evaluate(() => document.getElementById('demoVideo').currentTime);
  await popup.$eval('#syncOffset', (el) => {
    el.value = '2';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await popup.waitForTimeout(1600);
  const after = await demo.evaluate(() => document.getElementById('demoVideo').currentTime);
  const delta = after - before;
  check('décalage personnel appliqué', Math.abs(delta - 2) < 0.6, `Δ=${delta.toFixed(2)}s`);
  await popup.$eval('#syncOffset', (el) => {
    el.value = '0';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await popup.waitForTimeout(1200);

  // ---------------------------------------------------------------
  //  Mode spectateur : la page ne pilote plus le salon
  // ---------------------------------------------------------------
  await popup.click('.tab[data-tab="options"]');
  await popup.click('.seg[data-mode="viewer"]');
  await popup.waitForTimeout(900);
  await demo.evaluate(() => document.getElementById('demoVideo').play());
  await controller.waitForTimeout(1400);
  const viewerState = (await controller.textContent('#stateLabel')).trim();
  check('mode spectateur (non émission)', viewerState === 'En pause', viewerState);

  await popup.click('.seg[data-mode="host"]');
  await popup.waitForTimeout(600);
  await popup.screenshot({ path: path.join(__dirname, '..', 'shots', 'popup-options.png') });

  console.log('');
  console.log('erreurs JS       :', errors.length ? errors : 'aucune');
  if (errors.length) failures += 1;

  await context.close();
  process.exit(failures ? 1 : 0);
})().catch((err) => {
  console.error('✗', err);
  process.exit(1);
});
