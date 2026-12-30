#!/usr/bin/env node
/*
 * Ehre und Treue: standalone server. Node.js 20+, no npm dependencies.
 * Serves the site, stores content in data/content.json, runs the admin API,
 * posts to Telegram, collects news from RSS with Claude, and finds images on Wikimedia Commons.
 */
'use strict';
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const C = require('./community');
loadEnv(path.join(ROOT, '.env'));
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const PORT = Number(process.env.PORT || CFG.port || 8080);
const HOST = process.env.HOST || '127.0.0.1';
const PUB = path.join(ROOT, 'public');
const DATA = path.join(ROOT, 'data');
const MEDIA_DIR = path.join(PUB, 'media');
const COOKIE_SECURE = process.env.COOKIE_SECURE !== 'false';
const TRUST_PROXY = process.env.TRUST_PROXY === 'true';
const SESSION_HOURS = Number(process.env.SESSION_HOURS || 12);
const KINDS = ['article', 'news', 'quote', 'book'];

/* ---------------- utilities ---------------- */
function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}
async function writeJSON(file, obj) {
  const tmp = file + '.' + process.pid + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(obj, null, 1));
  await fsp.rename(tmp, file);
}
function fail(code, message, status) { const e = new Error(message || code); e.code = code; e.status = status || 400; return e; }
function log(...a) { console.log(new Date().toISOString(), ...a); }
function safeUrl(u) { u = String(u || '').trim(); return /^(https?:\/\/|tg:\/\/)[^\s<>"']+$/i.test(u) && u.length < 2000 ? u : ''; }
function str(v, max) { return String(v == null ? '' : v).slice(0, max); }
function today() { return new Date().toISOString().slice(0, 10); }
function stripTags(s) {
  return String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}
function safeJSON(o) { return JSON.stringify(o).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029'); }
async function fetchWithTimeout(url, opts = {}, ms = 20000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try { return await fetch(url, Object.assign({ signal: ac.signal, headers: { 'User-Agent': CFG.userAgent || 'EhreUndTreueSite/1.0' } }, opts)); }
  finally { clearTimeout(t); }
}

/* ---------------- storage ---------------- */
fs.mkdirSync(path.join(DATA, 'backups'), { recursive: true });
fs.mkdirSync(path.join(MEDIA_DIR, 'uploads'), { recursive: true });
fs.mkdirSync(path.join(MEDIA_DIR, 'discovered'), { recursive: true });
const F = {
  content: path.join(DATA, 'content.json'),
  media: path.join(DATA, 'media.json'),
  drafts: path.join(DATA, 'drafts.json'),
  pending: path.join(DATA, 'pending-images.json'),
  seen: path.join(DATA, 'seen.json'),
};
let content = readJSON(F.content, { site: {}, posts: [], library: [] });
const mediaMap = readJSON(F.media, {});
let drafts = readJSON(F.drafts, []);
let pending = readJSON(F.pending, []);
const seen = new Set(readJSON(F.seen, []));
let indexCache = null;

async function saveContent(next, opts) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  if (!(opts && opts.noBackup)) try { await fsp.copyFile(F.content, path.join(DATA, 'backups', 'content-' + stamp + '.json')); } catch (e) {}
  const keep = Number(process.env.BACKUPS_KEEP || 50);
  const files = (await fsp.readdir(path.join(DATA, 'backups'))).filter(f => f.startsWith('content-')).sort();
  for (const f of files.slice(0, Math.max(0, files.length - keep))) await fsp.unlink(path.join(DATA, 'backups', f)).catch(() => {});
  await writeJSON(F.content, next);
  content = next;
  indexCache = null;
}
const saveDrafts = () => writeJSON(F.drafts, drafts);
const savePending = () => writeJSON(F.pending, pending);
const saveSeen = () => writeJSON(F.seen, Array.from(seen).slice(-5000));

/* images arriving as data URIs are written to disk; content only keeps short /media paths */
const MAGIC = { jpeg: [0xff, 0xd8, 0xff], png: [0x89, 0x50, 0x4e, 0x47], gif: [0x47, 0x49, 0x46], webp: [0x52, 0x49, 0x46, 0x46] };
async function storeDataUri(uri) {
  const m = /^data:image\/(jpeg|png|webp|gif);base64,([A-Za-z0-9+/=]+)$/.exec(uri);
  if (!m) return '';
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 8 * 1024 * 1024) throw fail('image_too_large', 'Изображение больше 8 МБ');
  if (!MAGIC[m[1]].every((b, i) => buf[i] === b)) throw fail('bad_image', 'Файл не похож на изображение');
  const name = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 20) + '.' + (m[1] === 'jpeg' ? 'jpg' : m[1]);
  const file = path.join(MEDIA_DIR, 'uploads', name);
  if (!fs.existsSync(file)) await fsp.writeFile(file, buf);
  return '/media/uploads/' + name;
}
async function cleanImageRef(v) {
  v = String(v || '');
  if (!v) return '';
  if (v.startsWith('data:')) return storeDataUri(v);
  if (/^m:[\w-]{1,60}$/.test(v)) return v;
  if (/^\/media\/[\w\-/]+\.(webp|jpe?g|png|gif)$/.test(v) && !v.includes('..')) return v;
  return '';
}

/* every save is validated and normalised: unknown fields dropped, links sanitised, sizes capped */
async function validateContent(c) {
  if (!c || typeof c !== 'object' || !Array.isArray(c.posts)) throw fail('bad_content', 'Неверная структура данных');
  if (c.posts.length > 5000) throw fail('bad_content', 'Слишком много материалов');
  const ids = new Set();
  const posts = [];
  for (const p of c.posts) {
    if (!p || !KINDS.includes(p.kind)) continue;
    const id = str(p.id, 64);
    if (!/^[\w-]{1,64}$/.test(id) || ids.has(id)) throw fail('bad_content', 'Неверный идентификатор: ' + id);
    ids.add(id);
    const q = { id, kind: p.kind, title: str(p.title, 400), mark: str(p.mark, 40), date: /^\d{4}(-\d{2}){0,2}$/.test(p.date || '') ? p.date : today(),
      body: (Array.isArray(p.body) ? p.body : []).slice(0, 400).map(x => str(x, 20000)),
      tags: (Array.isArray(p.tags) ? p.tags : []).slice(0, 30).map(x => str(x, 60)), link: safeUrl(p.link) };
    if (p.order != null && isFinite(p.order)) q.order = Number(p.order);
    if (p.kind === 'book') {
      if (/^\/media\/books\/[\w-]+\.pdf$/.test(p.pdf || '')) q.pdf = p.pdf;
      q.subtitle = str(p.subtitle, 300);
      q.chapters = [];
      for (const c of (Array.isArray(p.chapters) ? p.chapters : []).slice(0, 300)) {
        const ch = { title: str(c.title, 300), sub: str(c.sub, 300),
          blocks: (Array.isArray(c.blocks) ? c.blocks : []).slice(0, 3000).filter(b => b && BLOCK_TYPES.includes(b.t)).map(b => ({ t: b.t, x: str(b.x, 20000) })) };
        if (c.partTitle) Object.assign(ch, { partLabel: str(c.partLabel, 120), partTitle: str(c.partTitle, 300), partSub: str(c.partSub, 300) });
        if (c.img) ch.img = await cleanImageRef(c.img);
        const ep = cleanEpigraph(c.epigraph);
        if (ep) ch.epigraph = ep;
        q.chapters.push(ch);
      }
    }
    if (p.kind === 'article' || p.kind === 'book') {
      Object.assign(q, { series: str(p.series, 300), lede: str(p.lede, 1000), cover: await cleanImageRef(p.cover), alt: str(p.alt, 300), pos: /^[\d.]+% [\d.]+%$/.test(p.pos || '') ? p.pos : undefined });
      if (p.kind === 'article') q.featured = !!p.featured;
    }
    if (p.kind === 'quote') Object.assign(q, { author: str(p.author, 200), source: str(p.source, 300) });
    if (p.kind === 'news' && p.source && safeUrl(p.source.url)) q.source = { name: str(p.source.name, 200), url: safeUrl(p.source.url) };
    const tr = cleanPostI18n(p.i18n, p.kind);
    if (tr) q.i18n = tr;
    posts.push(q);
  }
  const s = c.site || {};
  const site = {
    siteUrl: safeUrl(s.siteUrl), newsSignature: str(s.newsSignature, 200), articleSignature: str(s.articleSignature, 200),
    contacts: { bot: /^[A-Za-z0-9_]{5,32}$/.test((s.contacts && s.contacts.bot) || '') ? s.contacts.bot : '', text: str(s.contacts && s.contacts.text, 600) },
    channels: (Array.isArray(s.channels) ? s.channels : []).slice(0, 20).map(ch => {
      /* the editor form does not send the auto-refreshed extras: keep the stored ones for the same link */
      const prev = ((content.site && content.site.channels) || []).find(x => x.link && x.link === ch.link) || {};
      const o = { name: str(ch.name, 120), subs: Math.max(0, Number(ch.subs) || 0), link: safeUrl(ch.link), desc: str(ch.desc, 500) };
      const last = C.cleanLast(ch.last) || C.cleanLast(prev.last); if (last) o.last = last;
      const checked = Number(ch.checked || prev.checked) || 0; if (checked) o.checked = checked;
      return o;
    }),
    stats: { goatcounter: /^[a-z0-9-]{2,50}$/.test((s.stats && s.stats.goatcounter) || '') ? s.stats.goatcounter : '' },
    support: {
      text: str(s.support && s.support.text, 1000), cardUrl: /^https:\/\//.test((s.support && s.support.cardUrl) || '') ? safeUrl(s.support.cardUrl) : '',
      cardLabel: str(s.support && s.support.cardLabel, 120),
      wallets: ((s.support && s.support.wallets) || []).slice(0, 3).filter(w => /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(w.address || '') && tronOk(w.address)).map(w => ({ label: str(w.label, 60), address: w.address })),
    },
  };
  const library = [];
  for (const e of (Array.isArray(c.library) ? c.library : []).slice(0, 3000)) {
    const src = await cleanImageRef(e.src);
    if (!src) continue;
    library.push({ src, alt: str(e.alt, 300), tags: (Array.isArray(e.tags) ? e.tags : []).slice(0, 20).map(x => str(x, 40).toLowerCase()),
      pos: /^[\d.]+% [\d.]+%$/.test(e.pos || '') ? e.pos : undefined, credit: str(e.credit, 300) || undefined, source: safeUrl(e.source) || undefined, added: /^\d{4}-[\dT:.Z-]{5,25}$/.test(e.added || '') ? e.added : undefined,
      w: Number.isInteger(e.w) && e.w > 0 && e.w < 20000 ? e.w : undefined, h: Number.isInteger(e.h) && e.h > 0 && e.h < 20000 ? e.h : undefined,
      i18n: cleanLibI18n(e.i18n) });
  }
  const si = cleanSiteI18n(s.i18n);
  if (si) site.i18n = si;
  return { site, posts, library };
}
/* translations (post.i18n[lang], library[i].i18n, site.i18n): plain strings only, same caps as the originals */
const TR_LANGS = ['uk', 'isv', 'en', 'de', 'fr', 'it'];
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const hashStr = v => /^[0-9a-z]{1,16}$/.test(v || '') ? v : '';
/* book blocks: paragraphs, section and sub-section headings, quotations, tables, notes and the closing line */
const BLOCK_TYPES = ['p', 'h', 'h3', 'q', 'table', 'note', 'end'];
/* only the keys that are present, so the hash of a chapter is the same here and in the page */
function cleanEpigraph(e) {
  if (!isObj(e) || !(e.text || e.motto)) return null;
  const o = {};
  for (const [k, max] of [['motto', 1000], ['text', 3000], ['by', 400]]) if (typeof e[k] === 'string' && e[k]) o[k] = str(e[k], max);
  return o;
}
function cleanPostI18n(v, kind) {
  if (!isObj(v)) return undefined;
  const out = {};
  for (const l of TR_LANGS) {
    const t = v[l];
    if (!isObj(t)) continue;
    const o = { _h: hashStr(t._h) };
    for (const [k, max] of [['title', 400], ['lede', 1000], ['series', 300], ['author', 200], ['subtitle', 300], ['alt', 300], ['srcName', 200]]) if (typeof t[k] === 'string' && t[k]) o[k] = str(t[k], max);
    if (kind === 'quote' && typeof t.source === 'string' && t.source) o.source = str(t.source, 300);
    if (Array.isArray(t.body)) o.body = t.body.slice(0, 400).map(x => str(x, 20000));
    if (kind === 'book' && Array.isArray(t.chapters)) o.chapters = t.chapters.slice(0, 300).map(c => {
      if (!isObj(c) || !Array.isArray(c.blocks)) return null;
      const ch = { _h: hashStr(c._h), blocks: c.blocks.slice(0, 3000).map(x => str(x, 20000)) };
      for (const [k, max] of [['title', 300], ['sub', 300], ['partLabel', 120], ['partTitle', 300], ['partSub', 300]]) if (typeof c[k] === 'string' && c[k]) ch[k] = str(c[k], max);
      const ep = cleanEpigraph(c.epigraph);
      if (ep) ch.epigraph = ep;
      if (c._p) ch._p = 1;
      return ch;
    });
    out[l] = o;
  }
  return Object.keys(out).length ? out : undefined;
}
function cleanLibI18n(v) {
  if (!isObj(v)) return undefined;
  const out = {};
  for (const l of TR_LANGS) if (typeof v[l] === 'string' && v[l]) { out[l] = str(v[l], 300); out['_h_' + l] = hashStr(v['_h_' + l]); }
  return Object.keys(out).length ? out : undefined;
}
function cleanSiteI18n(v) {
  if (!isObj(v)) return undefined;
  const out = {};
  for (const l of TR_LANGS) {
    const t = v[l];
    if (!isObj(t)) continue;
    const o = { _h: hashStr(t._h), desc: {} };
    if (isObj(t.desc)) for (const k of Object.keys(t.desc).slice(0, 20)) if (typeof t.desc[k] === 'string') o.desc[str(k, 120)] = str(t.desc[k], 500);
    for (const [k, max] of [['contactsText', 600], ['supportText', 1000], ['cardLabel', 120]]) if (typeof t[k] === 'string' && t[k]) o[k] = str(t[k], max);
    out[l] = o;
  }
  return Object.keys(out).length ? out : undefined;
}
/* TRON address: base58check with 0x41 prefix */
function tronOk(addr) {
  const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = 0n;
  for (const ch of addr) { const i = A.indexOf(ch); if (i < 0) return false; n = n * 58n + BigInt(i); }
  const b = Buffer.alloc(25);
  for (let i = 24; i >= 0; i--) { b[i] = Number(n & 255n); n >>= 8n; }
  if (b[0] !== 0x41) return false;
  const h = crypto.createHash('sha256').update(crypto.createHash('sha256').update(b.subarray(0, 21)).digest()).digest();
  return h.subarray(0, 4).equals(b.subarray(21));
}

/* ---------------- audit log ---------------- */
const AUDIT = path.join(DATA, 'audit.log');
function audit(req, action, detail) {
  const line = JSON.stringify({ t: Date.now(), a: action, ip: req ? clientIp(req) : '', d: String(detail || '').slice(0, 300) }) + '\n';
  fs.appendFile(AUDIT, line, { mode: 0o600 }, () => {});
  try { if (fs.statSync(AUDIT).size > 5 * 1024 * 1024) fs.renameSync(AUDIT, AUDIT + '.1'); } catch (e) {}
}
function readAudit(limit) {
  try { return fs.readFileSync(AUDIT, 'utf8').trim().split('\n').slice(-limit).reverse().map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean); }
  catch (e) { return []; }
}

/* ---------------- auth ---------------- */
const COOKIE = COOKIE_SECURE ? '__Host-eut_s' : 'eut_s';           /* __Host- prefix: Secure, Path=/, no Domain, cannot be set by subdomains */
const SESSION_IDLE_MIN = Number(process.env.SESSION_IDLE_MIN || 120);
const sessions = new Map();                                         /* key: sha256(token); the raw token exists only in the browser cookie */
const attempts = new Map();
let globalFails = { n: 0, since: Date.now() };
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
function passwordOk(pw) {
  const stored = process.env.ADMIN_PASSWORD_HASH || '';
  const m = /^scrypt:(\d+):(\d+):(\d+):([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+)$/.exec(stored);
  if (m) {
    const want = Buffer.from(m[5], 'base64');
    const got = crypto.scryptSync(String(pw).slice(0, 1024), Buffer.from(m[4], 'base64'), want.length, { N: +m[1], r: +m[2], p: +m[3], maxmem: 256 * 1024 * 1024 });
    return crypto.timingSafeEqual(got, want);
  }
  const plain = process.env.ADMIN_PASSWORD || '';
  if (plain.length < 12) return false;
  const x = crypto.createHash('sha256').update(String(pw)).digest(), y = crypto.createHash('sha256').update(plain).digest();
  return crypto.timingSafeEqual(x, y);
}
/* TOTP (RFC 6238, 30 s, 6 digits) - optional second factor, secret in ADMIN_TOTP_SECRET (base32) */
const TOTP_SECRET = (process.env.ADMIN_TOTP_SECRET || '').replace(/\s+/g, '').toUpperCase();
let lastTotpStep = 0;
function base32(str) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = '', out = [];
  for (const ch of str.replace(/=+$/, '')) { const v = A.indexOf(ch); if (v < 0) return null; bits += v.toString(2).padStart(5, '0'); }
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
}
function totpAt(key, step) {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', key).update(msg).digest(), o = h[19] & 15;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1000000)).padStart(6, '0');
}
function totpOk(code) {
  const key = base32(TOTP_SECRET);
  if (!key || key.length < 10 || !/^\d{6}$/.test(String(code || ''))) return false;
  const now = Math.floor(Date.now() / 30000);
  for (const step of [now - 1, now, now + 1]) {
    if (step <= lastTotpStep) continue;                            /* a used code cannot be replayed */
    if (crypto.timingSafeEqual(Buffer.from(totpAt(key, step)), Buffer.from(String(code)))) { lastTotpStep = step; return true; }
  }
  return false;
}
function clientIp(req) {
  const ip = (TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?';
  return ip.replace(/^::ffff:/, '');
}
/* optional allow-list for the editorial area: ADMIN_IP_ALLOWLIST=1.2.3.4,10.0.0.* */
const ALLOW = (process.env.ADMIN_IP_ALLOWLIST || '').split(',').map(x => x.trim()).filter(Boolean);
function ipAllowed(req) {
  if (!ALLOW.length) return true;
  const ip = clientIp(req);
  return ALLOW.some(rule => rule.endsWith('*') ? ip.startsWith(rule.slice(0, -1)) : ip === rule);
}
function cookies(req) { const o = {}; for (const part of String(req.headers.cookie || '').split(';')) { const i = part.indexOf('='); if (i > 0) o[part.slice(0, i).trim()] = part.slice(i + 1).trim(); } return o; }
function uaHash(req) { return sha(req.headers['user-agent'] || '').slice(0, 16); }
function getSession(req) {
  const t = cookies(req)[COOKIE];
  if (!t || t.length > 100) return null;
  const k = sha(t), s = sessions.get(k), now = Date.now();
  if (!s) return null;
  if (s.exp < now || s.seen + SESSION_IDLE_MIN * 60000 < now || s.ua !== uaHash(req)) { sessions.delete(k); return null; }
  s.seen = now;
  return s;
}
function sessionRole(req) { const s = getSession(req); return s ? C.roleOf(s.uid || 'password') : null; }
function isAdmin(req) { return ipAllowed(req) && C.atLeast(sessionRole(req), 'editor'); }
function startSession(req, uid) {
  const now = Date.now();
  const old = cookies(req)[COOKIE]; if (old) sessions.delete(sha(old));          /* fresh token on every login */
  const token = crypto.randomBytes(32).toString('base64url');
  sessions.set(sha(token), { exp: now + SESSION_HOURS * 3600 * 1000, seen: now, ua: uaHash(req), uid });
  return COOKIE + '=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + SESSION_HOURS * 3600 + (COOKIE_SECURE ? '; Secure' : '');
}
function sameOrigin(req) {
  const origin = req.headers.origin || '';
  if (origin) { try { return new URL(origin).host === req.headers.host; } catch (e) { return false; } }
  const site = req.headers['sec-fetch-site'];
  return !site || site === 'same-origin' || site === 'none';
}
function requireAdmin(req, need) {
  if (!ipAllowed(req)) { audit(req, 'ip_forbidden', req.url); throw fail('ip_forbidden', 'Доступ с этого адреса запрещён', 403); }
  if (!getSession(req)) throw fail('unauthorized', 'Нужно войти в редакцию', 401);
  if (!C.atLeast(sessionRole(req), need || 'editor')) throw fail('forbidden', need === 'owner' ? 'Это доступно только владельцу сайта' : 'Доступ к редакции выдаёт владелец сайта', 403);
  if (req.method !== 'GET') {
    if (req.headers['x-eut-admin'] !== '1' || !sameOrigin(req)) { audit(req, 'csrf', req.method + ' ' + req.url); throw fail('csrf', 'Запрос отклонён', 403); }
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '') && req.method !== 'DELETE' && Number(req.headers['content-length'] || 0) > 0) throw fail('bad_type', 'Ожидался JSON', 415);
  }
}
/* token buckets per IP: general traffic, writes and costly calls (Claude, Telegram, Commons) */
const buckets = new Map();
const LIMITS = { all: [300, 60], write: [60, 60], costly: [10, 60] };
function rateLimit(req, kind) {
  const [max, per] = LIMITS[kind], key = kind + '|' + clientIp(req), now = Date.now();
  let b = buckets.get(key);
  if (!b) { b = { tokens: max, at: now }; buckets.set(key, b); }
  b.tokens = Math.min(max, b.tokens + (now - b.at) / 1000 * (max / per)); b.at = now;
  if (b.tokens < 1) { if (!b.logged || now - b.logged > 60000) { b.logged = now; audit(req, 'rate_limited', kind); } throw fail('rate_limited', 'Слишком много запросов, повторите позже', 429); }
  b.tokens -= 1;
}

/* ---------------- http helpers ---------------- */
const SEC_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob: https://*.goatcounter.com; connect-src 'self'; media-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; worker-src 'none'; manifest-src 'self'" + (process.env.HSTS === 'true' ? '; upgrade-insecure-requests' : ''),
  'Cross-Origin-Resource-Policy': 'same-site',
  'Origin-Agent-Cluster': '?1',
  'X-Permitted-Cross-Domain-Policies': 'none',
  'X-DNS-Prefetch-Control': 'off',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
};
if (process.env.HSTS === 'true') SEC_HEADERS['Strict-Transport-Security'] = 'max-age=63072000; includeSubDomains; preload';
const MEDIA_CSP = "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox";   /* uploaded files can never run as a page */
function send(res, status, body, headers) {
  res.writeHead(status, Object.assign({}, SEC_HEADERS, headers || {}));
  res.end(body);
}
function json(res, status, obj, extra) { send(res, status, JSON.stringify(obj), Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, extra || {})); }
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(fail('too_large', 'Слишком большой запрос', 413)); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(fail('bad_json', 'Неверный JSON')); } });
    req.on('error', reject);
  });
}
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml', '.pdf': 'application/pdf', '.mp3': 'audio/mpeg', '.txt': 'text/plain; charset=utf-8' };
async function serveStatic(req, res, urlPath) {
  let rel;
  try { rel = decodeURIComponent(urlPath); } catch (e) { return send(res, 400, 'Bad request'); }
  if (rel.includes('\0') || rel.split('/').some(seg => seg.startsWith('.'))) return send(res, 404, 'Not found');
  const file = path.join(PUB, rel);
  if (!file.startsWith(PUB + path.sep)) return send(res, 404, 'Not found');
  let st;
  try { st = await fsp.stat(file); } catch (e) { return send(res, 404, 'Not found'); }
  if (!st.isFile() || path.basename(file) === 'index.html') return send(res, 404, 'Not found');
  const ext = path.extname(file).toLowerCase();
  const cache = rel.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : rel.startsWith('/media/') ? 'public, max-age=2592000' : 'public, max-age=3600';
  const etag = '"' + st.size.toString(36) + '-' + st.mtimeMs.toString(36) + '"';
  if (req.headers['if-none-match'] === etag) return send(res, 304, '', { ETag: etag, 'Cache-Control': cache });
  const extra = rel.startsWith('/media/') ? { 'Content-Security-Policy': MEDIA_CSP } : {};
  res.writeHead(200, Object.assign({}, SEC_HEADERS, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': cache, ETag: etag }, extra));
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}
function renderIndex() {
  if (indexCache) return indexCache;
  const tpl = fs.readFileSync(path.join(PUB, 'index.html'), 'utf8');
  indexCache = tpl.replace('__MEDIA__', () => safeJSON(mediaMap)).replace('__DATA__', () => safeJSON(content));
  return indexCache;
}

/* ---------------- telegram ---------------- */
const SIG_ET = '🤎 𝕰𝖍𝖗𝖊 𝖚𝖓𝖉 𝕿𝖗𝖊𝖚𝖊', SIG_NE = '⚜️ 𝕹𝖊𝖜 𝕰𝖚𝖗𝖔𝖕𝖊 𝕹𝖊𝖜𝖘';
function tgText(p) {
  const s = content.site || {};
  const parts = [(p.mark ? p.mark + ' ' : '') + p.title];
  if (p.kind === 'book') {
    const url = (s.siteUrl || CFG.siteUrl).replace(/\/$/, '');
    parts.push(p.lede || '', 'Читать книгу полностью на сайте: ' + url + '/#kniga');
  } else if (p.kind === 'article') {
    const body = p.body && p.body.length ? p.body : (p.lede ? [p.lede] : []);
    let text = body.join('\n\n');
    const url = s.siteUrl || CFG.siteUrl;
    if (text.length > 3300) text = body.slice(0, 2).join('\n\n').slice(0, 1800) + '…\n\nПолностью на сайте: ' + url.replace(/\/$/, '') + '/#a-' + p.id;
    if (text) parts.push(text);
  } else parts.push(...(p.body || []));
  if (p.kind === 'quote') { if (p.author) parts.push('- ' + p.author); if (p.source) parts.push('📚 ' + p.source); }
  if (p.tags && p.tags.length) parts.push(p.tags.map(t => '#' + t).join(' '));
  parts.push(p.kind === 'news' ? (s.newsSignature || SIG_NE) : (s.articleSignature || SIG_ET));
  return parts.filter(Boolean).join('\n\n');
}
/* the signature at the end is a clickable link when telegram.signatureLinks names one for the kind (news / article);
   Telegram counts entity offsets in UTF-16 units, which is what String.length gives */
function tgMessage(p) {
  const text = tgText(p), s = content.site || {};
  const sig = p.kind === 'news' ? (s.newsSignature || SIG_NE) : (s.articleSignature || SIG_ET);
  const links = (CFG.telegram && CFG.telegram.signatureLinks) || {};
  const url = safeUrl(links[p.kind === 'news' ? 'news' : 'article'] || '');
  const lead = (/^\P{L}*/u.exec(sig) || [''])[0].length;            /* the emoji before the name stays plain */
  const entities = [];
  /* news in the channel's style: everything above the signature in italics, the headline also in bold */
  if (p.kind === 'news' && !(CFG.telegram && CFG.telegram.newsStyle === 'plain')) {
    const end = text.endsWith(sig) ? text.length - sig.length : text.length;
    const bodyLen = text.slice(0, end).replace(/\s+$/, '').length;
    const headLen = text.indexOf('\n\n') > 0 ? Math.min(text.indexOf('\n\n'), bodyLen) : bodyLen;
    if (bodyLen) entities.push({ type: 'italic', offset: 0, length: bodyLen });
    if (headLen) entities.push({ type: 'bold', offset: 0, length: headLen });
  }
  if (url && text.endsWith(sig) && sig.length > lead) entities.push({ type: 'text_link', offset: text.length - sig.length + lead, length: sig.length - lead, url });
  return { text, entities };
}
const TG_API = (process.env.TELEGRAM_API || 'https://api.telegram.org').replace(/\/$/, '');
async function telegram(method, payload, ms) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw fail('telegram_disabled', 'Не задан TELEGRAM_BOT_TOKEN');
  const r = await fetchWithTimeout(TG_API + '/bot' + token + '/' + method, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }, ms || 20000);
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw fail('telegram_error', j.description || 'Ошибка Telegram', 502);
  return j.result;
}
async function sendToTelegram(p) {
  const ch = (CFG.telegram && CFG.telegram.channels) || {};
  const chat = ch[p.kind] || ch.default;
  if (!chat) throw fail('telegram_channel', 'Для этого типа материала не задан канал в config.json');
  const { text, entities } = tgMessage(p);
  C.rememberSent(text);
  for (let i = 0; i < text.length; i += 4000) {
    const part = text.slice(i, i + 4000);
    const ents = entities.filter(e => e.offset >= i && e.offset + e.length <= i + part.length).map(e => Object.assign({}, e, { offset: e.offset - i }));
    await telegram('sendMessage', Object.assign({ chat_id: chat, text: part, disable_web_page_preview: p.kind !== 'article' }, ents.length ? { entities: ents } : {}));
  }
}

/* ---------------- Claude ---------------- */
/* task: a name from ai.tasks in config.json ('pick', 'translate') with its own model and effort; everything else uses ai.model */
async function claude(content_, maxTokens, task) {
  const ai = CFG.ai || {}, own = (task && ai.tasks && ai.tasks[task]) || {};
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw fail('ai_disabled', 'Не задан ANTHROPIC_API_KEY');
  const r = await fetchWithTimeout((process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/$/, '') + '/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify(Object.assign({ model: own.model || ai.model || 'claude-sonnet-5-5', max_tokens: maxTokens || 1200, messages: [{ role: 'user', content: content_ }] }, own.effort ? { output_config: { effort: own.effort } } : {})),
  }, 90000);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw fail('ai_error', (j.error && j.error.message) || 'Ошибка Claude API', 502);
  const text = (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  if (!text.trim()) throw fail('ai_format', 'Claude вернул пустой ответ' + (j.stop_reason === 'max_tokens' ? ': не хватило лимита' : ''), 502);
  return text;
}
function looseJSON(t) {
  t = String(t).replace(/```json|```/g, '');
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b < a) throw fail('ai_format', 'Claude вернул не JSON', 502);
  return JSON.parse(t.slice(a, b + 1));
}
/* ---------------- automatic translation ----------------
   The same scheme as the page code (app.js): every translation carries a hash of the Russian
   text it was made from; anything new or edited is translated into EN, DE, FR and IT in the background. */
function strHash(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h); }
function trHash(v) { return strHash(JSON.stringify(v)).toString(36); }
function trSource(p) { return [p.title || '', p.lede || '', p.series || '', p.body || [], p.author || '', p.kind === 'quote' ? (p.source || '') : '', p.subtitle || '', p.cover ? (p.alt || '') : '', p.kind === 'news' && p.source && /[А-Яа-яЁё]/.test(p.source.name || '') ? p.source.name : '']; }
function chapSource(c) { return [c.title || '', c.sub || '', c.partLabel || '', c.partTitle || '', c.partSub || '', c.epigraph || null, (c.blocks || []).map(b => b.x)]; }
function siteChans(s) { if (s.channels && s.channels.length) return s.channels; return [{ name: 'Ehre und Treue', subs: s.etSubs, desc: s.etDesc, link: s.etLink }, { name: 'New Europe News', subs: s.neSubs, desc: s.neDesc, link: s.neLink }]; }
function siteSource(s) { return [siteChans(s).map(c => [c.name, c.desc || '']), (s.contacts && s.contacts.text) || '', (s.support && s.support.text) || '', (s.support && s.support.cardLabel) || '']; }
const TR_NAME = { uk: 'Ukrainian', isv: 'Interslavic (medžuslovjansky), written in its standard Latin alphabet (with č, š, ž, ě, y) and following the official Interslavic dictionary and grammar', en: 'English', de: 'German', fr: 'French', it: 'Italian' };
const TR_PART = { uk: 'Частина', isv: 'Čast', en: 'Part', de: 'Teil', fr: 'Partie', it: 'Parte' };
const TR_RULES = 'Rules:\n' +
  '- The strings come from Ehre und Treue, a website of essays on philosophy, antiquity, European history and art, with news, quotations and a book. Translate faithfully and completely: no summaries, omissions, additions, explanations or softening. Keep the author\'s register, tone, rhetoric and paragraphing.\n' +
  '- Keep footnote markers such as [^12] exactly where they stand. In a link written as [label](https://...) keep the address unchanged and translate the label only if it is a phrase, not a site name. In a table row keep the " | " separators and the number of cells.\n' +
  '- Keep names, numbers, dates, emoji, hashtags, URLs and the *italic* and **bold** markers exactly. Use the established forms of historical names, titles of works and well-known quotations in the target language.\n' +
  '- A string written in capital letters stays in capital letters.\n' +
  '- In a series line, "Часть N" becomes "{PART} N" with the same number.\n' +
  '- Keep the plain hyphen "-" where the source uses it as a dash. Use the quotation marks customary in the target language.\n' +
  '- Do not translate the Latin, German or other non-Russian words that the source keeps on purpose (for example channel names such as Ehre und Treue or New Europe News).\n';
function trTodo(c) {
  const out = [];
  for (const l of TR_LANGS) {
    for (const p of c.posts) {
      const t = p.i18n && p.i18n[l];
      if (!t || t._h !== trHash(trSource(p))) out.push({ type: 'post', id: p.id, lang: l });
      if (p.kind === 'book' && Array.isArray(p.chapters)) p.chapters.forEach((ch, i) => {
        const tc = t && Array.isArray(t.chapters) ? t.chapters[i] : null;
        if (!tc || tc._h !== trHash(chapSource(ch))) out.push({ type: 'chapter', id: p.id, lang: l, n: i });
      });
    }
    if ((c.library || []).some(e => e.alt && !(e.i18n && e.i18n[l] && e.i18n['_h_' + l] === trHash(e.alt)))) out.push({ type: 'img', lang: l });
    const si = c.site && c.site.i18n && c.site.i18n[l];
    if (!si || si._h !== trHash(siteSource(c.site || {}))) out.push({ type: 'site', lang: l });
  }
  return out;
}
/* the first complete JSON array in the answer, even if Claude added a remark after it */
function looseArray(t) {
  t = String(t).replace(/```json|```/g, '');
  const a = t.indexOf('[');
  if (a < 0) throw fail('ai_format', 'Claude вернул не JSON', 502);
  for (let b = t.indexOf(']', a); b >= 0; b = t.indexOf(']', b + 1)) {
    try { const v = JSON.parse(t.slice(a, b + 1)); if (Array.isArray(v)) return v; } catch (e) {}
  }
  throw fail('ai_format', 'Claude вернул не JSON', 502);
}
async function trStrings(lang, strings) {
  const batches = []; let cur = [], size = 0;
  for (const x of strings) { if (cur.length && size + x.length > 6000) { batches.push(cur); cur = []; size = 0; } cur.push(x); size += x.length; }
  if (cur.length) batches.push(cur);
  const out = [];
  const calls = { left: batches.length + 24 };          /* a hopeless text must not eat the credits */
  for (const b of batches) out.push(...await trBatch(lang, b, calls));
  return out;
}
/* A broken answer (an unescaped quotation mark, a merged or a lost string) is asked for again on halves of the batch,
   so one awkward paragraph does not sink a whole article. A single string that still fails is asked for without JSON. */
async function trBatch(lang, b, calls) {
  if (calls.left-- <= 0) throw fail('ai_format', 'Claude слишком часто возвращал неполный перевод', 502);
  const head = TR_NAME[lang] + '.\n' + TR_RULES.replace('{PART}', TR_PART[lang]);
  try {
    const r = looseArray(await claude('Translate each string of the JSON array below from Russian into ' + head +
      'Return only a JSON array of exactly ' + b.length + ' strings, translation i for source string i, in the same order.\n\n' + JSON.stringify(b), 16000, 'translate'));
    if (r.length !== b.length || r.some(x => typeof x !== 'string')) throw fail('ai_format', 'Claude вернул перевод не той длины', 502);
    return r.map(x => x.trim());
  } catch (e) {
    if (e.code !== 'ai_format') throw e;
    if (b.length > 1) { const h = Math.ceil(b.length / 2); return (await trBatch(lang, b.slice(0, h), calls)).concat(await trBatch(lang, b.slice(h), calls)); }
    if (calls.left-- <= 0) throw e;
    const m = /<translation>([\s\S]*)<\/translation>/.exec(await claude('Translate the text below from Russian into ' + head +
      'Return only the translation, between <translation> and </translation>.\n\n' + b[0], 16000, 'translate'));
    if (!m || !m[1].trim()) throw e;
    return [m[1].trim()];
  }
}
function segsOf(obj, keys) {
  const segs = [];
  for (const k of keys) { const [a, b] = k.split('.'); const v = b ? obj[a] && obj[a][b] : obj[a]; if (typeof v === 'string' && v.trim()) segs.push([k, v]); }
  return segs;
}
/* returns a function that applies the result to the newest content, or null when the source changed meanwhile */
async function trJob(c, j) {
  const l = j.lang;
  if (j.type === 'post' || j.type === 'chapter') {
    const p = c.posts.find(x => x.id === j.id);
    if (!p) return null;
    if (j.type === 'post') {
      const keys = ['title', 'lede', 'series', 'author', 'subtitle'];
      if (p.kind === 'quote') keys.push('source');
      if (p.cover) keys.push('alt');
      const segs = segsOf(p, keys);
      if (p.kind === 'news' && p.source && /[А-Яа-яЁё]/.test(p.source.name || '')) segs.push(['srcName', p.source.name]);
      (p.body || []).forEach((x, i) => { if (String(x).trim()) segs.push(['body.' + i, x]); });
      const r = await trStrings(l, segs.map(s => s[1]));
      const h = trHash(trSource(p));
      const t = { _h: h };
      if (p.body && p.body.length) t.body = p.body.slice();
      segs.forEach((s, i) => { if (s[0].startsWith('body.')) t.body[Number(s[0].slice(5))] = r[i]; else t[s[0]] = r[i]; });
      return next => {
        const q = next.posts.find(x => x.id === j.id);
        if (!q || trHash(trSource(q)) !== h) return;
        q.i18n = q.i18n || {};
        if (q.i18n[l] && q.i18n[l].chapters) t.chapters = q.i18n[l].chapters;
        q.i18n[l] = t;
      };
    }
    const ch = p.chapters[j.n];
    const segs = segsOf(ch, ['title', 'sub', 'partLabel', 'partTitle', 'partSub', 'epigraph.motto', 'epigraph.text', 'epigraph.by']);
    (ch.blocks || []).forEach((b, i) => segs.push(['b.' + i, b.x]));
    const r = await trStrings(l, segs.map(s => s[1]));
    const h = trHash(chapSource(ch));
    const t = { _h: h, blocks: (ch.blocks || []).map(b => b.x) };
    segs.forEach((s, i) => {
      if (s[0].startsWith('b.')) t.blocks[Number(s[0].slice(2))] = r[i];
      else if (s[0].startsWith('epigraph.')) { t.epigraph = t.epigraph || {}; t.epigraph[s[0].slice(9)] = r[i]; }
      else t[s[0]] = r[i];
    });
    return next => {
      const q = next.posts.find(x => x.id === j.id);
      if (!q || !q.chapters || !q.chapters[j.n] || trHash(chapSource(q.chapters[j.n])) !== h) return;
      q.i18n = q.i18n || {}; q.i18n[l] = q.i18n[l] || {};
      const arr = Array.isArray(q.i18n[l].chapters) ? q.i18n[l].chapters : [];
      while (arr.length < q.chapters.length) arr.push(null);
      arr.length = q.chapters.length;
      arr[j.n] = t;
      q.i18n[l].chapters = arr;
    };
  }
  if (j.type === 'img') {
    const idx = [], alts = [];
    (c.library || []).forEach((e, i) => { if (e.alt && !(e.i18n && e.i18n[l] && e.i18n['_h_' + l] === trHash(e.alt))) { idx.push(i); alts.push(e.alt); } });
    if (!alts.length) return null;
    const r = await trStrings(l, alts);
    const map = new Map(alts.map((a, i) => [a, r[i]]));
    return next => { for (const e of next.library || []) if (map.has(e.alt)) { e.i18n = e.i18n || {}; e.i18n[l] = map.get(e.alt); e.i18n['_h_' + l] = trHash(e.alt); } };
  }
  if (j.type === 'site') {
    const s = c.site || {}, cs = siteChans(s);
    const list = cs.map(x => x.desc || '').concat([(s.contacts && s.contacts.text) || '', (s.support && s.support.text) || '', (s.support && s.support.cardLabel) || '']);
    const idx = [], strings = [];
    list.forEach((x, i) => { if (x.trim()) { idx.push(i); strings.push(x); } });
    const r = await trStrings(l, strings);
    const full = list.slice(); idx.forEach((k, i) => { full[k] = r[i]; });
    const h = trHash(siteSource(s));
    const t = { _h: h, desc: {} };
    cs.forEach((x, i) => { if (full[i]) t.desc[x.name] = full[i]; });
    const k = cs.length;
    if (list[k]) t.contactsText = full[k];
    if (list[k + 1]) t.supportText = full[k + 1];
    if (list[k + 2]) t.cardLabel = full[k + 2];
    return next => { if (trHash(siteSource(next.site || {})) !== h) return; next.site.i18n = next.site.i18n || {}; next.site.i18n[l] = t; };
  }
  return null;
}
const trState = { running: false, left: 0, done: 0, current: '', error: '', finishedAt: 0 };
let trTimer = null;
function translateSoon(ms) {
  if (!process.env.ANTHROPIC_API_KEY || (CFG.translate && CFG.translate.enabled === false)) return;
  clearTimeout(trTimer);
  trTimer = setTimeout(() => translateMissing().catch(e => log('translate', e.message)), ms == null ? 3000 : ms);
}
async function translateMissing() {
  if (trState.running) { trState.again = true; return; }
  Object.assign(trState, { running: true, done: 0, error: '', again: false });
  try {
    let jobs = trTodo(content), sinceSave = 0, next = null;
    trState.left = jobs.length;
    for (const j of jobs) {
      const p = j.id && content.posts.find(x => x.id === j.id);
      trState.current = j.lang.toUpperCase() + ', ' + (p ? String(p.title).slice(0, 80) : j.type) + (j.type === 'chapter' ? ', глава ' + (j.n + 1) : '');
      let apply;
      try { apply = await trJob(content, j); } catch (e) { trState.error = e.message; log('translate', j.type, j.id || '', j.lang, e.message); if (e.code === 'ai_disabled') break; continue; }
      if (apply) {
        next = JSON.parse(JSON.stringify(content));
        apply(next);
        await saveContent(await validateContent(next), { noBackup: true });
        trState.done++; sinceSave++;
      }
      trState.left--;
    }
  } finally {
    Object.assign(trState, { running: false, current: '', left: 0, finishedAt: Date.now() });
    if (trState.again) translateSoon(1000);
  }
}

const NEWS_RULES = 'Ты редактор русскоязычного новостного Telegram-канала New Europe News. По тексту источника ниже оформи одну новость в стиле канала.\n' +
  'Правила:\n- Используй только факты из текста источника. Ничего не добавляй, не домысливай и не оценивай. Цифры, даты и имена переноси точно.\n' +
  '- title: одно предложение на русском, главный факт. Если в тексте указано издание или автор заявления, закончи заголовок атрибуцией: ", - пишет Bloomberg" или ", - заявил Ушаков". Без точки в конце.\n' +
  '- Если главное в новости - чьё-то заявление, сделай title прямой цитатой в «ёлочках» и закончи атрибуцией с полным именем и должностью, если она известна: «Мы не допустим этого», - заявил канцлер Германии Фридрих Мерц. Цитату переводи близко к тексту.\n' +
  '- mark: 2-4 эмодзи подряд без пробелов. Сначала флаги стран или организаций, о которых новость (🇪🇺 для ЕС), затем 1-2 тематических эмодзи по смыслу: 🗳 выборы, 🏛 парламент и правительство, ⚖️ суд и закон, ⚔️ война и армия, 💥 удар или взрыв, 🛂 миграция и границы, 💶 деньги и экономика, 🛢 энергетика, 🚜 сельское хозяйство, 🤝 переговоры и договорённости, 🚨 происшествие, 📉 спад, 📈 рост, 🪙 криптовалюты и биткоин, 🏦 банки и ставки, 👌 одобрение, 🤡 абсурд. Если страны нет (например, новость о рынке криптовалют), начни с тематического эмодзи. Пример: 🇺🇸🗳👌\n' +
  '- body: развёрнуто, 3-5 абзацев по 1-3 предложения: что именно произошло и подробности (кто, где, когда, цифры), прямые слова участников, если они есть в тексте, предыстория и контекст из текста источника, что будет дальше или какие последствия ожидаются. Всего примерно 600-1300 знаков. Нейтральный тон, без своих комментариев и оценок. Если в источнике мало фактов, пиши короче, но ничего не выдумывай и не повторяй заголовок.\n' +
  '- Тире только короткое "-". Кавычки «ёлочки».\n- source_name: название издания, если оно указано, иначе пустая строка.\n' +
  'Верни только JSON вида {"mark":"","title":"","body":[""],"source_name":""}.\n\nТекст источника:\n';
async function formatNews(text) {
  const r = looseJSON(await claude(NEWS_RULES + String(text).slice(0, 60000), 2500));
  if (!r.title) throw fail('ai_format', 'Пустой заголовок', 502);
  return { mark: str(r.mark, 40).replace(/\s+/g, ''), title: str(r.title, 400).replace(/\.$/, ''), body: (Array.isArray(r.body) ? r.body : [String(r.body || '')]).map(x => str(x, 3000)).filter(Boolean), source_name: str(r.source_name, 200) };
}

/* ---------------- news collection ---------------- */
function feedItems(xml) {
  const items = [];
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>|<entry[\s>][\s\S]*?<\/entry>/g) || [];
  const tag = (b, n) => { const m = new RegExp('<' + n + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + n + '>', 'i').exec(b); return m ? stripTags(m[1]) : ''; };
  for (const b of blocks) {
    let link = tag(b, 'link');
    if (!link) { const m = /<link[^>]*href="([^"]+)"/i.exec(b); link = m ? m[1] : ''; }
    items.push({ title: tag(b, 'title'), link: safeUrl(link), text: tag(b, 'description') || tag(b, 'summary') || tag(b, 'content'), date: tag(b, 'pubDate') || tag(b, 'updated') || tag(b, 'dc:date') });
  }
  return items.filter(i => i.title && i.link);
}
let collecting = false;
async function collectNews() {
  if (collecting) return { added: 0, busy: true };
  collecting = true;
  let added = 0;
  try {
    const cfg = CFG.news || {};
    const left = C.autoLeft();
    if (!left) return { added: 0, limit: true };
    const kw = (cfg.keywords || []).map(k => k.toLowerCase());
    const fresh = [];
    for (const feed of cfg.feeds || []) {
      try {
        const r = await fetchWithTimeout(feed.url);
        if (!r.ok) { log('feed', feed.name, r.status); continue; }
        for (const it of feedItems(await r.text())) {
          if (seen.has(it.link)) continue;
          const hay = (it.title + ' ' + it.text).toLowerCase();
          if (kw.length && !kw.some(k => hay.includes(k))) { seen.add(it.link); continue; }
          fresh.push(Object.assign({ feed: feed.name }, it));
        }
      } catch (e) { log('feed error', feed.name, e.message); }
    }
    fresh.sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));
    for (const it of fresh.slice(0, Math.min(cfg.maxPerRun || 5, left))) {
      seen.add(it.link);
      try {
        const f = await formatNews(it.title + '\n\n' + it.text + '\n\nИздание: ' + it.feed);
        const d = { id: 'n' + crypto.createHash('sha1').update(it.link).digest('hex').slice(0, 10), kind: 'news', title: f.title, mark: f.mark, body: f.body, date: today(),
          source: { name: f.source_name || it.feed, url: it.link }, tags: [], createdAt: Date.now() };
        if (cfg.autoPublish) await publishDraft(d, !!cfg.autoTelegram);
        else { drafts.unshift(d); if ((cfg.approval || 'telegram') === 'telegram') await C.sendForApproval(d).catch(e => log('approval', e.message)); }
        added++; await C.autoCount(1);
      } catch (e) { log('format error', e.message); }
    }
    drafts = drafts.slice(0, 200);
    await saveDrafts(); await saveSeen();
    log('news collected', added);
    return { added };
  } finally { collecting = false; }
}
async function dropDraft(id) { drafts = drafts.filter(x => x.id !== id); await saveDrafts(); }
async function publishDraft(d, tg) {
  const post = { id: d.id, kind: 'news', title: d.title, mark: d.mark, body: d.body, date: d.date || today(), source: d.source, tags: d.tags || [] };
  const next = await validateContent(Object.assign({}, content, { posts: content.posts.filter(p => p.id !== post.id).concat([post]) }));
  await saveContent(next);
  drafts = drafts.filter(x => x.id !== d.id);
  await saveDrafts();
  translateSoon();
  if (tg) await sendToTelegram(post).catch(e => log('telegram', e.message));
}

/* ---------------- image discovery (Wikimedia Commons) ---------------- */
const LICENSE_OK = /^(public domain|pd|cc0|cc[ -]by(-sa)?[ -]?[\d.]+)/i;
let discovering = false;
async function discoverImages(query) {
  if (discovering) return { added: 0, busy: true };
  discovering = true;
  let added = 0;
  try {
    const cfg = CFG.images || {};
    const queries = query ? [String(query).slice(0, 120)] : (cfg.queries || []).sort(() => Math.random() - 0.5).slice(0, 2);
    const known = new Set(pending.map(p => p.sourceUrl).concat(content.library.map(l => l.source).filter(Boolean)));
    for (const q of queries) {
      const params = new URLSearchParams({ action: 'query', format: 'json', generator: 'search', gsrsearch: q + ' filetype:bitmap', gsrnamespace: '6', gsrlimit: '25',
        prop: 'imageinfo', iiprop: 'url|extmetadata|mime|size', iiurlwidth: '900', origin: '*' });
      const r = await fetchWithTimeout('https://commons.wikimedia.org/w/api.php?' + params);
      const j = await r.json();
      const pages = Object.values((j.query && j.query.pages) || {});
      for (const pg of pages) {
        if (added >= (cfg.maxPerRun || 6)) break;
        const ii = pg.imageinfo && pg.imageinfo[0];
        if (!ii || !/image\/(jpeg|png)/.test(ii.mime) || (ii.width || 0) < 600 || known.has(ii.descriptionurl)) continue;
        const meta = ii.extmetadata || {};
        const license = stripTags(meta.LicenseShortName && meta.LicenseShortName.value);
        if (!LICENSE_OK.test(license)) continue;
        const artist = stripTags(meta.Artist && meta.Artist.value).slice(0, 120) || 'неизвестный автор';
        const imgUrl = ii.thumburl || ii.url;
        if (!/^https:\/\/(?:upload|thumb)\.wikimedia\.org\//.test(imgUrl)) continue;            /* only Wikimedia's own file host */
        const img = await fetchWithTimeout(imgUrl, { redirect: 'error' });
        if (!img.ok) continue;
        const buf = Buffer.from(await img.arrayBuffer());
        if (buf.length > 4 * 1024 * 1024) continue;
        const mime = ii.mime === 'image/png' ? 'image/png' : 'image/jpeg';
        let score = null, alt = stripTags(meta.ImageDescription && meta.ImageDescription.value).slice(0, 160), tags = [];
        if (cfg.styleCheck && process.env.ANTHROPIC_API_KEY) {
          try {
            const v = looseJSON(await claude([
              { type: 'image', source: { type: 'base64', media_type: mime, data: buf.toString('base64') } },
              { type: 'text', text: 'Стиль сайта: ' + (cfg.style || '') + '\nОцени по шкале 0-10, насколько изображение подходит этому стилю. Верни только JSON {"score":0,"alt":"короткое описание по-русски","tags":["art","history"]}. Теги выбирай из: art, history, war, science, economics, philosophy, death, family, crisis, law, empire, myth, architecture.' },
            ], 300));
            score = Math.max(0, Math.min(10, Number(v.score) || 0)); alt = str(v.alt, 160) || alt; tags = (v.tags || []).slice(0, 6).map(x => str(x, 30).toLowerCase());
          } catch (e) { log('style check', e.message); continue; }
          if (score < (cfg.minScore || 7)) { known.add(ii.descriptionurl); continue; }
        }
        const name = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 20) + (mime === 'image/png' ? '.png' : '.jpg');
        await fsp.writeFile(path.join(MEDIA_DIR, 'discovered', name), buf);
        pending.unshift({ id: 'i' + name.slice(0, 12), src: '/media/discovered/' + name, alt, tags, score, credit: artist + ', ' + license + ', Wikimedia Commons', sourceUrl: safeUrl(ii.descriptionurl) });
        known.add(ii.descriptionurl);
        added++;
      }
    }
    pending = pending.slice(0, 300);
    await savePending();
    log('images discovered', added);
    return { added };
  } finally { discovering = false; }
}

/* ---------------- router ---------------- */
async function api(req, res, url) {
  const p = url.pathname, m = req.method;
  if (p === '/api/me' && m === 'GET') {
    const s = getSession(req), uid = s ? (s.uid || 'password') : null, role = uid ? C.roleOf(uid) : null;
    return json(res, 200, { admin: isAdmin(req), role, user: role ? C.publicUser(uid) : null, totp: !!TOTP_SECRET, tgLogin: !!process.env.TELEGRAM_BOT_TOKEN, bot: C.BOT.username || '' });
  }
  if (p === '/api/auth/tg/start' && m === 'POST') {
    if (!sameOrigin(req)) { audit(req, 'csrf', 'tg_start'); throw fail('csrf', 'Запрос отклонён', 403); }
    rateLimit(req, 'write');
    return json(res, 200, C.loginStart(uaHash(req), req.headers['user-agent']));
  }
  if (p === '/api/auth/tg/poll' && m === 'POST') {
    if (!sameOrigin(req)) throw fail('csrf', 'Запрос отклонён', 403);
    const body = await readBody(req, 1024);
    const r = C.loginPoll(body.nonce, uaHash(req));
    if (r.status !== 'ok') return json(res, 200, { status: r.status });
    return json(res, 200, { status: 'ok', role: C.roleOf(r.uid) }, { 'Set-Cookie': startSession(req, r.uid) });
  }
  if (p === '/api/content' && m === 'GET') return json(res, 200, content);
  if (p === '/api/login' && m === 'POST') {
    const ip = clientIp(req), now = Date.now(), at = attempts.get(ip) || { n: 0, until: 0 };
    if (!ipAllowed(req)) { audit(req, 'ip_forbidden', 'login'); throw fail('ip_forbidden', 'Вход с этого адреса запрещён', 403); }
    if (!sameOrigin(req)) { audit(req, 'csrf', 'login'); throw fail('csrf', 'Запрос отклонён', 403); }
    if (at.until > now) { audit(req, 'login_blocked', 'ip'); throw fail('rate_limited', 'Слишком много попыток', 429); }
    if (now - globalFails.since > 3600000) globalFails = { n: 0, since: now };
    const body = await readBody(req, 4096);
    /* distributed guessing slows down for everyone: +1 s per 10 failures this hour, up to 10 s */
    await new Promise(r => setTimeout(r, 400 + Math.min(10000, Math.floor(globalFails.n / 10) * 1000)));
    const pwOk = passwordOk(body.password || '');
    const codeOk = !TOTP_SECRET || totpOk(body.code);
    if (!pwOk || !codeOk) {
      at.n++; if (at.n >= 5) { at.until = now + 15 * 60 * 1000; at.n = 0; }
      attempts.set(ip, at); globalFails.n++;
      audit(req, pwOk ? 'login_code_fail' : 'login_fail', '');
      throw fail(pwOk ? 'bad_code' : 'bad_password', pwOk ? 'Неверный код' : 'Неверный пароль', 401);
    }
    attempts.delete(ip);
    audit(req, 'login_ok', '');
    return json(res, 200, { ok: true }, { 'Set-Cookie': startSession(req, 'password') });
  }
  if (p === '/api/logout' && m === 'POST') {
    const t = cookies(req)[COOKIE]; if (t) sessions.delete(sha(t));
    audit(req, 'logout', '');
    return json(res, 200, { ok: true }, { 'Set-Cookie': COOKIE + '=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' + (COOKIE_SECURE ? '; Secure' : '') });
  }
  requireAdmin(req);
  if (m !== 'GET') rateLimit(req, 'write');
  if (/^\/api\/(ai\/format|news\/collect|images\/discover|telegram\/send|translate)$/.test(p)) rateLimit(req, 'costly');
  if (p === '/api/audit' && m === 'GET') { requireAdmin(req, 'owner'); return json(res, 200, { events: readAudit(200) }); }
  if (p === '/api/users' && m === 'GET') { requireAdmin(req, 'owner'); return json(res, 200, { users: C.listUsers() }); }
  let um = /^\/api\/users\/(\d{1,20})$/.exec(p);
  if (um && m === 'POST') {
    requireAdmin(req, 'owner');
    const body = await readBody(req, 1024), s = getSession(req);
    const u = await C.setUser(s.uid || 'password', um[1], { role: body.role, blocked: body.blocked });
    audit(req, 'user_change', u.name + ': ' + (body.role != null ? 'роль ' + body.role : '') + (body.blocked != null ? (body.blocked ? 'заблокирован' : 'разблокирован') : ''));
    return json(res, 200, { user: u });
  }
  if (p === '/api/autopost' && m === 'GET') return json(res, 200, C.autoStatus());
  if (p === '/api/channels/refresh' && m === 'POST') { rateLimit(req, 'costly'); return json(res, 200, await C.refreshChannels()); }
  if (p === '/api/content' && m === 'PUT') {
    const next = await validateContent(await readBody(req, 40 * 1024 * 1024));
    await saveContent(next);
    audit(req, 'content_save', next.posts.length + ' материалов, ' + next.library.length + ' изображений');
    translateSoon();
    return json(res, 200, { ok: true });
  }
  if (p === '/api/telegram/send' && m === 'POST') {
    const body = await readBody(req, 4096);
    const post = content.posts.find(x => x.id === body.id);
    if (!post) throw fail('not_found', 'Материал не найден', 404);
    await sendToTelegram(post); audit(req, 'telegram_send', post.id); return json(res, 200, { ok: true });
  }
  if (p === '/api/ai/format' && m === 'POST') { const body = await readBody(req, 512 * 1024); return json(res, 200, await formatNews(body.text || '')); }
  if (p === '/api/news/collect' && m === 'POST') return json(res, 200, await collectNews());
  if (p === '/api/drafts' && m === 'GET') return json(res, 200, { drafts });
  if (p === '/api/translate/status' && m === 'GET') return json(res, 200, Object.assign({ todo: trTodo(content).length, enabled: !!process.env.ANTHROPIC_API_KEY }, trState));
  if (p === '/api/translate' && m === 'POST') {
    if (!process.env.ANTHROPIC_API_KEY) throw fail('ai_disabled', 'Не задан ANTHROPIC_API_KEY');
    translateSoon(0); audit(req, 'translate', trTodo(content).length + ' заданий'); return json(res, 200, { ok: true });
  }
  let mm = /^\/api\/drafts\/([\w-]+)(\/approve)?$/.exec(p);
  if (mm) {
    const d = drafts.find(x => x.id === mm[1]);
    if (!d) throw fail('not_found', 'Черновик не найден', 404);
    if (mm[2] && m === 'POST') { const body = await readBody(req, 4096); await publishDraft(d, !!body.tg); audit(req, 'draft_publish', d.id); return json(res, 200, { ok: true }); }
    if (!mm[2] && m === 'DELETE') { drafts = drafts.filter(x => x !== d); await saveDrafts(); audit(req, 'draft_delete', d.id); return json(res, 200, { ok: true }); }
  }
  if (p === '/api/images/pending' && m === 'GET') return json(res, 200, { images: pending });
  if (p === '/api/images/discover' && m === 'POST') { const body = await readBody(req, 4096); return json(res, 200, await discoverImages(body.query)); }
  mm = /^\/api\/images\/([\w-]+)(\/approve)?$/.exec(p);
  if (mm) {
    const it = pending.find(x => x.id === mm[1]);
    if (!it) throw fail('not_found', 'Изображение не найдено', 404);
    pending = pending.filter(x => x !== it);
    if (mm[2] && m === 'POST') {
      const next = await validateContent(Object.assign({}, content, { library: [{ src: it.src, alt: it.alt, tags: it.tags, credit: it.credit, source: it.sourceUrl }].concat(content.library) }));
      await saveContent(next); audit(req, 'image_approve', it.src); translateSoon();
    } else if (!mm[2] && m === 'DELETE') { await fsp.unlink(path.join(PUB, it.src)).catch(() => {}); audit(req, 'image_reject', it.src); }
    await savePending();
    return json(res, 200, { ok: true });
  }
  throw fail('not_found', 'Нет такого адреса', 404);
}

C.init({ CFG, DATA, readJSON, writeJSON, fail, log, audit, safeUrl, str, today, fetchWithTimeout, telegram, validateContent, translateSoon,
  saveContent: (n, o) => saveContent(n, o), content: () => content, drafts: () => drafts, publishDraft: (d, tg) => publishDraft(d, tg), dropDraft: id => dropDraft(id) });

const ALLOWED_HOSTS = new Set((CFG.allowedHosts && CFG.allowedHosts.length ? CFG.allowedHosts : [(() => { try { return new URL(CFG.siteUrl).host; } catch (e) { return ''; } })()])
  .concat(['localhost:' + PORT, '127.0.0.1:' + PORT]).filter(Boolean).map(h => h.toLowerCase()));
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'DELETE']);
const ROBOTS = 'User-agent: *\nDisallow: /api/\n';
const server = http.createServer(async (req, res) => {
  let url;
  try {
    if (!METHODS.has(req.method)) return send(res, 405, 'Method not allowed', { Allow: 'GET, HEAD, POST, PUT, DELETE' });
    if (req.url.length > 2048) return send(res, 414, 'URI too long');
    const host = String(req.headers.host || '').toLowerCase();
    if (!ALLOWED_HOSTS.has(host) && !ALLOWED_HOSTS.has(host.replace(/:443$|:80$/, ''))) { audit(req, 'bad_host', host.slice(0, 100)); return send(res, 421, 'Misdirected request'); }
    url = new URL(req.url, 'http://localhost');
    rateLimit(req, 'all');
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (url.pathname === '/healthz') return send(res, 200, 'ok', { 'Content-Type': 'text/plain' });
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    if (url.pathname === '/robots.txt') return send(res, 200, ROBOTS, { 'Content-Type': 'text/plain; charset=utf-8' });
    if (url.pathname === '/.well-known/security.txt') {
      const c = (content.site && content.site.contacts && content.site.contacts.bot) ? 'https://t.me/' + content.site.contacts.bot : (CFG.siteUrl || '');
      const exp = new Date(Date.now() + 365 * 86400000).toISOString();
      return send(res, 200, 'Contact: ' + c + '\nExpires: ' + exp + '\nPreferred-Languages: ru, de, en\n', { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    if (url.pathname === '/' || url.pathname === '/index.html') return send(res, 200, req.method === 'HEAD' ? '' : renderIndex(), { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return await serveStatic(req, res, url.pathname);
  } catch (e) {
    if (!e.status || e.status >= 500) log('error', req.method, url ? url.pathname : '?', e.code || '', e.message);
    if (!res.headersSent) json(res, e.status || 500, { error: e.code || 'server_error', message: e.status ? e.message : 'Внутренняя ошибка' }, e.status === 429 ? { 'Retry-After': '60' } : {});
  }
});
/* slow-client protection */
server.headersTimeout = 10000;
server.requestTimeout = 60000;
server.keepAliveTimeout = 5000;
server.maxHeadersCount = 60;
server.maxRequestsPerSocket = 200;

if (require.main === module) {
  process.umask(0o077);                                              /* new files: owner-only */
  if (!process.env.ADMIN_PASSWORD_HASH && !(process.env.ADMIN_PASSWORD && process.env.ADMIN_PASSWORD.length >= 12)) log('ВНИМАНИЕ: пароль редакции не задан, вход в админку невозможен. См. README.');
  if (process.env.ADMIN_PASSWORD && !process.env.ADMIN_PASSWORD_HASH) log('ВНИМАНИЕ: пароль задан открытым текстом. Используйте ADMIN_PASSWORD_HASH (node tools/hash-password.js).');
  if (!TOTP_SECRET) log('Совет: включите двухфакторный вход, node tools/totp-setup.js');
  try { const st = fs.statSync(path.join(ROOT, '.env')); if (st.mode & 0o077) log('ВНИМАНИЕ: файл .env доступен другим пользователям системы. Выполните: chmod 600 .env'); } catch (e) {}
  server.listen(PORT, HOST, () => log('Ehre und Treue: http://' + HOST + ':' + PORT));
  if (CFG.news && CFG.news.enabled && process.env.ANTHROPIC_API_KEY) setInterval(() => collectNews().catch(e => log('news', e.message)), Math.max(10, CFG.news.intervalMinutes || 60) * 60000);
  translateSoon(15000);                                              /* finish whatever is still untranslated after a restart */
  if (process.env.TELEGRAM_BOT_TOKEN) C.botLoop();
  if (!CFG.channelStats || CFG.channelStats.enabled !== false) {
    const every = Math.max(1, (CFG.channelStats && CFG.channelStats.refreshHours) || 3) * 3600000;
    setTimeout(() => C.refreshChannels().catch(e => log('channels', e.message)), 30000);
    setInterval(() => C.refreshChannels().catch(e => log('channels', e.message)), every);
  }
  if (CFG.images && CFG.images.enabled) setInterval(() => discoverImages().catch(e => log('images', e.message)), Math.max(1, CFG.images.intervalHours || 24) * 3600000);
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of sessions) if (v.exp < now || v.seen + SESSION_IDLE_MIN * 60000 < now) sessions.delete(k);
    for (const [k, v] of buckets) if (now - v.at > 600000) buckets.delete(k);
    for (const [k, v] of attempts) if (v.until < now && v.n === 0) attempts.delete(k);
  }, 600000).unref();
}
module.exports = { server, validateContent, tronOk, feedItems, tgText, tgMessage, totpAt, base32, trTodo, trHash, trSource, chapSource, trJob, trStrings, formatNews, claude, collectNews, C };
