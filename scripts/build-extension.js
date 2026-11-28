'use strict';

/**
 * ZenParty — build de l'extension
 * ---------------------------------------------------------------------------
 *  1. Copie le cœur partagé (public/zen-core.js) dans le dossier extension.
 *  2. Emballe le dossier en ZIP (méthode « store », sans dépendance).
 *
 *   node scripts/build-extension.js
 *
 * Le ZIP est servi par le serveur sur /zenparty-extension.zip et peut être
 * chargé tel quel dans chrome://extensions (Mode développeur).
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const EXT_DIR = path.join(PUBLIC_DIR, 'extension');
const CORE_SRC = path.join(PUBLIC_DIR, 'zen-core.js');
const OUT = path.join(PUBLIC_DIR, 'zenparty-extension.zip');
const PREFIX = 'zenparty-extension/';

/* ------------------------------------------------------------------ *
 *  CRC32 (table, pour le format ZIP)
 * ------------------------------------------------------------------ */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/* ------------------------------------------------------------------ *
 *  ZIP « store »
 * ------------------------------------------------------------------ */

function buildZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;

  const now = new Date();
  const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xffff;
  const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const crc = crc32(data);

    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8); // store
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    name.copy(local, 30);
    chunks.push(local, data);

    const cd = Buffer.alloc(46 + name.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(dosTime, 12);
    cd.writeUInt16LE(dosDate, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    name.copy(cd, 46);
    central.push(cd);

    offset += local.length + data.length;
  }

  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...chunks, centralBuf, eocd]);
}

/* ------------------------------------------------------------------ *
 *  Collecte des fichiers
 * ------------------------------------------------------------------ */

function walk(dir) {
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) {
      out.push(...walk(full));
    } else if (stat.isFile() && name !== '.DS_Store') {
      out.push(full);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ *
 *  Exécution
 * ------------------------------------------------------------------ */

if (!fs.existsSync(CORE_SRC)) {
  console.error('✗ public/zen-core.js introuvable.');
  process.exit(1);
}

fs.copyFileSync(CORE_SRC, path.join(EXT_DIR, 'zen-core.js'));

const files = walk(EXT_DIR);
const entries = files.map((file) => ({
  name: PREFIX + path.relative(EXT_DIR, file).split(path.sep).join('/'),
  data: fs.readFileSync(file)
}));

const zip = buildZip(entries);
fs.writeFileSync(OUT, zip);

const kb = (zip.length / 1024).toFixed(1);
console.log(`✓ ${path.relative(ROOT, OUT)} — ${entries.length} fichiers, ${kb} Ko`);
console.log('  → chrome://extensions → Mode développeur → Charger l\'extension non empaquetée');
