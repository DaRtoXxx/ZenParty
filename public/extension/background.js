'use strict';

/**
 * ZenParty — service worker Manifest V3
 * ---------------------------------------------------------------------------*
 * Rôle : détenir LA connexion WebSocket du salon (les scripts de contenu
 * n'ouvrent pas de socket eux-mêmes) et relayer l'état vers tous les onglets.
 *
 *   content.js ──(ZEN:LOCAL)──▶ background.js ──(WebSocket)──▶ serveur
 *   content.js ◀──(ZEN:APPLY)── background.js ◀──(state)────── serveur
 *
 * Toutes les API chrome.* sont appelées via des helpers qui lisent
 * `chrome.runtime.lastError` : un onglet fermé au mauvais moment ne doit
 * jamais remonter d'exception dans le worker.
 * ---------------------------------------------------------------------------*
 */

importScripts('zen-core.js');

const DEFAULTS = {
  enabled: false,
  room: '',
  server: 'ws://localhost:3000',
  name: '',
  mode: 'host',            // host | viewer
  autoJoin: false,         // rejoindre le salon au démarrage du navigateur
  seekThreshold: 1.2,      // secondes
  driftThreshold: 0.18,    // secondes
  syncOffset: 0            // secondes, décalage personnel
};

let config = Object.assign({}, DEFAULTS);
let client = null;
let status = 'offline';

/** Onglets ayant signalé une balise <video> (id -> booléen). */
const videoTabs = new Map();

/** Dernier décalage mesuré par un script de contenu (secondes). */
let lastDrift = null;

/* ------------------------------------------------------------------ *
 *  Helpers chrome.*
 * ------------------------------------------------------------------ */

/** Consomme l'erreur asynchrone pour éviter "Unchecked runtime.lastError". */
function swallowLastError() {
  const err = chrome.runtime && chrome.runtime.lastError;
  return err ? String(err.message || err) : null;
}

function storageGet(defaults) {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(defaults, (items) => {
        swallowLastError();
        resolve(items && typeof items === 'object' ? items : Object.assign({}, defaults));
      });
    } catch (err) {
      resolve(Object.assign({}, defaults));
    }
  });
}

function storageSet(values) {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.set(values, () => {
        swallowLastError();
        resolve(true);
      });
    } catch (err) {
      resolve(false);
    }
  });
}

function queryTabs() {
  return new Promise((resolve) => {
    try {
      chrome.tabs.query({}, (tabs) => {
        swallowLastError();
        resolve(Array.isArray(tabs) ? tabs : []);
      });
    } catch (err) {
      resolve([]);
    }
  });
}

function sendToTab(tabId, payload) {
  if (!tabId) return;
  try {
    chrome.tabs.sendMessage(tabId, payload, () => {
      // Onglet sans script de contenu, en cours de navigation ou fermé.
      swallowLastError();
    });
  } catch (err) {
    /* id d'onglet invalide */
  }
}

/* ------------------------------------------------------------------ *
 *  Configuration
 * ------------------------------------------------------------------ */

async function loadConfig() {
  const stored = await storageGet(DEFAULTS);
  config = Object.assign({}, DEFAULTS, stored || {});

  // Auto-join : au démarrage du navigateur, on rejoint le dernier salon sans
  // exiger d'ouvrir la popup. On le mémorise pour que l'UI reste cohérente.
  if (config.autoJoin && !config.enabled && config.room && config.server) {
    config.enabled = true;
    storageSet({ enabled: true });
  }

  syncClient();
}

chrome.runtime.onInstalled.addListener(() => {
  loadConfig();
});
chrome.runtime.onStartup.addListener(() => {
  loadConfig();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  let changed = false;
  Object.keys(changes).forEach((key) => {
    if (Object.prototype.hasOwnProperty.call(DEFAULTS, key)) {
      config[key] = changes[key].newValue;
      changed = true;
    }
  });
  if (changed) syncClient();
});

function toWs(url) {
  if (self.ZenPartyClient && self.ZenPartyClient.normalizeServerUrl) {
    return self.ZenPartyClient.normalizeServerUrl(url);
  }
  return String(url || '').replace(/^http/i, 'ws');
}

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function publicConfig() {
  return {
    room: String(config.room || '').toUpperCase().trim(),
    server: config.server || '',
    enabled: !!config.enabled,
    name: config.name || '',
    mode: config.mode === 'viewer' ? 'viewer' : 'host',
    seekThreshold: num(config.seekThreshold, 1.2),
    driftThreshold: num(config.driftThreshold, 0.18),
    syncOffset: num(config.syncOffset, 0)
  };
}

/* ------------------------------------------------------------------ *
 *  Client de synchronisation
 * ------------------------------------------------------------------ */

function syncClient() {
  const room = String(config.room || '').toUpperCase().trim();
  const server = toWs(config.server);

  if (!config.enabled || !room || !server) {
    if (client) {
      try { client.disconnect(); } catch (err) { /* ignore */ }
      client = null;
    }
    setStatus('offline');
    pushConfig();
    return;
  }

  // On ne recrée pas le client si le salon et le serveur sont inchangés :
  // on se contente de repousser la configuration (mode, tolérances, décalage)
  // et l'état courant, pour que les changements prennent effet immédiatement.
  if (client && client.room === room && client.serverUrl === server) {
    pushConfig();
    pushStatus();
    pushState();
    return;
  }

  if (client) {
    try { client.disconnect(); } catch (err) { /* ignore */ }
    client = null;
  }

  client = new self.ZenPartyClient({
    serverUrl: server,
    room,
    name: config.name || 'Extension',
    role: 'extension'
  });

  client.on('status', (next) => setStatus(next));
  client.on('state', () => pushState());
  client.on('peers', () => pushStatus());
  client.on('connected', () => pushStatus());
  client.on('disconnected', () => pushStatus());
  client.on('server-error', (msg) => {
    pushToast((msg && msg.message) || 'Erreur du serveur.');
  });

  client.connect();
  pushConfig();
  pushStatus();
}

function setStatus(next) {
  status = next || 'offline';
  pushStatus();
}

/* ------------------------------------------------------------------ *
 *  Diffusion vers les scripts de contenu
 * ------------------------------------------------------------------ */

function broadcast(payload) {
  queryTabs().then((tabs) => {
    tabs.forEach((tab) => {
      if (!tab || !tab.id) return;
      sendToTab(tab.id, payload);
    });
  });
}

function pushStatus() {
  broadcast({
    type: 'ZEN:STATUS',
    status,
    room: String(config.room || '').toUpperCase().trim(),
    peers: client ? client.getPeers().length : 0
  });
}

function pushState() {
  if (!client) return;
  const st = client.getState();
  const offset = num(config.syncOffset, 0);
  broadcast({
    type: 'ZEN:APPLY',
    playing: !!st.playing,
    // Le décalage personnel s'applique ici : chaque client peut avancer ou
    // retarder son propre lecteur sans toucher aux autres participants.
    position: Math.max(0, st.position + offset),
    at: Date.now(),
    duration: st.duration || 0,
    room: client.room
  });
}

function pushToast(text) {
  broadcast({ type: 'ZEN:TOAST', text: String(text || '') });
}

function pushConfig() {
  broadcast({ type: 'ZEN:CONFIG', config: publicConfig() });
}

function videoCount() {
  let count = 0;
  videoTabs.forEach((hasVideo) => { if (hasVideo) count += 1; });
  return count;
}

chrome.tabs.onRemoved.addListener((tabId) => {
  if (videoTabs.has(tabId)) {
    videoTabs.delete(tabId);
    pushStatus();
  }
});

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info && info.status === 'loading' && videoTabs.has(tabId)) {
    videoTabs.delete(tabId);
  }
});

/* ------------------------------------------------------------------ *
 *  Messages entrants (content script + popup)
 * ------------------------------------------------------------------ */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;

  if (msg.type === 'ZEN:HELLO') {
    sendResponse({ ok: true, config: publicConfig(), status });
    // Le nouvel onglet a besoin de l'état courant dès son arrivée.
    setTimeout(pushState, 150);
    return false;
  }

  if (msg.type === 'ZEN:DRIFT') {
    lastDrift = num(msg.value, 0);
    return false;
  }

  if (msg.type === 'ZEN:VIDEO') {
    const tabId = sender && sender.tab ? sender.tab.id : null;
    if (tabId) {
      videoTabs.set(tabId, !!msg.hasVideo);
      pushStatus();
    }
    return false;
  }

  if (msg.type === 'ZEN:LOCAL') {
    // En mode spectateur, la page ne doit jamais piloter le salon.
    if (!client || !client.isConnected() || publicConfig().mode === 'viewer') return false;
    const position = msg.position === undefined ? undefined : num(msg.position, 0);
    if (msg.action === 'play') client.play(position);
    else if (msg.action === 'pause') client.pause(position);
    else if (msg.action === 'seek') client.seek(position);
    return false;
  }

  if (msg.type === 'ZEN:COMMAND') {
    if (msg.action === 'resync') {
      pushState();
      return false;
    }
    if (!client || !client.isConnected()) return false;
    if (msg.action === 'play') client.play();
    else if (msg.action === 'pause') client.pause();
    else if (msg.action === 'toggle') client.toggle();
    else if (msg.action === 'seek') {
      const delta = num(msg.delta, 0);
      client.seek(Math.max(0, client.getState().position + delta));
    }
    return false;
  }

  if (msg.type === 'ZEN:POPUP') {
    const metrics = client ? client.getMetrics() : null;
    sendResponse({
      ok: true,
      status,
      room: String(config.room || '').toUpperCase().trim(),
      peers: client ? client.getPeers().length : 0,
      peersList: client ? client.getPeers() : [],
      you: client ? client.getYou() : null,
      state: client ? Object.assign(client.getState(), {
        at: Date.now(),
        drift: lastDrift
      }) : null,
      metrics,
      video: { count: videoCount() },
      enabled: !!config.enabled,
      protocol: self.ZenPartyClient ? self.ZenPartyClient.VERSION : '1.0.0'
    });
    return false;
  }

  return false;
});

loadConfig();
