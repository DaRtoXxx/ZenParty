(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var params = new URLSearchParams(location.search);
  var client = null, sync = null, hls = null, current = null;
  var server = location.origin;
  try { var target = new URL(params.get('server') || server); if (/^https?:$/.test(target.protocol) && !target.username && !target.password && (location.protocol !== 'https:' || target.protocol === 'https:')) server = target.origin; } catch (_) {}
  var video = $('video');
  function stopMedia() {
    if (sync) { sync.stop(); sync = null; }
    if (hls) { hls.destroy(); hls = null; }
    video.pause(); video.removeAttribute('src'); video.load();
  }
  function useMedia(media) {
    if (!media || !media.url || !/^(video|hls)$/.test(media.type)) return;
    var u;
    try { u = new URL(media.url); if (u.protocol !== 'https:' || u.username || u.password) throw Error(); } catch (_) { $('message').textContent = 'Adresse du flux refusée.'; return; }
    if (current === media.url) return;
    stopMedia(); current = media.url;
    $('message').textContent = 'Vidéo partagée reçue. Le salon est en pause.';
    $('playerStatus').textContent = 'Chargement de la vidéo…';
    if (media.type === 'hls' && !video.canPlayType('application/vnd.apple.mpegurl')) {
      if (!window.Hls || !Hls.isSupported()) { $('playerStatus').textContent = 'HLS non pris en charge par ce navigateur.'; return; }
      hls = new Hls();
      hls.on(Hls.Events.ERROR, function (_, data) { if (data.fatal) $('playerStatus').textContent = 'Flux HLS inaccessible : vérifiez CORS, expiration et droits d’accès.'; });
      hls.loadSource(u.href); hls.attachMedia(video);
    } else { video.src = u.href; video.load(); }
    sync = new window.ZenVideoSync(client);
    sync.on('needs-gesture', function () { $('playerStatus').textContent = 'Touchez Lecture pour autoriser la vidéo.'; });
    sync.start();
  }
  video.addEventListener('loadedmetadata', function () { $('playerStatus').textContent = 'Vidéo prête. Touchez Lecture si nécessaire.'; });
  video.addEventListener('error', function () { $('playerStatus').textContent = 'Vidéo inaccessible ou format non pris en charge.'; });
  $('join').addEventListener('submit', function (event) {
    event.preventDefault();
    var room = $('room').value.trim().toUpperCase();
    if (!/^ZEN-\d{3}$/.test(room)) { $('connection').textContent = 'Code invalide : utilisez ZEN-123.'; return; }
    stopMedia(); current = null;
    if (client) client.disconnect();
    $('extractBtn').disabled = true;
    client = new ZenPartyClient({ serverUrl: server, room: room, name: 'Lecteur', role: 'web' });
    client.on('status', function (status) { $('connection').textContent = status === 'connecting' ? 'Connexion…' : status === 'online' ? 'Connexion au salon…' : 'Hors ligne — reconnexion automatique'; if (status !== 'online') $('extractBtn').disabled = true; });
    client.on('welcome', function (msg) { $('connection').textContent = 'Connecté à ' + room; $('extractBtn').disabled = false; if (msg.media) useMedia(msg.media); else { stopMedia(); current = null; $('message').textContent = 'En attente d’une vidéo.'; } });
    client.on('media', useMedia);
    client.on('media-error', function (message) { $('extractBtn').disabled = false; $('message').textContent = message || 'Analyse impossible.'; });
    client.on('error', function () { $('connection').textContent = 'Connexion impossible.'; });
    client.connect();
  });
  $('extract').addEventListener('submit', function (event) {
    event.preventDefault();
    if (!client || !client.extractMedia($('url').value.trim())) { $('message').textContent = 'Connectez-vous d’abord au salon.'; return; }
    $('message').textContent = 'Analyse de la page en cours…';
  });
  var room = (params.get('room') || '').toUpperCase();
  if (/^ZEN-\d{3}$/.test(room)) { $('room').value = room; $('join').requestSubmit(); }
})();
