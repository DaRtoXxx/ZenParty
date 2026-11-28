#!/usr/bin/env node
/**
 * ZenParty — empaqueteur d'archive
 * ---------------------------------------------------------------------------
 * Crée une archive ZIP autonome contenant tout le projet, sans aucune
 * dépendance (ni `zip`, ni `archiver`) : l'archive est écrite à la main
 * avec zlib.deflateRawSync + CRC32.
 *
 * Usage :
 *   node scripts/pack.js                     → ../zenparty-<version>.zip
 *   node scripts/pack.js --out dist/zen.zip  → chemin explicite
 *   node scripts/pack.js --name ZenParty     → nom du dossier racine
 *
 * Sont exclus : node_modules, .git, shots, .DS_Store, *.log, l'archive
 * elle-même et les archives déjà produites.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');

/* ------------------------------ arguments -------------------------------- */

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const i = argv.indexOf('--' + name);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : fallback;
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = pkg.version || '1.0.0';
const folderName = arg('name', 'zenparty');
const outArg = arg('out', null);
const outPath = path.resolve(
  outArg
    ? path.resolve(ROOT, outArg)
    : path.resolve(ROOT, '..', `${folderName}-${version}.zip`)
);

/* -------------------------------- exclusions ------------------------------ */

const EXCLUDED_DIRS = new Set([
  'node_modules',
  '.git',
  'shots',
  'coverage',
  'dist',
  'build',
  '.cache',
  '.DS_Store'
]);
const EXCLUDED_EXT = new Set(['.log', '.zip']);
const EXCLUDED_FILES = new Set(['.DS_Store', 'package-lock.json']);

/* --------------------------------- CRC32 ---------------------------------- */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/* ------------------------------ parcours disque --------------------------- */

function walk(dir, base, out) {
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (EXCLUDED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full).split(path.sep).join('/');
    if (entry.isDirectory()) walk(full, base, out);
    else if (entry.isFile()) {
      if (EXCLUDED_FILES.has(entry.name)) continue;
      if (EXCLUDED_EXT.has(path.extname(entry.name).toLowerCase()) && rel !== 'public/zenparty-extension.zip') continue;
      if (path.resolve(full) === outPath) continue;
      out.push(rel);
    }
  }
  return out;
}

/* ----------------------------- écriture du ZIP ---------------------------- */

const files = walk(ROOT, ROOT, []);

const chunks = [];
const central = [];
let offset = 0;
let totalRaw = 0;

const now = new Date();
const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
const dosDate = (((now.getFullYear() - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

for (const rel of files) {
  const abs = path.join(ROOT, rel);
  const raw = fs.readFileSync(abs);
  const name = Buffer.from(`${folderName}/${rel}`, 'utf8');
  const compressed = zlib.deflateRawSync(raw, { level: 9 });
  const useDeflate = compressed.length < raw.length;
  const data = useDeflate ? compressed : raw;
  const method = useDeflate ? 8 : 0;
  const crc = crc32(raw);

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);          // version nécessaire
  local.writeUInt16LE(0x0800, 6);      // flag : nom UTF-8
  local.writeUInt16LE(method, 8);
  local.writeUInt16LE(dosTime, 10);
  local.writeUInt16LE(dosDate, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(raw.length, 22);
  local.writeUInt16LE(name.length, 26);
  local.writeUInt16LE(0, 28);
  chunks.push(local, name, data);

  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);             // version créée
  cd.writeUInt16LE(20, 6);             // version nécessaire
  cd.writeUInt16LE(0x0800, 8);
  cd.writeUInt16LE(method, 10);
  cd.writeUInt16LE(dosTime, 12);
  cd.writeUInt16LE(dosDate, 14);
  cd.writeUInt32LE(crc, 16);
  cd.writeUInt32LE(data.length, 20);
  cd.writeUInt32LE(raw.length, 24);
  cd.writeUInt16LE(name.length, 28);
  cd.writeUInt16LE(0, 30);             // extra
  cd.writeUInt16LE(0, 32);             // commentaire
  cd.writeUInt16LE(0, 34);             // disque
  cd.writeUInt16LE(0, 36);             // attributs internes
  cd.writeUInt32LE(0, 38);             // attributs externes
  cd.writeUInt32LE(offset, 42);
  central.push(Buffer.concat([cd, name]));

  offset += local.length + name.length + data.length;
  totalRaw += raw.length;
}

const cdStart = offset;
const cdBuf = Buffer.concat(central);
const eocd = Buffer.alloc(22);
eocd.writeUInt32LE(0x06054b50, 0);
eocd.writeUInt16LE(0, 4);
eocd.writeUInt16LE(0, 6);
eocd.writeUInt16LE(files.length, 8);
eocd.writeUInt16LE(files.length, 10);
eocd.writeUInt32LE(cdBuf.length, 12);
eocd.writeUInt32LE(cdStart, 16);
eocd.writeUInt16LE(0, 20);

const archive = Buffer.concat([...chunks, cdBuf, eocd]);
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, archive);

/* --------------------------------- résumé --------------------------------- */

const kb = (n) => (n / 1024).toFixed(1) + ' Ko';
const lines = [
  `✓ ${path.relative(process.cwd(), outPath) || outPath}`,
  `  ${String(files.length).padStart(2)} fichiers · ${kb(archive.length)} (décompressé ${kb(totalRaw)})`,
  `  racine de l'archive : ${folderName}/`
];
console.log('\n' + lines.join('\n') + '\n');
