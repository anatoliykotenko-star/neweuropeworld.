'use strict';
/* Music for the site, from Wikimedia Commons. Started by hand, never by the timer:
 *   audiofind=<queries>   prints the recordings Commons has. A query is a category ("cat:Musopen") or words to search for, several go through |
 *   audioget=<ids>        downloads the recordings named in music.json ("file") on GitHub, brings them to one loudness, shortens the long ones at a quiet place
 *                         and leaves them in the branch "audio-work" to be listened to and looked at before they go to media/music
 *   audiolive             asks the published site for every recording and for the pages of the section
 *   wikiscore=<pages>     prints the scores of Wikipedia articles (the melodies of antiquity are there)
 * Only recordings that may be used on any site: public domain, CC0, CC BY, CC BY-SA. */
const fs = require('fs'), os = require('os'), path = require('path'), { execFileSync } = require('child_process');
const { api, unwiki } = require('./culture.js');
const UA = 'EhreUndTreueSite/1.0 (https://neweuropeworld.duckdns.org; site automation)';
const COMMONS = process.env.COMMONS_API || 'https://commons.wikimedia.org/w/api.php';
const FREE = /^(public domain|pd|cc0|cc[ -]by([ -]sa)?([ -]\d|$)|no restrictions)/i;
const wait = ms => new Promise(r => setTimeout(r, ms));
const mmss = s => Math.floor(s / 60) + ':' + String(Math.round(s % 60)).padStart(2, '0');

const PROPS = { prop: 'imageinfo', iiprop: 'url|size|mime|user|extmetadata', iiextmetadatafilter: 'LicenseShortName|Artist|ImageDescription|LicenseUrl|Credit' };
const about = (p, whole) => {
  const i = (p.imageinfo || [])[0] || {}, m = i.extmetadata || {}, v = k => unwiki(String((m[k] || {}).value || '')).slice(0, whole ? 2500 : 400);
  return { user: i.user || '', file: String(p.title || '').replace(/^File:/, ''), url: i.url || '', mime: i.mime || '', size: i.size || 0, sec: Number(i.duration) || 0, license: v('LicenseShortName'), licenseUrl: v('LicenseUrl'), artist: v('Artist'), text: v('ImageDescription'), credit: v('Credit') };
};
async function list(q) {
  const cat = /^cat:/i.test(q), out = [];
  let more = {};
  for (let n = 0; n < (cat ? 5 : 1); n++) {
    const j = await api(COMMONS, Object.assign(cat ? { action: 'query', generator: 'categorymembers', gcmtitle: 'Category:' + q.slice(4).trim(), gcmtype: 'file', gcmlimit: '50' } : { action: 'query', generator: 'search', gsrnamespace: '6', gsrlimit: '40', gsrsearch: 'filetype:audio ' + q }, PROPS, more));
    out.push(...Object.values((j.query || {}).pages || {}).map(p => about(p)));
    if (!j.continue) break;
    more = j.continue;
  }
  return out;
}
async function find(queries, log) {
  for (const q of queries.split('|').map(s => s.trim()).filter(Boolean)) {
    if (q.startsWith('info:')) {          /* everything Commons says about one file: who plays, on what terms */
      try { const i = await fileInfo(q.slice(5), true); log('I|' + [i.file, i.user, i.license, i.licenseUrl, i.artist, i.credit, i.text].join('|')); } catch (e) { log('audio: ' + q + ': ' + e.message); }
      continue;
    }
    let r; try { r = await list(q.replace(/^all:/, '')); } catch (e) { log('audio: ' + q + ': ' + e.message); continue; }
    const all = q.startsWith('all:'), good = r.filter(x => all || /^(audio\/(?!midi)|application\/ogg)/.test(x.mime) && x.sec >= 45 && FREE.test(x.license)).sort((a, b) => a.file.localeCompare(b.file));
    log('audio: ' + q + ': ' + r.length + ' files, ' + good.length + ' free recordings');
    for (const x of good) log('A|' + [x.file, mmss(x.sec), (x.size / 1048576).toFixed(1), x.license, x.artist.slice(0, 70), x.text.slice(0, 110)].join('|'));
  }
}

/* ---------------- downloading ---------------- */
const run = (cmd, args, o) => execFileSync(cmd, args, Object.assign({ maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] }, o));
async function fileInfo(name, whole) {
  const j = await api(COMMONS, Object.assign({ action: 'query', titles: 'File:' + name }, PROPS)), p = Object.values((j.query || {}).pages || {})[0];
  if (!p || !p.imageinfo) throw new Error('no such file on Commons');
  return about(p, whole);
}
async function fetchTo(url, to) {
  for (let i = 0; ; i++) {
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(180000) });
    if (r.ok) { fs.writeFileSync(to, Buffer.from(await r.arrayBuffer())); return; }
    if (i >= 4 || !(r.status === 429 || r.status >= 500)) throw new Error('HTTP ' + r.status);
    await wait(15000 * (i + 1));
  }
}
const STEP = 0.25;
/* loudness by quarter seconds, dB */
function levels(file) {
  const b = run('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', '8000', '-f', 's16le', '-']), n = 8000 * STEP, out = [];
  for (let i = 0; i + n * 2 <= b.length; i += n * 2) { let s = 0; for (let k = 0; k < n; k++) { const v = b.readInt16LE(i + k * 2) / 32768; s += v * v; } out.push(10 * Math.log10(s / n + 1e-10)); }
  return out;
}
/* where the music begins and ends; a long piece stops at the quietest place around the wanted length */
function bounds(db, t) {
  const loud = db.slice().sort((a, b) => a - b)[Math.floor(db.length * 0.9)], floor = Math.max(-60, loud - 42);
  let a = db.findIndex(x => x > floor), z = db.length - 1;
  while (z > a && db[z] < floor) z--;
  let from = Math.max(0, a * STEP - 0.2), to = Math.min(db.length * STEP, (z + 1) * STEP + 0.8), fade = db[z - 1] > loud - 20 ? 2.5 : 1;          /* some recordings break off while the last chord sounds */
  if (t.from != null) from = t.from;
  if (t.to != null) { to = t.to; fade = t.fade || 1; }
  else if (to - from > (t.max || 330)) {
    const want = from + (t.want || 225), wide = 38;
    let best = Infinity, at = want;
    for (let s = want - wide; s <= want + wide; s += STEP) {
      const i = Math.round(s / STEP), v = db.slice(i - 2, i + 3).reduce((x, y) => x + y, 0) / 5 + Math.abs(s - want) / wide * 3;
      if (v < best) { best = v; at = s; }
    }
    to = at + 0.5; fade = 3.5;
  }
  return { from, to, fade };
}
/* one loudness for all pieces and a narrower range than in a concert hall, so that quiet places are heard and loud ones do not startle: this is music in the background.
   A slow compressor with an even gain: the "loudnorm" filter guesses at the beginning of a piece and makes the first seconds jump */
function encode(src, dst, t, b) {
  const len = b.to - b.from, wav = dst + '.wav', wav2 = dst + '.2.wav', loudness = f => { const v = Number((/^I (-?[\d.]+)/.exec(measure(f)) || [])[1]); if (!isFinite(v)) throw new Error('no loudness measured'); return v; };
  run('ffmpeg', ['-v', 'error', '-y', '-ss', b.from.toFixed(2), '-t', len.toFixed(2), '-i', src, '-map', '0:a:0', '-af', 'aformat=channel_layouts=stereo', '-ar', '44100', '-c:a', 'pcm_f32le', wav]);
  const lra = Number((/LRA (-?[\d.]+)/.exec(measure(wav)) || [])[1]) || 8, squeeze = t.squeeze ? t.squeeze : lra > 13 ? '-36dB:ratio=3' : lra > 8 ? '-29dB:ratio=2.3' : '-26dB:ratio=1.8';
  run('ffmpeg', ['-v', 'error', '-y', '-i', wav, '-af', 'volume=' + (-20 - loudness(wav)).toFixed(2) + 'dB,acompressor=threshold=' + squeeze + ':attack=140:release=1400:knee=6:detection=rms', '-c:a', 'pcm_f32le', wav2]);
  run('ffmpeg', ['-v', 'error', '-y', '-i', wav2, '-map_metadata', '-1',
    '-af', 'volume=' + (-20 - loudness(wav2)).toFixed(2) + 'dB,alimiter=limit=0.8:attack=8:release=120:level=false,afade=t=in:d=' + (t.fadein || 0.25) + ',afade=t=out:st=' + (len - b.fade).toFixed(2) + ':d=' + b.fade,
    '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', '96k', '-id3v2_version', '3', '-metadata', 'title=' + ((t.title || {}).en || t.id), '-metadata', 'artist=' + t.by, '-metadata', 'copyright=' + t.license, dst]);
  fs.unlinkSync(wav); fs.unlinkSync(wav2);
}
function measure(file) {
  let t = ''; try { execFileSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-af', 'ebur128=peak=true', '-f', 'null', '-'], { stdio: ['ignore', 'ignore', fs.openSync(file + '.txt', 'w')] }); t = fs.readFileSync(file + '.txt', 'utf8'); fs.unlinkSync(file + '.txt'); } catch (e) { return '?'; }
  const s = t.slice(t.lastIndexOf('Summary')), g = re => (re.exec(s) || [])[1];
  return 'I ' + g(/I:\s+(-?[\d.]+)/) + ' LRA ' + g(/LRA:\s+(-?[\d.]+)/) + ' peak ' + g(/Peak:\s+(-?[\d.]+)/);
}
async function get(ids, log) {
  const lib = JSON.parse(fs.readFileSync(path.join(__dirname, 'music.json'), 'utf8')), want = ids.split('|').map(s => s.trim()).filter(Boolean);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'music-')), done = [];
  try { run('ffmpeg', ['-version']); } catch (e) { log('audio: installing ffmpeg'); run('sudo', ['apt-get', 'update', '-qq']); run('sudo', ['apt-get', 'install', '-y', '-qq', 'ffmpeg']); }
  const raw = want.filter(x => x.startsWith('raw:')).map((x, k) => ({ id: 'raw' + k, file: x.slice(4), raw: true }));          /* raw:<any file of Commons> comes as it is: a picture, a score */
  for (const t of raw.concat(lib.tracks.filter(x => x.file && (want.includes(x.id) || want.includes(x.set) || want[0] === 'all')))) {
    try {
      const i = await fileInfo(t.file), src = path.join(dir, 'src'), dst = path.join(dir, t.id + '.mp3');
      if (!FREE.test(i.license)) throw new Error('licence: ' + i.license);
      await fetchTo(i.url, src);
      if (t.raw) { fs.copyFileSync(src, dst); done.push(t.id); log('G|' + [t.id, 'as it is', i.license, i.artist, i.text].join('|')); continue; }          /* scores in MIDI are played elsewhere */
      const db = levels(src), b = bounds(db, t);
      encode(src, dst, Object.assign({ by: i.artist }, t, { license: i.license }), b);
      done.push(t.id);
      log('G|' + [t.id, mmss(db.length * STEP), b.from.toFixed(1) + '-' + b.to.toFixed(1), mmss(b.to - b.from), measure(dst), (fs.statSync(dst).size / 1048576).toFixed(2), i.license, i.licenseUrl, i.artist.slice(0, 160), i.credit.slice(0, 120), i.text.slice(0, 260)].join('|'));
      fs.unlinkSync(src);
      await wait(700);
    } catch (e) { log('audio: ' + t.id + ': ' + String(e.stderr || e.message).trim().split('\n').slice(-2).join(' ').slice(0, 300)); }
  }
  if (!done.length) return;
  const git = (...a) => run('git', a, { cwd: path.resolve(__dirname, '..') }).toString().trim();
  const tree = run('git', ['mktree'], { cwd: path.resolve(__dirname, '..'), input: done.map(id => '100644 blob ' + git('hash-object', '-w', path.join(dir, id + '.mp3')) + '\t' + id + '.mp3').join('\n') + '\n', stdio: ['pipe', 'pipe', 'pipe'] }).toString().trim();
  git('push', '-q', '-f', 'origin', git('commit-tree', tree, '-m', 'Музыка: записи для проверки') + ':refs/heads/audio-work');
  log('audio: ' + done.length + ' recordings are in the branch audio-work');
}
async function scores(pages, log) {
  for (const x of pages.split('|').map(s => s.trim()).filter(Boolean)) {
    try {
      const j = await api('https://en.wikipedia.org/w/api.php', { action: 'parse', prop: 'wikitext', redirects: '1', page: x }), w = ((j.parse || {}).wikitext || {})['*'] || '', m = w.match(/<score[\s\S]*?<\/score>/g) || [];
      log('score: ' + x + ': ' + m.length + ' of ' + w.length + ' characters; files: ' + (w.match(/[^|\[\]=\n:]+\.(?:ogg|oga|mid|midi|flac|mp3|wav)/gi) || []).join(', '));
      m.forEach((s, k) => log('S|' + x + '|' + k + '|' + s.replace(/\s*\n\s*/g, ' ⏎ ')));
    } catch (e) { log('score: ' + x + ': ' + e.message); }
  }
}
async function live(base, log) {
  const root = path.resolve(__dirname, '..'), lib = JSON.parse(fs.readFileSync(path.join(__dirname, 'music.json'), 'utf8')), bad = [];
  for (const t of lib.tracks) {
    const f = '/media/music/' + t.id + '.mp3', r = await fetch(base + f, { headers: { Range: 'bytes=0-99' }, signal: AbortSignal.timeout(20000) }), size = Number((/\/(\d+)$/.exec(r.headers.get('content-range') || '') || [])[1]);
    await r.arrayBuffer();
    if (r.status !== 206 || !/audio\/mp/.test(r.headers.get('content-type') || '') || size !== fs.statSync(path.join(root, f)).size) bad.push(t.id + ' (' + [r.status, r.headers.get('content-type'), size].join(' ') + ')');
  }
  log('audio: ' + (lib.tracks.length - bad.length) + ' of ' + lib.tracks.length + ' recordings are online' + (bad.length ? ', not right: ' + bad.join(', ') : ''));
  const urls = JSON.parse(fs.readFileSync(path.join(root, 'assets', 'urls.json'), 'utf8'));
  for (const u of ['/'].concat(Object.values(urls).map(x => x['s:muzyka']), '/assets/m.js', '/assets/music/ru.json')) {
    const r = await fetch(base + u, { signal: AbortSignal.timeout(20000) }), s = await r.text(), same = s === fs.readFileSync(path.join(root, u, u.endsWith('/') ? 'index.html' : ''), 'utf8');
    log('audio: ' + u + ' ' + r.status + ' ' + (same ? 'the newest version' : 'differs from the repository') + (/<title>/.test(s) ? ', ' + /<title>([^<]*)/.exec(s)[1] + ', ' + (s.match(/class="mp-b"/g) || []).length + ' recordings, player ' + /id="musBtn"/.test(s) : ''));
  }
}
module.exports = { find, list, get, scores, live, FREE };
