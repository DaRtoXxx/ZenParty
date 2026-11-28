'use strict';

/**
 * ZenParty — popup de l'extension (Manifest V3)
 * ---------------------------------------------------------------------------*
 * Quatre onglets : Salon · Synchro · Options · Statut.
 * Le popup ne possède aucune connexion WebSocket : il interroge le service
 * worker (ZEN:POPUP) et lui envoie des commandes (ZEN:COMMAND).
 * ---------------------------------------------------------------------------*
 */

const DEFAULTS = {
  enabled: false,
  room: '',
  server: 'ws://localhost:3000',
  name: '',
  mode: 'host',
  autoJoin: false,
  seekThreshold: 1.2,
  driftThreshold: 0.18,
  syncOffset: 0
};

const TABS = ['room', 'sync', 'options', 'status'];
const TAB_STORAGE_KEY = 'popupTab';
const POLL_MS = 900;

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => Array.from(document.querySelectorAll(selector));

let config = Object.assign({}, DEFAULTS);
let live = null;          // dernier état renvoyé par le service worker
let pollTimer = null;
let posTimer = null;
let toastTimer = null;
let saveTimer = null;
let activeTab = 'room';

/* ------------------------------------------------------------------ *
 *  Onglets
 * ------------------------------------------------------------------ */

function showTab(name, persist) {
  if (TABS.indexOf(name) === -1) name = 'room';
  activeTab = name;

  $$('.tab').forEach((tab) => {
    const on = tab.getAttribute('data-tab') === name;
    tab.setAttribute('aria-selected', on ? 'true' : 'false');
    tab.tabIndex = on ? 0 : -1;
  });

  $$('[data-panel]').forEach((panel) => {
    panel.hidden = panel.getAttribute('data-panel') !== name;
  });

  if (persist !== false) {
    storageSet({ [TAB_STORAGE_KEY]: name });
  }
}

function moveTab(delta) {
  const index = TABS.indexOf(activeTab);
  showTab(TABS[(index + delta + TABS.length) % TABS.length]);
}

$$('.tab').forEach((tab) => {
  tab.addEventListener('click', () => showTab(tab.getAttribute('data-tab')));
  tab.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowRight') { event.preventDefault(); moveTab(1); }
    else if (event.key === 'ArrowLeft') { event.preventDefault(); moveTab(-1); }
    else if (event.key === 'Home') { event.preventDefault(); showTab(TABS[0]); }
    else if (event.key === 'End') { event.preventDefault(); showTab(TABS[TABS.length - 1]); }
  });
});

/* ------------------------------------------------------------------ *
 *  Stockage
 * ------------------------------------------------------------------ */

function storageGet(defaults) {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(defaults, (items) => {
        void chrome.runtime.lastError;
        resolve(items || Object.assign({}, defaults));
      });
    } catch (err) {
      resolve(Object.assign({}, defaults));
    }
  });
}

function storageSet(values) {
  try {
    const p = chrome.storage.local.set(values);
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch (err) {
    /* stockage indisponible */
  }
}

/* ------------------------------------------------------------------ *
 *  Chargement
 * ------------------------------------------------------------------ */

async function load() {
  const stored = await storageGet(Object.assign({}, DEFAULTS, { [TAB_STORAGE_KEY]: 'room' }));
  config = Object.assign({}, DEFAULTS, stored);
  live = null;

  $('#server').value = config.server || '';
  $('#room').value = String(config.room || '').toUpperCase();
  $('#name').value = config.name || '';
  $('#enabled').checked = !!config.enabled;
  $('#autoJoin').checked = !!config.autoJoin;
  $('#syncOffset').value = String(clamp(Number(config.syncOffset) || 0, -3, 3));
  $('#seekThreshold').value = String(config.seekThreshold);
  $('#driftThreshold').value = String(config.driftThreshold);

  setMode(config.mode, false);
  renderOffset();
  updateSiteLink();
  showTab(stored[TAB_STORAGE_KEY] || 'room', false);
  renderStatus(makeFallbackStatus());
  refreshStatus();
}

/* ------------------------------------------------------------------ *
 *  Sauvegarde
 * ------------------------------------------------------------------ */

function readForm() {
  return {
    enabled: $('#enabled').checked,
    room: $('#room').value.trim().toUpperCase(),
    server: $('#server').value.trim().replace(/\/+$/, ''),
    name: $('#name').value.trim().slice(0, 24),
    mode: currentMode(),
    autoJoin: $('#autoJoin').checked,
    seekThreshold: clamp(Number($('#seekThreshold').value) || 1.2, 0.3, 5),
    driftThreshold: clamp(Number($('#driftThreshold').value) || 0, 0, 1),
    syncOffset: clamp(Number($('#syncOffset').value) || 0, -3, 3)
  };
}

function validate(values) {
  let ok = true;
  const serverOk = /^wss?:\/\//i.test(values.server) || /^https?:\/\//i.test(values.server);
  $('#server').setAttribute('aria-invalid', serverOk ? 'false' : 'true');
  if (!serverOk) { $('#server').focus(); ok = false; }

  const roomOk = /^ZEN-\d{3}$/.test(values.room);
  $('#room').setAttribute('aria-invalid', roomOk ? 'false' : 'true');
  if (!roomOk && ok) { $('#room').focus(); ok = false; }

  return ok;
}

function apply(values, silent) {
  config = values;
  storageSet({
    enabled: values.enabled,
    room: values.room,
    server: values.server,
    name: values.name,
    mode: values.mode,
    autoJoin: values.autoJoin,
    seekThreshold: values.seekThreshold,
    driftThreshold: values.driftThreshold,
    syncOffset: values.syncOffset
  });
  updateSiteLink();
  renderModeLock();
  if (!silent) toast('Paramètres enregistrés');
  setTimeout(refreshStatus, 250);
}

$('#form').addEventListener('submit', (event) => {
  event.preventDefault();
  const values = readForm();
  if (!validate(values)) return;
  apply(values, false);
});

$('#room').addEventListener('input', () => {
  $('#room').value = $('#room').value.toUpperCase().replace(/[^ZEN0-9-]/g, '');
});

/* Options : sauvegarde automatique différée sur chaque modification. */
function autoSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const values = readForm();
    if (!/^ZEN-\d{3}$/.test(values.room)) return;
    apply(values, true);
  }, 450);
}

['seekThreshold', 'driftThreshold', 'autoJoin'].forEach((id) => {
  const el = document.getElementById(id);
  if (el) el.addEventListener('change', autoSave);
  if (el) el.addEventListener('input', autoSave);
});

/* ------------------------------------------------------------------ *
 *  Mode hôte / spectateur
 * ------------------------------------------------------------------ */

function currentMode() {
  const on = $('.seg.is-on');
  return on ? on.getAttribute('data-mode') : 'host';
}

function setMode(mode, save) {
  const value = mode === 'viewer' ? 'viewer' : 'host';
  $$('.seg').forEach((seg) => {
    seg.classList.toggle('is-on', seg.getAttribute('data-mode') === value);
    seg.setAttribute('aria-pressed', seg.getAttribute('data-mode') === value ? 'true' : 'false');
  });
  $('#modeNote').textContent = value === 'host'
    ? 'Vos actions (lecture, pause, seek) sont envoyées au salon.'
    : 'Vous recevez la synchronisation sans jamais la commander.';
  if (save) autoSave();
  renderModeLock();
}

$$('.seg').forEach((seg) => {
  seg.addEventListener('click', () => setMode(seg.getAttribute('data-mode'), true));
});

function renderModeLock() {
  const viewer = currentMode() === 'viewer';
  $('#viewerNote').hidden = !viewer;
  $('#btnResync').disabled = viewer;
  $('#syncOffset').disabled = viewer;
  $$('.tbtn').forEach((btn) => { btn.disabled = viewer; });
}

/* ------------------------------------------------------------------ *
 *  Curseur de décalage
 * ------------------------------------------------------------------ */

function renderOffset() {
  const value = clamp(Number($('#syncOffset').value) || 0, -3, 3);
  const label = (value > 0 ? '+' : '') + value.toFixed(1).replace('.', ',') + ' s';
  $('#offsetValue').textContent = label;
  $('#offsetValue').style.color = value === 0 ? '' : '#E50914';
}

$('#syncOffset').addEventListener('input', () => {
  renderOffset();
  autoSave();
});

/* ------------------------------------------------------------------ *
 *  Commandes
 * ------------------------------------------------------------------ */

function command(action, extra) {
  const payload = Object.assign({ type: 'ZEN:COMMAND', action }, extra || {});
  try {
    chrome.runtime.sendMessage(payload, () => {
      const err = chrome.runtime.lastError;
      if (err) toast('Service worker injoignable');
    });
  } catch (err) {
    toast('Service worker injoignable');
  }
  setTimeout(refreshStatus, 120);
}

$$('[data-cmd]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const cmd = btn.getAttribute('data-cmd');
    if (cmd === 'toggle') command('toggle');
    else if (cmd === 'seek') command('seek', { delta: Number(btn.getAttribute('data-delta')) || 0 });
  });
});

$('#btnResync').addEventListener('click', () => {
  command('resync');
  toast('Resynchronisation demandée');
});

/* ------------------------------------------------------------------ *
 *  Statut
 * ------------------------------------------------------------------ */

function makeFallbackStatus() {
  return {
    status: config.enabled ? 'connecting' : 'offline',
    room: String(config.room || '').toUpperCase(),
    peers: 0,
    peersList: [],
    state: null,
    metrics: null,
    video: { count: 0 },
    protocol: '1.0.0'
  };
}

function refreshStatus() {
  try {
    chrome.runtime.sendMessage({ type: 'ZEN:POPUP' }, (response) => {
      const err = chrome.runtime.lastError;
      if (err || !response || !response.ok) {
        renderStatus(makeFallbackStatus());
        return;
      }
      renderStatus(response);
    });
  } catch (err) {
    renderStatus(makeFallbackStatus());
  }
}

function renderStatus(res) {
  live = res || makeFallbackStatus();
  const status = live.status || 'offline';
  const peers = Number(live.peers) || 0;

  /* Barre permanente */
  const bar = $('#status');
  bar.classList.remove('is-online', 'is-connecting');
  if (status === 'online') bar.classList.add('is-online');
  else if (status === 'connecting') bar.classList.add('is-connecting');

  $('.status-text').textContent = status === 'online'
    ? 'Connecté au salon'
    : status === 'connecting'
      ? 'Connexion…'
      : (config.enabled ? 'Hors ligne' : 'Désactivé');
  $('#peers').textContent = peers ? `${peers} connecté${peers > 1 ? 's' : ''}` : '';

  /* Panneau Statut */
  const hero = $('.status-hero');
  hero.classList.remove('is-online', 'is-connecting');
  if (status === 'online') hero.classList.add('is-online');
  else if (status === 'connecting') hero.classList.add('is-connecting');

  $('#stTitle').textContent = status === 'online'
    ? 'En ligne'
    : status === 'connecting'
      ? 'Connexion en cours'
      : (config.enabled ? 'Hors ligne' : 'Désactivé');
  $('#stSub').textContent = status === 'online'
    ? 'Synchronisation active'
    : status === 'connecting'
      ? 'Négociation avec le serveur…'
      : (config.enabled ? 'Le serveur ne répond pas' : 'Activez la synchronisation');

  $('#stRoom').textContent = live.room || '—';
  $('#stServer').textContent = String(config.server || '—').replace(/^wss?:\/\//i, '');
  $('#stPeers').textContent = peers ? String(peers) : '—';

  const metrics = live.metrics || {};
  $('#stRtt').textContent = Number.isFinite(metrics.rtt) ? Math.round(metrics.rtt) + ' ms' : '—';
  $('#stClock').textContent = Number.isFinite(metrics.clockOffset)
    ? (metrics.clockOffset > 0 ? '+' : '') + metrics.clockOffset + ' ms'
    : '—';
  $('#stVersion').textContent = versionLabel();
  $('#stProto').textContent = live.protocol || '—';

  const videoCount = live.video ? Number(live.video.count) || 0 : 0;
  $('#stVideo').textContent = videoCount
    ? videoCount + ' onglet' + (videoCount > 1 ? 's' : '')
    : 'Aucune détectée';

  renderMembers();
  renderSyncPanel();
}

function renderMembers() {
  const list = live && Array.isArray(live.peersList) ? live.peersList : [];
  const you = live && live.you ? String(live.you) : '';
  $('#membersCount').textContent = list.length ? String(list.length) : '—';

  const ul = $('#membersList');
  if (!list.length) {
    ul.innerHTML = '<li class="empty">Aucun participant pour l\'instant.</li>';
    return;
  }

  ul.innerHTML = '';
  list.forEach((peer) => {
    const li = document.createElement('li');
    if (you && peer.id && peer.id === you) li.className = 'is-you';
    const name = String((peer && peer.name) || 'Invité').slice(0, 24);
    const role = String((peer && peer.role) || '');
    const initial = (name.trim()[0] || '?').toUpperCase();
    li.innerHTML =
      '<span class="avatar"></span>' +
      '<span class="who"></span>' +
      '<span class="tag"></span>';
    li.querySelector('.avatar').textContent = initial;
    li.querySelector('.who').textContent = name;
    li.querySelector('.tag').textContent = you && peer.id === you
      ? 'vous'
      : role === 'extension' ? 'extension' : role === 'bookmarklet' ? 'iOS' : 'web';
    ul.appendChild(li);
  });
}

function renderSyncPanel() {
  const st = live && live.state;
  const playing = !!(st && st.playing);

  const toggle = $('#btnToggle');
  if (toggle) toggle.classList.toggle('is-playing', playing);

  $('#readState').textContent = playing ? 'Lecture' : 'En pause';
  $('#readState').className = playing ? 'good' : 'warn';

  const drift = st && Number.isFinite(Number(st.drift)) ? Number(st.drift) : null;
  const driftEl = $('#readDrift');
  if (drift === null) {
    driftEl.textContent = '—';
    driftEl.className = '';
  } else {
    driftEl.textContent = (drift > 0 ? '+' : '') + drift.toFixed(2) + ' s';
    driftEl.className = Math.abs(drift) > 0.5 ? 'warn' : 'good';
  }

  renderLivePosition();
}

function renderLivePosition() {
  const st = live && live.state;
  if (!st) {
    $('#readPos').textContent = '—';
    return;
  }
  const at = Number(st.at) || Date.now();
  const base = Number(st.position) || 0;
  const elapsed = st.playing ? Math.max(0, (Date.now() - at) / 1000) : 0;
  $('#readPos').textContent = formatTime(base + elapsed);
}

function formatTime(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

/* ------------------------------------------------------------------ *
 *  Diagnostic
 * ------------------------------------------------------------------ */

function diagnostic() {
  const m = live && live.metrics ? live.metrics : {};
  return [
    'ZenParty ' + versionLabel() + ' — diagnostic',
    'statut      : ' + (live ? live.status : 'inconnu'),
    'salon       : ' + (live ? live.room : '—'),
    'serveur     : ' + (config.server || '—'),
    'protocole   : ' + ((live && live.protocol) || '—'),
    'participants: ' + ((live && live.peers) || 0),
    'latence     : ' + (Number.isFinite(m.rtt) ? Math.round(m.rtt) + ' ms' : '—'),
    'horloge     : ' + (Number.isFinite(m.clockOffset) ? m.clockOffset + ' ms' : '—'),
    'échantillons: ' + (Number.isFinite(m.samples) ? m.samples : '—'),
    'vidéo       : ' + ((live && live.video && live.video.count) || 0) + ' onglet(s)',
    'mode        : ' + currentMode(),
    'userAgent   : ' + navigator.userAgent
  ].join('\n');
}

$('#btnDiag').addEventListener('click', async () => {
  const text = diagnostic();
  try {
    await navigator.clipboard.writeText(text);
    toast('Diagnostic copié dans le presse-papiers');
  } catch (err) {
    toast('Copie impossible : ouvrez la console');
    console.log(text);
  }
});

/* ------------------------------------------------------------------ *
 *  Divers
 * ------------------------------------------------------------------ */

function versionLabel() {
  try {
    const manifest = chrome.runtime.getManifest();
    return manifest && manifest.version ? 'v' + manifest.version : '—';
  } catch (err) {
    return '—';
  }
}

function updateSiteLink() {
  const server = String(config.server || $('#server').value || '').trim();
  const http = server.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://');
  const room = String(config.room || $('#room').value || '').toUpperCase().trim();
  let url = http || 'http://localhost:3000';
  if (room) url += (url.includes('?') ? '&' : '?') + 'room=' + encodeURIComponent(room);
  $('#openSite').href = url;
}

function toast(message) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2200);
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

$('#version').textContent = versionLabel();

pollTimer = setInterval(refreshStatus, POLL_MS);
posTimer = setInterval(renderLivePosition, 250);
window.addEventListener('unload', () => {
  clearInterval(pollTimer);
  clearInterval(posTimer);
  clearTimeout(toastTimer);
  clearTimeout(saveTimer);
});

load();
