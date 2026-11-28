/* Lecteur partagé intégré au salon ; aucun deuxième WebSocket. */
(function () {
  'use strict';
  var client = null, sync = null, hls = null, current = null, handlers = [];
  var video = document.getElementById('gatewayVideo');
  var form = document.getElementById('gatewayForm');
  var button = document.getElementById('gatewaySubmit');
  var message = document.getElementById('gatewayMessage');
  var status = document.getElementById('gatewayPlayerStatus');
  function stopMedia() {
    if (sync) { sync.stop(); sync = null; }
    if (hls) { hls.destroy(); hls = null; }
    video.pause(); video.removeAttribute('src'); video.load(); video.hidden = true;
    current = null;
  }
  function on(event, fn) { client.on(event, fn); handlers.push([event, fn]); }
  function useMedia(media) {
    if (!client || !media || !media.url || !/^(video|hls)$/.test(media.type)) return;
    var url;
    try { url = new URL(media.url); if (url.protocol !== 'https:' || url.username || url.password) throw Error(); }
    catch (_) { message.textContent = 'Adresse du flux refusée.'; return; }
    message.textContent = 'Vidéo partagée reçue.';
    if (current === media.url) return;
    stopMedia(); current = media.url; video.hidden = false;
    status.textContent = 'Chargement de la vidéo…';
    if (media.type === 'hls' && !video.canPlayType('application/vnd.apple.mpegurl')) {
      if (!window.Hls || !window.Hls.isSupported()) { status.textContent = 'HLS non pris en charge par ce navigateur.'; return; }
      hls = new window.Hls();
      hls.on(window.Hls.Events.ERROR, function (_, data) { if (data.fatal) status.textContent = 'Flux HLS inaccessible : vérifiez CORS, expiration et droits d’accès.'; });
      hls.loadSource(url.href); hls.attachMedia(video);
    } else { video.src = url.href; video.load(); }
    sync = new window.ZenVideoSync(client);
    sync.on('needs-gesture', function () { status.textContent = 'Touchez Lecture pour autoriser la vidéo.'; });
    sync.start();
  }
  // Après un refus d'autoplay, le geste sur les contrôles ne doit pas
  // renvoyer la position locale initiale et remettre tout le salon à zéro.
  video.addEventListener('pointerdown', function () {
    if (!client || !sync || !client.isConnected() || !client.getState().playing || !video.paused) return;
    var target = client.getState().position;
    sync._ignoreLocalUntil = Date.now() + 1500;
    try { if (isFinite(target) && target >= 0 && video.readyState >= 1) video.currentTime = target; } catch (_) {}
  });
  video.addEventListener('loadedmetadata', function () { status.textContent = 'Vidéo prête. Touchez Lecture si nécessaire.'; });
  video.addEventListener('error', function () { if (current) status.textContent = 'Vidéo inaccessible ou format non pris en charge.'; });
  form.addEventListener('submit', function (event) {
    event.preventDefault();
    if (!client || !client.extractMedia(document.getElementById('gatewayUrl').value.trim())) { message.textContent = 'Connectez-vous d’abord au salon.'; return; }
    message.textContent = 'Analyse de la page en cours…';
  });
  function detach() {
    if (client) handlers.forEach(function (pair) { client.off(pair[0], pair[1]); });
    handlers = []; stopMedia(); client = null; button.disabled = true;
    message.textContent = 'En attente d’une vidéo.'; status.textContent = '';
    document.getElementById('gatewayUrl').value = '';
  }
  function attach(next) {
    detach(); client = next;
    on('status', function () { if (!client.isConnected()) button.disabled = true; });
    on('welcome', function (msg) { button.disabled = false; if (msg.media) useMedia(msg.media); else { stopMedia(); message.textContent = 'En attente d’une vidéo.'; status.textContent = ''; } });
    on('media', useMedia);
    on('media-error', function (msg) { message.textContent = msg || 'Analyse impossible.'; });
  }
  window.ZenGateway = { attach: attach, detach: detach };
})();
