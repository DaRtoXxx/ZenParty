'use strict';

/**
 * ZenParty — serveur de synchronisation (zéro dépendance)
 * ---------------------------------------------------------------------------
 *  - Serveur HTTP statique pour le site (public/)
 *  - Serveur WebSocket RFC 6455 écrit à la main (pas de `ws`)
 *  - Salons éphémères en mémoire, horloge serveur faisant foi
 *  - Génération du bookmarklet iOS à la volée
 *  - TLS optionnel via TLS_CERT_PATH / TLS_KEY_PATH
 * ---------------------------------------------------------------------------
 *   node server.js
 *   PORT=8080 node server.js
 *   ZEN_PUBLIC_URL=https://zenparty.example node server.js
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mediaExtractor = require('./media-extractor');
let mediaJobs = 0;
let mediaRequests = [];

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_URL = normalizePublicUrl(process.env.ZEN_PUBLIC_URL);
const ROOM_TTL_MS = 2 * 60 * 60 * 1000;      // 2 h sans personne
const MAX_PAYLOAD = 64 * 1024;               // 64 Ko par trame
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const ROOM_RE = /^ZEN-\d{3}$/;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.ico': 'image/x-icon',
  '.zip': 'application/zip',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8'
};

/* ------------------------------------------------------------------ *
 *  État partagé
 * ------------------------------------------------------------------ */

const peers = new Set();   // { id, socket, roomCode, name, role, ... }
const rooms = new Map();   // code -> { code, state, peers: Map, updatedAt }

/* ------------------------------------------------------------------ *
 *  Helpers HTTP
 * ------------------------------------------------------------------ */

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function sendText(res, status, message, extraHeaders) {
  const body = message || '';
  res.writeHead(status, Object.assign({
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  }, extraHeaders || {}));
  res.end(body);
}

/**
 * Normalise ZEN_PUBLIC_URL : on ignore une valeur qui ne serait pas une URL
 * absolue http(s), plutôt que de produire un bookmarklet cassé.
 */
function normalizePublicUrl(raw) {
  const value = String(raw || '').trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(value) ? value : '';
}

/**
 * Valide un en-tête Host : renvoie la valeur si elle est bien de la forme
 * `hote[:port]` ou `[ipv6][:port]`, une chaîne vide sinon.
 */
function sanitizeHost(raw) {
  const value = String(raw || '').trim().slice(0, 200);
  if (/^[a-zA-Z0-9.\-]+(:\d{1,5})?$/.test(value)) return value;
  if (/^\[[0-9a-fA-F:.]+\](:\d{1,5})?$/.test(value)) return value;
  return '';
}

/** "https, http" → "https" : un proxy peut chaîner plusieurs valeurs. */
function firstHeaderValue(raw) {
  if (!raw) return '';
  return String(raw).split(',')[0].trim().slice(0, 200);
}

/**
 * Base publique de l'application (ex. "https://zenparty.example").
 *
 * Derrière un reverse proxy HTTPS (Render, Railway, Caddy, Nginx, Fly…), le
 * processus ne voit que du HTTP en clair : `req.socket.encrypted` vaut `false`
 * alors que l'utilisateur est bien en HTTPS. On fait donc confiance, dans
 * l'ordre, à :
 *
 *   1. ZEN_PUBLIC_URL            — configuration explicite, prioritaire
 *   2. X-Forwarded-Proto / -Host — en-têtes posés par le proxy
 *   3. socket chiffré + Host      — accès direct (local, TLS embarqué)
 *
 * Sans cela, /api/bookmarklet génère un `ws://` sur une page servie en HTTPS
 * et Safari/Chrome le bloquent en mixed content.
 */
function publicBase(req) {
  if (PUBLIC_URL) return PUBLIC_URL;

  const fwdProto = firstHeaderValue(req.headers['x-forwarded-proto']).toLowerCase();
  const fwdHost = firstHeaderValue(req.headers['x-forwarded-host']);
  const fwdPort = firstHeaderValue(req.headers['x-forwarded-port']);
  const hostHeader = String(req.headers.host || '').trim().slice(0, 200);

  let proto;
  if (fwdProto === 'https' || fwdProto === 'wss') proto = 'https';
  else if (fwdProto === 'http' || fwdProto === 'ws') proto = 'http';
  else proto = req.socket && req.socket.encrypted ? 'https' : 'http';

  // Un en-tête Host ne doit contenir que "hote[:port]" (ou "[ipv6][:port]").
  // Tout le reste — chemin, requête, CRLF, espace — est rejeté : un proxy mal
  // configuré ne doit pas pouvoir injecter une URL arbitraire dans le
  // bookmarklet généré.
  let host = sanitizeHost(fwdHost) || sanitizeHost(hostHeader) || `localhost:${PORT}`;

  // Certains proxys envoient X-Forwarded-Host sans le port ; on le complète
  // uniquement s'il est explicite et différent du port par défaut.
  if (fwdPort && !/:\d+$/.test(host)) {
    const defaultPort = proto === 'https' ? '443' : '80';
    if (fwdPort !== defaultPort) host += ':' + fwdPort;
  }

  return `${proto}://${host}`;
}

/* ------------------------------------------------------------------ *
 *  Fichiers statiques
 * ------------------------------------------------------------------ */

function serveStatic(req, res, pathname) {
  let decoded = pathname;
  if (decoded === '/') decoded = '/index.html';
  try {
    decoded = decodeURIComponent(decoded);
  } catch (err) {
    return sendText(res, 400, 'Bad request');
  }

  const filePath = path.normalize(path.join(PUBLIC_DIR, decoded));
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    return sendText(res, 403, 'Forbidden');
  }

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      return sendText(res, 404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    const ext = path.extname(filePath).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'Accept-Ranges': 'bytes',
      'Cache-Control': ext === '.html' || ext === '.json' ? 'no-cache' : 'public, max-age=3600'
    };

    // Plage d'octets : indispensable pour que Safari/Chrome puisse seeker une vidéo.
    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
      if (!match) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        return res.end();
      }
      const start = match[1] === '' ? 0 : Number(match[1]);
      const end = match[2] === '' ? stat.size - 1 : Number(match[2]);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || end >= stat.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        return res.end();
      }
      res.writeHead(206, Object.assign(headers, {
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Content-Length': end - start + 1
      }));
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(filePath, { start, end }).pipe(res);
    }

    res.writeHead(200, Object.assign(headers, { 'Content-Length': stat.size }));
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      try { res.destroy(); } catch (e) { /* ignore */ }
    });
    stream.pipe(res);
  });
}

/* ------------------------------------------------------------------ *
 *  Génération du bookmarklet
 * ------------------------------------------------------------------ */

function stripForBookmarklet(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/^\s+/, ''))
    .filter((line) => line && !/^\/\//.test(line))
    .join('\n');
}

function buildBookmarklet(wsUrl, room, name) {
  const core = fs.readFileSync(path.join(PUBLIC_DIR, 'zen-core.js'), 'utf8');
  const boot = fs.readFileSync(path.join(PUBLIC_DIR, 'bookmarklet.js'), 'utf8');
  const prelude =
    'var ZEN_SERVER=' + JSON.stringify(wsUrl) + ';' +
    'var ZEN_ROOM=' + JSON.stringify(room) + ';' +
    'var ZEN_NAME=' + JSON.stringify(name) + ';';
  const source =
    '(function(){' + prelude + '\n' +
    stripForBookmarklet(core) + '\n' +
    stripForBookmarklet(boot) + '\n' +
    '})();';
  return 'javascript:' + encodeURIComponent(source);
}

/* ------------------------------------------------------------------ *
 *  Salons & présence
 * ------------------------------------------------------------------ */

function getOrCreateRoom(code) {
  let room = rooms.get(code);
  if (!room) {
    room = {
      code,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      state: { playing: false, position: 0, baseTime: Date.now() },
      media: null,
      mediaRevision: 0,
      peers: new Map()
    };
    rooms.set(code, room);
  }
  return room;
}

function allocateRoom() {
  for (let i = 0; i < 64; i++) {
    const code = 'ZEN-' + String(Math.floor(Math.random() * 1000)).padStart(3, '0');
    const room = rooms.get(code);
    const stale = room && room.peers.size === 0 && Date.now() - room.updatedAt > 10 * 60 * 1000;
    if (!room || stale) return code;
  }
  return 'ZEN-' + String(Math.floor(Math.random() * 1000)).padStart(3, '0');
}

function currentPosition(room) {
  const s = room.state;
  return s.position + (s.playing ? Math.max(0, (Date.now() - s.baseTime) / 1000) : 0);
}

function publicPeer(peer) {
  return { id: peer.id, name: peer.name, role: peer.role, joinedAt: peer.joinedAt };
}

function listPeers(room) {
  const out = [];
  room.peers.forEach((p) => out.push(publicPeer(p)));
  return out;
}

function sanitizeName(name) {
  const value = String(name || '')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 24);
  return value || 'Invité';
}

function broadcast(room, payload, exceptId) {
  room.peers.forEach((peer) => {
    if (peer.id === exceptId || peer.closed) return;
    send(peer, payload);
  });
}

function leaveRoom(peer) {
  if (!peer.roomCode) return;
  const room = rooms.get(peer.roomCode);
  if (room) {
    room.peers.delete(peer.id);
    room.updatedAt = Date.now();
    broadcast(room, { t: 'peers', peers: listPeers(room) });
    broadcast(room, { t: 'presence', event: 'leave', peer: publicPeer(peer) });
  }
  peer.roomCode = null;
}

/* ------------------------------------------------------------------ *
 *  WebSocket — encodage / décodage RFC 6455
 * ------------------------------------------------------------------ */

function encodeFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function encodeControl(opcode, payload) {
  const data = payload || Buffer.alloc(0);
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  }
  return Buffer.concat([header, data]);
}

function readFrame(buf) {
  if (buf.length < 2) return null;

  const b0 = buf[0];
  const b1 = buf[1];
  const fin = (b0 & 0x80) !== 0;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let len = b1 & 0x7f;
  let offset = 2;

  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    const hi = buf.readUInt32BE(2);
    const lo = buf.readUInt32BE(6);
    if (hi !== 0) throw new Error('Payload trop volumineux.');
    len = lo;
    offset = 10;
  }

  if (len > MAX_PAYLOAD) throw new Error('Payload trop volumineux.');

  const maskLen = masked ? 4 : 0;
  if (buf.length < offset + maskLen + len) return null;

  let mask = null;
  if (masked) {
    mask = buf.subarray(offset, offset + 4);
    offset += 4;
  } else {
    // Un client WebSocket DOIT masquer ses trames.
    throw new Error('Trame client non masquée.');
  }

  const payload = Buffer.from(buf.subarray(offset, offset + len));
  for (let i = 0; i < payload.length; i++) {
    payload[i] ^= mask[i & 3];
  }

  return { fin, opcode, payload, total: offset + len };
}

function send(peer, payload) {
  if (peer.closed) return;
  try {
    peer.socket.write(encodeFrame(JSON.stringify(payload)));
  } catch (err) {
    /* ignore */
  }
}

function writeControl(peer, opcode, payload) {
  if (peer.closed) return;
  try {
    peer.socket.write(encodeControl(opcode, payload));
  } catch (err) {
    /* ignore */
  }
}

function terminate(peer) {
  if (peer.closed) return;
  peer.closed = true;
  leaveRoom(peer);
  peers.delete(peer);
  try {
    peer.socket.destroy();
  } catch (err) {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ *
 *  WebSocket — messages métier
 * ------------------------------------------------------------------ */

function handleHello(peer, msg) {
  if (peer.roomCode) leaveRoom(peer);

  const code = String(msg.room || '').toUpperCase().trim();
  if (!ROOM_RE.test(code)) {
    return send(peer, {
      t: 'error',
      code: 'bad_room',
      message: 'Code de salon invalide (format attendu : ZEN-000).'
    });
  }

  const room = getOrCreateRoom(code);
  peer.roomCode = code;
  peer.name = sanitizeName(msg.name);
  peer.role = msg.role === 'extension' || msg.role === 'bookmarklet' ? msg.role : 'web';
  peer.joinedAt = Date.now();
  room.peers.set(peer.id, peer);
  room.updatedAt = Date.now();

  send(peer, {
    t: 'welcome',
    room: code,
    media: room.media,
    you: peer.id,
    state: Object.assign({}, room.state, { position: currentPosition(room), baseTime: Date.now() }),
    peers: listPeers(room),
    serverTime: Date.now(),
    serverVersion: pkg.version
  });

  broadcast(room, { t: 'peers', peers: listPeers(room) }, peer.id);
  broadcast(room, { t: 'presence', event: 'join', peer: publicPeer(peer) }, peer.id);
}

function handleState(peer, msg) {
  if (!peer.roomCode) {
    return send(peer, {
      t: 'error',
      code: 'no_room',
      message: 'Rejoignez un salon avant de synchroniser la lecture.'
    });
  }
  const room = rooms.get(peer.roomCode);
  if (!room) return;

  let playing = room.state.playing;
  if (typeof msg.playing === 'boolean') playing = msg.playing;

  let position = Number(msg.position);
  if (!Number.isFinite(position) || position < 0) position = currentPosition(room);
  position = Math.min(position, 1e8);

  room.state = { playing, position, baseTime: Date.now() };
  room.updatedAt = Date.now();

  broadcast(room, {
    t: 'state',
    playing,
    position,
    baseTime: room.state.baseTime,
    by: peer.id
  }, peer.id);

  // Accusé de réception : permet à l'émetteur de confirmer l'état affiché.
  send(peer, { t: 'ack', playing, position, baseTime: room.state.baseTime });
}

function handleChat(peer, msg) {
  if (!peer.roomCode) return;
  const room = rooms.get(peer.roomCode);
  if (!room) return;

  const text = String(msg.text || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  if (!text) return;

  const stamp = Date.now();
  if (stamp > peer.chatResetAt) {
    peer.chatCount = 0;
    peer.chatResetAt = stamp + 5000;
  }
  peer.chatCount += 1;
  if (peer.chatCount > 5) {
    return send(peer, {
      t: 'error',
      code: 'rate_limit',
      message: 'Calmez-vous : 5 messages toutes les 5 secondes.'
    });
  }

  const message = {
    t: 'chat',
    id: crypto.randomUUID(),
    name: peer.name,
    text,
    at: stamp,
    self: false
  };
  broadcast(room, message, peer.id);
  send(peer, Object.assign({}, message, { self: true }));
}

// L'analyse est déclenchée explicitement par un membre du salon, jamais automatiquement.
async function handleExtract(peer, msg) {
  if (!peer.roomCode || peer.closed) return;
  const room = rooms.get(peer.roomCode);
  if (!room) return;
  const stamp = Date.now();
  mediaRequests = mediaRequests.filter(time => stamp - time < 60000);
  if (stamp - (peer.lastExtractAt || 0) < 5000 || mediaJobs >= 4 || mediaRequests.length >= 30) {
    return send(peer, { t: 'media_error', message: 'Veuillez patienter avant une nouvelle analyse.' });
  }
  peer.lastExtractAt = stamp;
  mediaRequests.push(stamp);
  const revision = ++room.mediaRevision;
  const roomCode = peer.roomCode;
  mediaJobs++;
  try {
    const media = await mediaExtractor.extract(msg.url);
    if (peer.closed || peer.roomCode !== roomCode || rooms.get(roomCode) !== room || room.mediaRevision !== revision) return;
    room.media = media;
    room.state = { playing: false, position: 0, baseTime: Date.now() };
    room.updatedAt = Date.now();
    broadcast(room, { t: 'state', playing: false, position: 0, baseTime: room.state.baseTime });
    broadcast(room, { t: 'media', media });
  } catch (err) {
    if (!peer.closed && peer.roomCode === roomCode && room.mediaRevision === revision) send(peer, { t: 'media_error', message: err.message || 'Analyse impossible.' });
  } finally { mediaJobs--; }
}

function onTextMessage(peer, text) {
  if (text.length > MAX_PAYLOAD) return;

  let msg;
  try {
    msg = JSON.parse(text);
  } catch (err) {
    return;
  }
  if (!msg || typeof msg !== 'object') return;

  switch (msg.t) {
    case 'hello':
      return handleHello(peer, msg);
    case 'state':
      return handleState(peer, msg);
    case 'play':
      return handleState(peer, { playing: true, position: msg.position });
    case 'pause':
      return handleState(peer, { playing: false, position: msg.position });
    case 'seek':
      return handleState(peer, { playing: undefined, position: msg.position });
    case 'chat':
      return handleChat(peer, msg);
    case 'media_extract':
      return handleExtract(peer, msg);
    case 'ping':
      return send(peer, { t: 'pong', c: msg.c, s: Date.now() });
    case 'bye':
      return leaveRoom(peer);
    default:
      return undefined;
  }
}

function handleFrame(peer, frame) {
  switch (frame.opcode) {
    case 0x0: { // continuation
      if (!peer.fragmentOpcode) return terminate(peer);
      peer.fragments.push(frame.payload);
      if (frame.fin) {
        const payload = Buffer.concat(peer.fragments);
        const opcode = peer.fragmentOpcode;
        peer.fragments = [];
        peer.fragmentOpcode = 0;
        if (opcode === 0x1) onTextMessage(peer, payload.toString('utf8'));
      }
      return;
    }
    case 0x1: // texte
      if (frame.fin) {
        onTextMessage(peer, frame.payload.toString('utf8'));
      } else {
        peer.fragments = [frame.payload];
        peer.fragmentOpcode = 0x1;
      }
      return;
    case 0x2: // binaire : ignoré
      return;
    case 0x8: { // fermeture propre : on répond puis on ferme le socket
      const payload = frame.payload.length >= 2 ? frame.payload.subarray(0, 2) : Buffer.alloc(0);
      peer.closed = true;
      leaveRoom(peer);
      peers.delete(peer);
      if (peer.socket && !peer.socket.destroyed) {
        try {
          peer.socket.end(encodeControl(0x8, payload));
        } catch (err) {
          /* ignore */
        }
      }
      return;
    }
    case 0x9: // ping -> pong
      return writeControl(peer, 0xA, frame.payload);
    case 0xA: // pong
      peer.alive = true;
      return;
    default:
      return terminate(peer);
  }
}

function onSocketData(peer, chunk) {
  peer.buf = peer.buf.length ? Buffer.concat([peer.buf, chunk]) : chunk;
  if (peer.buf.length > MAX_PAYLOAD * 2) return terminate(peer);

  for (;;) {
    let frame;
    try {
      frame = readFrame(peer.buf);
    } catch (err) {
      return terminate(peer);
    }
    if (!frame) break;
    peer.buf = peer.buf.slice(frame.total);
    handleFrame(peer, frame);
    if (peer.closed) break;
  }
}

/* ------------------------------------------------------------------ *
 *  Cycle de vie des connexions
 * ------------------------------------------------------------------ */

function onSocketClose(peer) {
  if (peer.closed) return;
  peer.closed = true;
  leaveRoom(peer);
  peers.delete(peer);
  try {
    peer.socket.destroy();
  } catch (err) {
    /* ignore */
  }
}

function onUpgrade(req, socket) {
  const key = req.headers['sec-websocket-key'];
  const upgrade = String(req.headers.upgrade || '').toLowerCase();

  if (!key || upgrade !== 'websocket') {
    socket.destroy();
    return;
  }

  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n` +
    '\r\n'
  );
  socket.setNoDelay(true);
  socket.setTimeout(0);

  const peer = {
    id: crypto.randomUUID(),
    socket,
    roomCode: null,
    name: 'Invité',
    role: 'web',
    joinedAt: Date.now(),
    closed: false,
    alive: true,
    buf: Buffer.alloc(0),
    fragments: [],
    fragmentOpcode: 0,
    chatCount: 0,
    chatResetAt: 0
  };

  peers.add(peer);

  socket.on('data', (chunk) => onSocketData(peer, chunk));
  socket.on('close', () => onSocketClose(peer));
  socket.on('end', () => onSocketClose(peer));
  socket.on('error', () => onSocketClose(peer));
}

/* ------------------------------------------------------------------ *
 *  Routeur HTTP
 * ------------------------------------------------------------------ */

function handler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  if (req.method === 'GET' || req.method === 'HEAD') {
    if (pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        name: 'ZenParty',
        version: pkg.version,
        rooms: rooms.size,
        peers: peers.size,
        uptime: Math.round(process.uptime())
      });
    }

    if (pathname === '/api/room/new') {
      return sendJson(res, 200, { ok: true, code: allocateRoom() });
    }

    if (pathname === '/api/bookmarklet') {
      const room = String(url.searchParams.get('room') || '').toUpperCase().trim();
      const name = String(url.searchParams.get('name') || 'Invité').slice(0, 24);
      if (!ROOM_RE.test(room)) {
        return sendJson(res, 400, {
          ok: false,
          error: 'Code de salon invalide (format attendu : ZEN-000).'
        });
      }
      const base = publicBase(req);
      const wsBase = base.replace(/^http/i, 'ws');
      const code = buildBookmarklet(wsBase, room, name);
      const warning = base.startsWith('https://')
        ? null
        : 'Le serveur est servi en HTTP. Les pages HTTPS (YouTube, Twitch…) bloqueront une connexion ws:// : activez HTTPS/WSS avant de tester le bookmarklet sur ces sites.';
      return sendJson(res, 200, {
        ok: true,
        code,
        length: code.length,
        serverUrl: base,
        wsUrl: wsBase,
        room,
        name,
        warning
      });
    }

    if (pathname === '/api/extension') {
      const manifestPath = path.join(PUBLIC_DIR, 'extension', 'manifest.json');
      const zipPath = path.join(PUBLIC_DIR, 'zenparty-extension.zip');
      let manifest = null;
      let size = 0;
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      } catch (err) {
        /* ignore */
      }
      try {
        size = fs.statSync(zipPath).size;
      } catch (err) {
        /* ignore */
      }
      return sendJson(res, 200, {
        ok: true,
        version: manifest ? manifest.version : '1.0.0',
        size,
        url: '/zenparty-extension.zip'
      });
    }

    return serveStatic(req, res, pathname);
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    return res.end();
  }

  if (req.method === 'POST' && pathname === '/api/room') {
    return sendJson(res, 200, { ok: true, code: allocateRoom() });
  }

  return sendText(res, 405, 'Method Not Allowed');
}

/* ------------------------------------------------------------------ *
 *  Démarrage
 * ------------------------------------------------------------------ */

const tlsCert = process.env.TLS_CERT_PATH;
const tlsKey = process.env.TLS_KEY_PATH;

let server;
if (tlsCert && tlsKey) {
  server = https.createServer({
    cert: fs.readFileSync(tlsCert),
    key: fs.readFileSync(tlsKey)
  }, handler);
} else {
  server = http.createServer(handler);
}

server.on('upgrade', onUpgrade);

// Heartbeat : détecte les sockets mortes et garde le service worker MV3 éveillé.
const heartbeat = setInterval(() => {
  peers.forEach((peer) => {
    if (peer.closed) return;
    if (!peer.alive) return terminate(peer);
    peer.alive = false;
    writeControl(peer, 0x9, Buffer.alloc(0));
  });
}, 30000);
heartbeat.unref();

// Nettoyage des salons vides.
const cleanup = setInterval(() => {
  const stamp = Date.now();
  rooms.forEach((room, code) => {
    if (room.peers.size === 0 && stamp - room.updatedAt > ROOM_TTL_MS) {
      rooms.delete(code);
    }
  });
}, 10 * 60 * 1000);
cleanup.unref();

server.listen(PORT, HOST, () => {
  const proto = tlsCert && tlsKey ? 'https' : 'http';
  const shown = HOST === '0.0.0.0' ? 'localhost' : HOST;
  console.log('');
  console.log(`  \x1b[1mZenParty\x1b[0m v${pkg.version}`);
  console.log(`  → Site      ${proto}://${shown}:${PORT}`);
  console.log(`  → WebSocket ${proto === 'https' ? 'wss' : 'ws'}://${shown}:${PORT}`);
  console.log(`  → Extension ${proto}://${shown}:${PORT}/zenparty-extension.zip`);
  console.log('');
  if (proto === 'http') {
    console.log('  \x1b[33m!\x1b[0m HTTP détecté : le bookmarklet sera bloqué sur les pages HTTPS.');
    console.log('    Utilisez TLS_CERT_PATH / TLS_KEY_PATH (ou un reverse proxy) en production.');
    console.log('');
  }
});

function shutdown() {
  console.log('\n  Arrêt de ZenParty…');
  clearInterval(heartbeat);
  clearInterval(cleanup);
  peers.forEach((peer) => {
    try {
      peer.socket.close();
    } catch (err) {
      /* ignore */
    }
  });
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
