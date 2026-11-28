'use strict';

/**
 * Test de bout en bout : deux onglets de démo + injection du bookmarklet.
 *   node scripts/e2e-test.js
 */
const { chromium } = require('playwright');

const BASE = 'http://localhost:3000';

const videoState = (page) => page.evaluate(() => {
  const v = document.getElementById('demoVideo');
  return { paused: v.paused, t: v.currentTime, duration: v.duration };
});

(async () => {
  let failures = 0;
  const check = (label, condition, detail) => {
    console.log((condition ? '  ✓ ' : '  ✗ ') + label + (detail ? '  ' + detail : ''));
    if (!condition) failures += 1;
  };

  const browser = await chromium.launch({
    args: ['--autoplay-policy=no-user-gesture-required']
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  context.on('page', (page) => {
    page.on('pageerror', (err) => errors.push(err.message));
  });

  /* ---------------------- Deux onglets de démonstration ---------------------- */
  const roomA = 'ZEN-' + String(Math.floor(100 + Math.random() * 800));
  const roomB = 'ZEN-' + String(Math.floor(100 + Math.random() * 800));
  const a = await context.newPage();
  const b = await context.newPage();

  await a.goto(BASE + '/demo.html?room=' + roomA);
  await b.goto(BASE + '/demo.html?room=' + roomA);

  await a.waitForFunction(() => document.getElementById('demoStatus').textContent.includes('Connecté'), null, { timeout: 8000 });
  await b.waitForFunction(() => document.getElementById('demoStatus').textContent.includes('Connecté'), null, { timeout: 8000 });
  await a.waitForFunction(() => document.getElementById('demoVideo').readyState >= 1, null, { timeout: 8000 });
  await b.waitForFunction(() => document.getElementById('demoVideo').readyState >= 1, null, { timeout: 8000 });
  console.log('✓ deux onglets connectés au salon ' + roomA);

  // Lecture depuis A
  await a.evaluate(() => document.getElementById('demoVideo').play());
  await a.waitForTimeout(1800);
  const sa = await videoState(a);
  const sb = await videoState(b);
  check('lecture diffusée', !sa.paused && !sb.paused, `A=${sa.t.toFixed(2)}s B=${sb.t.toFixed(2)}s`);
  check('positions proches', Math.abs(sa.t - sb.t) < 1.5, `écart=${Math.abs(sa.t - sb.t).toFixed(2)}s`);

  // Seek depuis A
  await a.evaluate(() => { document.getElementById('demoVideo').currentTime = 6; });
  await b.waitForFunction(() => {
    const v = document.getElementById('demoVideo');
    return v.currentTime > 5 && v.currentTime < 12;
  }, null, { timeout: 5000 }).catch(() => {});
  const sb2 = await videoState(b);
  check('seek diffusé', Math.abs(sb2.t - 6) < 1.5, `B=${sb2.t.toFixed(2)}s`);

  // Pause depuis A
  await a.evaluate(() => document.getElementById('demoVideo').pause());
  await a.waitForTimeout(1000);
  const sb3 = await videoState(b);
  check('pause diffusée', sb3.paused === true, `B paused=${sb3.paused}`);

  /* ---------------------------- Bookmarklet iOS ---------------------------- */
  const res = await fetch(BASE + '/api/bookmarklet?room=' + roomB + '&name=Test');
  const data = await res.json();
  check('bookmarklet généré', data.ok && data.code.indexOf('javascript:') === 0, `${data.length} caractères`);

  const c = await context.newPage();
  await c.goto(BASE + '/demo.html');
  await c.waitForFunction(() => document.getElementById('demoVideo').readyState >= 1, null, { timeout: 8000 });

  await c.evaluate((code) => {
    const source = decodeURIComponent(code.slice('javascript:'.length));
    (0, eval)(source);
  }, data.code);

  await c.waitForSelector('#zenparty-bookmarklet-root', { timeout: 8000 });
  await c.waitForTimeout(1500);

  const pill = await c.evaluate(() => {
    const root = document.querySelector('#zenparty-bookmarklet-root');
    const pillEl = root.shadowRoot.querySelector('.pill');
    return pillEl ? pillEl.textContent.replace(/\s+/g, ' ').trim() : '';
  });
  check('pastille injectée', pill.includes(roomB), JSON.stringify(pill));
  check('pastille connectée', pill.includes('Connecté'), JSON.stringify(pill));

  // Simule une suspension/reprise mobile : une nouvelle socket rejoint le même salon.
  const prior = await c.evaluate(() => {
    window.__oldZenSocket = window.__zenPartyBookmarklet.client._ws;
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
    return window.__zenPartyBookmarklet.client.room;
  });
  await c.waitForFunction(() => window.__zenPartyBookmarklet.client.isConnected(), null, { timeout: 8000 });
  const resumed = await c.evaluate(() => ({
    newSocket: window.__oldZenSocket !== window.__zenPartyBookmarklet.client._ws,
    room: window.__zenPartyBookmarklet.client.room,
    status: document.querySelector('#zenparty-bookmarklet-root').shadowRoot.querySelector('.state').textContent
  }));
  check('reprise après suspension et retour au même salon', resumed.newSocket && resumed.room === prior && resumed.status === 'Connecté', JSON.stringify(resumed));
  await c.evaluate(() => { delete document.hidden; });

  // Télécommande depuis le site
  const d = await context.newPage();
  await d.goto(BASE + '/?room=' + roomB);
  await d.waitForSelector('#liveView:not([hidden])', { timeout: 8000 });
  await d.waitForTimeout(1400);
  await d.click('#playPauseBtn');
  await c.waitForTimeout(2200);
  const sc = await videoState(c);
  check('bookmarklet reçoit la lecture', sc.paused === false, `C=${sc.t.toFixed(2)}s`);

  await d.click('#fwdBtn');
  await c.waitForTimeout(1800);
  const sc2 = await videoState(c);
  check('bookmarklet reçoit le seek', sc2.t > 6, `C=${sc2.t.toFixed(2)}s`);

  // Vérifie que le bookmarklet est réinjectable sans doublon
  await c.evaluate((code) => {
    const source = decodeURIComponent(code.slice('javascript:'.length));
    (0, eval)(source);
  }, data.code);
  const count = await c.evaluate(() => document.querySelectorAll('#zenparty-bookmarklet-root').length);
  check('pas de double injection', count === 1, `roots=${count}`);

  // Fermeture manuelle du widget : tout doit disparaître, puis se réinjecter.
  const cleaned = await c.evaluate(() => {
    const api = window.__zenPartyBookmarklet;
    if (!api || typeof api.destroy !== 'function') return { destroyed: false };
    api.destroy();
    return {
      destroyed: true,
      roots: document.querySelectorAll('#zenparty-bookmarklet-root').length,
      api: typeof window.__zenPartyBookmarklet
    };
  });
  check('destroy() nettoie la page', cleaned.destroyed && cleaned.roots === 0 && cleaned.api === 'undefined', JSON.stringify(cleaned));

  await c.evaluate((code) => {
    const source = decodeURIComponent(code.slice('javascript:'.length));
    (0, eval)(source);
  }, data.code);
  await c.waitForSelector('#zenparty-bookmarklet-root', { timeout: 8000 });
  await c.waitForTimeout(1200);
  const back = await c.evaluate(() => {
    const root = document.querySelector('#zenparty-bookmarklet-root');
    const pillEl = root.shadowRoot.querySelector('.pill');
    return pillEl ? pillEl.textContent.replace(/\s+/g, ' ').trim() : '';
  });
  check('réinjection après destroy', back.includes('Connecté'), JSON.stringify(back));

  await a.close();
  await b.close();
  await c.close();
  await d.close();

  console.log('');
  console.log('erreurs JS       :', errors.length ? errors : 'aucune');
  if (errors.length) failures += 1;
  await browser.close();
  process.exit(failures ? 1 : 0);
})().catch((err) => {
  console.error('✗', err);
  process.exit(1);
});
