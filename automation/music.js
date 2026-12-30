'use strict';
/* Music for the site, from Wikimedia Commons. Started by hand, never by the timer:
 *   audiofind=<queries>   prints the recordings Commons has. A query is a category ("cat:Musopen") or words to search for, several go through |
 * Only recordings that may be used on any site: public domain, CC0, CC BY, CC BY-SA. */
const { api, unwiki } = require('./culture.js');
const COMMONS = process.env.COMMONS_API || 'https://commons.wikimedia.org/w/api.php';
const FREE = /^(public domain|pd|cc0|cc[ -]by([ -]sa)?([ -]\d|$)|no restrictions)/i;
const mmss = s => Math.floor(s / 60) + ':' + String(Math.round(s % 60)).padStart(2, '0');

const PROPS = { prop: 'imageinfo', iiprop: 'url|size|mime|extmetadata', iiextmetadatafilter: 'LicenseShortName|Artist|ImageDescription|LicenseUrl|Credit' };
const about = p => {
  const i = (p.imageinfo || [])[0] || {}, m = i.extmetadata || {}, v = k => unwiki(String((m[k] || {}).value || '')).slice(0, 400);
  return { file: String(p.title || '').replace(/^File:/, ''), url: i.url || '', mime: i.mime || '', size: i.size || 0, sec: Number(i.duration) || 0, license: v('LicenseShortName'), licenseUrl: v('LicenseUrl'), artist: v('Artist'), text: v('ImageDescription'), credit: v('Credit') };
};
async function list(q) {
  const cat = /^cat:/i.test(q), out = [];
  let more = {};
  for (let n = 0; n < (cat ? 5 : 1); n++) {
    const j = await api(COMMONS, Object.assign(cat ? { action: 'query', generator: 'categorymembers', gcmtitle: 'Category:' + q.slice(4).trim(), gcmtype: 'file', gcmlimit: '50' } : { action: 'query', generator: 'search', gsrnamespace: '6', gsrlimit: '40', gsrsearch: 'filetype:audio ' + q }, PROPS, more));
    out.push(...Object.values((j.query || {}).pages || {}).map(about));
    if (!j.continue) break;
    more = j.continue;
  }
  return out;
}
async function find(queries, log) {
  for (const q of queries.split('|').map(s => s.trim()).filter(Boolean)) {
    let r; try { r = await list(q); } catch (e) { log('audio: ' + q + ': ' + e.message); continue; }
    const good = r.filter(x => /^(audio\/(?!midi)|application\/ogg)/.test(x.mime) && x.sec >= 45 && FREE.test(x.license)).sort((a, b) => a.file.localeCompare(b.file));
    log('audio: ' + q + ': ' + r.length + ' files, ' + good.length + ' free recordings');
    for (const x of good) log('A|' + [x.file, mmss(x.sec), (x.size / 1048576).toFixed(1), x.license, x.artist.slice(0, 70), x.text.slice(0, 110)].join('|'));
  }
}
module.exports = { find, list, FREE };
