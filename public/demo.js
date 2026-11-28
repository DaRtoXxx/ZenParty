/* ZenParty — banc de test
 * Connecte la balise <video> de cette page à un salon via zen-core.js. */
(function () {
  'use strict';

  var ROOM_RE = /^ZEN-\d{3}$/;
  var params = new URLSearchParams(window.location.search);

  var video = document.getElementById('demoVideo');
  var roomInput = document.getElementById('demoRoom');
  var connectBtn = document.getElementById('demoConnect');
  var demoDot = document.getElementById('demoDot');
  var demoStatus = document.getElementById('demoStatus');
  var demoPeers = document.getElementById('demoPeers');
  var videoDot = document.getElementById('videoDot');
  var videoState = document.getElementById('videoState');
  var videoTime = document.getElementById('videoTime');
  var videoDrift = document.getElementById('videoDrift');

  var client = null;
  var sync = null;
  var currentRoom = null;

  function formatTime(seconds) {
    var total = Math.max(0, Math.floor(Number(seconds) || 0));
    var m = Math.floor(total / 60);
    var s = total % 60;
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }

  function setStatus(status, label) {
    demoDot.className = 'demo-dot' + (status ? ' is-' + status : '');
    if (label) demoStatus.textContent = label;
  }

  function renderPeers(peers) {
    demoPeers.textContent = peers.length + (peers.length > 1 ? ' connectés' : ' connecté');
  }

  function connect(code) {
    code = String(code || '').toUpperCase().trim();
    if (!ROOM_RE.test(code)) {
      setStatus('', 'Code invalide (ZEN-000)');
      roomInput.focus();
      return;
    }

    if (client) {
      try { sync.stop(); } catch (err) { /* ignore */ }
      try { client.disconnect(); } catch (err) { /* ignore */ }
    }

    currentRoom = code;
    roomInput.value = code;

    try {
      var url = new URL(window.location.href);
      url.searchParams.set('room', code);
      window.history.replaceState(null, '', url);
    } catch (err) {
      /* ignore */
    }

    client = new window.ZenPartyClient({
      serverUrl: window.location.origin,
      room: code,
      name: 'Banc de test',
      role: 'web'
    });

    sync = new window.ZenVideoSync(client);

    client.on('status', function (status) {
      if (status === 'online') setStatus('online', 'Connecté au salon ' + code);
      else if (status === 'connecting') setStatus('connecting', 'Connexion…');
      else setStatus('', 'Hors ligne');
    });

    client.on('welcome', function (msg) {
      renderPeers(msg.peers || []);
    });

    client.on('peers', function (peers) {
      renderPeers(peers || []);
    });

    client.on('server-error', function (msg) {
      setStatus('', (msg && msg.message) || 'Erreur du serveur');
    });

    sync.on('drift', function (drift) {
      if (!isFinite(drift)) {
        videoDrift.textContent = '—';
        return;
      }
      var value = Math.round(drift * 100) / 100;
      videoDrift.textContent = (value > 0 ? '+' : '') + value.toFixed(2) + ' s';
      videoDrift.style.color = Math.abs(value) > 0.5 ? '#F59E0B' : '#22C55E';
    });

    sync.on('needs-gesture', function () {
      setStatus('', 'Cliquez sur la vidéo pour autoriser la lecture');
    });

    sync.start();
    setStatus('connecting', 'Connexion…');
    client.connect();
    window.__zenDemo = { client: client, sync: sync };
  }

  /* ------------------------- État de la vidéo ------------------------- */

  function refreshVideo() {
    if (!video) return;
    videoState.textContent = video.paused ? 'En pause' : 'Lecture';
    videoDot.className = 'demo-dot' + (video.paused ? '' : ' is-online');
    videoTime.textContent = formatTime(video.currentTime) + ' / ' + formatTime(video.duration);
  }

  ['play', 'pause', 'loadedmetadata', 'seeked'].forEach(function (type) {
    video.addEventListener(type, refreshVideo);
  });
  video.addEventListener('timeupdate', function () {
    videoTime.textContent = formatTime(video.currentTime) + ' / ' + formatTime(video.duration);
  });

  /* ------------------------------ Actions ------------------------------ */

  connectBtn.addEventListener('click', function () {
    connect(roomInput.value);
  });

  roomInput.addEventListener('input', function () {
    roomInput.value = roomInput.value.toUpperCase().replace(/[^ZEN0-9-]/g, '');
  });

  roomInput.addEventListener('keydown', function (event) {
    if (event.key === 'Enter') {
      event.preventDefault();
      connect(roomInput.value);
    }
  });

  document.getElementById('demoPlay').addEventListener('click', function () {
    if (client) {
      client.toggle();
    } else if (video) {
      if (video.paused) video.play();
      else video.pause();
    }
  });

  document.getElementById('demoResync').addEventListener('click', function () {
    if (sync) sync.resync();
    else if (client) client.seek(client.remotePosition());
  });

  document.getElementById('demoSecond').addEventListener('click', function () {
    var code = currentRoom || String(roomInput.value || '').toUpperCase().trim();
    if (!ROOM_RE.test(code)) {
      setStatus('', 'Renseignez un code de salon');
      roomInput.focus();
      return;
    }
    window.open(window.location.pathname + '?room=' + encodeURIComponent(code), '_blank', 'noopener');
  });

  /* ---------------------------- Démarrage ---------------------------- */

  refreshVideo();

  var roomParam = (params.get('room') || '').toUpperCase().trim();
  if (ROOM_RE.test(roomParam)) {
    roomInput.value = roomParam;
    setTimeout(function () { connect(roomParam); }, 250);
  }
})();
