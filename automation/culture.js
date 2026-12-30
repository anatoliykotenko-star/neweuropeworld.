'use strict';
/* Material for the "Quotes" and "Gallery" sections, from open sources:
 *   quoteCandidates(wikitext)   sourced quotations of an author's page in the English Wikiquote
 *   searchPictures(query)       public-domain pictures on Wikimedia Commons
 * No state here: run.js decides when to look, asks Claude to choose and publishes. */
const WIKIQUOTE = process.env.WIKIQUOTE_API || 'https://en.wikiquote.org/w/api.php';
const COMMONS = process.env.COMMONS_API || 'https://commons.wikimedia.org/w/api.php';
const UA = 'EhreUndTreueSite/1.0 (https://neweuropeworld.duckdns.org; site automation)';

const wait = ms => new Promise(r => setTimeout(r, ms));
/* the runners of GitHub share their addresses, so Wikimedia sometimes says "too busy": try again a little later */
async function api(base, params, attempt) {
  const host = new URL(base).hostname, again = async why => { if ((attempt || 0) >= 3) throw new Error(host + ': ' + why); await wait(process.env.COMMONS_API ? 5 : 6000 * ((attempt || 0) + 1)); return api(base, params, (attempt || 0) + 1); };
  const r = await fetch(base + '?' + new URLSearchParams(Object.assign({ format: 'json' }, params)), { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(25000) });
  if (r.status === 429 || r.status >= 500) return again('HTTP ' + r.status);
  if (!r.ok) throw new Error(host + ': HTTP ' + r.status);
  const j = await r.json();
  if (j.error) { const e = String(j.error.info || j.error.code); if (/busy|lag|ratelimit|too many|try again/i.test(e)) return again(e); throw new Error(host + ': ' + e); }
  return j;
}
const entities = s => s.replace(/&nbsp;|&#160;/g, ' ').replace(/&mdash;/g, '—').replace(/&ndash;/g, '–').replace(/&hellip;/g, '…').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/* ---------------- Wikiquote ---------------- */
async function wikiquotePage(title) {
  const j = await api(WIKIQUOTE, { action: 'parse', prop: 'wikitext', redirects: '1', page: title });
  return ((j.parse || {}).wikitext || {})['*'] || '';
}
function unwiki(s) {
  s = s.replace(/<!--[\s\S]*?-->/g, '').replace(/<ref[^>]*\/>/gi, '').replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, '');
  s = s.replace(/\{\{\s*w\s*\|([^{}|]*)(?:\|([^{}|]*))?\}\}/gi, (m, a, b) => b || a).replace(/\{\{\s*(?:lang|transl)\s*\|[^{}|]*\|([^{}]*)\}\}/gi, '$1');
  for (let i = 0; i < 5 && /\{\{[^{}]*\}\}/.test(s); i++) s = s.replace(/\{\{[^{}]*\}\}/g, '');
  s = s.replace(/\[\[(?:File|Image):[^\]]*(?:\[\[[^\]]*\]\][^\]]*)*\]\]/gi, '').replace(/\[\[(?:[^\]|]*\|)?([^\]|]*)\]\]/g, '$1').replace(/\[https?:\/\/\S+\s+([^\]]*)\]/g, '$1').replace(/\[https?:\/\/[^\]]*\]/g, '');
  return entities(s.replace(/'{2,5}/g, '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
}
/* sections whose lines are not the author's own words, or not certainly so */
const FOREIGN = /^(quot(es|ations)? (about|regarding|on)|about\b|disputed|misattributed|attributed|unsourced|dubious|spurious|wrongly|apocryphal|external links|see also|references|sources|notes|further reading|commentary|criticism|praise|reviews|respondent)/i;
function quoteCandidates(wikitext) {
  const out = [];
  let heads = [], cur = null;
  const text = String(wikitext).replace(/<!--[\s\S]*?-->/g, '').replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, '').replace(/<poem>[\s\S]*?<\/poem>/gi, '');
  for (const raw of text.split('\n')) {
    const h = /^(={2,6})\s*(.*?)\s*\1\s*$/.exec(raw);
    if (h) { heads = heads.filter(x => x.l < h[1].length); heads.push({ l: h[1].length, t: unwiki(h[2]) }); cur = null; continue; }
    if (heads.some(x => FOREIGN.test(x.t))) continue;
    let m = /^\*\s*([^*:#\s].*)$/.exec(raw);
    if (m) { cur = { text: unwiki(m[1]).replace(/^["“”«]+|["“”»]+$/g, '').trim(), where: heads.map(x => x.t).filter(t => t && !/^(quotes|quotations|sourced)$/i.test(t)), notes: [] }; out.push(cur); continue; }
    m = /^\*[*:]+\s*(.+)$/.exec(raw);
    if (m && cur && cur.notes.length < 3) { const n = unwiki(m[1]).slice(0, 220); if (n) cur.notes.push(n); }
  }
  return out.filter(q => {
    const words = q.text.split(' ').length, latin = (q.text.match(/[A-Za-z]/g) || []).length;
    return q.text.length >= 45 && q.text.length <= 420 && words >= 7 && latin > q.text.length * 0.6 && !/[:;,]$/.test(q.text) && !/^(variant|translation|note|context)\b/i.test(q.text) && (q.where.length || q.notes.length);
  });
}

/* ---------------- Wikimedia Commons ---------------- */
/* only pictures without any conditions: public domain and CC0 */
const FREE = /^(public domain|pd\b|cc0)/i;
const NOT_A_PICTURE = /\b(map|coat of arms|diagram|logo|stamp|coin|banknote|plan of|floor ?plan|poster|book cover|title page|sheet music|signature|flag|chart|screenshot|x-?ray|infrared|frame only|verso|reverse|back side)\b/i;
async function searchPictures(query) {
  const params = { action: 'query', generator: 'search', gsrsearch: query + ' filetype:bitmap', gsrnamespace: '6', gsrlimit: '40', prop: 'imageinfo', iiprop: 'url|extmetadata|mime|size', iiurlwidth: '900', iiurlheight: '1000',
    iiextmetadatafilter: 'LicenseShortName|Artist|ImageDescription|ObjectName|DateTimeOriginal' };
  const pages = {};
  let more = {};
  for (let i = 0; i < 6 && more; i++) {                  /* the answer may come in portions */
    const j = await api(COMMONS, Object.assign({}, params, more));
    for (const [id, p] of Object.entries((j.query && j.query.pages) || {})) pages[id] = Object.assign(pages[id] || {}, p);
    more = j.continue && !j.continue.gsroffset ? j.continue : null;
  }
  const out = [], no = {}, skip = k => { no[k] = (no[k] || 0) + 1; }, list = Object.values(pages).sort((a, b) => (a.index || 0) - (b.index || 0));
  for (const p of list) {
    const ii = p.imageinfo && p.imageinfo[0], meta = (ii && ii.extmetadata) || {}, of = k => unwiki(String((meta[k] && meta[k].value) || ''));
    if (!ii) { skip('no data'); continue; }
    if (ii.mime !== 'image/jpeg') { skip('type'); continue; }
    if (ii.width < 800 || ii.height < 600) { skip('small'); continue; }
    if (ii.width / ii.height > 2.2 || ii.height / ii.width > 2.2) { skip('shape'); continue; }
    if (!FREE.test(of('LicenseShortName'))) { skip('licence'); continue; }
    if (NOT_A_PICTURE.test(p.title)) { skip('subject'); continue; }
    if (!process.env.COMMONS_API && !/^https:\/\/(?:upload|thumb)\.wikimedia\.org\//.test(ii.thumburl || '')) { skip('address ' + String(ii.thumburl || 'none').slice(0, 45)); continue; }
    out.push({ title: String(p.title).replace(/^File:/, '').replace(/\.\w+$/, ''), url: ii.thumburl, w: ii.thumbwidth, h: ii.thumbheight, page: ii.descriptionurl, license: of('LicenseShortName'),
      artist: of('Artist').slice(0, 160), name: of('ObjectName').slice(0, 200), date: of('DateTimeOriginal').slice(0, 80), about: of('ImageDescription').slice(0, 500) });
  }
  out.why = list.length + (Object.keys(no).length ? ' (passed over: ' + Object.entries(no).map(([k, n]) => k + ' ' + n).join(', ') + ')' : '');
  return out;
}
async function download(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA }, redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error('picture HTTP ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > 3 * 1024 * 1024 || !(buf[0] === 0xff && buf[1] === 0xd8)) throw new Error('not a JPEG or too large');
  return buf;
}
module.exports = { api, wikiquotePage, quoteCandidates, unwiki, searchPictures, download };
