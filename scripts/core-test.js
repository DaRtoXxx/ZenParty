#!/usr/bin/env node
/**
 * ZenParty — tests unitaires du cœur de synchronisation
 * ---------------------------------------------------------------------------
 * Vérifie, sans navigateur ni serveur :
 *   - la robustesse de l'estimation de l'horloge (médiane, rejet des outliers)
 *   - la gestion des durées infinies (directs YouTube Live / Twitch)
 *   - la fenêtre de garde anti-rebond entre actions locales et distantes
 *
 *   node scripts/core-test.js
 */
'use strict';

const { ZenPartyClient, ZenVideoSync } = require('../public/zen-core.js');

let failures = 0;
function check(label, condition, detail) {
  console.log((condition ? '  ✓ ' : '  ✗ ') + label + (detail ? '  ' + detail : ''));
  if (!condition) failures += 1;
}

/* ------------------------------- Fakes ---------------------------------- */

function fakeClient(state) {
  return {
    calls: [],
    isConnected: () => true,
    getState: () => ({
      playing: !!state.playing,
      position: state.position,
      baseTime: 0,
      duration: state.duration || 0
    }),
    play: function (p) { this.calls.push(['play', p]); },
    pause: function (p) { this.calls.push(['pause', p]); },
    seek: function (p) { this.calls.push(['seek', p]); },
    on: () => {},
    off: () => {}
  };
}

function fakeVideo(opts) {
  const video = {
    currentTime: opts.currentTime || 0,
    duration: opts.duration,
    paused: opts.paused !== false,
    seeking: false,
    readyState: 1,
    playbackRate: 1,
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
    addEventListener() {},
    removeEventListener() {},
    getBoundingClientRect: () => ({ width: 640, height: 360 })
  };
  return video;
}

function makeSync(client, video) {
  const sync = new ZenVideoSync(client, {});
  sync.running = true;
  sync.video = video;
  sync._readVideo();
  return sync;
}

/* ------------------------- 1. Horloge serveur --------------------------- */

console.log('\nHorloge serveur');

const clock = new ZenPartyClient({ serverUrl: 'ws://localhost:3000', room: 'ZEN-123' });

function pong(rtt, offset) {
  const sent = Date.now() - rtt;
  clock._onPong({ c: sent, s: sent + rtt / 2 + offset });
}

pong(10, 100);
pong(20, 104);
pong(30, 108);
pong(40, 112);
const median = clock.getMetrics().clockOffset;
check('médiane des 4 échantillons', Math.abs(median - 106) <= 1, `offset=${median} ms`);

pong(6000, 99999);
check('RTT aberrant rejeté', Math.abs(clock.getMetrics().clockOffset - 106) <= 1, `offset=${clock.getMetrics().clockOffset} ms`);

clock._onPong({ c: Date.now() - 5, s: NaN });
check('horodatage NaN rejeté', Math.abs(clock.getMetrics().clockOffset - 106) <= 1, `offset=${clock.getMetrics().clockOffset} ms`);

clock._onPong({ c: Date.now() + 5000, s: Date.now() });
check('RTT négatif rejeté', Math.abs(clock.getMetrics().clockOffset - 106) <= 1, `offset=${clock.getMetrics().clockOffset} ms`);

check('échantillons conservés', clock.getMetrics().samples === 4, `${clock.getMetrics().samples} échantillons`);

clock._state = { playing: true, position: 10, baseTime: Date.now() - 1000, duration: 0 };
const advanced = clock.remotePosition();
check('position avancée par le temps serveur', advanced >= 10.9 && advanced <= 11.4, `${advanced.toFixed(2)} s`);

clock._state = { playing: true, position: 10, baseTime: Date.now() + 3600 * 1000, duration: 0 };
check('horloge incohérente bornée', clock.remotePosition() === 10, `${clock.remotePosition()} s`);

/* ----------------------- 2. Directs / durée infinie --------------------- */

console.log('\nFlux en direct (durée infinie)');

const liveClient = fakeClient({ playing: true, position: 10 });
const liveVideo = fakeVideo({ duration: Infinity, currentTime: 11, paused: false });
const liveSync = makeSync(liveClient, liveVideo);

check('direct détecté', liveSync.live === true);
check('durée ramenée à 0', liveSync.duration === 0, `duration=${liveSync.duration}`);

liveSync._tick();
check('pas de changement de vitesse', liveVideo.playbackRate === 1, `rate=${liveVideo.playbackRate}`);
check('pas de seek pour 1 s de décalage', liveClient.calls.length === 0, `${liveClient.calls.length} appel(s)`);

liveVideo.currentTime = 15; // 5 s d'avance sur un direct
liveSync.guardUntil = 0;
liveSync._tick();
check('seek franc au-delà de 3 s', Math.abs(liveVideo.currentTime - 10) < 0.01, `t=${liveVideo.currentTime}`);

liveVideo.currentTime = 4; // 6 s de retard
liveSync.guardUntil = 0;
liveSync._tick();
check('recalage appliqué', Math.abs(liveVideo.currentTime - 10) < 0.01, `t=${liveVideo.currentTime.toFixed(2)}`);

const vodClient = fakeClient({ playing: false, position: 200 });
const vodVideo = fakeVideo({ duration: 100, currentTime: 0, paused: true });
const vodSync = makeSync(vodClient, vodVideo);

vodSync._tick();
check('cible bornée à la durée (VOD)', Math.abs(vodVideo.currentTime - 99.9) < 0.01, `t=${vodVideo.currentTime.toFixed(2)}`);

/* -------------------- 3. Garde anti-rebond local/distant --------------- */

console.log('\nFenêtre de garde (anti-rebond)');

const echoClient = fakeClient({ playing: true, position: 42 });
const echoVideo = fakeVideo({ duration: 100, currentTime: 42.1, paused: false });
const echoSync = makeSync(echoClient, echoVideo);

echoSync._onPlay();
check('écho de notre propre play() ignoré', echoClient.calls.length === 0, `${echoClient.calls.length} appel(s)`);

echoVideo.currentTime = 5;
echoSync._onPlay();
check('vraie action locale transmise', echoClient.calls.length === 1 && echoClient.calls[0][0] === 'play');

const seekClient = fakeClient({ playing: false, position: 10 });
const seekVideo = fakeVideo({ duration: 100, currentTime: 10, paused: true });
const seekSync = makeSync(seekClient, seekVideo);

seekSync._applySeek(seekVideo, 20);
seekSync._onSeeked();
check('pas de rebond après un seek programmé', seekClient.calls.length === 0, `${seekClient.calls.length} appel(s)`);

seekSync._ignoreLocalUntil = 0;
seekSync._onSeeked();
check('seek utilisateur transmis après la garde', seekClient.calls.length === 1 && seekClient.calls[0][0] === 'seek');

const pauseClient = fakeClient({ playing: true, position: 30 });
const pauseVideo = fakeVideo({ duration: 100, currentTime: 30, paused: false });
const pauseSync = makeSync(pauseClient, pauseVideo);

pauseSync._safePlay(pauseVideo);
pauseSync._onPause();
check('pause echo ignorée après un play()', pauseClient.calls.length === 0, `${pauseClient.calls.length} appel(s)`);

/* --------------------------------- Fin ---------------------------------- */

console.log('');
if (failures) {
  console.log(`✗ ${failures} test(s) en échec`);
  process.exit(1);
}
console.log('✓ Tous les tests unitaires passent.');
