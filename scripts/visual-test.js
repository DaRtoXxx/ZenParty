'use strict';

/* Test visuel + parcours fonctionnel (Playwright). */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const BASE = 'http://localhost:3000';
const SHOTS = path.join(__dirname, '..', 'shots');

async function scrollThrough(page) {
  await page.addStyleTag({ content: 'html{scroll-behavior:auto !important}' });
  await page.evaluate(async () => {
    const height = document.body.scrollHeight;
    for (let y = 0; y < height; y += 400) {
      window.scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 110));
    }
    window.scrollTo(0, 0);
  });
  await page.waitForTimeout(600);
}

async function shotSection(page, selector, file) {
  await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (el) el.scrollIntoView({ block: 'start', behavior: 'instant' });
  }, selector);
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(SHOTS, file) });
}

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const browser = await chromium.launch();
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push('console: ' + msg.text());
  });
  page.on('pageerror', (err) => errors.push('pageerror: ' + err.message));

  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForTimeout(900);
  await page.screenshot({ path: path.join(SHOTS, '01-hero.png') });

  await scrollThrough(page);
  const hidden = await page.evaluate(() => document.querySelectorAll('.reveal:not(.in)').length);
  console.log('reveal manquants :', hidden);
  await page.screenshot({ path: path.join(SHOTS, '02-full.png'), fullPage: true });

  await shotSection(page, '#concept', '03-concept.png');

  // Salon
  await page.fill('#nameInput', 'Alex');
  await page.click('#createBtn');
  await page.waitForSelector('#liveView:not([hidden])', { timeout: 8000 });
  await page.waitForTimeout(1400);
  const code = (await page.textContent('#roomCode')).trim();
  console.log('room code        :', code);
  console.log('connection label :', (await page.textContent('#connLabel')).trim());
  await shotSection(page, '#room', '04-room.png');

  // Second onglet
  const page2 = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page2.on('pageerror', (err) => errors.push('page2: ' + err.message));
  await page2.goto(BASE + '/?room=' + code, { waitUntil: 'networkidle' });
  await page2.waitForSelector('#liveView:not([hidden])', { timeout: 8000 });
  await page2.waitForTimeout(1200);
  await page2.fill('#chatInput', 'Salut depuis le second onglet !');
  await page2.press('#chatInput', 'Enter');
  await page.waitForTimeout(1000);
  const chatText = await page.textContent('#chatLog');
  console.log('chat synchronisé :', chatText.includes('Salut depuis le second onglet'));
  console.log('participants     :', (await page.textContent('#peerCount')).trim());
  await shotSection(page, '#room', '05-room-chat.png');

  // Contrôle croisé
  await page2.click('#playPauseBtn');
  await page.waitForTimeout(900);
  console.log('état page 1      :', (await page.textContent('#stateLabel')).trim());
  console.log('état page 2      :', (await page2.textContent('#stateLabel')).trim());

  // Installation PC
  await shotSection(page, '#install', '06-install-pc.png');

  // Onglet iOS + bookmarklet
  await page.click('#tab-ios');
  await page.waitForTimeout(1800);
  const bmLen = await page.evaluate(() => document.querySelector('#bmCode').value.length);
  console.log('bookmarklet      :', bmLen, 'caractères');
  await shotSection(page, '#install', '07-install-ios.png');

  await shotSection(page, '#tech', '08-tech.png');
  await shotSection(page, '#faq', '09-faq.png');
  await shotSection(page, '.cta-band', '10-cta.png');

  // Mobile
  const mobile = await browser.newPage({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true
  });
  mobile.on('pageerror', (err) => errors.push('mobile: ' + err.message));
  await mobile.goto(BASE, { waitUntil: 'networkidle' });
  await mobile.waitForTimeout(900);
  await mobile.screenshot({ path: path.join(SHOTS, '11-mobile-hero.png') });

  const overflow = await mobile.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth
  }));
  console.log('overflow mobile  :', overflow.scrollWidth > overflow.innerWidth ? 'OUI (' + overflow.scrollWidth + 'px)' : 'non');

  await scrollThrough(mobile);
  await shotSection(mobile, '#install', '13-mobile-install.png');

  const mobileRoom = await browser.newPage({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true
  });
  await mobileRoom.goto(BASE + '/?room=' + code, { waitUntil: 'networkidle' });
  await mobileRoom.waitForSelector('#liveView:not([hidden])', { timeout: 8000 });
  await mobileRoom.waitForTimeout(1500);
  await mobileRoom.screenshot({ path: path.join(SHOTS, '12-mobile-room.png') });
  await mobileRoom.close();

  await mobile.click('#navBurger');
  await mobile.waitForTimeout(400);
  await mobile.screenshot({ path: path.join(SHOTS, '14-mobile-menu.png') });

  console.log('');
  console.log('erreurs JS       :', errors.length ? errors : 'aucune');
  await browser.close();
  process.exit(errors.length ? 1 : 0);
})().catch((err) => {
  console.error('✗', err);
  process.exit(1);
});
