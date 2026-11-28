'use strict';

/**
 * ZenParty — script de contenu (Manifest V3)
 * ---------------------------------------------------------------------------*
 * 1. Détecte la balise <video> de la page (YouTube, Twitch, Plex, Vimeo…).
 * 2. Applique l'état du salon reçu du service worker (play / pause / seek).
 * 3. Remonte les actions locales de l'utilisateur vers le service worker.
 * 4. Affiche une pastille flottante (Shadow DOM, insensible au CSS du site).
 *
 * Performance : le MutationObserver est filtré (seules les mutations qui
 * touchent un <video> déclenchent un scan) et le scan est regroupé, ce qui
 * évite de parcourir tout le DOM à chaque frame d'une SPA comme YouTube.
 * ---------------------------------------------------------------------------*
 */

(() => {
  if (window.__zenPartyContentScript) return;
  window.__zenPartyContentScript = true;

  const IS_TOP = window.top === window;

  const state = {
    room: '',
    server: '',
    enabled: false,
    connected: false,
    playing: false,
    position: 0,
    at: Date.now(),
    duration: 0,
    drift: 0,
    peers: 0,
    mode: 'host',          // host | viewer
    seekThreshold: 1.2,
    driftThreshold: 0.18,
    live: false
  };

  let video = null;
  let guardUntil = 0;          // on n'applique plus l'état distant…
  let ignoreLocalUntil = 0;    // …et on ignore nos propres événements
  let host = null;
  let root = null;
  let els = {};
  let mounted = false;
  let lastDriftAt = 0;
  let lastVideoReported = null;
  let scanQueued = false;

  /* ------------------------------------------------------------------ *
   *  Transport vers le service worker
   * ------------------------------------------------------------------ */

  /** Consomme chrome.runtime.lastError (sinon : "Unchecked runtime.lastError"). */
  function swallowLastError() {
    const err = chrome.runtime && chrome.runtime.lastError;
    return err ? String(err.message || err) : null;
  }

  function sendBackground(payload) {
    try {
      chrome.runtime.sendMessage(payload, () => {
        // Extension rechargée : le script de contenu est orphelin, l'erreur
        // est normale et ne doit pas remonter dans la console de la page.
        swallowLastError();
      });
    } catch (err) {
      /* idem, port fermé */
    }
  }

  function sendLocal(action, position, duration) {
    if (!state.enabled || !state.connected) return;
    // En mode spectateur, la page ne pilote jamais le salon.
    if (state.mode === 'viewer') return;
    sendBackground({
      type: 'ZEN:LOCAL',
      action,
      position: isFinite(position) ? position : 0,
      duration: isFinite(duration) ? duration : 0
    });
  }

  /* ------------------------------------------------------------------ *
   *  Détection de la vidéo
   * ------------------------------------------------------------------ */

  function pickVideo() {
    const videos = document.querySelectorAll('video');
    if (!videos.length) return null;

    let best = null;
    let bestScore = -1;
    for (let i = 0; i < videos.length; i++) {
      const v = videos[i];
      let rect;
      try {
        rect = v.getBoundingClientRect();
      } catch (err) {
        continue;
      }
      if (rect.width < 40 || rect.height < 40) continue;
      const score = rect.width * rect.height;
      if (score > bestScore) {
        bestScore = score;
        best = v;
      }
    }
    return best || videos[0];
  }

  function readDuration(v) {
    if (!v) return 0;
    const d = Number(v.duration);
    return isFinite(d) && d > 0 ? d : 0;
  }

  function isLiveVideo(v) {
    if (!v) return false;
    const d = Number(v.duration);
    // Infinity = direct (YouTube Live, Twitch) ; une durée > 24 h est traitée pareil.
    return d === Infinity || (isFinite(d) && d > 86400);
  }

  function attachVideo(v) {
    detachVideo();
    if (!v) return;
    video = v;
    v.addEventListener('play', onLocalEvent);
    v.addEventListener('pause', onLocalEvent);
    v.addEventListener('seeked', onLocalEvent);
    v.addEventListener('ended', onLocalEvent);
    state.duration = readDuration(v);
    state.live = isLiveVideo(v);
    updateVideoLabel();
    reportVideo(true);
  }

  function detachVideo() {
    if (!video) return;
    video.removeEventListener('play', onLocalEvent);
    video.removeEventListener('pause', onLocalEvent);
    video.removeEventListener('seeked', onLocalEvent);
    video.removeEventListener('ended', onLocalEvent);
    video = null;
    state.duration = 0;
    state.live = false;
  }

  function scanVideo() {
    const next = pickVideo();
    if (next !== video) {
      attachVideo(next);
    } else if (video) {
      // Même balise, mais les métadonnées ont pu arriver (VOD → durée connue).
      state.duration = readDuration(video);
      state.live = isLiveVideo(video);
    }
    reportVideo(false);
  }

  /** Un seul scan différé pour toute une rafale de mutations. */
  function queueScan(delay) {
    if (scanQueued) return;
    scanQueued = true;
    setTimeout(() => {
      scanQueued = false;
      scanVideo();
    }, typeof delay === 'number' ? delay : 180);
  }

  function onLocalEvent(event) {
    if (!video || event.target !== video) return;
    if (!state.enabled || !state.connected) return;
    if (Date.now() < ignoreLocalUntil) return;

    const v = video;
    if (event.type === 'play') {
      sendLocal('play', v.currentTime, readDuration(v));
    } else if (event.type === 'pause') {
      sendLocal('pause', v.currentTime, readDuration(v));
    } else if (event.type === 'seeked') {
      sendLocal('seek', v.currentTime, readDuration(v));
    } else if (event.type === 'ended') {
      const d = readDuration(v);
      sendLocal('pause', d || v.currentTime, d);
    }
  }

  /* ------------------------------------------------------------------ *
   *  Signalement au service worker
   * ------------------------------------------------------------------ */

  function reportVideo(force) {
    const hasVideo = !!video;
    if (!force && lastVideoReported === hasVideo) return;
    lastVideoReported = hasVideo;
    sendBackground({ type: 'ZEN:VIDEO', hasVideo });
  }

  function reportDrift(drift) {
    const t = Date.now();
    if (t - lastDriftAt < 1000) return;
    lastDriftAt = t;
    sendBackground({ type: 'ZEN:DRIFT', value: Math.round(drift * 100) / 100 });
  }

  /* ------------------------------------------------------------------ *
   *  Application de l'état distant
   * ------------------------------------------------------------------ */

  function targetPosition() {
    const elapsed = state.playing ? Math.max(0, (Date.now() - state.at) / 1000) : 0;
    return state.position + elapsed;
  }

  function safePlay(v) {
    guardUntil = Date.now() + 700;
    ignoreLocalUntil = Date.now() + 900;
    try {
      const p = v.play();
      if (p && typeof p.then === 'function') {
        p.then(null, () => {
          toast('Lecture automatique bloquée : cliquez sur la vidéo.');
        });
      }
    } catch (err) {
      toast('Lecture automatique bloquée par la page.');
    }
  }

  function applyPause(v) {
    guardUntil = Date.now() + 700;
    ignoreLocalUntil = Date.now() + 900;
    try { v.pause(); } catch (err) { /* ignore */ }
  }

  function applySeek(v, position) {
    if (!isFinite(position) || position < 0) return;
    guardUntil = Date.now() + 500;
    ignoreLocalUntil = Date.now() + 900;
    try { v.currentTime = position; } catch (err) { /* ignore */ }
  }

  function resetRate(v) {
    if (Math.abs(Number(v.playbackRate) - 1) > 0.02) {
      try { v.playbackRate = 1; } catch (err) { /* ignore */ }
    }
  }

  function enforce() {
    if (!video || !state.enabled || !state.connected) return;

    const v = video;
    if (v.seeking) return;
    state.duration = readDuration(v);
    state.live = isLiveVideo(v);

    let target = targetPosition();
    if (state.duration > 0 && target > state.duration) {
      target = Math.max(0, state.duration - 0.1);
    }

    const drift = v.currentTime - target;
    state.drift = drift;
    renderDrift(drift);
    reportDrift(drift);

    if (Date.now() < guardUntil) return;

    const seekThreshold = state.live ? 3 : state.seekThreshold;
    const driftThreshold = state.live ? 0 : state.driftThreshold;

    if (state.playing && v.paused) {
      safePlay(v);
      return;
    }

    if (!state.playing && !v.paused) {
      applyPause(v);
      return;
    }

    if (!state.playing) {
      if (Math.abs(drift) > seekThreshold) applySeek(v, target);
      return;
    }

    const abs = Math.abs(drift);

    // Sur un direct, on ne touche jamais à la vitesse de lecture.
    if (state.live) {
      if (abs > seekThreshold) applySeek(v, target);
      else resetRate(v);
      return;
    }

    if (abs > seekThreshold) {
      applySeek(v, target);
    } else if (driftThreshold > 0 && abs > driftThreshold) {
      const rate = drift > 0 ? 0.94 : 1.06;
      if (Math.abs(v.playbackRate - rate) > 0.02) {
        try { v.playbackRate = rate; } catch (err) { /* ignore */ }
      }
    } else {
      resetRate(v);
    }
  }

  function applyRemote(msg) {
    if (!msg) return;
    state.playing = !!msg.playing;
    state.position = Number(msg.position) || 0;
    state.at = Number(msg.at) || Date.now();
    state.duration = Number(msg.duration) || 0;
    guardUntil = Date.now() + 500;
    renderState();
    enforce();
  }

  /* ------------------------------------------------------------------ *
   *  Interface flottante (Shadow DOM)
   * ------------------------------------------------------------------ */

  const CSS = [
    ':host{all:initial;}',
    '*{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;}',
    '.wrap{position:fixed;right:14px;bottom:14px;z-index:2147483647;display:flex;flex-direction:column;align-items:flex-end;gap:8px;max-width:min(320px,calc(100vw - 28px));}',
    '.pill{pointer-events:auto;display:flex;align-items:center;gap:8px;padding:10px 14px;border-radius:999px;background:rgba(10,10,10,.94);border:1px solid #262626;color:#fff;font-size:13px;font-weight:500;cursor:pointer;box-shadow:0 14px 40px rgba(0,0,0,.55);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);user-select:none;transition:border-color .18s ease,transform .18s ease;}',
    '.pill:hover{border-color:#E50914;transform:translateY(-1px);}',
    '.dot{width:8px;height:8px;border-radius:50%;background:#71717A;flex:0 0 auto;}',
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
    '.x{background:none;border:0;color:#71717A;font-size:20px;line-height:1;cursor:pointer;padding:0 2px;}',
    '.x:hover{color:#fff;}',
    '.grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:14px;}',
    '.kv{background:#141414;border:1px solid #222;border-radius:10px;padding:9px 10px;display:flex;flex-direction:column;gap:3px;}',
    '.kv span{font-size:10px;text-transform:uppercase;letter-spacing:.1em;color:#71717A;}',
    '.kv b{font-size:13px;font-weight:600;font-variant-numeric:tabular-nums;}',
    '.actions{display:grid;grid-template-columns:1fr 1fr;gap:8px;}',
    '.btn{height:38px;border-radius:10px;border:1px solid #333;background:#1B1B1B;color:#fff;font-size:13px;font-weight:600;cursor:pointer;}',
    '.btn:hover{border-color:#555;background:#222;}',
    '.btn.primary{background:#E50914;border-color:#E50914;}',
    '.btn.primary:hover{background:#F6121D;border-color:#F6121D;}',
    '.foot{display:flex;align-items:center;justify-content:space-between;margin-top:12px;font-size:11px;color:#71717A;}',
    '.link{background:none;border:0;color:#A1A1AA;font-size:11px;cursor:pointer;padding:0;text-decoration:underline;}',
    '.link:hover{color:#fff;}',
    '.toast{pointer-events:auto;background:#141414;border:1px solid #333;color:#E5E5E5;font-size:12px;padding:10px 14px;border-radius:12px;box-shadow:0 16px 40px rgba(0,0,0,.6);animation:zenin .18s ease-out;max-width:100%;}',
    '.toast.out{opacity:0;transform:translateY(6px);transition:opacity .25s ease,transform .25s ease;}',
    '@keyframes zenpulse{0%,100%{opacity:1;}50%{opacity:.35;}}',
    '@keyframes zenin{from{opacity:0;transform:translateY(6px) scale(.99);}to{opacity:1;transform:none;}}',
    '@media (prefers-reduced-motion:reduce){.pill,.panel,.toast{animation:none!important;transition:none!important;}}'
  ].join('\n');

  function mount() {
    if (mounted) return;
    mounted = true;

    host = document.createElement('div');
    host.id = 'zenparty-extension-root';
    host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;

    const style = document.createElement('style');
    style.textContent = CSS;
    root.appendChild(style);

    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    wrap.innerHTML =
      '<div class="pill" role="button" tabindex="0" aria-expanded="false" aria-label="ZenParty, ouvrir le panneau">' +
        '<span class="dot"></span>' +
        '<span class="code">—</span>' +
        '<span class="sep"></span>' +
        '<span class="state">Hors ligne</span>' +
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
        '<button class="link" type="button" data-act="quit">Désactiver</button></div>' +
      '</div>';
    root.appendChild(wrap);

    els.pill = wrap.querySelector('.pill');
    els.panel = wrap.querySelector('.panel');
    els.dot = wrap.querySelector('.dot');
    els.code = wrap.querySelector('.code');
    els.state = wrap.querySelector('.state');
    els.room = wrap.querySelector('.room');
    els.state2 = wrap.querySelector('.state2');
    els.drift = wrap.querySelector('.drift');
    els.peers = wrap.querySelector('.peers');
    els.video = wrap.querySelector('.video');

    els.pill.addEventListener('click', togglePanel);
    els.pill.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        togglePanel();
      }
    });

    els.panel.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.getAttribute('data-act');
      if (act === 'toggle') {
        // On passe par le service worker : c'est lui qui connaît l'état du
        // salon (et qui applique le mode spectateur).
        sendBackground({ type: 'ZEN:COMMAND', action: 'toggle' });
      } else if (act === 'resync') {
        sendBackground({ type: 'ZEN:COMMAND', action: 'resync' });
        toast('Resynchronisation demandée.');
      } else if (act === 'quit') {
        try {
          chrome.storage.local.set({ enabled: false }, () => { swallowLastError(); });
        } catch (err) {
          /* ignore */
        }
      }
    });

    (document.body || document.documentElement).appendChild(host);
    render();
  }

  function unmount() {
    if (!mounted) return;
    mounted = false;
    if (host && host.parentNode) host.parentNode.removeChild(host);
    host = null;
    root = null;
    els = {};
  }

  function togglePanel() {
    if (!els.panel) return;
    const open = els.panel.hidden;
    els.panel.hidden = !open;
    els.pill.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  function toast(message) {
    if (!root) return;
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = message;
    root.appendChild(el);
    setTimeout(() => {
      el.classList.add('out');
      setTimeout(() => {
        if (el.parentNode) el.parentNode.removeChild(el);
      }, 280);
    }, 3200);
  }

  function renderDrift(drift) {
    if (!els.drift) return;
    if (!isFinite(drift)) {
      els.drift.textContent = '—';
      return;
    }
    const v = Math.round(drift * 100) / 100;
    els.drift.textContent = (v > 0 ? '+' : '') + v.toFixed(2) + ' s';
    els.drift.style.color = Math.abs(v) > 0.5 ? '#F59E0B' : '#22C55E';
  }

  function renderState() {
    if (!els.state2) return;
    els.state2.textContent = state.playing ? 'Lecture' : 'En pause';
    const btn = els.panel && els.panel.querySelector('[data-act="toggle"]');
    if (btn) btn.textContent = state.playing ? 'Pause' : 'Lecture';
  }

  function updateVideoLabel() {
    if (!els.video) return;
    if (video) {
      els.video.textContent = state.live ? 'Direct détecté' : 'Vidéo détectée';
      els.video.style.color = '#22C55E';
    } else {
      els.video.textContent = 'Aucune vidéo sur cette page';
      els.video.style.color = '#71717A';
    }
  }

  function render() {
    if (!els.code) return;
    els.code.textContent = state.room || '—';
    els.room.textContent = state.room || '—';
    els.state.textContent = state.connected
      ? 'Connecté'
      : state.enabled
        ? 'Connexion…'
        : 'Désactivé';
    els.dot.className = 'dot' + (state.connected ? ' on' : state.enabled ? ' connecting' : '');
    els.peers.textContent = String(state.peers || 0) + (state.peers > 1 ? ' connectés' : ' connecté');
    renderState();
    updateVideoLabel();
  }

  /* ------------------------------------------------------------------ *
   *  Messages du service worker
   * ------------------------------------------------------------------ */

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'ZEN:CONFIG') {
      applyConfig(msg.config);
    } else if (msg.type === 'ZEN:APPLY') {
      applyRemote(msg);
    } else if (msg.type === 'ZEN:STATUS') {
      state.connected = msg.status === 'online';
      state.peers = Number(msg.peers) || 0;
      state.room = msg.room || state.room;
      render();
      if (state.connected) enforce();
    } else if (msg.type === 'ZEN:TOAST') {
      toast(msg.text);
    }
  });

  function applyConfig(config) {
    if (!config) return;
    state.room = String(config.room || '').toUpperCase().trim();
    state.server = config.server || '';
    state.enabled = !!config.enabled;
    state.mode = config.mode === 'viewer' ? 'viewer' : 'host';
    state.seekThreshold = isFinite(Number(config.seekThreshold)) && Number(config.seekThreshold) > 0
      ? Number(config.seekThreshold) : 1.2;
    state.driftThreshold = isFinite(Number(config.driftThreshold)) && Number(config.driftThreshold) >= 0
      ? Number(config.driftThreshold) : 0.18;

    if (!state.enabled) {
      unmount();
      detachVideo();
      reportVideo(true);
      return;
    }
    if (IS_TOP) mount();
    render();
    scanVideo();
  }

  /* ------------------------------------------------------------------ *
   *  Boucles
   * ------------------------------------------------------------------ */

  setInterval(scanVideo, 1200);
  setInterval(() => {
    if (document.hidden) return;   // onglet en arrière-plan : on ne force rien
    enforce();
  }, 400);
  scanVideo();

  // SPA (YouTube, Twitch, Netflix…) : la vidéo change sans rechargement.
  // On filtre les mutations pour ne réagir qu'à celles qui touchent un <video>,
  // puis on regroupe les scans : le coût devient indépendant du volume de DOM.
  if (typeof MutationObserver === 'function') {
    const observer = new MutationObserver((records) => {
      if (document.hidden) return;
      if (!records || !records.length) return;
      for (let i = 0; i < records.length; i++) {
        if (touchesVideo(records[i])) {
          queueScan(180);
          return;
        }
      }
    });
    const target = document.documentElement || document.body;
    if (target) {
      observer.observe(target, { childList: true, subtree: true });
    }
  }

  function touchesVideo(record) {
    const added = record.addedNodes;
    const removed = record.removedNodes;
    if (added && added.length && listContainsVideo(added)) return true;
    if (removed && removed.length && listContainsVideo(removed)) return true;
    return false;
  }

  function listContainsVideo(list) {
    for (let i = 0; i < list.length; i++) {
      const node = list[i];
      if (!node) continue;
      if (node.nodeName === 'VIDEO') return true;
      if (node.nodeType === 1 && typeof node.querySelector === 'function') {
        try {
          if (node.querySelector('video')) return true;
        } catch (err) {
          /* nœud détaché */
        }
      }
    }
    return false;
  }

  // YouTube émet un événement dédié à chaque navigation interne.
  window.addEventListener('yt-navigate-finish', () => queueScan(350));

  // Le service worker peut ne pas être prêt au premier essai : on réessaie.
  let helloAttempts = 0;
  function hello() {
    try {
      chrome.runtime.sendMessage({ type: 'ZEN:HELLO' }, (response) => {
        swallowLastError();
        if (!response || !response.ok) {
          if (helloAttempts < 6) {
            helloAttempts += 1;
            setTimeout(hello, 350);
          }
          return;
        }
        applyConfig(response.config);
        if (response.status) {
          state.connected = response.status === 'online';
          render();
        }
      });
    } catch (err) {
      if (helloAttempts < 6) {
        helloAttempts += 1;
        setTimeout(hello, 350);
      }
    }
  }

  hello();
})();
