/* ---------------------------------------------------------------------------*
 * ZenParty — bootstrap du bookmarklet iOS
 * ---------------------------------------------------------------------------*
 * Ce fichier est concaténé derrière zen-core.js par le serveur (route
 * /api/bookmarklet) et injecté dans la page via un favori Safari.
 * Il attend trois variables déclarées par le wrapper généré :
 *   ZEN_SERVER, ZEN_ROOM, ZEN_NAME
 * Pas de template literal : le serveur retire l'indentation du code.
 * ------------------------------------------------------------------------- */

(function () {
  'use strict';

  if (window.__zenPartyBookmarklet) {
    if (window.__zenPartyBookmarklet.toast) {
      window.__zenPartyBookmarklet.toast('ZenParty est déjà actif sur cette page.');
    }
    return;
  }

  if (!window.ZenPartyClient || !window.ZenVideoSync) {
    alert('ZenParty : client de synchronisation introuvable.\nRégénérez le bookmarklet depuis le site.');
    return;
  }

  var ROOM = ZEN_ROOM;
  var SERVER = ZEN_SERVER;
  var NAME = ZEN_NAME;

  /* iOS : une page HTTPS (YouTube, Twitch…) refuse un ws:// en mixed content.
     On prévient tout de suite plutôt que de laisser l'utilisateur attendre. */
  var MIXED_CONTENT = location.protocol === 'https:' && /^ws:\/\//i.test(SERVER);

  var client = new window.ZenPartyClient({
    serverUrl: SERVER,
    room: ROOM,
    name: NAME,
    role: 'bookmarklet'
  });

  var sync = new window.ZenVideoSync(client);

  var host = null;
  var root = null;
  var els = {};
  var panelOpen = false;
  var noVideoWarned = false;
  var timers = [];
  var destroyed = false;

  /** setTimeout traqué, purgé au destroy(). */
  function later(fn, ms) {
    var id = setTimeout(function () {
      var i = timers.indexOf(id);
      if (i !== -1) timers.splice(i, 1);
      fn();
    }, ms);
    timers.push(id);
    return id;
  }

  function clearTimers() {
    while (timers.length) clearTimeout(timers.pop());
  }

  /* ------------------------------- UI ------------------------------- */

  var CSS = [
    ':host{all:initial;}',
    '*{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;-webkit-tap-highlight-color:transparent;}',
    '.wrap{position:fixed;right:14px;bottom:calc(14px + env(safe-area-inset-bottom,0px));z-index:2147483647;display:flex;flex-direction:column;align-items:flex-end;gap:8px;max-width:min(320px,calc(100vw - 28px));}',
    '.pill{pointer-events:auto;display:flex;align-items:center;min-height:48px;gap:8px;padding:10px 16px;border-radius:999px;background:rgba(10,10,10,.94);border:1px solid #262626;color:#fff;font-size:13px;font-weight:500;cursor:pointer;box-shadow:0 14px 40px rgba(0,0,0,.55);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);user-select:none;-webkit-user-select:none;touch-action:manipulation;transition:border-color .18s ease,transform .18s ease;}',
    '.pill:hover{border-color:#E50914;transform:translateY(-1px);}',
    '.pill:active{transform:translateY(0);}',
    '.dot{width:8px;height:8px;border-radius:50%;background:#71717A;flex:0 0 auto;transition:background .2s ease,box-shadow .2s ease;}',
    '.dot.on{background:#22C55E;box-shadow:0 0 0 3px rgba(34,197,94,.18);}',
    '.dot.connecting{background:#F59E0B;box-shadow:0 0 0 3px rgba(245,158,11,.18);animation:zenpulse 1.2s ease-in-out infinite;}',
    '.code{font-variant-numeric:tabular-nums;letter-spacing:.06em;font-weight:700;}',
    '.sep{width:1px;height:14px;background:#333;}',
    '.state{color:#A1A1AA;font-size:12px;}',
    '.panel{pointer-events:auto;width:300px;background:rgba(10,10,10,.97);border:1px solid #262626;border-radius:16px;padding:16px;color:#fff;box-shadow:0 24px 70px rgba(0,0,0,.7);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);animation:zenin .16s ease-out;}',
    '.panel[hidden]{display:none;}',
    '.head{display:flex;align-items:center;justify-content:space-between;margin-bottom:14px;}',
    '.brand{font-size:13px;font-weight:700;letter-spacing:.02em;display:flex;align-items:center;gap:8px;}',
    '.brand i{width:18px;height:18px;border-radius:5px;background:#E50914;display:inline-flex;align-items:center;justify-content:center;font-style:normal;font-size:9px;color:#fff;}',
    '.x{min-width:44px;min-height:44px;background:none;border:0;color:#71717A;font-size:20px;line-height:1;cursor:pointer;padding:0 2px;}',
    '.x:hover{color:#fff;}',
    '.grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:14px;}',
    '.kv{background:#141414;border:1px solid #222;border-radius:10px;padding:9px 10px;display:flex;flex-direction:column;gap:3px;}',
    '.kv span{font-size:10px;text-transform:uppercase;letter-spacing:.1em;color:#71717A;}',
    '.kv b{font-size:13px;font-weight:600;font-variant-numeric:tabular-nums;}',
    '.actions{display:grid;grid-template-columns:1fr 1fr;gap:8px;}',
    '.btn{min-height:44px;border-radius:10px;border:1px solid #333;background:#1B1B1B;color:#fff;font-size:13px;font-weight:600;cursor:pointer;touch-action:manipulation;transition:background .15s ease,border-color .15s ease;}',
    '.btn:hover{border-color:#555;background:#222;}',
    '.btn.primary{background:#E50914;border-color:#E50914;}',
    '.btn.primary:hover{background:#F6121D;border-color:#F6121D;}',
    '.foot{display:flex;align-items:center;justify-content:space-between;margin-top:12px;font-size:11px;color:#71717A;}',
    '.link{background:none;border:0;color:#A1A1AA;font-size:11px;cursor:pointer;padding:0;text-decoration:underline;}',
    '.link:hover{color:#fff;}',
    '.toast{pointer-events:auto;background:#141414;border:1px solid #333;color:#E5E5E5;font-size:12px;padding:10px 14px;border-radius:12px;box-shadow:0 16px 40px rgba(0,0,0,.6);animation:zenin .18s ease-out;max-width:100%;}',
    '.toast.out{opacity:0;transform:translateY(6px);transition:opacity .25s ease,transform .25s ease;}',
    '.warn{color:#F59E0B;font-size:11px;margin-top:8px;line-height:1.4;}',
    '@keyframes zenpulse{0%,100%{opacity:1;}50%{opacity:.35;}}',
    '@keyframes zenin{from{opacity:0;transform:translateY(6px) scale(.99);}to{opacity:1;transform:none;}}',
    '@media (prefers-reduced-motion:reduce){.pill,.panel,.toast{animation:none!important;transition:none!important;}}'
  ].join('\n');

  function buildUI() {
    host = document.createElement('div');
    host.id = 'zenparty-bookmarklet-root';
    host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;

    var style = document.createElement('style');
    style.textContent = CSS;
    root.appendChild(style);

    var wrap = document.createElement('div');
    wrap.className = 'wrap';
    wrap.innerHTML =
      '<div class="pill" role="button" tabindex="0" aria-expanded="false" aria-label="ZenParty, ouvrir le panneau">' +
        '<span class="dot"></span>' +
        '<span class="code">' + ROOM + '</span>' +
        '<span class="sep"></span>' +
        '<span class="state" role="status" aria-live="polite">Connexion…</span>' +
      '</div>' +
      '<div class="panel" hidden>' +
        '<div class="head"><span class="brand"><i>▶</i> ZenParty</span>' +
        '<button class="x" type="button" aria-label="Fermer">×</button></div>' +
        '<div class="grid">' +
          '<div class="kv"><span>Salon</span><b class="room">—</b></div>' +
          '<div class="kv"><span>État</span><b class="state2">—</b></div>' +
          '<div class="kv"><span>Décalage</span><b class="drift">—</b></div>' +
          '<div class="kv"><span>Spectateurs</span><b class="peers">—</b></div>' +
        '</div>' +
        '<div class="actions">' +
          '<button class="btn primary" type="button" data-act="toggle">Lecture</button>' +
          '<button class="btn" type="button" data-act="resync">Resynchroniser</button>' +
        '</div>' +
        '<div class="foot"><span class="video">Recherche de vidéo…</span>' +
        '<button class="link" type="button" data-act="quit">Quitter</button></div>' +
        '<div class="warn" hidden></div>' +
      '</div>';
    root.appendChild(wrap);

    els.pill = wrap.querySelector('.pill');
    els.panel = wrap.querySelector('.panel');
    els.dot = wrap.querySelector('.dot');
    els.state = wrap.querySelector('.state');
    els.room = wrap.querySelector('.room');
    els.state2 = wrap.querySelector('.state2');
    els.drift = wrap.querySelector('.drift');
    els.peers = wrap.querySelector('.peers');
    els.video = wrap.querySelector('.video');
    els.warn = wrap.querySelector('.warn');

    wrap.querySelector('.x').addEventListener('click', togglePanel);
    els.pill.addEventListener('click', togglePanel);
    els.pill.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        togglePanel();
      }
    });
    els.panel.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-act]');
      if (!btn) return;
      var act = btn.getAttribute('data-act');
      if (act === 'toggle') {
        client.toggle();
      } else if (act === 'resync') {
        sync.resync();
        toast('Resynchronisation demandée.');
      } else if (act === 'quit') {
        destroy();
      }
    });

    (document.body || document.documentElement).appendChild(host);
    els.room.textContent = ROOM;
  }

  function togglePanel() {
    panelOpen = !panelOpen;
    els.panel.hidden = !panelOpen;
    els.pill.setAttribute('aria-expanded', panelOpen ? 'true' : 'false');
  }

  function toast(message) {
    if (!root) return;
    var el = document.createElement('div');
    el.className = 'toast';
    el.textContent = message;
    root.appendChild(el);
    later(function () {
      el.classList.add('out');
      later(function () {
        if (el.parentNode) el.parentNode.removeChild(el);
      }, 280);
    }, 3200);
  }

  function setDot(status) {
    if (!els.dot) return;
    els.dot.className = 'dot' + (status === 'online' ? ' on' : status === 'connecting' ? ' connecting' : '');
  }

  function updateStatus(status) {
    if (!els.state) return;
    setDot(status === 'online' && !client.isConnected() ? 'connecting' : status);
    if (status === 'online') {
      els.state.textContent = 'Connexion au salon…';
    } else if (status === 'connecting') {
      els.state.textContent = 'Connexion…';
    } else {
      els.state.textContent = 'Hors ligne';
    }
  }

  function renderState() {
    if (!els.state2) return;
    var st = client.getState();
    els.state2.textContent = st.playing ? 'Lecture' : 'En pause';
    var toggleBtn = els.panel.querySelector('[data-act="toggle"]');
    if (toggleBtn) toggleBtn.textContent = st.playing ? 'Pause' : 'Lecture';
  }

  function renderPeers() {
    if (!els.peers) return;
    var n = client.getPeers().length;
    els.peers.textContent = n + (n > 1 ? ' connectés' : ' connecté');
  }

  function renderDrift(value) {
    if (!els.drift) return;
    if (!isFinite(value)) {
      els.drift.textContent = '—';
      return;
    }
    var v = Math.round(value * 100) / 100;
    els.drift.textContent = (v > 0 ? '+' : '') + v.toFixed(2) + ' s';
    els.drift.style.color = Math.abs(v) > 0.5 ? '#F59E0B' : '#22C55E';
  }

  function showWarning(message) {
    if (!els.warn) return;
    els.warn.hidden = false;
    els.warn.textContent = message;
  }

  /** Démonte proprement le widget : plus aucun timer ni listener ne survit. */
  function destroy() {
    if (destroyed) return;
    destroyed = true;

    clearTimers();

    try {
      sync.stop();
    } catch (err) {
      /* ignore */
    }

    try {
      client.disconnect();
    } catch (err) {
      /* ignore */
    }

    document.removeEventListener('click', unlock, true);
    document.removeEventListener('touchend', unlock, true);

    if (host && host.parentNode) host.parentNode.removeChild(host);
    host = null;
    root = null;
    els = {};
    panelOpen = false;
    noVideoWarned = false;

    try {
      delete window.__zenPartyBookmarklet;
    } catch (err) {
      window.__zenPartyBookmarklet = undefined;
    }
  }

  /* ---------------------------- Événements ---------------------------- */

  client.on('status', function (status) {
    updateStatus(status);
  });

  client.on('state', function () {
    renderState();
  });

  client.on('peers', function () {
    renderPeers();
  });

  client.on('welcome', function () {
    if (els.state) els.state.textContent = 'Connecté';
    setDot('online');
    if (els.warn) els.warn.hidden = true;
    renderPeers();
    toast('Connecté au salon ' + ROOM + '.');
  });

  client.on('server-error', function (msg) {
    toast((msg && msg.message) || 'Erreur du serveur.');
  });

  client.on('error', function () {
    showWarning('Connexion impossible. Vérifiez que le serveur est accessible (wss:// sur les pages HTTPS).');
  });

  sync.on('drift', function (drift) {
    renderDrift(drift);
  });

  sync.on('video', function (video) {
    if (!els.video) return;
    if (video) {
      els.video.textContent = 'Vidéo détectée';
      els.video.style.color = '#22C55E';
      noVideoWarned = false;
      renderState();
    } else {
      els.video.textContent = 'Aucune vidéo sur cette page';
      els.video.style.color = '#71717A';
      if (!noVideoWarned) {
        noVideoWarned = true;
        toast('Aucune vidéo détectée. Ouvrez une page contenant un lecteur vidéo.');
      }
    }
  });

  sync.on('needs-gesture', function () {
    toast('Touchez la page pour autoriser la lecture.');
  });

  // iOS peut bloquer play() sans geste : on retente au premier toucher.
  function unlock() {
    try {
      if (!client.getState().playing) return;
      var v = sync.video;
      if (!v) return;
      if (v.paused && typeof sync._safePlay === 'function') sync._safePlay(v);
    } catch (err) {
      /* ignore */
    }
    document.removeEventListener('click', unlock, true);
    document.removeEventListener('touchend', unlock, true);
  }
  document.addEventListener('click', unlock, true);
  document.addEventListener('touchend', unlock, true);

  /* ------------------------------ Démarrage ------------------------------ */

  function boot() {
    try {
      buildUI();
    } catch (err) {
      // Shadow DOM indisponible (CSP très stricte) : on continue sans UI.
      if (window.console && console.warn) console.warn('[ZenParty] UI indisponible', err);
      host = null;
      root = null;
      els = {};
    }

    updateStatus('connecting');
    renderState();

    if (MIXED_CONTENT) {
      showWarning('Ce site est en HTTPS : le navigateur bloquera une connexion ws://. Régénérez le bookmarklet depuis un serveur HTTPS/WSS.');
    }

    try {
      sync.start();
    } catch (err) {
      /* ignore */
    }
    client.connect();

    window.__zenPartyBookmarklet = {
      client: client,
      sync: sync,
      toast: toast,
      destroy: destroy
    };
  }

  // Le <body> peut manquer au moment de l'injection (page encore en cours de
  // parsing) : on attend qu'il existe, avec une limite pour ne pas fuir.
  if (document.body) {
    boot();
  } else {
    var retries = 0;
    var waitBody = function () {
      if (document.body || retries >= 40) {
        boot();
        return;
      }
      retries += 1;
      setTimeout(waitBody, 50);
    };
    setTimeout(waitBody, 50);
  }
})();
