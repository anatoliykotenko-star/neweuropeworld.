/* Static pages for search engines, link previews and fast reading.
 *
 * The data and the templates live in one large application (app/index.html) with #routes, which search engines cannot index
 * and which is too heavy to be a front page. Visitors never need it: every page of the site, the front page included, is built here.
 * This generator renders the same content with the application's own templates into ordinary pages with
 * their own addresses: /stati/<slug>/, /kniga/<slug>/, /novosti/2026-12/, /en/articles/<slug>/ and so on,
 * plus sitemap.xml, robots.txt and RSS feeds.
 *
 *   node automation/pages.js            regenerate everything from app/index.html
 *   require('./pages.js').build({...})  the same, called by run.js after every content change
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const HERE = path.join(__dirname, 'pages');
const LANGS = ['ru', 'uk', 'isv', 'en', 'de', 'fr', 'it'];
const HREFLANG = { ru: 'ru', uk: 'uk', en: 'en', de: 'de', fr: 'fr', it: 'it' };        /* Interslavic has no ISO 639-1 code, search engines reject it here */
const OG_LOCALE = { ru: 'ru_RU', uk: 'uk_UA', en: 'en_GB', de: 'de_DE', fr: 'fr_FR', it: 'it_IT' };
const SECTIONS = ['stati', 'kniga', 'novosti', 'citaty', 'galereya', 'muzyka', 'kanaly', 'podderzhka', 'kontakty'];
const NEWS_LATEST = 40;               /* items on the front news page; older ones live on the month pages */
const NEWS_OWN_PAGE = 500;            /* characters a news item needs to get a page of its own */
const BRAND = 'Ehre und Treue';
const EXT = ' target="_blank" rel="noopener noreferrer"';

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const between = (s, a, b) => { const i = s.indexOf(a); if (i < 0) return null; const j = s.indexOf(b, i + a.length); return j < 0 ? null : s.slice(i + a.length, j); };
const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } };
const safeLD = o => JSON.stringify(o).replace(/</g, '\\u003c');

/* ---------------- text helpers ---------------- */
const EMOJI = /(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}|\uFE0F|\u200D|\u20E3)+/gu;
const plain = s => String(s == null ? '' : s).replace(/\[\^\d{1,3}\]/g, '').replace(/\[([^\]\n]{1,200})\]\(https?:\/\/[^\s)]+\)/g, '$1').replace(/\*+/g, '').replace(EMOJI, '').replace(/\s+/g, ' ').trim();
function clip(text, max) {
  text = plain(text);
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  return cut.slice(0, Math.max(cut.lastIndexOf(' '), 40)).replace(/[\s,;:–—-]+$/, '') + '…';
}
/* one or two whole sentences that fit a search snippet, otherwise a cut at a word */
function describe(parts, max = 160, min = 90) {
  const text = plain(parts.filter(Boolean).map(x => /[.!?…:»"”]$/.test(plain(x)) ? x : x + '.').join(' '));
  const re = /[.!?…]+[»"”’)]*(?=\s+[«"“„(]?[\p{Lu}\d])/gu;
  let end = 0, m;
  while ((m = re.exec(text)) && m.index + m[0].length <= max) {
    if (/(^|[\s(«])(\p{L}|\d+|г|гг|в|вв|др|св|ок|т|тыс|млн|млрд|vol|ca|bzw|z|B|Dr|Mr|St|Nr|No|p|Art)\.$/u.test(text.slice(0, m.index + 1))) continue;
    end = m.index + m[0].length;
  }
  return end >= min ? text.slice(0, end) : clip(text, max);
}
const TR = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya', є: 'ie', і: 'i', ї: 'i', ґ: 'g' };
const TR_UK = Object.assign({}, TR, { г: 'h', и: 'y', й: 'i' });
function slugify(text, lang, max = 64) {
  let s = plain(text).toLowerCase();
  if (lang === 'de') s = s.replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue');
  s = s.replace(/ß/g, 'ss').replace(/æ/g, 'ae').replace(/œ/g, 'oe').replace(/ø/g, 'o').replace(/ł/g, 'l').replace(/đ/g, 'd').replace(/[’'ʼ]/g, lang === 'uk' ? '' : ' ');
  const map = lang === 'uk' ? TR_UK : TR;
  s = Array.from(s, c => map[c] != null ? map[c] : c).join('').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (s.length <= max) return s;
  const tail = /-(?:chast|chastyna|cast|part|teil|partie|parte)-\d+$/.exec(s), t = tail ? tail[0] : '';        /* the part number must survive the cut */
  const cut = s.slice(0, max - t.length + 1);
  return cut.slice(0, cut.lastIndexOf('-') > 20 ? cut.lastIndexOf('-') : max - t.length).replace(/(?:-(?:[a-z]{1,2}|the|and|und|der|die|das|den|von|les|des|del|una|une|per|iz|dlya|nad|pod|pri))+$/, '') + t;
}
/* channel headlines are written in capitals; search results need ordinary case. Words that the text itself
   writes with a capital in mid-sentence (names, German nouns) and abbreviations keep it. */
const NAMES = /^(европ|росси|украин|герман|испан|франц|итал|польш|рим|греци|афин|вен[аеуы]$|берлин|америк|кита|австри|венгри|європ|росі|україн|німеччин|іспані|польщ|evrop|rusij|ukrajin|german|španij|italij|europ|russia|ukrain|spain|fran[cç]|ital|england|poland|china|austria|hungar|deutschland|spanien|frankreich|österreich|polen|ungarn|allemagne|espagne|russie|pologne|autriche|hongrie|spagna|polonia|austria|ungheria)/i;
function sentenceCase(title, text) {
  const t = plain(title);
  if (!/\p{Lu}/u.test(t) || t !== t.toUpperCase()) return t;
  const cap = new Map(), abbr = new Map(), toks = plain(text).match(/[\p{L}\p{N}][\p{L}\p{N}’'-]*|[^\s\p{L}\p{N}]/gu) || [];
  let start = true;
  for (const w of toks) {
    if (/^[\p{L}\p{N}]/u.test(w)) {
      if (w.length > 1 && w === w.toUpperCase() && /\p{L}/u.test(w)) abbr.set(w.toLowerCase(), w);
      else if (!start && /^\p{Lu}/u.test(w)) cap.set(w.toLowerCase(), w);
      start = false;
    } else if (/[.!?…:]/.test(w)) start = true;
  }
  const stems = Array.from(cap.keys()).filter(k => k.length >= 5);
  let first = true;
  return t.replace(/[\p{L}\p{N}][\p{L}\p{N}’'-]*|[.!?…]/gu, w => {
    if (/^[.!?…]$/.test(w)) { first = true; return w; }
    const lw = w.toLowerCase();
    let out = lw;
    if (abbr.has(lw) || (/^[IVXLCDM]+$/.test(w) && w.length > 1)) out = w;
    else if (cap.has(lw)) out = cap.get(lw);
    else if (NAMES.test(lw) || (lw.length >= 5 && stems.some(k => k.slice(0, Math.max(5, Math.min(k.length, lw.length) - 2)) === lw.slice(0, Math.max(5, Math.min(k.length, lw.length) - 2))))) out = lw.charAt(0).toUpperCase() + lw.slice(1);
    if (first) { out = out.charAt(0).toUpperCase() + out.slice(1); first = false; }
    return out;
  });
}

/* ---------------- the application's templates, run outside a browser ---------------- */
function loadApp(html, base) {
  const app = between(html, '<script id="app">', '</script>');
  const mark = (s, from) => { const i = app.indexOf(s, from || 0); if (i < 0) throw new Error('pages: marker not found in the app: ' + s); return i; };
  const a1 = mark('/*BUILD_END*/') + 13, a2 = mark('/* ---------- shell ---------- */'), b1 = mark('/* ---------- shared fragments ---------- */'), b2 = mark('/* ---------- admin ---------- */');
  const part = /^var PART_RE = .*$/m.exec(app), norm = /^function norm\(.*$/m.exec(app);
  if (!part || !norm) throw new Error('pages: helpers not found in the app');
  const texts = { media: between(html, '<script type="application/json" id="media">', '</script>'), data: between(html, '<script type="application/json" id="data">', '</script>') };
  const noop = () => {}, u = new URL(base);
  const box = {
    document: { getElementById: id => texts[id] ? { textContent: texts[id] } : null, querySelector: () => null, querySelectorAll: () => [], addEventListener: noop, documentElement: { style: { setProperty: noop }, classList: { add: noop, remove: noop, toggle: noop }, setAttribute: noop } },
    navigator: { languages: ['ru'] }, location: { search: '', hash: '', protocol: u.protocol, hostname: u.hostname, origin: u.origin, pathname: '/' },
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop }, URL, Intl, TextEncoder, console, setTimeout: noop, clearTimeout: noop
  };
  box.window = { addEventListener: noop, matchMedia: () => ({ matches: false }), Intl };
  vm.createContext(box);
  vm.runInContext(app.slice(a1, a2) + '\n' + part[0] + '\n' + norm[0] + '\n' + app.slice(b1, b2), box, { filename: 'app-templates.js', timeout: 20000 });
  return box;
}

/* ---------------- preparing index.html after a local rebuild ---------------- */
const IMG_EXT = { webp: 'webp', png: 'png', jpeg: 'jpg', gif: 'gif' };
function prepareIndex(html, repo, out) {
  /* embedded pictures become files: the page shrinks from 6.5 MB to about 2 MB */
  const media = JSON.parse(between(html, '<script type="application/json" id="media">', '</script>'));
  let moved = 0;
  for (const k of Object.keys(media)) {
    const m = /^data:image\/(webp|png|jpeg|gif);base64,(.+)$/s.exec(media[k]);
    if (!m || !/^\w+$/.test(k)) continue;
    const rel = 'media/img/' + k + '.' + IMG_EXT[m[1]];
    out.file(rel, Buffer.from(m[2], 'base64'));
    media[k] = '/' + rel; moved++;
  }
  if (moved) html = html.replace(/(<script type="application\/json" id="media">)[\s\S]*?(<\/script>)/, (a, b, c) => b + JSON.stringify(media).replace(/</g, '\\u003c') + c);
  if (!html.includes('<!--seo-->')) {
    html = html.replace(/<title>[\s\S]*?<\/title>\n?/, '<!--seo--><!--/seo-->\n').replace(/<meta name="claude:search"[^>]*>\n?/, '').replace(/<meta name="description"[^>]*>\n?/, '')
      .replace(/<link rel="preconnect"[^>]*>\n?/g, '').replace(/<link rel="stylesheet" href="https:\/\/fonts\.googleapis\.com[^>]*>\n?/, '<link rel="stylesheet" href="/assets/fonts.css">\n');
  }
  if (!html.includes('<!--pre-->')) html = html.replace('<div id="root"></div>', '<div id="root"><!--pre--><!--/pre--></div>');
  if (!html.includes('<!--seo-->') || !html.includes('<!--pre-->')) throw new Error('pages: app/index.html has no place for the head or the first paint');
  return html;
}

/* a TRON address carries its own checksum (base58check) */
function tronOk(a) {
  const AB = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz', raw = s => crypto.createHash('sha256').update(s).digest();
  let n = 0n;
  for (const c of a) { const i = AB.indexOf(c); if (i < 0) return false; n = n * 58n + BigInt(i); }
  const b = Buffer.from(n.toString(16).padStart(50, '0'), 'hex');
  return b.length === 25 && b[0] === 0x41 && raw(raw(b.subarray(0, 21))).subarray(0, 4).equals(b.subarray(21));
}

/* what a reader sees on the page, without the figures that change every day: a new date in the sitemap means a new text, not new markup */
const textHash = (title, desc, body) => sha(title + '\n' + desc + '\n' + body.replace(/<a class="chan-last"[\s\S]*?<\/a>/g, '').replace(/<p class="(?:count|phead-count)">[\s\S]*?<\/p>/g, '')
  .replace(/<section class="sec rel"[\s\S]*$/, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')).slice(0, 12);

/* ---------------- music: automation/music.json ---------------- */
const NOTE = '<svg viewBox="0 0 24 24" aria-hidden="true"><g class="sl"><path d="M9 17.500V6l10-2v11.500"/><circle cx="6.500" cy="17.500" r="2.500"/><circle cx="16.500" cy="15.500" r="2.500"/></g><g class="wv"><path d="M5 19V9"/><path d="M9.700 19V5"/><path d="M14.300 19V11"/><path d="M19 19V7"/></g></svg>';
const PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path class="pl" d="M8 5.500v13l10.500-6.500z"/><path class="ps" d="M8 6v12M16 6v12"/></svg>';
/* one, few, many: Slavic languages; one, many: the rest */
const plural = (l, n, f) => /^(ru|uk|isv)$/.test(l) ? (n % 10 === 1 && n % 100 !== 11 ? f[0] : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? f[1] : f[2]) : (n === 1 || (l === 'fr' && n === 0) ? f[0] : f[1]);
function musicLib(repo, log) {
  const M = JSON.parse(fs.readFileSync(path.join(__dirname, 'music.json'), 'utf8')), tr = (v, l) => v && typeof v === 'object' && !Array.isArray(v) ? v[l] : v || '';
  const gone = M.tracks.filter(t => !fs.existsSync(path.join(repo, 'media', 'music', t.id + '.mp3')));          /* a lost recording must not hold back the pages */
  if (gone.length) { log('music: no files for ' + gone.length + ' recordings: ' + gone.slice(0, 5).map(t => t.id).join(', ')); M.tracks = M.tracks.filter(t => !gone.includes(t)); M.sets = M.sets.filter(s => M.tracks.some(t => t.set === s.id)); }
  const calm = sets => [].concat(...sets.map(s => M.tracks.filter(t => t.set === s && !t.bold).map(t => t.id)));
  const lib = Object.assign({}, M, { tr, ui: (k, l) => tr(M.ui[k], l),
    /* "Claude Debussy, 1913 · Sarah Bassingthwaighte" */
    sub: (t, l) => [[tr(t.composer, l), tr(t.year, l)].filter(Boolean).join(', '), tr(t.by, l)].filter(Boolean).join(' · '),
    source: t => t.src || 'https://commons.wikimedia.org/wiki/File:' + encodeURIComponent(t.file.replace(/ /g, '_')).replace(/'/g, '%27').replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/%2C/g, ','),
    forSection: s => calm(M.pages[s || ''] || M.pages['']),
    /* the age an article speaks of: words of the headline weigh more than words of the text */
    forArticle: p => {
      const own = M.articles[p.id];
      if (own) return calm(own);
      const head = plain([p.title, p.series].join(' ')).toLowerCase() + (p.tags || []).map(x => ' #' + x.toLowerCase()).join(''), text = plain((p.body || []).slice(0, 40).join(' ')).toLowerCase();
      const found = M.words.map(([re, sets]) => ({ sets: sets.split(' '), w: (new RegExp(re).test(head) ? 6 : 0) + Math.min(9, (text.match(new RegExp(re, 'g')) || []).length) })).filter(x => x.w >= 5).sort((a, b) => b.w - a.w);
      return calm(found.length ? found.filter(x => x.w >= found[0].w * 0.6).slice(0, 2).reduce((a, x) => a.concat(x.sets), []) : M.pages.article);
    },
    /* what the player loads when it is opened or when music begins */
    player: l => ({ ui: Object.fromEntries(['menu', 'era', 'page', 'all', 'vol', 'now', 'next', 'more', 'on', 'off', 'bad'].map(k => [k, tr(M.ui[k], l)])),
      sets: M.sets.map(s => [s.id, tr(s.name, l), M.tracks.filter(t => t.set === s.id).map(t => t.id)]),
      t: Object.fromEntries(M.tracks.map(t => [t.id, [tr(t.title, l), [tr(t.composer, l), tr(t.by, l)].filter(Boolean).join(' · ')]])) }),
    ld: (l, abs, pg) => ({ '@type': 'MusicPlaylist', name: pg.title, description: pg.desc, inLanguage: l, url: abs(pg.path), numTracks: M.tracks.length, track: M.tracks.map(t => {
      const o = { '@type': 'MusicRecording', name: tr(t.title, l), duration: 'PT' + Math.floor(t.sec / 60) + 'M' + t.sec % 60 + 'S', url: abs(pg.path) + '#' + t.set, isAccessibleForFree: true };
      if (typeof t.by === 'string') o.byArtist = { '@type': 'MusicGroup', name: t.by };
      if (t.composer && !/chant|school|court/i.test(tr(t.composer, 'en'))) o.recordingOf = { '@type': 'MusicComposition', name: tr(t.title, l), composer: { '@type': 'Person', name: tr(t.composer, l) } };
      if (M.lic[t.lic][1]) o.license = M.lic[t.lic][1];
      return o;
    }) }) });
  return lib;
}

/* ---------------- build ---------------- */
function build(opts) {
  const repo = opts.repo, base = String(opts.base).replace(/\/$/, ''), today = opts.today || new Date().toISOString().slice(0, 10), log = opts.log || (() => {});
  const SEC = readJSON(path.join(HERE, 'sections.json')), SEO = readJSON(path.join(HERE, 'seo.json'), {});
  const MAP_FILE = path.join(HERE, 'map.json');
  const map = readJSON(MAP_FILE, { slugs: {}, pages: {} });
  const written = new Set();
  const out = {
    file(rel, buf) {
      buf = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, 'utf8');
      const f = path.join(repo, rel);
      written.add(rel);
      if (fs.existsSync(f) && fs.readFileSync(f).equals(buf)) return false;
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, buf);
      return true;
    }
  };
  const INDEX = path.join(repo, 'app', 'index.html');
  let index = prepareIndex(fs.readFileSync(INDEX, 'utf8'), repo, out);
  const app = loadApp(index, base);
  const ALL = app.STATE.posts, raw = app.STATE;

  /* ---- shared files ---- */
  const vars = ':root{--meander:' + app.MEDIA.meander_mask + ';--marble:url(' + app.MEDIA.marble + ')}';
  const css = fs.readFileSync(path.join(repo, 'assets', 'fonts.css'), 'utf8') + between(index, '<style id="css">', '</style>') + '\n' + vars + '\n' + fs.readFileSync(path.join(HERE, 'extra.css'), 'utf8');
  const js = fs.readFileSync(path.join(HERE, 'p.js'), 'utf8').replace('__GC__', () => ((raw.site || {}).stats || {}).goatcounter || '').replace('__BASE__', () => base);
  const homeJs = fs.readFileSync(path.join(HERE, 'home.js'), 'utf8');
  const music = musicLib(repo, log), mJs = fs.readFileSync(path.join(HERE, 'm.js'), 'utf8').replace("'__CONF__'", () => JSON.stringify({ auto: music.auto !== false, volume: music.volume }));
  out.file('assets/site.css', css); out.file('assets/p.js', js); out.file('assets/home.js', homeJs); out.file('assets/m.js', mJs);
  const V = { css: sha(css).slice(0, 8), js: sha(js).slice(0, 8), home: sha(homeJs).slice(0, 8), m: sha(mJs).slice(0, 8), mus: {} };
  for (const l of LANGS) { const t = JSON.stringify(music.player(l)); out.file('assets/music/' + l + '.json', t); V.mus[l] = sha(t).slice(0, 8); }

  /* ---- addresses ---- */
  const pre = l => l === 'ru' ? '/' : '/' + l + '/';
  const sec = (l, s) => s === '' ? pre(l) : pre(l) + SEC[l].slug[s] + '/';
  const slug = (l, key, text, taken) => {
    const m = map.slugs[l] = map.slugs[l] || {};
    if (!m[key]) {
      const s0 = slugify(text, l) || key.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
      let s = s0, n = 2;
      while (Object.keys(m).some(k => k.split(':')[0] === key.split(':')[0] && m[k] === s)) s = s0 + '-' + n++;
      m[key] = s;
    }
    return m[key];
  };
  const has = (p, l) => l === 'ru' || !!(p.i18n && p.i18n[l] && (p.i18n[l].title || (p.i18n[l].body || []).length));
  const partOf = s => (/^\s*((?:часть|частина|čast|part|teil|partie|parte)\s*\d+)/i.exec(s || '') || [])[1] || '';
  const setLang = l => {
    app.LANG = l; app.LCACHE = {}; app.STATE.posts = ALL; app.computeCovers();
    app.STATE.posts = ALL.filter(p => has(p, l));
  };
  const seoTitle = (p0, p, l) => {
    const own = SEO[p0.id] && SEO[p0.id][l], t = own && (own.t || own);
    if (typeof t === 'string' && t) return t;
    const s = sentenceCase(p.title, [p.lede].concat(p.body || []).join('\n')), part = p.series || '';
    return part && !s.toLowerCase().includes(plain(part).toLowerCase()) ? s + (/[.!?…]$/.test(s) ? ' ' : '. ') + plain(part) : s;
  };
  /* the address of an article: its search title or, until there is one, the headline with the number of the part ("...-chast-4") */
  const slugText = (p0, p, l) => {
    const own = SEO[p0.id] && SEO[p0.id][l], part = /^([^.:]{3,40})/.exec(plain(p.series || ''));
    return own ? seoTitle(p0, p, l) : plain(p.title).replace(/[.:\s]+$/, '') + (part ? '. ' + part[1].trim() : '');
  };
  const U = {};                       /* U[lang][key] = path */
  const chapterKeys = {};
  const newsPage = {};                /* id -> true when the item has its own page */
  for (const l of LANGS) {
    setLang(l);
    const m = U[l] = {};
    for (const s of [''].concat(SECTIONS)) m['s:' + s] = sec(l, s);
    for (const p of app.ofKind('article')) m['a:' + p.id] = sec(l, 'stati') + slug(l, 'a:' + p.id, slugText(p._src || p, p, l)) + '/';
    const b = app.theBook();
    if (b) b.chapters.forEach((c, i) => { if (l === 'ru' || c._tr) m['k:' + (i + 1)] = sec(l, 'kniga') + slug(l, 'k:' + (i + 1), c.title) + '/'; });
    for (const n of app.ofKind('news')) {
      const mo = String(n.date || '').slice(0, 7);
      if (!/^\d{4}-\d{2}$/.test(mo)) continue;
      m['m:' + mo] = sec(l, 'novosti') + mo + '/';
      if (l === 'ru' && plain([n.title].concat(n.body || []).join(' ')).length >= NEWS_OWN_PAGE) { m['n:' + n.id] = m['m:' + mo] + slug(l, 'n:' + n.id, n.title) + '/'; newsPage[n.id] = true; }
    }
  }
  const book0 = ALL.find(p => p.kind === 'book' && p.chapters && p.chapters.length);
  const abs = p => base + p;
  const notesAt = book0 ? app.notesChapter(book0) : 0;

  const picId = src => 'pic-' + String(src || '').split('/').pop().replace(/\.\w+$/, '').replace(/[^\w-]/g, '');
  /* links of the application (#routes) -> addresses of the pages */
  function relink(h, l, ruPath) {
    const to = r => {
      if (r === '' || r === 'view') return r ? '#view' : U[l]['s:'];
      let m = /^a-(.+)$/.exec(r);
      if (m) { if (book0 && m[1] === book0.id) return U[l]['s:kniga']; return U[l]['a:' + m[1]] || U.ru['a:' + m[1]] || U[l]['s:stati']; }
      m = /^kniga-(\d+)$/.exec(r);
      if (m) return U[l]['k:' + m[1]] || U.ru['k:' + m[1]] || U[l]['s:kniga'];
      return U[l]['s:' + r] || U[l]['s:'];
    };
    return h
      .replace(/<button type="button" class="mini" data-lang="ru">([\s\S]*?)<\/button>/g, (a, t) => ruPath ? '<a class="mini" href="' + ruPath + '" hreflang="ru" lang="ru">' + t + '</a>' : t)
      .replace(/href="#kniga-\d+" data-note="(\d+)"/g, (a, k) => 'href="#note-' + k + '" id="ref-' + k + '"')
      .replace(/href="#([^"]*)"/g, (a, r) => /^(note|ref|bnote|n)-/.test(r) ? a : 'href="' + esc(to(r)) + '"')
      .replace(/<button type="button" class="strip-i rv" data-lb="\d+" aria-label="([^"]*)">([\s\S]*?)<\/button>/g, (a, t, x) => '<a class="strip-i" href="' + U[l]['s:galereya'] + '#' + picId((/<img src="([^"]+)"/.exec(x) || [])[1]) + '" aria-label="' + t + '">' + x + '</a>')
      .replace(/<figure class="m-item(?: rv)?"[^>]*>(?=<button type="button" class="m-btn"[^>]*><img src="([^"]+)")/g, (a, src) => '<figure class="m-item" id="' + picId(src) + '">')
      .replace(/<button type="button" class="m-btn" data-lb="\d+" aria-label="([^"]*)">(<img src="([^"]+)")/g, (a, t, x, src) => '<a class="m-btn" href="' + src + '" aria-label="' + t + '">' + x).replace(/(<a class="m-btn"[^>]*><img[^>]*>)<\/button>/g, '$1</a>')
      .replace('<div class="toolbar">', '<div class="toolbar" id="tools">')
      .replace(h.includes('id="artGrid"') ? / data-id="[^"]*"/g : / data-(?:id|text|tags)="[^"]*"/g, '').replace(/(class="[^"]*?) rv(?=[ "])/g, '$1').replace(/class="rv"/g, '');
  }

  /* ---- page parts ---- */
  const L = k => k === 'muzyka' ? music.ui('menu', app.LANG) : app.L(k);
  const ORG = { '@type': 'Organization', '@id': base + '/#org', name: BRAND, alternateName: 'New Europe', url: base + '/', logo: { '@type': 'ImageObject', url: base + '/assets/icon-512.png', width: 512, height: 512 }, sameAs: app.chans().map(c => c.link).filter(x => /^https:\/\//.test(x || '')) };
  const crumbsLD = items => ({ '@type': 'BreadcrumbList', itemListElement: items.map((x, i) => ({ '@type': 'ListItem', position: i + 1, name: x[0], item: abs(x[1]) })) });
  const ogFor = cover => {
    const k = /^m:(\w+)$/.exec(cover || '');
    if (k && fs.existsSync(path.join(repo, 'media', 'og', k[1] + '.jpg'))) return '/media/og/' + k[1] + '.jpg';
    if (/^\/media\/[\w\-/]+\.(?:jpe?g|png)$/.test(cover || '')) return cover;
    return '/media/og/hero.jpg';
  };
  const navItems = () => SECTIONS.filter(n => n !== 'podderzhka' || app.hasSupport());
  const navHref = (n, l) => U[l]['s:' + n];
  function shell(pg) {
    const l = pg.lang, cur = pg.section;
    const langs = LANGS.map(x => ({ l: x, href: (pg.alts && pg.alts[x]) || (pg.section && U[x]['s:' + pg.section]) || U[x]['s:'] }));
    const brand = '<span class="seal" aria-hidden="true">E</span><span class="brand-name" lang="de">Ehre und Treue</span>';
    const nav = navItems().map(n => '<a href="' + navHref(n, l) + '"' + (n === 'podderzhka' ? ' class="nav-sup"' : '') + (n === cur ? ' aria-current="page"' : '') + '>' + esc(L(n)) + '</a>').join('');
    const c = app.contacts();
    return '<a class="skip" href="#view">' + esc(L('skip')) + '</a>' +
      '<header class="site-head" id="head"><div class="head-in"><a class="brand" href="' + U[l]['s:'] + '" aria-label="' + esc(L('brandHome')) + '">' + brand + '</a>' +
      '<nav class="nav" aria-label="' + esc(L('sections')) + '">' + nav + '</nav>' +
      '<div class="mus" id="mus"><a class="mus-btn" id="musBtn" href="' + U[l]['s:muzyka'] + '" data-lib="/assets/music/' + l + '.json?v=' + V.mus[l] + '" aria-label="' + esc(L('muzyka')) + '" title="' + esc(L('muzyka')) + '">' + NOTE + '</a><div class="mus-p" id="musP" hidden></div></div>' +
      '<div class="lang" id="lang"><button type="button" class="lang-btn" id="langBtn" aria-expanded="false" aria-controls="langList" aria-label="' + esc(L('language')) + ': ' + app.LANG_NAME[l] + '"><span>' + l.toUpperCase() + '</span><svg viewBox="0 0 10 6" aria-hidden="true"><path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.3"/></svg></button>' +
      '<ul class="lang-list" id="langList" hidden>' + langs.map(x => '<li><a href="' + x.href + '" lang="' + x.l + '"' + (HREFLANG[x.l] ? ' hreflang="' + x.l + '"' : '') + (x.l === l ? ' aria-current="true"' : '') + '><b>' + x.l.toUpperCase() + '</b>' + app.LANG_NAME[x.l] + '</a></li>').join('') + '</ul></div>' +
      '<button class="burger" id="burger" type="button" aria-expanded="false" aria-controls="menu" aria-label="' + esc(L('menu')) + '"><span></span><span></span><span></span></button></div>' + (/ class="r-body/.test(pg.body) ? '<div class="prog" aria-hidden="true"><i id="progBar"></i></div>' : '') + '</header>' +
      '<dialog class="menu" id="menu" aria-label="' + esc(L('menu')) + '"><div class="menu-top"><a class="brand" href="' + U[l]['s:'] + '">' + brand + '</a><button class="menu-x" type="button" id="menuX" aria-label="' + esc(L('closeMenu')) + '"><span></span><span></span></button></div>' +
      '<nav aria-label="' + esc(L('sections')) + '"><a href="' + U[l]['s:'] + '"' + (cur === '' ? ' aria-current="page"' : '') + '><span class="m-ru">' + esc(L('home')) + '</span></a>' + navItems().map(n => '<a href="' + navHref(n, l) + '"' + (n === cur ? ' aria-current="page"' : '') + '><span class="m-ru">' + esc(L(n)) + '</span></a>').join('') + '</nav>' +
      '<div class="m-langs" role="group" aria-label="' + esc(L('language')) + '">' + langs.map(x => '<a class="chip" href="' + x.href + '" lang="' + x.l + '"' + (x.l === l ? ' aria-current="true"' : '') + '>' + app.LANG_NAME[x.l] + '</a>').join('') + '</div></dialog>' +
      '<main id="view" tabindex="-1" data-mus="' + (pg.music || music.forSection(pg.section)).join(' ') + '">' + pg.body + '</main>' +
      '<footer class="foot" id="foot"><div class="meander" aria-hidden="true"></div><div class="foot-in"><div><p class="foot-brand" lang="de">Ehre und Treue</p><p class="foot-motto">' + esc(L('footMotto')) + '</p>' +
      (c.bot ? '<p class="foot-contact">' + esc(L('footContact')) + '<a href="' + esc(c.link) + '"' + EXT + '>@' + esc(c.bot) + '</a></p>' : '') + '</div>' +
      '<nav class="foot-nav" aria-label="' + esc(L('sections')) + '">' + navItems().map(n => '<a href="' + navHref(n, l) + '">' + esc(L(n)) + '</a>').join('') + '<a href="' + pre(l) + 'rss.xml">RSS</a></nav></div>' +
      '<div class="foot-sub"><div class="foot-langs">' + langs.map(x => '<a href="' + x.href + '" lang="' + x.l + '"' + (x.l === l ? ' aria-current="true"' : '') + '>' + app.LANG_NAME[x.l] + '</a>').join('') + '</div></div></footer>';
  }
  function head(pg) {
    const l = pg.lang, url = abs(pg.path), full = pg.bare ? pg.title : pg.title + ' | ' + BRAND, img = abs(pg.og || '/media/og/hero.jpg');
    const alt = Object.keys(pg.alts || {}).filter(x => HREFLANG[x]);
    return '<title>' + esc(full) + '</title>\n<meta name="description" content="' + esc(pg.desc) + '">\n' +
      (pg.noindex ? '<meta name="robots" content="noindex, follow">\n' : '<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1">\n') +
      (pg.is404 ? '' : '<link rel="canonical" href="' + url + '">\n') +
      (alt.length > 1 && HREFLANG[l] ? alt.map(x => '<link rel="alternate" hreflang="' + HREFLANG[x] + '" href="' + abs(pg.alts[x]) + '">\n').join('') + '<link rel="alternate" hreflang="x-default" href="' + abs(pg.alts.en || pg.alts.ru) + '">\n' : '') +
      '<link rel="alternate" type="application/rss+xml" title="' + BRAND + '" href="' + abs(pre(l) + 'rss.xml') + '">\n' +
      '<meta property="og:site_name" content="' + BRAND + '">\n<meta property="og:type" content="' + (pg.article ? 'article' : 'website') + '">\n<meta property="og:title" content="' + esc(pg.title) + '">\n<meta property="og:description" content="' + esc(pg.desc) + '">\n' +
      (pg.is404 ? '' : '<meta property="og:url" content="' + url + '">\n') + '<meta property="og:image" content="' + img + '">\n' + (/^\/media\/og\//.test(pg.og || '/media/og/hero.jpg') ? '<meta property="og:image:width" content="1200">\n<meta property="og:image:height" content="630">\n' : '') +
      (OG_LOCALE[l] ? '<meta property="og:locale" content="' + OG_LOCALE[l] + '">\n' : '') + (pg.article && pg.date && pg.date.length === 10 ? '<meta property="article:published_time" content="' + pg.date + '">\n' : '') +
      '<meta name="twitter:card" content="summary_large_image">\n' +
      '<link rel="icon" href="/favicon.ico" sizes="48x48">\n<link rel="icon" href="/assets/icon-192.png" type="image/png" sizes="192x192">\n<link rel="apple-touch-icon" href="/apple-touch-icon.png">\n' +
      '<meta name="theme-color" content="#F4EFE7" media="(prefers-color-scheme: light)">\n<meta name="theme-color" content="#191612" media="(prefers-color-scheme: dark)">\n' +
      (pg.ld ? '<script type="application/ld+json">' + safeLD({ '@context': 'https://schema.org', '@graph': pg.ld }) + '</script>\n' : '');
  }
  const CSP = "default-src 'self'; img-src 'self' data: https://*.goatcounter.com; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'";
  const doc = pg => {
    const f = { ru: 'cyrillic', uk: 'cyrillic' }[pg.lang] || 'latin';
    return '<!doctype html>\n<html lang="' + pg.lang + '">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n<meta name="referrer" content="no-referrer">\n<meta http-equiv="Content-Security-Policy" content="' + CSP + '">\n' + head(pg) + (pg.path === '/' ? '<script src="/assets/home.js?v=' + V.home + '"></script>\n' : '') + (pg.key === 's:' ? '<link rel="preload" as="image" href="' + app.MEDIA.hero + '" fetchpriority="high">\n' : '') + (pg.key === 's:stati' ? '<noscript><style>#tools{display:none}</style></noscript>\n' : '') +
      '<link rel="preload" as="font" type="font/woff2" href="/assets/fonts/eb-garamond-' + f + '-400-normal.woff2" crossorigin>\n<link rel="stylesheet" href="/assets/site.css?v=' + V.css + '">\n<script src="/assets/p.js?v=' + V.js + '" defer></script>\n<script src="/assets/m.js?v=' + V.m + '" defer></script>\n</head>\n<body>\n' + shell(pg) + '\n<div class="toast" id="toast" role="status" aria-live="polite" hidden></div>\n</body>\n</html>\n';
  };

  /* ---- the pages ---- */
  const pages = [];
  const add = pg => { pages.push(pg); return pg; };
  const channelBox = l => { const c = app.chans()[0]; if (!c || !c.link) return ''; return '<aside class="chan chan-cta"><h3 lang="de">' + esc(c.name) + '</h3><p class="desc">' + esc(app.chanDesc(c)) + '</p><a class="btn" href="' + esc(c.link) + '"' + EXT + '>' + esc(L('openTg')) + '</a></aside>'; };
  const newsItem = (n, l) => {
    const id = n.id, own = l === 'ru' && newsPage[id] ? U.ru['n:' + id] : '';
    let h = relink(app.newsItemHTML(n), l).replace('<li class="item"', '<li class="item" id="n-' + esc(id) + '"');
    if (own) h = h.replace(/<h3>([\s\S]*?)<\/h3>/, (a, x) => '<h3><a href="' + own + '">' + x + '</a></h3>');
    return h;
  };
  const newsDays = (list, l) => {
    const days = [], by = {};
    for (const n of list) { const d = n.date || ''; if (!by[d]) { by[d] = []; days.push(d); } by[d].push(n); }
    return days.map(d => '<section class="day"><h2 class="day-h"><time datetime="' + esc(d) + '">' + esc(app.fmtDateL(d)) + '</time></h2><ol class="feed">' + by[d].map(n => newsItem(n, l)).join('') + '</ol></section>').join('');
  };
  const SEP = l => l === 'fr' ? ' ; ' : '; ';
  /* the music: an era is a heading with a list of recordings. Without scripts every recording is a link to its file */
  function musicPage(l) {
    const t = (k) => esc(music.ui(k, l)), n = music.tracks.length, noun = plural(l, n, music.ui('n', l)), mm = s => Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
    const item = x => '<li><a class="mp-b" href="/media/music/' + x.id + '.mp3" data-m="' + x.id + '">' + PLAY + '<span class="mp-t"><b>' + esc(music.tr(x.title, l)) + '</b><small>' + esc(music.sub(x, l)) + '</small></span><time datetime="PT' + Math.floor(x.sec / 60) + 'M' + x.sec % 60 + 'S">' + mm(x.sec) + '</time></a>' +
      '<a class="mp-lic" href="' + esc(music.source(x)) + '"' + EXT + ' title="' + esc(x.lic === 'PD' ? music.ui('pd', l) : music.lic[x.lic][0]) + '">' + esc(music.lic[x.lic][0]) + '</a></li>';
    let h = app.pageHead(t('h1'), t('sub'), 'laurel', t('menu'), '<p class="phead-count">' + n + ' ' + esc(noun) + '</p>', '50% 26%').replace(app.MEDIA.laurel, '/media/img/orpheus.webp');
    h += '<section class="sec mp"><div class="wrap"><p class="mp-lede">' + t('lede') + '</p><div class="mp-top" id="mpTop"></div>';
    for (const s of music.sets) {
      const own = music.tracks.filter(x => x.set === s.id), kinds = Array.from(new Set(own.map(x => x.kind || '')));
      h += '<section class="mp-s" id="' + s.id + '" aria-labelledby="mp-' + s.id + '"><div class="mp-h"><h2 id="mp-' + s.id + '">' + esc(music.tr(s.name, l)) + '</h2><p>' + esc(music.tr(s.text, l)) + '</p></div><div>' +
        kinds.map(k => (k ? '<h3 class="mp-k">' + t(k) + '</h3>' : '') + '<ul class="mp-l">' + own.filter(x => (x.kind || '') === k).map(item).join('') + '</ul>').join('') + '</div></section>';
    }
    const used = Array.from(new Set(music.tracks.map(x => x.lic))).filter(k => music.lic[k][1]).sort();
    return h + '<section class="mp-src"><h2>' + t('src') + '</h2><p>' + t('srcText') + '</p><p>' + t('sa') + ' ' + t('lic') + (l === 'fr' ? ' : ' : ': ') + used.map(k => '<a href="' + music.lic[k][1] + '"' + EXT + '>' + esc(music.lic[k][0]) + '</a>').join(', ') + '.</p><p>' + t('pic') + '</p></section></div></section>';
  }
  for (const l of LANGS) {
    setLang(l);
    app.articleUrl = p => U[l]['a:' + p.id] ? abs(U[l]['a:' + p.id]) : '';
    const S = SEC[l], arts = app.ofKind('article'), news = app.ofKind('news'), quotes = app.ofKind('quote'), book = app.theBook();
    const homeCrumb = [L('home'), U[l]['s:']];
    const secPage = (s, body, o) => add(Object.assign({ lang: l, key: 's:' + s, section: s, path: U[l]['s:' + s], title: S[s || 'home'][0], desc: S[s || 'home'][1], body: relink(body, l), ld: [ORG].concat(s ? [crumbsLD([homeCrumb, [L(s), U[l]['s:' + s]]])] : []) }, o || {}));

    /* front page */
    const hp = secPage('', app.pageHome(), { bare: true });
    hp.ld = [Object.assign({ '@type': 'WebSite', '@id': base + '/#website', name: BRAND, alternateName: 'New Europe', url: base + '/', inLanguage: Object.keys(HREFLANG), description: S.home[1], publisher: { '@id': base + '/#org' } }), ORG];

    /* articles */
    const list = arts.map((p, i) => ({ '@type': 'ListItem', position: i + 1, url: abs(U[l]['a:' + p.id]), name: seoTitle(p._src || p, p, l) }));
    const sp = secPage('stati', app.pageArticles(), {});
    sp.ld.push({ '@type': 'CollectionPage', name: S.stati[0], description: S.stati[1], inLanguage: l, url: abs(sp.path), mainEntity: { '@type': 'ItemList', itemListElement: list } });
    for (const p of arts) {
      const p0 = p._src || p, thin = !(p.body && p.body.length), t = seoTitle(p0, p, l), own = SEO[p0.id] && SEO[p0.id][l];
      const desc = (own && own.d) || describe(p.lede ? [p.lede].concat(p.body || []) : (p.body || [p.title]));
      const cover = app.coverOf(p), og = ogFor(cover), url = abs(U[l]['a:' + p.id]);
      const tags = p.tags || [], root = app.seriesRoot(p);
      const rel = arts.filter(x => x !== p && x.body && x.body.length && app.seriesRoot(x) !== root).map(x => [x, (x.tags || []).filter(y => tags.includes(y)).length]).sort((a, b) => b[1] - a[1] || app.byDate(a[0], b[0])).map(x => x[0])
        .filter((x, i, all) => all.findIndex(y => app.seriesRoot(y) === app.seriesRoot(x)) === i).slice(0, 3);          /* one article per series */
      let body = relink(app.pageReader(p), l, U.ru['a:' + p.id]);
      if (p.date && p.date.length === 10) body = body.replace('<p class="meta"><time>', '<p class="meta"><time datetime="' + p.date + '">');
      body += '<section class="sec rel" aria-labelledby="h-rel"><div class="wrap">' + channelBox(l) + (rel.length ? '<h2 class="sec-title" id="h-rel">' + esc(S.related) + '</h2><div class="grid">' + rel.map(x => relink(app.cardHTML(x), l)).join('') + '</div>' : '') + '</div></section>';
      const art = { '@type': 'Article', '@id': url + '#article', headline: clip(t, 110), description: desc, inLanguage: l, image: [abs(og)], author: { '@type': 'Organization', name: BRAND, url: base + '/' }, publisher: { '@id': base + '/#org' }, mainEntityOfPage: url, isPartOf: { '@id': base + '/#website' } };
      if (/^\d{4}-\d{2}-\d{2}$/.test(p.date || '')) art.datePublished = p.date;
      if (tags.length) art.keywords = tags.join(', ');
      const src = app.img(cover); if (src) art.image.push(abs(src));
      add({ lang: l, key: 'a:' + p.id, section: 'stati', path: U[l]['a:' + p.id], title: t, desc, og, article: true, music: music.forArticle(p0), date: p.date, body, noindex: thin, pics: src ? [src] : [], ld: [art, crumbsLD([homeCrumb, [L('stati'), U[l]['s:stati']], [t, U[l]['a:' + p.id]]]), ORG] });
    }

    /* the donation page: the address is checked and drawn as a QR code here, once, not in every browser */
    if (app.hasSupport()) {
      let b = app.pageSupport();
      b = b.replace(/<article class="sup-card wallet[^"]*" data-addr="([^"]+)">([\s\S]*?)<div class="qr" aria-hidden="true"><\/div>/g, (x, addr, rest) => {
        if (!tronOk(addr)) throw new Error('pages: the wallet address fails its checksum: ' + addr);
        return '<article class="sup-card wallet">' + rest + '<div class="qr on" aria-hidden="true">' + app.QR.svg(addr) + '</div>';
      });
      secPage('podderzhka', b, { noindex: true });
    }

    /* the book */
    if (book) {
      const n = book.chapters.length, bt = plain(book.title), burl = abs(U[l]['s:kniga']);
      const B = { '@type': 'Book', '@id': burl + '#book', name: bt, description: plain(book.lede || S.kniga[1]), inLanguage: l, url: burl, image: abs(ogFor(app.coverOf(book))), author: { '@type': 'Organization', name: BRAND, url: base + '/' }, publisher: { '@id': base + '/#org' }, isAccessibleForFree: true };
      const bp = secPage('kniga', app.pageBook(), { desc: S.kniga[1].replace('{n}', n), og: ogFor(app.coverOf(book)) });
      bp.body = bp.body.replace(/<a class="mini" href="[^"]*" hreflang="ru" lang="ru">/, '<a class="mini" href="' + U.ru['s:kniga'] + '" hreflang="ru" lang="ru">');
      bp.body = bp.body.replace('<div class="opus-act"><a class="btn"', '<div class="opus-act"><a class="btn" data-cont="' + esc(L('continueReading')) + '"');
      bp.ld.push(B);
      const notes = notesAt ? (book.chapters[notesAt - 1].blocks || []).filter(x => x.t === 'note').map((x, i) => app.noteSplit(x.x, i + 1)) : [];
      book.chapters.forEach((c, i) => {
        const k = i + 1, path_ = U[l]['k:' + k];
        if (!path_) return;
        const ct = plain(c.title), paras = (c.blocks || []).filter(x => x.t === 'p' || x.t === 'note').slice(0, 4).map(x => x.x);
        let body = relink(app.pageBookChapter(k), l, U.ru['k:' + k]);
        body = body.replace('<article class="reader book-reader"', '<article class="reader book-reader" data-k="' + k + '"');
        const refs = [];
        body.replace(/href="#note-(\d+)"/g, (a, r) => { if (!refs.includes(r)) refs.push(r); return a; });
        const seen = {};
        body = body.replace(/ id="ref-(\d+)"/g, (a, r) => seen[r] ? '' : (seen[r] = a));
        const nl = refs.map(r => { const nt = notes.find(x => x.n === r) || notes[r - 1]; return nt ? '<li id="note-' + r + '"><a class="b-note-n" href="#ref-' + r + '" aria-label="↑ ' + r + '">' + r + '</a>' + app.bookInline(nt.text, notesAt).replace(/<sup class="b-fn">[\s\S]*?<\/sup>/g, '') + '</li>' : ''; }).join('');
        if (nl) body = body.replace('<nav class="r-nav"', '<section class="ch-notes" aria-labelledby="h-notes" data-l="' + esc([L('noteN'), L('allNotes'), L('close')].join('|')) + '"><h2 id="h-notes">' + esc(S.notes) + '</h2><ol>' + nl + '</ol></section><nav class="r-nav"');
        body += '<section class="sec rel"><div class="wrap">' + channelBox(l) + '</div></section>';
        const desc = describe(paras.length ? paras : [c.title]);
        add({ lang: l, key: 'k:' + k, section: 'kniga', path: path_, title: ct + (l === 'fr' ? ' - ' : ' - ') + bt, desc, og: ogFor(c.img || app.coverOf(book)), article: true, body,
          ld: [{ '@type': 'Chapter', name: ct, position: k, description: desc, inLanguage: l, url: abs(path_), isPartOf: { '@type': 'Book', '@id': burl + '#book', name: bt, url: burl, author: B.author } }, crumbsLD([homeCrumb, [bt, U[l]['s:kniga']], [ct, path_]]), ORG] });
      });
    }

    /* news: the latest on the front page of the section, everything by month */
    const months = Array.from(new Set(news.map(n => String(n.date || '').slice(0, 7)).filter(m => U[l]['m:' + m]))).sort().reverse();
    const mName = m => { const s = app.fmtDateL(m); return l === 'fr' || l === 'it' ? s.charAt(0).toLowerCase() + s.slice(1) : s; };
    const archive = cur => months.length ? '<nav class="months" aria-label="' + esc(S.archive) + '"><h2 class="day-h">' + esc(S.archive) + '</h2><p>' + months.map(m => m === cur ? '<span aria-current="page">' + esc(mName(m)) + '</span>' : '<a href="' + U[l]['m:' + m] + '">' + esc(mName(m)) + '</a>').join('') + '</p></nav>' : '';
    const newsPg = (items, headTitle, crumb, cur) => '<div class="news-page">' + app.pageHead(esc(headTitle), esc(L('newsPageSub')), 'laurel', crumb, '<p class="phead-count">' + items.length + ' ' + app.nw(items.length, 'news') + '</p>', '50% 75%') +
      '<section class="sec"><div class="wrap">' + (items.length ? newsDays(items, l) : '<p class="empty">' + esc(L('noNews')) + '</p>') + archive(cur) + '</div></section></div>';
    secPage('novosti', newsPg(news.slice(0, NEWS_LATEST), L('novosti'), esc(L('novosti'))), { og: '/media/og/ne_banner.jpg' });
    for (const m of months) {
      const items = news.filter(n => String(n.date).slice(0, 7) === m), name = mName(m), title = S.month[0].replace('{m}', name);
      const heads = items.slice(0, 6).map(n => plain(n.title));
      let d = S.month[1].replace('{m}', app.fmtDateL(m).charAt(0).toUpperCase() + app.fmtDateL(m).slice(1));
      for (const h of heads) { if ((d + h).length > 165 && d.length > 60) break; d += (d.endsWith(': ') || d.endsWith(' : ') ? '' : SEP(l)) + h; }
      add({ lang: l, key: 'm:' + m, section: 'novosti', path: U[l]['m:' + m], title, desc: clip(d, 170), og: '/media/og/ne_banner.jpg', ld: [crumbsLD([homeCrumb, [L('novosti'), U[l]['s:novosti']], [name, U[l]['m:' + m]]]), ORG],
        body: relink(newsPg(items, title, '<a href="#novosti">' + esc(L('novosti')) + '</a><span aria-hidden="true"> / </span>' + esc(name), m), l) });
    }
    if (l === 'ru') for (const n of news.filter(x => newsPage[x.id])) {
      const t = plain(n.title), p = U.ru['n:' + n.id], short = clip(t, 100), m = String(n.date).slice(0, 7), desc = describe((n.body || []).length ? n.body : [t]);
      const mk = n.mark || '', txt = (n.body || []).map((x, i) => '<p' + (i ? '' : ' class="lead"') + '>' + app.linkify(esc(x)) + '</p>').join('');
      const su = app.safeUrl(n.source && n.source.url);
      const near = news.filter(x => x !== n).slice(0, 6);
      const body = '<article class="reader"><p class="crumbs"><a href="' + U.ru['s:'] + '">' + esc(L('home')) + '</a><span aria-hidden="true"> / </span><a href="' + U.ru['s:novosti'] + '">' + esc(L('novosti')) + '</a><span aria-hidden="true"> / </span><a href="' + U.ru['m:' + m] + '">' + esc(mName(m)) + '</a></p>' +
        '<h1 class="r-title r-news">' + (mk ? '<span class="mk-e" aria-hidden="true">' + esc(mk) + '</span>' : '') + esc(t) + '</h1><p class="meta"><time datetime="' + n.date + '">' + esc(app.fmtDateL(n.date)) + '</time></p><div class="r-body">' + txt + (su ? '<p class="src">' + esc(L('source')) + ': <a href="' + esc(su) + '"' + EXT + '>' + esc(n.source.name || su) + '</a></p>' : '') + '</div></article>' +
        '<section class="sec rel"><div class="wrap"><h2 class="sec-title">' + esc(S.related) + '</h2><ol class="feed">' + near.map(x => newsItem(x, l)).join('') + '</ol></div></section>';
      add({ lang: l, key: 'n:' + n.id, section: 'novosti', path: p, title: short, desc, og: '/media/og/ne_banner.jpg', article: true, date: n.date, body,
        ld: [{ '@type': 'NewsArticle', '@id': abs(p) + '#article', headline: clip(t, 110), description: desc, inLanguage: l, datePublished: n.date, image: [abs('/media/og/ne_banner.jpg')], author: { '@type': 'Organization', name: 'New Europe News', url: base + '/' }, publisher: { '@id': base + '/#org' }, mainEntityOfPage: abs(p) }, crumbsLD([homeCrumb, [L('novosti'), U.ru['s:novosti']], [t, p]]), ORG] });
    }

    /* quotes, gallery, channels, contacts */
    if (quotes.length) {
      const who = Array.from(new Set(quotes.map(q => plain(q.author)).filter(Boolean))).slice(0, 4).join(', ');
      const q = secPage('citaty', app.pageQuotes(), { desc: clip(S.citaty[1].replace('{a}', who), 180), og: '/media/og/volute.jpg' });
      q.ld.push(...quotes.slice(0, 60).map(x => ({ '@type': 'Quotation', text: plain((x.body || []).join(' ')).replace(/^[«"“„]|[»"”“]$/g, ''), inLanguage: l, creator: { '@type': 'Person', name: plain(x.author) }, citation: plain(x.source) })));
    }
    const lib = app.library();
    if (lib.length) secPage('galereya', app.pageGallery().replace('<div class="masonry">', '<div class="masonry" data-l="' + esc([L('viewer'), L('close'), L('prevImg'), L('nextImg')].join('|')) + '">'), { desc: S.galereya[1].replace('{n}', lib.length), og: '/media/og/caryatids.jpg', pics: lib.map(e => app.img(e.src)).filter(Boolean) });
    const mp = secPage('muzyka', musicPage(l), { desc: S.muzyka[1].replace('{n}', music.tracks.length), og: '/media/og/orpheus.jpg', pics: ['/media/img/orpheus.webp'] });
    mp.ld.push(music.ld(l, abs, mp));
    secPage('kanaly', app.pageChannels(), { og: '/media/og/eur.jpg' });
    secPage('kontakty', app.pageContacts(), { og: '/media/og/eagle.jpg' });

    /* feeds */
    const x = s => esc(s).replace(/&#39;/g, '&apos;');
    const feed = arts.filter(p => p.body && p.body.length).map(p => ({ t: seoTitle(p._src || p, p, l), u: U[l]['a:' + p.id], d: describe(p.lede ? [p.lede] : p.body, 400, 120), dt: p.date, id: p.id }))
      .concat(news.slice(0, 40).map(n => ({ t: plain(n.title), u: U[l]['n:' + n.id] || (U[l]['m:' + String(n.date).slice(0, 7)] || U[l]['s:novosti']) + '#n-' + n.id, d: clip((n.body || []).join(' ') || n.title, 600), dt: n.date, id: n.id })))
      .sort((a, b) => String(b.dt).localeCompare(String(a.dt))).slice(0, 50);
    out.file((pre(l) + 'rss.xml').slice(1), '<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>' + x(S.home[0]) + '</title><link>' + abs(U[l]['s:']) + '</link><description>' + x(S.home[1]) + '</description><language>' + l + '</language><atom:link href="' + abs(pre(l) + 'rss.xml') + '" rel="self" type="application/rss+xml"/>\n' +
      feed.map(i => '<item><title>' + x(i.t) + '</title><link>' + abs(i.u) + '</link><guid isPermaLink="false">' + x(l + ':' + i.id) + '</guid>' + (/^\d{4}-\d{2}-\d{2}$/.test(i.dt || '') ? '<pubDate>' + new Date(i.dt + 'T09:00:00Z').toUTCString() + '</pubDate>' : '') + '<description>' + x(i.d) + '</description></item>').join('\n') + '\n</channel></rss>\n');
  }

  /* language versions of the same page */
  const groups = {};
  for (const p of pages) (groups[p.key] = groups[p.key] || {})[p.lang] = p.path;
  for (const p of pages) p.alts = groups[p.key];

  /* what changed since the last run: real dates for the sitemap, addresses for search engines */
  const changed = [], fresh = {};
  for (const p of pages) {
    const h = textHash(p.title, p.desc, p.body);
    const old = map.pages[p.path];
    const rec = old ? { h, c: old.c, d: old.h === h ? old.d : today } : { h, c: today, d: today };
    if (!old || old.h !== h) { if (!p.noindex) changed.push(abs(p.path)); }
    p.mod = rec.d; fresh[p.path] = rec;
    if (p.article && rec.d !== rec.c) for (const o of p.ld) if (/Article$/.test(o['@type'])) o.dateModified = rec.d;
  }
  const removed = Object.keys(map.pages).filter(x => !fresh[x]).map(abs);

  /* write */
  const urls = {};
  for (const p of pages) {
    app.LANG = p.lang;
    (urls[p.lang] = urls[p.lang] || {})[p.key] = p.path;
    out.file(p.path.slice(1) + 'index.html', doc(p));
  }
  setLang('ru');
  const miss = { lang: 'ru', key: '404', section: null, path: '/404.html', title: L('notFound'), desc: L('notFoundSub'), noindex: true, is404: true, body: relink(app.pageMissing(), 'ru') };
  out.file('404.html', doc(miss));
  if (book0) for (const l of LANGS) if (U[l]['s:kniga']) urls[l]['a:' + book0.id] = U[l]['s:kniga'];
  out.file('assets/urls.json', JSON.stringify(urls));
  const idx = pages.filter(p => !p.noindex).sort((a, b) => LANGS.indexOf(a.lang) - LANGS.indexOf(b.lang));
  out.file('sitemap.xml', '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n' +
    idx.map(p => '<url><loc>' + abs(p.path) + '</loc><lastmod>' + p.mod + '</lastmod>' + (p.pics || []).slice(0, 200).map(s => '<image:image><image:loc>' + abs(s) + '</image:loc></image:image>').join('') + '</url>').join('\n') + '\n</urlset>\n');
  out.file('robots.txt', 'User-agent: *\nAllow: /\nDisallow: /automation/\nDisallow: /app/\nDisallow: /api/\nDisallow: /media/music/\n\nSitemap: ' + base + '/sitemap.xml\n');
  if (/^[a-z0-9-]{8,128}$/i.test(opts.indexNowKey || '')) out.file(opts.indexNowKey + '.txt', opts.indexNowKey);

  /* the application: data and templates only, never shown in search */
  index = index.replace(/<!--seo-->[\s\S]*?<!--\/seo-->/, () => '<!--seo--><title>' + BRAND + '</title>\n<meta name="robots" content="noindex">\n<link rel="canonical" href="' + abs('/') + '">\n<link rel="icon" href="/favicon.ico" sizes="48x48"><!--/seo-->')
    .replace(/<!--pre-->[\s\S]*?<!--\/pre-->/, () => '<!--pre--><!--/pre-->');
  out.file('app/index.html', index);

  /* pages that no longer exist */
  for (const x of Object.keys(map.pages)) {
    if (fresh[x]) continue;
    const f = path.join(repo, x.slice(1), 'index.html');
    if (!/^[a-z0-9/-]+$/.test(x) || !fs.existsSync(f)) continue;
    fs.unlinkSync(f);
    try { fs.rmdirSync(path.dirname(f)); } catch (e) { /* the folder still holds other pages */ }
  }
  map.pages = fresh;
  fs.writeFileSync(MAP_FILE, JSON.stringify(map, null, 0).replace(/},"/g, '},\n"'));

  const tops = Array.from(new Set(Array.from(written).map(f => f.split('/')[0]).concat(removed.map(u => u.slice(base.length + 1).split('/')[0])))).filter(Boolean);
  log('pages: ' + pages.length + ' (' + idx.length + ' for search), changed ' + changed.length + ', removed ' + removed.length);
  return { pages: pages.length, indexed: idx.length, changed, removed, add: tops.concat(['automation/pages/map.json']), list: pages };
}

module.exports = { build, sentenceCase, slugify, describe, plain, textHash, LANGS };

if (require.main === module) {
  const cfg = readJSON(path.join(__dirname, 'config.json'), {});
  const r = build({ repo: path.resolve(__dirname, '..'), base: cfg.siteUrl, indexNowKey: (cfg.seo || {}).indexNowKey, log: console.log });
  if (process.argv.includes('--list')) for (const p of r.list) console.log([p.path, p.title, p.desc].join(' | '));
}
