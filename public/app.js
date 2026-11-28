/* ==========================================================================
   ZenParty — logique du site
   Vanilla JS, aucun framework, aucune dépendance.
   ========================================================================== */
(function () {
  'use strict';

  var ROOM_RE = /^ZEN-\d{3}$/;
  var params = new URLSearchParams(window.location.search);
  var $ = function (selector, root) {
    return (root || document).querySelector(selector);
  };
  var $$ = function (selector, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(selector));
  };

  var ICON_PLAY =
    '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true">' +
    '<path d="M8 5.14v13.72c0 .8.87 1.3 1.56.88l10.4-6.86a1.05 1.05 0 0 0 0-1.76L9.56 4.26A1.04 1.04 0 0 0 8 5.14z"/></svg>';
  var ICON_PAUSE =
    '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true">' +
    '<rect x="7" y="5" width="3.6" height="14" rx="1.4"/><rect x="13.4" y="5" width="3.6" height="14" rx="1.4"/></svg>';

  var AVATAR_COLORS = [
    ['#3a1a1d', '#ff9aa1'],
    ['#1a2436', '#9dc1ff'],
    ['#16301f', '#86e3a4'],
    ['#2e2416', '#f0c674'],
    ['#2a1a36', '#c9a6ff'],
    ['#14302f', '#7fe3d9']
  ];

  var ls = {
    get: function (key, fallback) {
      try {
        var value = window.localStorage.getItem('zenparty.' + key);
        return value === null ? fallback : value;
      } catch (err) {
        return fallback;
      }
    },
    set: function (key, value) {
      try {
        window.localStorage.setItem('zenparty.' + key, value);
      } catch (err) {
        /* ignore */
      }
    }
  };

  var isHttp = window.location.protocol.indexOf('http') === 0;
  var defaultServer = isHttp ? window.location.origin : 'http://localhost:3000';

  var app = {
    room: null,
    client: null,
    name: ls.get('name', ''),
    server: ls.get('server', defaultServer) || defaultServer,
    bookmarklets: new Map(),
    errorToastShown: false
  };

  if (!app.name) {
    app.name = 'Invité-' + Math.floor(100 + Math.random() * 900);
  }

  /* ------------------------------------------------------------------ *
   *  Petits utilitaires
   * ------------------------------------------------------------------ */

  function toast(message, type) {
    var el = document.createElement('div');
    el.className = 'toast' + (type ? ' is-' + type : '');
    el.textContent = message;
    var host = $('#toasts');
    if (!host) return;
    host.appendChild(el);
    setTimeout(function () {
      el.classList.add('out');
      setTimeout(function () {
        if (el.parentNode) el.parentNode.removeChild(el);
      }, 300);
    }, 3400);
  }

  function formatTime(seconds) {
    var total = Math.max(0, Math.floor(Number(seconds) || 0));
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    var mm = String(m).padStart(2, '0');
    var ss = String(s).padStart(2, '0');
    return h > 0 ? h + ':' + mm + ':' + ss : mm + ':' + ss;
  }

  function formatBytes(bytes) {
    if (!bytes) return '0 Ko';
    if (bytes < 1024) return bytes + ' o';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1).replace('.0', '') + ' Ko';
    return (bytes / (1024 * 1024)).toFixed(1) + ' Mo';
  }

  function randomRoom() {
    return 'ZEN-' + String(Math.floor(Math.random() * 1000)).padStart(3, '0');
  }

  function initials(name) {
    var parts = String(name || '?').trim().split(/\s+/);
    var first = parts[0] || '?';
    var second = parts[1] || '';
    return (first.charAt(0) + second.charAt(0)).toUpperCase() || '?';
  }

  function setBusy(button, busy) {
    if (!button) return;
    button.disabled = !!busy;
    button.style.opacity = busy ? '0.7' : '';
    button.style.cursor = busy ? 'wait' : '';
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (err) {
      /* on tente le fallback */
    }
    var area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;top:-1000px;left:-1000px;opacity:0;';
    document.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, area.value.length);
    var ok = false;
    try {
      ok = document.execCommand('copy');
    } catch (err) {
      ok = false;
    }
    document.body.removeChild(area);
    return ok;
  }

  function buildRoomUrl(code) {
    var base = window.location.origin + window.location.pathname;
    return base + '?room=' + encodeURIComponent(code);
  }

  /* ------------------------------------------------------------------ *
   *  État de l'interface
   * ------------------------------------------------------------------ */

  function requireClient() {
    if (app.client && app.client.isConnected()) return true;
    toast('Créez ou rejoignez un salon pour utiliser la télécommande.', 'warn');
    return false;
  }

  function showLive(live) {
    $('#setupView').hidden = !!live;
    $('#liveView').hidden = !live;
  }

  function setConn(status) {
    var dot = $('#connDot');
    var label = $('#connLabel');
    if (!dot || !label) return;
    var map = {
      online: ['is-online', 'Connecté'],
      connecting: ['is-connecting', 'Connexion…'],
      offline: ['is-offline', 'Hors ligne']
    };
    var entry = map[status] || map.offline;
    dot.className = 'conn ' + entry[0];
    label.textContent = entry[1];
  }

  function renderState(state) {
    var playing = !!(state && state.playing);
    var badge = $('#stateBadge');
    var label = $('#stateLabel');
    if (badge) {
      badge.textContent = playing ? 'Lecture' : 'En pause';
      badge.style.color = playing ? '#22C55E' : '';
    }
    if (label) label.textContent = playing ? 'Lecture' : 'En pause';
    var btn = $('#playPauseBtn');
    if (btn) {
      btn.innerHTML = playing ? ICON_PAUSE : ICON_PLAY;
      btn.setAttribute('aria-label', playing ? 'Mettre en pause' : 'Reprendre la lecture');
    }
  }

  function renderPeers(peers) {
    var list = $('#peerList');
    var hint = $('#peerHint');
    var count = $('#peerCount');
    if (!list) return;

    list.textContent = '';
    var max = 6;
    var shown = peers.slice(0, max);

    shown.forEach(function (peer, index) {
      var el = document.createElement('span');
      var color = AVATAR_COLORS[index % AVATAR_COLORS.length];
      el.className = 'avatar';
      el.textContent = initials(peer.name);
      el.title = peer.name || 'Invité';
      el.style.background = color[0];
      el.style.color = color[1];
      list.appendChild(el);
    });

    if (peers.length > max) {
      var more = document.createElement('span');
      more.className = 'avatar more';
      more.textContent = '+' + (peers.length - max);
      list.appendChild(more);
    }

    if (count) count.textContent = String(peers.length);
    var peerLabel = $('#peerLabel');
    if (peerLabel) peerLabel.textContent = peers.length > 1 ? 'participants' : 'participant';
    if (hint) {
      hint.textContent = peers.length <= 1
        ? 'Vous êtes seul·e dans le salon.'
        : peers.length + ' participants connectés.';
    }
  }

  function addChat(message) {
    var log = $('#chatLog');
    if (!log) return;
    var empty = $('#chatEmpty');
    if (empty && empty.parentNode) empty.parentNode.removeChild(empty);

    var el = document.createElement('div');
    el.className = 'chat-msg' + (message.self ? ' is-self' : '');

    var who = document.createElement('span');
    who.className = 'chat-who';
    who.textContent = message.name || 'Anonyme';

    var time = document.createElement('span');
    time.className = 'chat-time';
    var at = new Date(message.at || Date.now());
    time.textContent = at.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

    var body = document.createElement('p');
    body.className = 'chat-text';
    body.textContent = message.text || '';

    el.appendChild(who);
    el.appendChild(time);
    el.appendChild(body);
    log.appendChild(el);

    while (log.children.length > 80) {
      log.removeChild(log.firstChild);
    }

    log.scrollTop = log.scrollHeight;
  }

  function addSystem(text) {
    var log = $('#chatLog');
    if (!log) return;
    var empty = $('#chatEmpty');
    if (empty && empty.parentNode) empty.parentNode.removeChild(empty);

    var el = document.createElement('div');
    el.className = 'chat-msg is-system';
    el.textContent = text;
    log.appendChild(el);
    log.scrollTop = log.scrollHeight;
  }

  function resetChat() {
    var log = $('#chatLog');
    if (!log) return;
    log.textContent = '';
    var empty = document.createElement('div');
    empty.className = 'chat-empty';
    empty.id = 'chatEmpty';
    empty.textContent = 'Les messages du salon apparaîtront ici.';
    log.appendChild(empty);
  }

  /* ------------------------------------------------------------------ *
   *  Salon : connexion
   * ------------------------------------------------------------------ */

  function readName() {
    var input = $('#nameInput');
    var value = input ? input.value.trim().replace(/\s+/g, ' ').slice(0, 24) : '';
    if (value) {
      app.name = value;
      ls.set('name', value);
    }
    return app.name;
  }

  function updateUrl(code) {
    try {
      var url = new URL(window.location.href);
      if (code) url.searchParams.set('room', code);
      else url.searchParams.delete('room');
      window.history.replaceState(null, '', url);
    } catch (err) {
      /* ignore */
    }
  }

  async function createRoom() {
    var name = readName();
    setBusy($('#createBtn'), true);

    var code = null;
    try {
      var res = await fetch(app.server + '/api/room/new', { cache: 'no-store' });
      var data = await res.json();
      if (data && data.ok && ROOM_RE.test(String(data.code))) code = data.code;
    } catch (err) {
      /* fallback local */
    }

    setBusy($('#createBtn'), false);
    connectRoom(code || randomRoom(), name);
  }

  function joinRoom() {
    var input = $('#joinCode');
    var code = input ? input.value.toUpperCase().trim() : '';
    if (!ROOM_RE.test(code)) {
      toast('Code invalide. Format attendu : ZEN-000.', 'warn');
      if (input) input.focus();
      return;
    }
    connectRoom(code, readName());
  }

  function connectRoom(code, name) {
    code = String(code || '').toUpperCase().trim();
    if (!ROOM_RE.test(code)) return;

    if (app.client) {
      app.client.disconnect();
      app.client = null;
    }

    app.room = code;
    app.name = name || app.name;

    updateUrl(code);
    showLive(true);
    resetChat();
    setConn('connecting');
    $('#roomCode').textContent = code;
    $('#gatewayLink').href = 'lecteur.html?room=' + encodeURIComponent(code) + '&server=' + encodeURIComponent(app.server);
    $('#bmRoomBadge').textContent = code;
    $('#peerList').textContent = '';
    $('#peerCount').textContent = '1';
    $('#peerHint').textContent = 'Connexion au salon…';
    $('#stateBadge').textContent = 'En pause';
    $('#stateLabel').textContent = 'En pause';
    $('#playPauseBtn').innerHTML = ICON_PLAY;
    $('#timecode').textContent = '00:00';
    $('#durationLabel').textContent = '--:--';
    $('#progressBar').classList.add('is-indeterminate');
    $('#progressFill').style.width = '0%';
    $('#playerHint').textContent = 'En attente d\'un lecteur vidéo (extension ou bookmarklet). La télécommande reste utilisable.';

    var client = new window.ZenPartyClient({
      serverUrl: app.server,
      room: code,
      name: app.name,
      role: 'web'
    });
    app.client = client;

    client.on('status', function (status) {
      setConn(status);
    });

    client.on('welcome', function (msg) {
      setConn('online');
      renderPeers(msg.peers || []);
      addSystem('Connecté au salon ' + code + '.');
      loadBookmarklet(false);
    });

    client.on('state', function (state) {
      renderState(state);
    });

    client.on('peers', function (peers) {
      renderPeers(peers || []);
    });

    client.on('presence', function (presence) {
      if (!presence || !presence.peer) return;
      var who = presence.peer.name || 'Un participant';
      if (presence.event === 'join') addSystem(who + ' a rejoint le salon.');
      else if (presence.event === 'leave') addSystem(who + ' a quitté le salon.');
    });

    client.on('chat', function (message) {
      addChat(message);
    });

    client.on('server-error', function (message) {
      toast((message && message.message) || 'Erreur du serveur.', 'warn');
    });

    client.on('error', function () {
      setConn('offline');
      if (!app.errorToastShown) {
        app.errorToastShown = true;
        toast('Connexion impossible au serveur de synchronisation.', 'warn');
      }
    });

    client.on('disconnected', function () {
      setConn('offline');
    });

    client.connect();
  }

  function leaveRoom() {
    if (app.client) {
      app.client.disconnect();
      app.client = null;
    }
    app.room = null;
    app.errorToastShown = false;
    updateUrl(null);
    showLive(false);
    resetChat();
    $('#peerList').textContent = '';
    $('#peerCount').textContent = '1';
    $('#bmRoomBadge').textContent = 'Aucun salon';
    $('#bmLink').classList.remove('is-ready');
    $('#bmLink .bm-link-text').textContent = 'Créez un salon pour générer le favori';
    $('#bmCode').value = '';
    $('#bmMeta').textContent = '—';
    $('#bmWarning').hidden = true;
    $('#joinCode').value = '';
    toast('Vous avez quitté le salon.');
  }

  /* ------------------------------------------------------------------ *
   *  Boucle d'affichage
   * ------------------------------------------------------------------ */

  var liveViewEl = null;

  function tick() {
    if (app.client && app.room && liveViewEl && !liveViewEl.hidden) {
      var state = app.client.getState();
      $('#timecode').textContent = formatTime(state.position);

      if (state.duration > 0) {
        var pct = Math.min(100, Math.max(0, (state.position / state.duration) * 100));
        $('#progressBar').classList.remove('is-indeterminate');
        $('#progressFill').style.width = pct.toFixed(3) + '%';
        $('#durationLabel').textContent = formatTime(state.duration);
        $('#playerHint').textContent = state.playing
          ? 'Synchronisation active avec un lecteur vidéo.'
          : 'Position synchronisée avec le salon.';
      } else {
        $('#progressBar').classList.add('is-indeterminate');
        $('#durationLabel').textContent = '--:--';
      }
    }
    window.requestAnimationFrame(tick);
  }

  /* ------------------------------------------------------------------ *
   *  Bookmarklet
   * ------------------------------------------------------------------ */

  function renderBookmarklet(data) {
    var link = $('#bmLink');
    var code = $('#bmCode');
    var meta = $('#bmMeta');
    var warning = $('#bmWarning');

    link.href = data.code;
    link.classList.add('is-ready');
    var label = link.querySelector('.bm-link-text');
    if (label) label.textContent = 'ZenParty — ' + data.room;
    code.value = data.code;
    meta.textContent = (Number(data.length) / 1024).toFixed(1) + ' Ko · Safari iOS';

    if (data.warning) {
      warning.hidden = false;
      warning.textContent = data.warning;
    } else {
      warning.hidden = true;
    }
  }

  async function loadBookmarklet(force) {
    if (!app.room) {
      $('#bmRoomBadge').textContent = 'Aucun salon';
      var link = $('#bmLink');
      link.classList.remove('is-ready');
      link.removeAttribute('href');
      var label = link.querySelector('.bm-link-text');
      if (label) label.textContent = 'Créez un salon pour générer le favori';
      $('#bmCode').value = '';
      $('#bmMeta').textContent = '—';
      $('#bmWarning').hidden = true;
      return;
    }

    $('#bmRoomBadge').textContent = app.room;

    if (!force && app.bookmarklets.has(app.room)) {
      renderBookmarklet(app.bookmarklets.get(app.room));
      return;
    }

    $('#bmMeta').textContent = 'Génération…';
    try {
      var url = app.server + '/api/bookmarklet?room=' + encodeURIComponent(app.room) +
        '&name=' + encodeURIComponent(app.name || 'Invité');
      var res = await fetch(url, { cache: 'no-store' });
      var data = await res.json();
      if (!data.ok) throw new Error(data.error || 'Erreur de génération.');
      app.bookmarklets.set(app.room, data);
      renderBookmarklet(data);
    } catch (err) {
      $('#bmMeta').textContent = 'Génération impossible';
      toast(err.message || 'Impossible de générer le bookmarklet.', 'warn');
    }
  }

  /* ------------------------------------------------------------------ *
   *  Serveur & extension
   * ------------------------------------------------------------------ */

  async function checkHealth() {
    var pill = $('#serverPill');
    var label = pill ? pill.querySelector('span') : null;
    if (!pill || !label) return;

    try {
      var res = await fetch(app.server + '/api/health', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var data = await res.json();
      pill.className = 'server-pill is-online';
      label.textContent = 'Serveur en ligne';
      if (data && data.version) {
        var footer = $('#footerVersion');
        if (footer) footer.textContent = 'v' + data.version;
      }
    } catch (err) {
      pill.className = 'server-pill is-offline';
      label.textContent = 'Serveur hors ligne';
    }
  }

  async function initExtensionMeta() {
    var download = $('#extDownload');
    if (!download) return;
    try {
      var res = await fetch(app.server + '/api/extension', { cache: 'no-store' });
      var data = await res.json();
      if (!data || !data.ok) throw new Error('no data');
      if (data.version) {
        var version = $('#extVersion');
        if (version) version.textContent = 'v' + data.version;
      }
      if (data.size) {
        var size = $('#extSize');
        if (size) size.textContent = 'ZIP · ' + formatBytes(data.size);
      }
      download.href = app.server + (data.url || '/zenparty-extension.zip');
    } catch (err) {
      download.href = '/zenparty-extension.zip';
    }
  }

  /* ------------------------------------------------------------------ *
   *  Onglets
   * ------------------------------------------------------------------ */

  function activateTab(id) {
    $$('[role="tab"]').forEach(function (tab) {
      var selected = tab.getAttribute('data-tab') === id;
      tab.setAttribute('aria-selected', selected ? 'true' : 'false');
      tab.tabIndex = selected ? 0 : -1;
    });
    $$('[role="tabpanel"]').forEach(function (panel) {
      panel.hidden = panel.getAttribute('data-panel') !== id;
    });
    if (id === 'ios') loadBookmarklet(false);
  }

  function initTabs() {
    var tabs = $$('[role="tab"]');
    if (!tabs.length) return;

    tabs.forEach(function (tab) {
      tab.addEventListener('click', function () {
        activateTab(tab.getAttribute('data-tab'));
      });
      tab.addEventListener('keydown', function (event) {
        var index = tabs.indexOf(tab);
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
          event.preventDefault();
          var next = tabs[(index + 1) % tabs.length];
          next.focus();
          activateTab(next.getAttribute('data-tab'));
        } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
          event.preventDefault();
          var prev = tabs[(index - 1 + tabs.length) % tabs.length];
          prev.focus();
          activateTab(prev.getAttribute('data-tab'));
        } else if (event.key === 'Home') {
          event.preventDefault();
          tabs[0].focus();
          activateTab(tabs[0].getAttribute('data-tab'));
        } else if (event.key === 'End') {
          event.preventDefault();
          tabs[tabs.length - 1].focus();
          activateTab(tabs[tabs.length - 1].getAttribute('data-tab'));
        }
      });
    });

    activateTab(params.get('tab') === 'ios' ? 'ios' : 'pc');
  }

  /* ------------------------------------------------------------------ *
   *  Navigation & animations
   * ------------------------------------------------------------------ */

  function initNav() {
    var nav = $('#nav');
    var burger = $('#navBurger');
    var links = $$('#navLinks a');

    if (burger && nav) {
      burger.addEventListener('click', function () {
        var open = nav.classList.toggle('is-open');
        burger.setAttribute('aria-expanded', open ? 'true' : 'false');
        burger.setAttribute('aria-label', open ? 'Fermer le menu' : 'Ouvrir le menu');
      });
    }

    links.forEach(function (link) {
      link.addEventListener('click', function () {
        if (nav) nav.classList.remove('is-open');
        if (burger) burger.setAttribute('aria-expanded', 'false');
      });
    });

    document.addEventListener('click', function (event) {
      if (!nav || !nav.classList.contains('is-open')) return;
      if (nav.contains(event.target)) return;
      nav.classList.remove('is-open');
      if (burger) burger.setAttribute('aria-expanded', 'false');
    });

    if ('IntersectionObserver' in window) {
      var observer = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (!entry.isIntersecting) return;
          links.forEach(function (link) {
            link.classList.toggle(
              'is-active',
              link.getAttribute('href') === '#' + entry.target.id
            );
          });
        });
      }, { rootMargin: '-45% 0px -50% 0px', threshold: 0 });

      links.forEach(function (link) {
        var id = link.getAttribute('href');
        if (id && id.charAt(0) === '#') {
          var section = document.querySelector(id);
          if (section) observer.observe(section);
        }
      });
    }
  }

  function initReveal() {
    var elements = $$('.reveal');
    var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (reduce || !('IntersectionObserver' in window)) {
      elements.forEach(function (el) { el.classList.add('in'); });
      return;
    }

    var observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        entry.target.classList.add('in');
        observer.unobserve(entry.target);
      });
    }, { threshold: 0.1, rootMargin: '0px 0px -40px 0px' });

    elements.forEach(function (el) { observer.observe(el); });
  }

  function initFaq() {
    $$('.faq-item').forEach(function (item) {
      item.addEventListener('toggle', function () {
        if (!item.open) return;
        $$('.faq-item').forEach(function (other) {
          if (other !== item) other.open = false;
        });
      });
    });
  }

  /* ------------------------------------------------------------------ *
   *  Initialisation
   * ------------------------------------------------------------------ */

  function init() {
    liveViewEl = $('#liveView');
    $('#year').textContent = String(new Date().getFullYear());
    var nameInput = $('#nameInput');
    if (nameInput && !nameInput.value) nameInput.value = app.name;
    var serverInput = $('#serverInput');
    if (serverInput) serverInput.value = app.server;

    initNav();
    initReveal();
    initTabs();
    initFaq();

    // Création / rejoindre
    var createBtn = $('#createBtn');
    if (createBtn) createBtn.addEventListener('click', createRoom);
    var joinBtn = $('#joinBtn');
    if (joinBtn) joinBtn.addEventListener('click', joinRoom);

    var joinCode = $('#joinCode');
    if (joinCode) {
      joinCode.addEventListener('input', function () {
        joinCode.value = joinCode.value.toUpperCase().replace(/[^ZEN0-9-]/g, '');
      });
      joinCode.addEventListener('keydown', function (event) {
        if (event.key === 'Enter') {
          event.preventDefault();
          joinRoom();
        }
      });
    }

    // Actions du salon
    var copyCode = $('#copyCodeBtn');
    if (copyCode) {
      copyCode.addEventListener('click', async function () {
        if (!app.room) return;
        var ok = await copyText(app.room);
        toast(ok ? 'Code copié : ' + app.room : 'Copie impossible.', ok ? 'success' : 'warn');
      });
    }

    var share = $('#shareBtn');
    if (share) {
      share.addEventListener('click', async function () {
        if (!app.room) return;
        var url = buildRoomUrl(app.room);
        if (navigator.share) {
          try {
            await navigator.share({
              title: 'ZenParty — ' + app.room,
              text: 'Rejoins mon salon ZenParty ' + app.room,
              url: url
            });
            return;
          } catch (err) {
            if (err && err.name === 'AbortError') return;
          }
        }
        var ok = await copyText(url);
        toast(ok ? 'Lien d\'invitation copié.' : 'Copie impossible.', ok ? 'success' : 'warn');
      });
    }

    var leave = $('#leaveBtn');
    if (leave) leave.addEventListener('click', leaveRoom);

    var playPause = $('#playPauseBtn');
    if (playPause) {
      playPause.addEventListener('click', function () {
        if (!requireClient()) return;
        app.client.toggle();
      });
    }

    var back = $('#backBtn');
    if (back) {
      back.addEventListener('click', function () {
        if (!requireClient()) return;
        app.client.seek(Math.max(0, app.client.remotePosition() - 10));
      });
    }

    var fwd = $('#fwdBtn');
    if (fwd) {
      fwd.addEventListener('click', function () {
        if (!requireClient()) return;
        app.client.seek(app.client.remotePosition() + 10);
      });
    }

    var resync = $('#resyncBtn');
    if (resync) {
      resync.addEventListener('click', function () {
        if (!requireClient()) return;
        app.client.seek(app.client.remotePosition());
        toast('Resynchronisation envoyée au salon.', 'success');
      });
    }

    var chatForm = $('#chatForm');
    if (chatForm) {
      chatForm.addEventListener('submit', function (event) {
        event.preventDefault();
        var input = $('#chatInput');
        var text = input ? input.value.trim() : '';
        if (!text) return;
        if (!app.client || !app.client.isConnected()) {
          toast('Connectez-vous à un salon pour discuter.', 'warn');
          return;
        }
        if (text.length > 400) {
          toast('Message trop long (400 caractères max).', 'warn');
          return;
        }
        app.client.sendChat(text);
        addChat({ name: app.name, text: text, at: Date.now(), self: true });
        input.value = '';
        input.focus();
      });
    }

    var secondTab = $('#openSecondTab');
    if (secondTab) {
      secondTab.addEventListener('click', function () {
        window.open(window.location.href, '_blank', 'noopener');
      });
    }

    // Serveur personnalisé
    var serverForm = $('#serverForm');
    if (serverForm) {
      serverForm.addEventListener('submit', function (event) {
        event.preventDefault();
        var value = ($('#serverInput').value || '').trim().replace(/\/+$/, '');
        if (!value) {
          toast('Adresse invalide.', 'warn');
          return;
        }
        try {
          var parsed = new URL(value);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('proto');
        } catch (err) {
          toast('Adresse invalide (http:// ou https://).', 'warn');
          return;
        }
        app.server = value;
        app.bookmarklets.clear();
        ls.set('server', value);
        toast('Serveur mis à jour.', 'success');
        checkHealth();
        initExtensionMeta();
        if (app.room) {
          var room = app.room;
          var name = app.name;
          if (app.client) app.client.disconnect();
          connectRoom(room, name);
        }
      });
    }

    // Bookmarklet
    var bmCopy = $('#bmCopy');
    if (bmCopy) {
      bmCopy.addEventListener('click', async function () {
        var code = $('#bmCode').value;
        if (!code) {
          toast('Créez d\'abord un salon.', 'warn');
          return;
        }
        var ok = await copyText(code);
        toast(
          ok ? 'Code copié. Collez-le dans l\'URL d\'un favori Safari.' : 'Copie impossible — sélectionnez le texte.',
          ok ? 'success' : 'warn'
        );
      });
    }

    var bmRefresh = $('#bmRefresh');
    if (bmRefresh) {
      bmRefresh.addEventListener('click', function () {
        loadBookmarklet(true);
      });
    }

    var bmLink = $('#bmLink');
    if (bmLink) {
      bmLink.addEventListener('click', function (event) {
        // Le lien est fait pour être glissé dans les favoris, pas cliqué.
        event.preventDefault();
        if (!app.room) {
          toast('Créez d\'abord un salon pour générer le bookmarklet.', 'warn');
          var roomSection = $('#room');
          if (roomSection) roomSection.scrollIntoView({ behavior: 'smooth' });
          return;
        }
        toast('Glissez ce lien dans votre barre de favoris, ou copiez le code ci-dessous.');
      });
    }

    var heroCreate = $('#heroCreate');
    if (heroCreate) {
      heroCreate.addEventListener('click', function () {
        setTimeout(function () {
          var input = $('#nameInput');
          if (input) input.focus({ preventScroll: true });
        }, 450);
      });
    }

    // File protocol
    if (!isHttp) {
      var warning = $('#fileWarning');
      if (warning) warning.hidden = false;
    }

    // Santé + métadonnées
    checkHealth();
    initExtensionMeta();
    window.setInterval(checkHealth, 30000);

    // Reprise automatique depuis ?room= (lien d'invitation)
    var roomParam = (params.get('room') || '').toUpperCase().trim();
    if (ROOM_RE.test(roomParam)) {
      if (joinCode) joinCode.value = roomParam;
      window.setTimeout(function () {
        connectRoom(roomParam, app.name);
        // On arrive sur un lien d'invitation : on emmène directement au salon.
        var roomSection = document.getElementById('room');
        if (roomSection) {
          roomSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }, 420);
    }

    window.requestAnimationFrame(tick);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
