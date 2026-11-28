'use strict';
// Extraction limitée au HTML public, sans navigateur, cookies ni proxy vidéo.
// Le DNS est vérifié puis épinglé pour chaque requête et redirection.
const dns = require('dns').promises;
const net = require('net');
const https = require('https');
const blocked = new net.BlockList();
for (const [ip, bits] of [ ['0.0.0.0',8], ['10.0.0.0',8], ['100.64.0.0',10], ['127.0.0.0',8], ['169.254.0.0',16], ['172.16.0.0',12], ['192.0.0.0',24], ['192.0.2.0',24], ['192.88.99.0',24], ['192.168.0.0',16], ['198.18.0.0',15], ['198.51.100.0',24], ['203.0.113.0',24], ['224.0.0.0',4], ['240.0.0.0',4] ]) blocked.addSubnet(ip, bits, 'ipv4');
function parseUrl(raw, base) {
  if (typeof raw !== 'string' || raw.length > 4096) throw Error('URL invalide.');
  let u; try { u = new URL(raw, base); } catch (_) { throw Error('URL invalide.'); }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443') || net.isIP(u.hostname.replace(/^\[|\]$/g, '')) || !u.hostname.includes('.') || /(^|\.)(localhost|local|internal|home|lan)\.?$/i.test(u.hostname)) throw Error('Seules les URL HTTPS publiques sur le port 443 sont autorisées.');
  u.hash = '';
  return u;
}
async function resolvePublic(u) {
  const records = await Promise.race([dns.lookup(u.hostname, { all: true, verbatim: true }), new Promise((_, reject) => setTimeout(() => reject(Error('Résolution DNS expirée.')), 4000).unref())]);
  // Refuse toutes les adresses IPv6 pour éviter les adresses mappées/tunnels.
  // Les hôtes mixtes sont acceptés uniquement si chaque IPv4 est publique.
  const v4 = records.filter(x => x.family === 4);
  if (!v4.length || v4.some(x => blocked.check(x.address, 'ipv4'))) throw Error('Adresse réseau interdite ou indisponible.');
  return v4[0].address;
}
async function fetchPage(u, hops) {
  const ip = await resolvePublic(u);
  const response = await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, value) => { if (settled) return; settled = true; clearTimeout(deadline); err ? reject(err) : resolve(value); };
    const req = https.get(u, { lookup: (_host, opts, cb) => opts.all ? cb(null, [{ address: ip, family: 4 }]) : cb(null, ip, 4), headers: { 'accept': 'text/html,application/xhtml+xml', 'user-agent': 'ZenParty/1.0', 'accept-encoding': 'identity' }, agent: false }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) { res.resume(); return finish(null, { redirect: res.headers.location }); }
      if (res.statusCode !== 200 || !/^text\/html|^application\/xhtml\+xml/i.test(res.headers['content-type'] || '')) { res.resume(); return finish(Error('La page ne renvoie pas de HTML public.')); }
      const chunks = []; let size = 0;
      res.on('data', chunk => { size += chunk.length; if (size > 1024 * 1024) { req.destroy(); finish(Error('Page trop volumineuse.')); } else chunks.push(chunk); });
      res.on('end', () => finish(null, { html: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', () => finish(Error('Lecture de la page impossible.')));
    });
    const deadline = setTimeout(() => { req.destroy(); finish(Error('Délai de lecture dépassé.')); }, 8000);
    req.on('error', () => finish(Error('Page inaccessible.')));
  });
  if (response.redirect) {
    if (hops >= 3) throw Error('Trop de redirections.');
    return fetchPage(parseUrl(response.redirect, u), hops + 1);
  }
  return { html: response.html, url: u };
}
function decode(s) { return s.replace(/&(?:amp|quot|apos|lt|gt|#(\d+)|#x([a-f\d]+));/gi, (m, d, h) => { if (d || h) { const n = parseInt(d || h, d ? 10 : 16); return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ''; } return ({'&amp;':'&','&quot;':'"','&apos;':"'",'&lt;':'<','&gt;':'>'})[m.toLowerCase()] || m; }); }
function attrs(tag) { const out = {}; const re = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g; let m; while ((m = re.exec(tag))) out[m[1].toLowerCase()] = decode(m[2] || m[3] || m[4] || ''); return out; }
function candidates(html) {
  const found = [];
  for (const match of html.matchAll(/<(?:video|source|meta)\b[^>]*>/gi)) {
    const tag = match[0]; const a = attrs(tag);
    if (/^<meta/i.test(tag)) { if (/^(og:video(?::url|:secure_url)?|twitter:player:stream)$/i.test(a.property || a.name || '')) found.push(a.content); }
    else if (a.src) found.push(a.src);
  }
  return found.filter(Boolean).slice(0, 20);
}
function mediaType(u) { return /\.m3u8$/i.test(u.pathname) ? 'hls' : /\.(mp4|m4v|webm|ogg|ogv|mov)$/i.test(u.pathname) ? 'video' : null; }
async function extract(raw) {
  let u = parseUrl(raw);
  // Les liens directs sont acceptés, mais leur accès au réseau est vérifié aussi.
  if (mediaType(u)) { await resolvePublic(u); return { url: u.href, type: mediaType(u) }; }
  const page = await fetchPage(u, 0);
  for (const candidate of candidates(page.html)) {
    try { u = parseUrl(candidate, page.url); const type = mediaType(u); if (!type) continue; await resolvePublic(u); return { url: u.href, type }; } catch (_) { /* autre source */ }
  }
  throw Error('Aucun flux MP4, WebM ou HLS public trouvé dans le HTML.');
}
module.exports = { extract, parseUrl, candidates, resolvePublic, mediaType };
