'use strict';

/**
 * Smoke test du protocole ZenParty (aucune dépendance).
 *   node scripts/smoke-test.js [ws://localhost:3000]
 */

const http = require('http');
const crypto = require('crypto');

const URL_ = process.argv[2] || 'ws://localhost:3000';
const parsed = new URL(URL_);
const HOST = parsed.hostname;
const PORT = Number(parsed.port) || 80;

function encodeFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const mask = crypto.randomBytes(4);
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, 0x80 | len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

function readFrame(buf) {
  if (buf.length < 2) return null;
  const opcode = buf[0] & 0x0f;
  let len = buf[1] & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    len = Number(buf.readBigUInt64BE(2));
    offset = 10;
  }
  if (buf.length < offset + len) return null;
  return { opcode, payload: buf.subarray(offset, offset + len), total: offset + len };
}

class Client {
  constructor(name) {
    this.name = name;
    this.messages = [];
    this.waiters = [];
    this.buffer = Buffer.alloc(0);
    this.socket = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const key = crypto.randomBytes(16).toString('base64');
      const req = http.request({
        host: HOST,
        port: PORT,
        path: parsed.pathname || '/',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': key,
          'Sec-WebSocket-Version': '13'
        }
      });
      req.on('upgrade', (res, socket) => {
        this.socket = socket;
        socket.on('data', (chunk) => this.onData(chunk));
        socket.on('error', () => {});
        resolve(this);
      });
      req.on('error', reject);
      req.end();
    });
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const frame = readFrame(this.buffer);
      if (!frame) break;
      this.buffer = this.buffer.slice(frame.total);
      if (frame.opcode === 0x1) {
        const msg = JSON.parse(frame.payload.toString('utf8'));
        this.messages.push(msg);
        this.waiters = this.waiters.filter((w) => {
          if (w.match(msg)) {
            w.resolve(msg);
            return false;
          }
          return true;
        });
      }
    }
  }

  send(obj) {
    this.socket.write(encodeFrame(JSON.stringify(obj)));
  }

  wait(predicate, timeout) {
    const existing = this.messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = { match: predicate, resolve };
      this.waiters.push(waiter);
      setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) {
          this.waiters.splice(index, 1);
          reject(new Error('Timeout en attendant un message.'));
        }
      }, timeout || 3000).unref();
    });
  }

  close() {
    if (this.socket) this.socket.destroy();
  }
}

async function main() {
  let failures = 0;
  const check = (label, condition) => {
    console.log((condition ? '  ✓ ' : '  ✗ ') + label);
    if (!condition) failures += 1;
  };

  const a = new Client('Alice');
  const b = new Client('Bob');

  await a.connect();
  await b.connect();
  console.log('✓ handshake WebSocket (2 clients)');

  a.send({ t: 'hello', room: 'ZEN-777', name: 'Alice', role: 'web' });
  const welcomeA = await a.wait((m) => m.t === 'welcome');
  check('welcome + you', welcomeA.you && welcomeA.room === 'ZEN-777');

  b.send({ t: 'hello', room: 'ZEN-777', name: 'Bob', role: 'extension' });
  const welcomeB = await b.wait((m) => m.t === 'welcome');
  check('deux participants', welcomeB.peers.length === 2);

  const peersA = await a.wait((m) => m.t === 'peers' && m.peers.length === 2);
  check('diffusion de la présence', peersA.peers.length === 2);

  a.send({ t: 'state', playing: true, position: 42 });
  const stateB = await b.wait((m) => m.t === 'state' && m.playing === true);
  check('état play diffusé', stateB.position === 42 && stateB.baseTime > 0);

  const ackA = await a.wait((m) => m.t === 'ack');
  check('ack émetteur', ackA.playing === true);

  a.send({ t: 'chat', text: 'Bonjour à tous' });
  const chatB = await b.wait((m) => m.t === 'chat');
  check('chat diffusé', chatB.text === 'Bonjour à tous' && chatB.name === 'Alice');

  a.send({ t: 'ping', c: Date.now() });
  const pong = await a.wait((m) => m.t === 'pong');
  check('ping/pong', typeof pong.s === 'number' && typeof pong.c === 'number');

  a.send({ t: 'state', playing: false, position: 100 });
  const pauseB = await b.wait((m) => m.t === 'state' && m.playing === false);
  check('état pause diffusé', pauseB.position === 100);

  a.send({ t: 'state', playing: true, position: -5 });
  const clamped = await b.wait((m) => m.t === 'state' && m.playing === true && m.by === welcomeA.you && m.position === 100);
  check('position invalide corrigée', clamped.position === 100);

  a.send({ t: 'hello', room: 'BAD', name: 'Alice' });
  const err = await a.wait((m) => m.t === 'error' && m.code === 'bad_room');
  check('code de salon invalide rejeté', !!err);

  a.close();
  b.close();

  console.log('');
  if (failures) {
    console.log(`✗ ${failures} test(s) en échec.`);
    process.exit(1);
  }
  console.log('✓ Tous les tests du protocole passent.');
}

main().catch((err) => {
  console.error('✗', err.message);
  process.exit(1);
});
