#!/usr/bin/env node
/*
 * Automation of the static site on GitHub Pages. GitHub Actions runs it on a schedule
 * (.github/workflows/automation.yml); there is no server, so every run does its work and exits.
 *
 *   channels   subscriber counts and the last post of every channel, from the public t.me pages
 *   bot        reads what was sent to the site bot since the last run: approvals, editors' news,
 *              owner commands, posts written by hand in the news channel
 *   news       finds fresh news in RSS feeds, formats it with Claude, sends it to editors for approval
 *   quotes     twice a day: a quotation from Wikiquote for the site (rides along with news, also while news is paused)
 *   images     twice a day: a public-domain picture from Wikimedia Commons for the gallery (the same)
 *   translate  translates everything new into the six site languages
 *   audit=N    lists the long posts of the article channels that are not on the site, N pages back
 *
 * The site data lives in the <script id="data"> block of app/index.html; changes are recorded as
 * operations, so they can be replayed on a newer version of it if someone pushed meanwhile.
 * The bot's own state (update offset, drafts, editors) is kept encrypted in automation/state.enc
 * with a key derived from the bot token, because the repository is public.
 *
 * Environment: TELEGRAM_BOT_TOKEN, ANTHROPIC_API_KEY, OWNER_TELEGRAM_USERNAME (all optional),
 * TASKS (comma list, default: bot,news,translate), NO_GIT=1 for local tests,
 * TELEGRAM_API, TME_BASE, ANTHROPIC_BASE_URL for tests against a mock.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const HERE = __dirname;
const REPO = path.resolve(HERE, '..');
const INDEX = path.join(REPO, 'app', 'index.html');
const STATE_FILE = path.join(HERE, 'state.enc');
const S = require('./server/server.js');
const CULT = require('./culture.js'), AUTHORS = require('./authors.json');
const C = S.C;
const CFG = JSON.parse(fs.readFileSync(path.join(HERE, 'config.json'), 'utf8'));
const TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const AI = !!process.env.ANTHROPIC_API_KEY;
const OWNER = (process.env.OWNER_TELEGRAM_USERNAME || '').trim().replace(/^@/, '').toLowerCase();
const TG = (process.env.TELEGRAM_API || 'https://api.telegram.org').replace(/\/$/, '');
const TME = (process.env.TME_BASE || 'https://t.me').replace(/\/$/, '');
const NO_GIT = process.env.NO_GIT === '1';
const TASKS = new Set((process.env.TASKS || 'bot,news,translate').split(',').map(s => s.trim()).filter(Boolean));
if (TASKS.has('news')) TASKS.add('quotes').add('images');          /* they ride along with the news search (the external timer passes a fixed list) */
const T0 = Date.now();
const TR_BUDGET_MS = Number(process.env.TR_BUDGET_MS || 7 * 60000);
const TR_ORDER = ['en', 'de', 'uk', 'fr', 'it', 'isv'];
const NEWS_CHANNEL = ((CFG.telegram && CFG.telegram.channels && CFG.telegram.channels.news) || '@NewEuropeNews').trim();
const SITE_URL = (CFG.siteUrl || '').replace(/\/$/, '');
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const today = () => new Date().toISOString().slice(0, 10);
const str = (v, max) => String(v == null ? '' : v).slice(0, max);
const safeUrl = u => { u = String(u || '').trim(); return /^https?:\/\/[^\s<>"']+$/i.test(u) && u.length < 2000 ? u : ''; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------------- site data in app/index.html ---------------- */
const DATA_RE = /(<script type="application\/json" id="data">)([\s\S]*?)(<\/script>)/;
function readSite() {
  const m = DATA_RE.exec(fs.readFileSync(INDEX, 'utf8'));
  if (!m) throw new Error('app/index.html: data block not found');
  return JSON.parse(m[2]);
}
const safeJSON = o => JSON.stringify(o).replace(/</g, '\\u003c');
function writeSite(c) {
  const html = fs.readFileSync(INDEX, 'utf8');
  fs.writeFileSync(INDEX, html.replace(DATA_RE, (a, b, x, e) => b + safeJSON(c) + e));
}
let site = readSite();
const ops = [];
function op(o) { ops.push(o); applyOp(site, o); }
function applyOp(c, o) {
  if (o.op === 'channels') {
    for (const ch of (c.site && c.site.channels) || []) if (o.data[ch.link]) Object.assign(ch, o.data[ch.link]);
  } else if (o.op === 'add') {
    c.posts = c.posts.filter(p => p.id !== o.post.id);
    c.posts.push(JSON.parse(JSON.stringify(o.post)));
  } else if (o.op === 'remove') {
    c.posts = c.posts.filter(p => p.id !== o.id);
  } else if (o.op === 'seo') {
    const f = path.join(HERE, 'pages', 'seo.json'), j = JSON.parse(fs.readFileSync(f, 'utf8'));
    j[o.id] = o.t; fs.writeFileSync(f, JSON.stringify(j, null, 1));
  } else if (o.op === 'image') {
    c.library = c.library || [];
    if (!c.library.some(e => e.src === o.item.src || e.source === o.item.source)) c.library.push(JSON.parse(JSON.stringify(o.item)));
  } else if (o.op === 'imageremove') {
    c.library = (c.library || []).filter(e => e.src !== o.src);
    if (/^\/media\/commons\/\w+\.jpg$/.test(o.src)) fs.rmSync(path.join(REPO, o.src), { force: true });
  } else if (o.op === 'captions') {
    const m = new Map(o.items);
    for (const e of c.library || []) if (m.has(e.alt)) { e.i18n = e.i18n || {}; e.i18n[o.lang] = m.get(e.alt); e.i18n['_h_' + o.lang] = S.trHash(e.alt); }
  } else if (o.op === 'i18n') {
    const p = c.posts.find(x => x.id === o.id);
    if (!p) return;
    p.i18n = p.i18n || {};
    if (o.n == null) {
      if (S.trHash(S.trSource(p)) !== o.t._h) return;                 /* the text changed meanwhile */
      const keep = p.i18n[o.lang] && p.i18n[o.lang].chapters;
      p.i18n[o.lang] = Object.assign({}, o.t, keep ? { chapters: keep } : {});
    } else {
      const ch = p.chapters && p.chapters[o.n];
      if (!ch || S.trHash(S.chapSource(ch)) !== o.t._h) return;
      const t = p.i18n[o.lang] = p.i18n[o.lang] || {};
      t.chapters = Array.isArray(t.chapters) ? t.chapters : [];
      while (t.chapters.length < p.chapters.length) t.chapters.push(null);
      t.chapters[o.n] = o.t;
    }
  }
}
const newsName = () => ((site.site && site.site.channels) || []).map(c => c.name).find(n => /news/i.test(n)) || 'New Europe News';

/* ---------------- encrypted bot state ---------------- */
const KEY = TOKEN ? crypto.createHash('sha256').update('eut-automation-state:' + TOKEN).digest() : null;
function freshState() { return { v: 1, offset: 0, users: {}, drafts: [], seen: [], sent: [], posted: {}, unsent: [], auto: { day: '', found: 0 }, lastNews: 0, forceNews: false, cmds: false }; }
function loadState() {
  if (!KEY || !fs.existsSync(STATE_FILE)) return freshState();
  try {
    const b = Buffer.from(fs.readFileSync(STATE_FILE, 'utf8').trim(), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Object.assign(freshState(), JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8')));
  } catch (e) {
    log('state: cannot be read with this bot token, starting fresh');
    return freshState();
  }
}
let state = loadState();
let stateDirty = false;
function saveState() {
  if (!KEY) return;
  state.drafts = state.drafts.slice(0, 100);
  state.seen = state.seen.slice(-8000);
  state.sent = state.sent.slice(-500);
  for (const k of Object.keys(state.fails || {})) if (Date.now() - state.fails[k].at > 45 * 86400000) delete state.fails[k];
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const body = Buffer.concat([c.update(JSON.stringify(state), 'utf8'), c.final()]);
  fs.writeFileSync(STATE_FILE, Buffer.concat([iv, c.getAuthTag(), body]).toString('base64') + '\n');
}

/* ---------------- jobs that keep failing ----------------
   The timer wakes this script every 10 minutes, and every request to Claude costs money. A job whose answer cannot be used
   waits 1, 6, 24 and 72 hours after its failures; after the fifth it rests until its text changes. */
const RETRY_HOURS = [1, 6, 24, 72];
const NO_CREDIT = /credit balance|billing|insufficient/i, BUSY = /overloaded|rate.?limit|too many requests/i;
function resting(k) { const f = (state.fails || {})[k]; return !!f && (f.n > RETRY_HOURS.length || Date.now() - f.at < RETRY_HOURS[f.n - 1] * 3600000); }
function noteFail(k, e) {
  if (!KEY || (e && (NO_CREDIT.test(e.message) || BUSY.test(e.message)))) return;          /* not the job's fault */
  state.fails = state.fails || {};
  state.fails[k] = { n: ((state.fails[k] || {}).n || 0) + 1, at: Date.now() }; stateDirty = true;
}
function noteDone(k) { if ((state.fails || {})[k]) { delete state.fails[k]; stateDirty = true; } }
/* the hash of the text is part of the name, so an edited text starts afresh */
const captionsLeft = l => (site.library || []).filter(e => e.alt && !(e.i18n && e.i18n[l] && e.i18n['_h_' + l] === S.trHash(e.alt))).map(e => e.alt);
function trKey(j) {
  if (j.type === 'img') return ['tr', 'img', j.lang, '', S.trHash(captionsLeft(j.lang))].join('|');
  const p = site.posts.find(x => x.id === j.id) || {}, c = j.type === 'chapter' && (p.chapters || [])[j.n];
  return ['tr', j.id, j.lang, j.n == null ? '' : j.n, S.trHash(c ? S.chapSource(c) : S.trSource(p))].join('|');
}
const trWaiting = () => S.trTodo(site).filter(j => j.type === 'post' || j.type === 'chapter' || j.type === 'img');

/* ---------------- Telegram ---------------- */
async function tg(method, payload, attempt) {
  let r;
  try {
    r = await fetch(TG + '/bot' + TOKEN + '/' + method, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload || {}), signal: AbortSignal.timeout(40000),
    });
  } catch (e) {                                    /* a network hiccup: one more try after a pause */
    if ((attempt || 0) < 2) { await sleep(2500); return tg(method, payload, (attempt || 0) + 1); }
    throw new Error(method + ': ' + e.message);
  }
  const j = await r.json().catch(() => ({}));
  if (!j.ok) { const e = new Error(method + ': ' + (j.description || 'HTTP ' + r.status)); e.code = j.error_code; throw e; }
  return j.result;
}
const say = (chat, text, extra) => tg('sendMessage', Object.assign({ chat_id: chat, text: str(text, 4000), disable_web_page_preview: true }, extra || {}));
const nameOf = u => (u && (u.name || (u.username ? '@' + u.username : 'id ' + u.id))) || '?';

function roleOf(u) {
  if (!u || u.blocked) return null;
  return u.role === 'owner' ? 'owner' : u.role === 'editor' ? 'editor' : 'member';
}
const isEditor = u => ['owner', 'editor'].includes(roleOf(u));
const approvers = () => Object.values(state.users).filter(isEditor);
function touchUser(from) {
  const id = String(from.id);
  const isNew = !state.users[id];
  const u = state.users[id] = Object.assign(state.users[id] || { id: from.id, role: 'member', since: Date.now() },
    { username: str(from.username, 64), name: str([from.first_name, from.last_name].filter(Boolean).join(' '), 80) });
  const ownerTaken = Object.values(state.users).some(x => x.role === 'owner');
  if (!ownerTaken && OWNER && u.username.toLowerCase() === OWNER) u.role = 'owner';
  return { u, isNew };
}
function findUser(arg) {
  const a = String(arg || '').trim().replace(/^@/, '').toLowerCase();
  if (!a) return null;
  return Object.values(state.users).find(u => (u.username || '').toLowerCase() === a || String(u.id) === a) || null;
}

/* the card shows the post exactly as it will appear in the channel, with the same clickable signature */
const CARD_HINT = 'Чтобы поправить текст, ответьте на это сообщение исправленным вариантом.';
/* editors often paste the whole card back: drop the card's own lines before reading the text */
function editorText(t) {
  return String(t || '').split('\n').filter(l => {
    const x = l.trim();
    return !(/^🆕 Новость на одобрение/.test(x) || /^📝 Новость от редактора/.test(x) || /^━{3,}$/.test(x) || x === CARD_HINT || /^Чтобы поправить текст/.test(x) ||
      /^Источник:/i.test(x) || /^⚜️\s*𝕹𝖊𝖜/.test(x) || /^https?:\/\/t\.me\/(NewEurope\w*|imperiumEurope|EhreUndTreue\w*)\/?$/i.test(x));
  }).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
function card(d, tail) {
  const msg = S.tgMessage({ kind: 'news', mark: d.mark, title: d.title, body: d.body || [], tags: d.tags || [] });
  const head = (d.by ? '📝 Новость от редактора ' + d.by : '🆕 Новость на одобрение') + '\n\n━━━━━━━━━━\n\n';
  const text = head + msg.text + '\n\n━━━━━━━━━━\n\n' + tail;
  const entities = msg.entities.map(e => Object.assign({}, e, { offset: e.offset + head.length }));
  return { text: str(text, 4000), entities: entities.filter(e => e.offset + e.length <= 4000) };
}
const approvalText = d => card(d, '').text;
const cardKb = d => ({ inline_keyboard: [[{ text: '✅ Опубликовать', callback_data: 'D:ok:' + d.id }, { text: '❌ Отклонить', callback_data: 'D:no:' + d.id }]] });
async function sendForApproval(d) {
  d.msgs = [];
  for (const u of approvers()) {
    try { const c = card(d, CARD_HINT); const m = await say(u.id, c.text, { reply_markup: cardKb(d), entities: c.entities }); d.msgs.push([u.id, m.message_id]); }
    catch (e) { log('approval to', u.id, e.message); }
  }
  return d.msgs.length;
}
async function refreshCards(d, mark) {
  for (const [chat, mid] of d.msgs || []) {
    const c = card(d, mark || CARD_HINT);
    await tg('editMessageText', Object.assign({ chat_id: chat, message_id: mid, text: c.text, entities: c.entities, disable_web_page_preview: true },
      mark ? {} : { reply_markup: cardKb(d) })).catch(e => { if (!/not modified/.test(e.message)) log('edit card', e.message); });
  }
}

/* sends a news item to the channel; for an item without its own source the channel post becomes its link */
async function toChannel(post) {
  const msg = S.tgMessage(post);
  const m = await tg('sendMessage', Object.assign({ chat_id: NEWS_CHANNEL, text: str(msg.text, 4096), disable_web_page_preview: true }, msg.entities.length && msg.text.length <= 4096 ? { entities: msg.entities } : {}));
  state.sent.push(m.message_id);
  state.posted[m.message_id] = post.id;
  if (!post.source || !post.source.url) post.source = { name: newsName(), url: 'https://t.me/' + NEWS_CHANNEL.replace(/^@/, '') + '/' + m.message_id };
  return m;
}
/* items approved while the bot could not post to the channel go out once it can (for a day) */
async function retryUnsent() {
  const keep = [];
  for (const u of state.unsent || []) {
    const post = site.posts.find(p => p.id === u.id);
    if (!post || Date.now() - u.at > 86400000) { stateDirty = true; continue; }
    try {
      const copy = JSON.parse(JSON.stringify(post)), had = !!(copy.source && copy.source.url);
      const m = await toChannel(copy);
      if (!had) op({ op: 'add', post: copy });
      for (const [chat, mid] of u.msgs || []) await say(chat, '📤 Отправлено в канал: ' + post.title + '\nhttps://t.me/' + NEWS_CHANNEL.replace(/^@/, '') + '/' + m.message_id, { reply_to_message_id: mid }).catch(() => {});
      stateDirty = true; log('sent to the channel after retry', post.id);
    } catch (e) { keep.push(u); }
  }
  state.unsent = keep;
}
/* a news item on the site and in the channel */
async function publish(d, byName) {
  const post = { id: d.id, kind: 'news', title: str(d.title, 400), mark: str(d.mark, 40), body: (d.body || []).slice(0, 12).map(x => str(x, 3000)), date: today(),
    source: d.source && safeUrl(d.source.url) ? { name: str(d.source.name, 200), url: safeUrl(d.source.url) } : { name: newsName(), url: '' }, tags: (d.tags || []).slice(0, 8).map(t => str(t, 60)) };
  let note = '';
  try { await toChannel(post); }
  catch (e) {
    note = '\n⚠️ В канал пока не отправлено: бот не может публиковать в ' + NEWS_CHANNEL + '. Сделайте его администратором канала с правом публикации, и пост уйдёт сам в течение 10 минут.';
    state.unsent.push({ id: post.id, at: Date.now(), msgs: d.msgs || [] });
    log('channel post failed', e.message);
  }
  op({ op: 'add', post });
  state.drafts = state.drafts.filter(x => x.id !== d.id);
  return note;
}

/* ---------------- incoming updates ---------------- */
async function onCallback(q) {
  const answer = text => tg('answerCallbackQuery', { callback_query_id: q.id, text: text || '' }).catch(() => {});
  const m = /^D:(ok|no):([\w-]{1,40})$/.exec(q.data || ''), rm = /^R:(q|i):([\w-]{1,40})$/.exec(q.data || '');
  if (!m && !rm) return answer();
  const u = state.users[String(q.from.id)] || touchUser(q.from).u;
  if (!isEditor(u)) return answer('Нет прав редактора');
  if (rm) {                                              /* "take it off the site" under a new quote or picture */
    const src = '/media/commons/' + rm[2] + '.jpg', there = rm[1] === 'q' ? site.posts.some(p => p.id === rm[2] && p.kind === 'quote') : (site.library || []).some(e => e.src === src);
    if (there) op(rm[1] === 'q' ? { op: 'remove', id: rm[2] } : { op: 'imageremove', src });
    await answer(there ? 'Убрано с сайта' : 'Уже убрано');
    if (q.message) await tg('editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [[{ text: '✔️ Убрано с сайта', callback_data: 'R:done' }]] } }).catch(() => {});
    return;
  }
  const d = state.drafts.find(x => x.id === m[2]);
  if (!d) return answer('Уже обработано');
  let mark;
  if (m[1] === 'ok') {
    const note = await publish(d, nameOf(u));
    mark = '✅ Опубликовал(а): ' + nameOf(u) + note;
  } else {
    state.drafts = state.drafts.filter(x => x !== d);
    mark = '❌ Отклонил(а): ' + nameOf(u);
  }
  await answer(m[1] === 'ok' ? 'Опубликовано' : 'Отклонено');
  await refreshCards(d, mark);
}

async function onChannelPost(m) {
  if (CFG.telegram && CFG.telegram.importNewsChannel === false) return;
  if (String(m.chat.username || '').toLowerCase() !== NEWS_CHANNEL.replace(/^@/, '').toLowerCase()) return;
  if (state.sent.includes(m.message_id)) return;                       /* our own post */
  const text = m.text || m.caption || '';
  const p = text && C.parseChannelPost(text);
  if (!p || !p.title) return;
  const id = 'tg' + m.message_id;
  if (site.posts.some(x => x.id === id || (x.kind === 'news' && x.title === p.title))) return;
  op({ op: 'add', post: { id, kind: 'news', title: p.title, mark: p.mark, body: p.body, date: new Date((m.date || Date.now() / 1000) * 1000).toISOString().slice(0, 10),
    source: { name: newsName(), url: 'https://t.me/' + m.chat.username + '/' + m.message_id }, tags: p.tags } });
  log('imported channel post', id);
}

async function relayToOwner(m, u, isNew) {
  const owners = Object.values(state.users).filter(x => x.role === 'owner');
  state.fb = state.fb || {};
  for (const o of owners) {
    try {
      const head = await say(o.id, '💬 Сообщение от ' + nameOf(u) + (u.username ? ' @' + u.username : '') + ' (id ' + u.id + ')' + (isNew ? ', пишет впервые' : '') + '. Чтобы ответить, ответьте на пересланное сообщение ниже.');
      const fwd = await tg('forwardMessage', { chat_id: o.id, from_chat_id: m.chat.id, message_id: m.message_id });
      state.fb[o.id + ':' + fwd.message_id] = m.chat.id;
      state.fb[o.id + ':' + head.message_id] = m.chat.id;
    } catch (e) { log('relay', e.message); }
  }
  const keys = Object.keys(state.fb);
  if (keys.length > 2000) for (const k of keys.slice(0, keys.length - 2000)) delete state.fb[k];
  if (!u.thanked) { u.thanked = true; await say(m.chat.id, 'Спасибо! Сообщение передано редакции. Ответ придёт сюда же.'); }
}

/* site visits from GoatCounter's public counter (its figures lag by up to a few hours) */
async function visitsText() {
  const code = ((site.site || {}).stats || {}).goatcounter;
  if (!code) return 'Посещения сайта: счётчик ещё не подключён.';
  const base = (process.env.GOATCOUNTER_BASE || 'https://' + code + '.goatcounter.com') + '/counter/TOTAL.json';
  const get = async q => {
    try {
      const r = await fetch(base + q, { headers: { 'User-Agent': FEED_HEADERS['User-Agent'] }, signal: AbortSignal.timeout(15000) });
      if (r.status === 404) return 0;
      if (!r.ok) return null;
      const j = await r.json();
      const n = Number(String(j.count == null ? '' : j.count).replace(/\D/g, ''));
      return Number.isFinite(n) ? n : null;
    } catch (e) { return null; }
  };
  const [d, w, m, all] = await Promise.all([get('?start=' + today()), get('?start=week'), get('?start=month'), get('')]);
  if ([d, w, m, all].every(x => x === null)) return 'Посещения сайта: GoatCounter не отвечает. Проверьте, что в его настройках включено «Allow adding visitor counts on your website».';
  const f = x => x === null ? '?' : x.toLocaleString('ru-RU');
  return ['Посетители сайта:', 'сегодня: ' + f(d), 'за 7 дней: ' + f(w), 'за 30 дней: ' + f(m), 'всего: ' + f(all), '', 'Цифры приходят с задержкой до нескольких часов. Подробная статистика: https://' + code + '.goatcounter.com'].join('\n');
}
function helpText(u) {
  const r = roleOf(u);
  const site = SITE_URL ? ' (' + SITE_URL + ')' : '';
  if (r === 'member' || !r) return 'Здравствуйте! Это бот New Europe: Ehre und Treue, New Europe News, Extrema dies Europae, New Europe Meme' + site + '.\n\nНапишите сюда сообщение, и редакция его получит. Ответ придёт в этот же чат.';
  const lines = ['Вы ' + (r === 'owner' ? 'владелец' : 'редактор') + ' сайта' + site + '.', '',
    'Новости, которые бот находит сам, приходят сюда с кнопками «Опубликовать» и «Отклонить». После одобрения новость появляется на сайте (с переводом на все языки) и в канале ' + NEWS_CHANNEL + '.', '',
    'Как прислать свою новость: напишите её сюда обычным сообщением. Первый абзац станет заголовком. Флаг-эмодзи в начале и хэштеги в конце сохранятся.',
    'Как поправить текст на одобрении: ответьте на карточку исправленным вариантом.', '',
    '/status - что происходит, сколько новостей найдено сегодня',
    '/news - поискать новости прямо сейчас',
    '/delete ссылка - снять новость с сайта (ссылка на неё на сайте или в канале)'];
  if (r === 'owner') lines.push('', 'Сообщения читателей бот пересылает сюда. Чтобы ответить читателю, ответьте на пересланное сообщение.', '', '/pause - поставить автопостинг новостей на паузу', '/resume - включить его снова', '/visits - посещения сайта', '/editors - список редакторов и участников', '/add @имя - сделать редактором (человек должен сначала написать боту /start)', '/remove @имя - снять права редактора');
  lines.push('', 'Бот отвечает примерно в течение 10-15 минут: он просыпается по расписанию.');
  return lines.join('\n');
}

async function onPrivate(m) {
  const { u, isNew } = touchUser(m.from);
  const r = roleOf(u);
  const chat = m.chat.id;
  const text = String(m.text || m.caption || '').trim();
  if (!r) return;
  const cmd = /^\/(\w+)(?:@\w+)?\s*([\s\S]*)$/.exec(text);
  /* the bot is also the contact bot: whatever a reader writes goes to the owner, who can answer by replying */
  if (!isEditor(u) && !(cmd && ['start', 'help'].includes(cmd[1].toLowerCase()))) return relayToOwner(m, u, isNew);
  if (isEditor(u) && m.reply_to_message && state.fb && state.fb[chat + ':' + m.reply_to_message.message_id]) {
    const to = state.fb[chat + ':' + m.reply_to_message.message_id];
    try { await tg('copyMessage', { chat_id: to, from_chat_id: chat, message_id: m.message_id }); return say(chat, '✉️ Ответ отправлен.', { reply_to_message_id: m.message_id }); }
    catch (e) { return say(chat, 'Не удалось отправить ответ: ' + e.message.replace(/^copyMessage: /, '')); }
  }
  if (!text) return say(chat, 'Пришлите текст сообщением.');
  if (cmd) {
    const name = cmd[1].toLowerCase(), arg = cmd[2].trim();
    if (name === 'start' || name === 'help') return say(chat, helpText(u));
    if (!isEditor(u)) return say(chat, 'Эта команда доступна редакторам.');
    if (name === 'status') {
      const day = today(), found = state.auto.day === day ? state.auto.found : 0;
      const ch = ((site.site && site.site.channels) || []).map(c => c.name + ': ' + (c.subs || '?')).join('\n');
      const every = (CFG.news && CFG.news.intervalMinutes) || 60;
      const lines = ['Новостей найдено сегодня: ' + found + ' из ' + ((CFG.news && CFG.news.dailyLimit) || 10), 'Ждут одобрения: ' + state.drafts.length,
        'Автопостинг новостей: ' + (!AI ? 'выключен, не задан ключ Claude API' : newsOn() ? 'включён, поиск раз в ' + every + ' минут' : 'на паузе, включить: /resume'), 'Редакторов: ' + approvers().length, '', 'Подписчики:', ch];
      const wait = trWaiting(), stuck = wait.filter(j => resting(trKey(j))).length;
      if (wait.length) lines.splice(3, 0, 'Переводы в очереди: ' + wait.length + (stuck ? ', из них не удались и ждут повтора: ' + stuck : ''));
      if (u.role === 'owner') lines.push('', await visitsText());
      return say(chat, lines.join('\n'));
    }
    if (name === 'visits') {
      if (u.role !== 'owner') return say(chat, 'Эта команда доступна владельцу.');
      return say(chat, await visitsText());
    }
    if (name === 'news') {
      if (!AI) return say(chat, 'Поиск новостей выключен: в настройках не задан ключ Claude API.');
      state.forceNews = true;
      return say(chat, 'Ищу новости. Карточки придут через минуту-другую.');
    }
    if (name === 'delete') {
      if (!arg) return say(chat, 'Пришлите ссылку на пост в канале или часть заголовка: /delete https://t.me/' + NEWS_CHANNEL.replace(/^@/, '') + '/123');
      const mm = /t\.me\/\w+\/(\d+)/.exec(arg);
      const news = site.posts.filter(p => p.kind === 'news' || (p.kind === 'quote' && /^q-[0-9a-f]{10}$/.test(p.id)));
      let found = [];
      if (mm) found = news.filter(p => p.id === state.posted[mm[1]] || p.id === 'tg' + mm[1] || (p.source && (p.source.url || '').endsWith('/' + mm[1]) && /t\.me\//.test(p.source.url)));
      else found = news.filter(p => p.id === arg || p.title.toLowerCase().includes(arg.toLowerCase()));
      if (found.length > 1) return say(chat, 'Подходит несколько новостей:\n' + found.slice(0, 8).map(p => '- ' + p.title).join('\n') + '\nУточните заголовок.');
      const post = found[0];
      if (!post) return say(chat, 'Не нашёл такую новость. Пришлите ссылку на пост в канале или часть заголовка.');
      op({ op: 'remove', id: post.id });
      return say(chat, 'Снято с сайта: ' + post.title + '\nПост в канале, если он есть, удалите в Telegram вручную.');
    }
    if (u.role !== 'owner') return say(chat, 'Эта команда доступна владельцу.');
    if (name === 'pause' || name === 'resume') {
      state.newsOn = name === 'resume';
      return say(chat, state.newsOn ? 'Автопостинг новостей снова включён. Первые карточки придут в течение получаса, если есть что предложить.'
        : 'Автопостинг новостей на паузе: бот не ищет новости и не присылает карточки. Статьи, цитаты, картинки, переводы и ваши посты из каналов попадают на сайт как раньше.\n\nВключить снова: /resume');
    }
    if (name === 'editors') {
      const list = Object.values(state.users);
      const fmt = x => nameOf(x) + (x.username ? ' @' + x.username : '') + ' - ' + (x.role === 'owner' ? 'владелец' : x.role === 'editor' ? 'редактор' : 'участник') + (x.blocked ? ', заблокирован' : '');
      return say(chat, list.length ? list.map(fmt).join('\n') : 'Пока никого.');
    }
    if (name === 'add' || name === 'remove') {
      const t = findUser(arg);
      if (!t) return say(chat, 'Не знаю такого участника. Пусть он сначала напишет боту /start, потом повторите команду.');
      if (t.role === 'owner') return say(chat, 'Права владельца не меняются.');
      t.role = name === 'add' ? 'editor' : 'member';
      if (name === 'add') await say(t.id, 'Владелец сделал вас редактором сайта.\n\n' + helpText(t)).catch(() => {});
      return say(chat, nameOf(t) + (name === 'add' ? ' теперь редактор.' : ' больше не редактор.'));
    }
    return say(chat, 'Не знаю такой команды. /help - список команд.');
  }
  if (!isEditor(u)) return say(chat, helpText(u));
  /* a reply to an approval card replaces the text of that draft */
  if (m.reply_to_message) {
    const d = state.drafts.find(x => (x.msgs || []).some(([c, mid]) => String(c) === String(chat) && mid === m.reply_to_message.message_id));
    if (d) {
      const p = C.parseChannelPost(editorText(text));
      if (!p || !p.title) return say(chat, 'Не понял текст. Первый абзац - заголовок, дальше текст новости.');
      const onlyTitle = !p.body.length && (d.body || []).length;
      Object.assign(d, { title: p.title, mark: p.mark || d.mark, body: onlyTitle ? d.body : p.body, tags: p.tags.length ? p.tags : d.tags || [] });
      await refreshCards(d);
      return say(chat, (onlyTitle ? 'Заголовок обновлён, текст новости оставлен прежним.' : 'Текст обновлён во всех карточках.') + ' Теперь можно нажать «Опубликовать».');
    }
  }
  /* any other text from an editor becomes a draft for approval */
  const p = C.parseChannelPost(editorText(text));
  if (!p || !p.title) return say(chat, 'Не понял текст. Первый абзац - заголовок, дальше текст новости.');
  const d = { id: 'u' + sha(text + chat).slice(0, 10), title: p.title, mark: p.mark, body: p.body, tags: p.tags, source: { name: newsName(), url: '' }, by: nameOf(u), createdAt: Date.now() };
  state.drafts = state.drafts.filter(x => x.id !== d.id);
  state.drafts.unshift(d);
  const n = await sendForApproval(d);
  if (!(d.msgs || []).some(([c]) => String(c) === String(chat))) await say(chat, 'Черновик отправлен на одобрение (' + n + ' редакторам).');
}

async function taskBot() {
  if (!TOKEN) return log('bot: no TELEGRAM_BOT_TOKEN, skipped');
  if (!state.fixCardPaste) {
    for (const p of site.posts.filter(x => x.kind === 'news' && /^🆕 Новость на одобрение|^📝 Новость от редактора/.test(x.title))) { op({ op: 'remove', id: p.id }); log('removed post made from a pasted card: ' + p.id); }
    state.fixCardPaste = true; stateDirty = true;
  }
  if (state.cmds !== 3) {
    await tg('setMyCommands', { commands: [{ command: 'help', description: 'Что умеет бот' }, { command: 'status', description: 'Состояние: новости, подписчики, посещения' },
      { command: 'news', description: 'Поискать новости сейчас' }, { command: 'delete', description: 'Снять новость с сайта' }, { command: 'pause', description: 'Автопостинг новостей на паузу (для владельца)' }, { command: 'resume', description: 'Включить автопостинг снова (для владельца)' }, { command: 'visits', description: 'Посещения сайта (для владельца)' }, { command: 'editors', description: 'Редакторы (для владельца)' }] }).catch(e => log('commands', e.message));
    state.cmds = 3; stateDirty = true;
  }
  let n = 0;
  for (let round = 0; round < 10; round++) {
    const ups = await tg('getUpdates', { offset: state.offset, timeout: 0, limit: 100, allowed_updates: ['message', 'callback_query', 'channel_post'] });
    if (!ups.length) break;
    for (const up of ups) {
      state.offset = up.update_id + 1; stateDirty = true; n++;
      try {
        if (up.callback_query) await onCallback(up.callback_query);
        else if (up.channel_post) await onChannelPost(up.channel_post);
        else if (up.message && up.message.chat && up.message.chat.type === 'private' && up.message.from && !up.message.from.is_bot) await onPrivate(up.message);
      } catch (e) { log('update', up.update_id, e.message); }
    }
  }
  if ((state.cardsV || 0) < 3) {                                   /* cards already sent get the current look */
    for (const d of state.drafts) await refreshCards(d);
    state.cardsV = 3; stateDirty = true;
  }
  if ((state.reformat || 0) < 3) {
    for (const [mid, pid] of Object.entries(state.posted || {})) {
      const post = site.posts.find(p => p.id === pid);
      if (!post) continue;
      const msg = S.tgMessage(post);
      await tg('editMessageText', Object.assign({ chat_id: NEWS_CHANNEL, message_id: Number(mid), text: str(msg.text, 4096), disable_web_page_preview: true }, msg.entities.length ? { entities: msg.entities } : {}))
        .then(() => log('reformatted channel post', mid)).catch(e => log('reformat', mid, e.message));
    }
    state.reformat = 3; stateDirty = true;
  }
  if (!state.unsentSeeded) {
    /* items the bot approved before it could post to the channel (published before this check existed) */
    const posted = new Set(Object.values(state.posted || {}));
    for (const p of site.posts) if (/^[nu][0-9a-f]{10}$/.test(p.id) && !posted.has(p.id) && p.date === today()) state.unsent.push({ id: p.id, at: Date.now(), msgs: [] });
    state.unsentSeeded = true; stateDirty = true;
  }
  if ((state.unsent || []).length) await retryUnsent();
  for (const d of state.drafts) if (!(d.msgs || []).length && approvers().length) { await sendForApproval(d); stateDirty = true; }   /* cards that did not get through */
  /* drafts nobody answered in three days are dropped */
  const old = state.drafts.filter(d => Date.now() - (d.createdAt || 0) > 3 * 86400000);
  for (const d of old) await refreshCards(d, '⌛ Не дождалась одобрения за три дня');
  if (old.length) { state.drafts = state.drafts.filter(d => !old.includes(d)); stateDirty = true; }
  log('bot: ' + n + ' updates, ' + approvers().length + ' editors, ' + state.drafts.length + ' drafts');
}

/* ---------------- news search ---------------- */
/* Claude reads the candidates as an editor would and keeps only what matters for the channel */
const NEWS_PICK = 'Ты выпускающий редактор русскоязычного Telegram-канала New Europe News: Европа, США и рынок криптовалют. Из списка кандидатов отбери самое важное из происходящего.\n' +
  'Подходит.\nЕвропа: политика европейских стран и ЕС, выборы, партии, правительства и коалиции; миграция, границы и убежище; война России и Украины и безопасность Европы, НАТО и оборона; энергетика, экономика, налоги и цены, которые затрагивают европейцев; демография и семья; суверенитет и споры с Брюсселем.\n' +
  'США: решения президента и Белого дома, Конгресс, Верховный суд, выборы и партии, внешняя политика и отношения с Европой, Россией, Украиной и Китаем, пошлины и торговля, ФРС и ставки, крупные сдвиги на рынках, миграция и граница.\n' +
  'Криптовалюты: заметное движение курса биткоина и эфира (новые максимумы, рост или падение на несколько процентов за сутки), притоки и оттоки биржевых фондов (ETF), регулирование (SEC, MiCA, законы о стейблкоинах, запреты и налоги), решения государств, центробанков, крупных банков и фондов о покупке, хранении или запрете криптовалют, крупные взломы, банкротства бирж, суды и аресты.\n' +
  'Мир: крупные события с прямым влиянием на Европу и США (Китай, Турция, Ближний Восток).\n' +
  'Не подходит (шум): спорт, шоу-бизнес и знаменитости, погода без катастрофы, бытовая и местная криминальная хроника без политического значения, мелкие корпоративные и технологические новости, «человеческие истории», мнения, колонки и разборы, анонсы, прямые трансляции и подборки; ' +
  'в криптовалютах - реклама и обзоры токенов и альткоинов, прогнозы вида «аналитик считает, что биткоин может достичь...», технический анализ графиков, мелкие листинги, партнёрства и пресс-релизы; повторы одного и того же события (оставь одну, самую содержательную) и то, что уже опубликовано.\n' +
  'score: 10 - главная новость дня, 8-9 - важное событие, 6-7 - заметное и интересное читателям канала, ниже 6 - не публиковать. Ставь выше то, что важнее для читателя. Криптовалютных новостей за раз не больше двух, только самые значимые.';
/* when the Claude API account runs out of credit, the owner hears it from the bot once a day */
async function aiTrouble(e) {
  if (!/credit balance|billing|insufficient/i.test(e && e.message || '')) return;
  if (state.aiOut === today()) return;
  state.aiOut = today(); stateDirty = true;
  for (const o of Object.values(state.users).filter(x => x.role === 'owner'))
    await say(o.id, '⚠️ На счёте Claude API закончились кредиты. Пока его не пополнить, бот не ищет и не пишет новости, не переводит сайт и не подбирает цитаты.\n\nПополнить: https://platform.claude.com/settings/billing').catch(() => {});
}
async function pickNews(items, want) {
  if (!items.length || !want) return [];
  const minScore = (CFG.news && CFG.news.minScore) || 7;
  const recent = site.posts.filter(p => p.kind === 'news').sort((a, b) => String(b.date).localeCompare(String(a.date))).slice(0, 30).map(p => '- ' + p.title);
  const list = items.map((it, i) => i + '. [' + it.feed + '] ' + it.title + (it.text ? ' - ' + str(it.text, 200) : ''));
  try {
    const t = await S.claude(NEWS_PICK + '\n\nУже опубликовано недавно:\n' + (recent.join('\n') || '-') + '\n\nКандидаты:\n' + list.join('\n') +
      '\n\nВерни только JSON-массив подходящих, по убыванию важности: [{"i":номер,"score":0-10}].', 6000, 'pick');
    const a = t.indexOf('['), b = t.lastIndexOf(']');
    const arr = JSON.parse(t.slice(a, b + 1));
    const out = [], used = new Set();
    for (const x of arr) {
      const i = Number(x.i);
      if (!items[i] || used.has(i) || Number(x.score) < minScore) continue;
      used.add(i); out.push(items[i]);
      log('pick', x.score, items[i].feed, str(items[i].title, 90));
    }
    return out.slice(0, want);
  } catch (e) {
    log('pick failed (' + e.message + '), nothing sent this time');
    await aiTrouble(e);
    return null;
  }
}
/* the feed gives one or two sentences; the article page gives the facts for a fuller write-up */
function ldBody(o, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 5) return '';
  if (Array.isArray(o)) { for (const x of o) { const b = ldBody(x, depth + 1); if (b) return b; } return ''; }
  if (typeof o.articleBody === 'string' && o.articleBody.length > 300) return o.articleBody;
  for (const k of ['@graph', 'mainEntity', 'mainEntityOfPage', 'hasPart']) if (o[k]) { const b = ldBody(o[k], depth + 1); if (b) return b; }
  return '';
}
const unHtml = t => String(t).replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#39;|&apos;|&rsquo;|&lsquo;/g, "'").replace(/&ldquo;|&rdquo;/g, '"').replace(/&mdash;|&ndash;/g, '-').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/\s+/g, ' ').trim();
const BOILER = /cookie|subscribe|newsletter|sign up|log in|javascript|all rights reserved|©|advertis|read more|follow us|download the app|this article was|disclaimer|not investment advice/i;
async function articleText(url) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': FEED_HEADERS['User-Agent'], 'Accept': 'text/html,application/xhtml+xml' }, redirect: 'follow', signal: AbortSignal.timeout(20000) });
    if (!r.ok) return '';
    const html = (await r.text()).slice(0, 4e6);
    for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
      try { const b = ldBody(JSON.parse(m[1])); if (b) return unHtml(b).slice(0, 12000); } catch (e) { /* not JSON */ }
    }
    let h = html.replace(/<(script|style|noscript|svg|nav|header|footer|aside|form|figure|figcaption|button)\b[\s\S]*?<\/\1>/gi, ' ');
    const art = /<article\b[\s\S]*?<\/article>/i.exec(h);
    if (art && art[0].length > 3000) h = art[0];
    const seen = new Set(), ps = [];
    for (const m of h.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)) {
      const t = unHtml(m[1]);
      if (t.length < 60 || BOILER.test(t) || seen.has(t)) continue;
      seen.add(t); ps.push(t);
    }
    return ps.join('\n\n').slice(0, 12000);
  } catch (e) { return ''; }
}
/* some publishers refuse requests that do not look like a feed reader */
const FEED_HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; EhreUndTreueSite/1.0; +' + (SITE_URL || 'https://neweuropeworld.duckdns.org') + ')', 'Accept': 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.5' };
async function taskFeeds() {
  for (const feed of (CFG.news && CFG.news.feeds) || []) {
    try { const r = await fetch(feed.url, { headers: FEED_HEADERS, signal: AbortSignal.timeout(20000) }); log('feed', feed.name, r.status, r.ok ? S.feedItems(await r.text()).length + ' items' : ''); }
    catch (e) { log('feed', feed.name, e.message); }
  }
}
/* the search can be paused: "enabled" in config.json, or /pause and /resume in the bot, which has the last word */
const newsOn = () => typeof state.newsOn === 'boolean' ? state.newsOn : !(CFG.news && CFG.news.enabled === false);
async function taskNews() {
  const cfg = CFG.news || {};
  if (!TOKEN || !AI) return log('news: needs TELEGRAM_BOT_TOKEN and ANTHROPIC_API_KEY, skipped');
  if (!newsOn() && !state.forceNews && !TASKS.has('newsnow')) return log('news: paused');
  if (!approvers().length) return log('news: nobody to approve yet (the owner has to write /start to the bot)');
  const every = Math.max(10, cfg.intervalMinutes || 60) * 60000;
  if (TASKS.has('newsnow')) state.forceNews = true;
  const forced = !!state.forceNews;
  if (!forced && cfg.activeHours) {
    const h = Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: cfg.activeHours.tz || 'Europe/Vienna' }).format(new Date()));
    const { from = 8, to = 23 } = cfg.activeHours;
    if (h < from || h >= to) return log('news: outside ' + from + ':00-' + to + ':00 (' + (cfg.activeHours.tz || 'Europe/Vienna') + '), next search in the morning');
  }
  if (!forced && Date.now() - (state.lastNews || 0) < every - 5 * 60000) return;
  state.forceNews = false; state.lastNews = Date.now(); stateDirty = true;
  const day = today();
  if (state.auto.day !== day) state.auto = { day, found: 0 };
  const left = Math.max(0, (cfg.dailyLimit || 10) - state.auto.found);
  if (!left) return log('news: daily limit reached');
  const seen = new Set(state.seen), kw = (cfg.keywords || []).map(k => k.toLowerCase()), fresh = [], taken = new Set();
  for (const feed of cfg.feeds || []) {
    try {
      let r = await fetch(feed.url, { headers: FEED_HEADERS, signal: AbortSignal.timeout(20000) });
      if (r.status === 406) r = await fetch(feed.url, { headers: { 'User-Agent': FEED_HEADERS['User-Agent'] }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) { log('feed', feed.name, r.status); continue; }
      for (const it of S.feedItems(await r.text())) {
        if (seen.has(it.link) || taken.has(it.link)) continue;
        const age = Date.now() - (Date.parse(it.date) || Date.now());
        const hay = (it.title + ' ' + it.text).toLowerCase();
        /* off-topic and old items are skipped for good; the rest stay candidates until Claude has looked at them */
        if (age > 36 * 3600000 || (!feed.anyTopic && kw.length && !kw.some(k => hay.includes(k)))) { seen.add(it.link); continue; }
        taken.add(it.link);
        fresh.push(Object.assign({ feed: feed.name }, it));
      }
    } catch (e) { log('feed', feed.name, e.message); }
  }
  /* every source gets its turn in the pool, so busy crypto and US feeds do not crowd out the rest */
  const byFeed = {};
  for (const it of fresh) (byFeed[it.feed] = byFeed[it.feed] || []).push(it);
  for (const k in byFeed) byFeed[k].sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));
  const pool = [], cap = cfg.pickPool || 60;
  for (let r = 0; pool.length < cap; r++) {
    let any = false;
    for (const k in byFeed) if (byFeed[k][r] && pool.length < cap) { pool.push(byFeed[k][r]); any = true; }
    if (!any) break;
  }
  const want = Math.min(TASKS.has('newsnow') ? 1 : cfg.maxPerRun || 3, left);
  const picked = await pickNews(pool, want);
  /* a failed pick (API down, no credit) leaves the candidates for the next run */
  if (picked) for (const it of pool) seen.add(it.link);
  state.seen = Array.from(seen);
  if (!picked) return log('news: ' + fresh.length + ' fresh, kept for the next run');
  let added = 0;
  for (const it of picked) {
    try {
      const full = await articleText(it.link);
      log('article', it.feed, full ? full.length + ' chars' : 'feed text only');
      const f = await S.formatNews(it.title + '\n\n' + (it.text || '') + (full ? '\n\nТекст статьи:\n' + full : '') + '\n\nИздание: ' + it.feed);
      log('drafted: ' + f.body.length + ' paragraphs, ' + f.body.join(' ').length + ' chars | ' + str(f.title, 90));
      const d = { id: 'n' + sha(it.link).slice(0, 10), title: f.title, mark: f.mark, body: f.body, tags: [], source: { name: f.source_name || it.feed, url: it.link }, createdAt: Date.now() };
      if (site.posts.some(p => p.id === d.id) || state.drafts.some(x => x.id === d.id)) continue;
      state.drafts.unshift(d);
      await sendForApproval(d);
      state.auto.found++; added++;
    } catch (e) { log('format', e.message); }
  }
  log('news: ' + fresh.length + ' fresh, ' + pool.length + ' looked at, ' + picked.length + ' worth it, ' + added + ' sent for approval, ' + (left - added) + ' left today');
}

/* a news item already on the site goes back to the editors as a card (task redraft=<id>), reformatted in the current style */
async function taskRedraft(id) {
  const p = site.posts.find(x => x.id === id && x.kind === 'news');
  if (!p) return log('redraft: no news ' + id);
  let f = { mark: p.mark, title: p.title, body: p.body || [] };
  if (AI) {
    try { const r = await S.formatNews(p.title + '\n\n' + (p.body || []).join('\n\n') + '\n\nИздание: ' + ((p.source && p.source.name) || '')); f = { mark: r.mark || p.mark, title: r.title, body: r.body }; }
    catch (e) { log('redraft format', e.message); }
  }
  const d = { id: p.id, title: f.title, mark: f.mark, body: f.body, tags: p.tags || [], source: p.source, createdAt: Date.now() };
  state.drafts = state.drafts.filter(x => x.id !== d.id);
  state.drafts.unshift(d);
  stateDirty = true;
  log('redraft: sent to ' + await sendForApproval(d) + ' editors');
}

/* ---------------- big posts from the other channels become articles ---------------- */
function tmeText(h) {
  h = String(h).replace(/<i class="emoji"[^>]*>(?:<b>)?([\s\S]*?)(?:<\/b>)?<\/i>/g, '$1')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<(b|strong)>([\s\S]*?)<\/\1>/gi, '**$2**').replace(/<(i|em)>([\s\S]*?)<\/\1>/gi, '*$2*')
    .replace(/<a [^>]*>([\s\S]*?)<\/a>/gi, '$1').replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(+n)).replace(/&amp;/g, '&');
  return h;
}
function tmePosts(html) {
  const out = [];
  for (const b of html.split('tgme_widget_message_wrap').slice(1)) {
    const id = /data-post="(\w+)\/(\d+)"/.exec(b);
    if (!id) continue;
    const tx = /<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(b);
    const ph = /tgme_widget_message_photo_wrap[^"]*"[^>]*background-image:url\('([^']+)'\)/.exec(b);
    const vt = /tgme_widget_message_video_thumb[^"]*"[^>]*background-image:url\('([^']+)'\)/.exec(b);          /* a post with a film: its still */
    const dt = /<time[^>]*datetime="([^"]+)"/.exec(b);
    out.push({ user: id[1], id: Number(id[2]), fwd: /tgme_widget_message_forwarded_from/.test(b), text: tx ? tmeText(tx[1]) : '', photo: ph ? ph[1] : vt ? vt[1] : '', still: !ph && !!vt, date: dt ? dt[1].slice(0, 10) : today() });
  }
  return out;
}
const plainOf = s => String(s).replace(/\*+/g, '').trim();
const keyOf = s => plainOf(s).toLowerCase().replace(/[^a-zа-яё0-9]+/gi, '').slice(0, 60);
/* all parts of a series carry the same headline, so an article is known by its headline and part line together */
const artKey = p => keyOf(p.title) + '|' + keyOf(p.series || '');
const PART_LINE = /^(?:Часть\s+\d+|(?:Перв|Втор|Треть|Четв[её]рт|Пят|Финальн|Заключительн|Последн)\S*\s+часть|Эпилог|Пролог)(?![а-яё])/i;
const partNumber = t => { const m = /часть\s+(\d+)/i.exec(t || ''); if (m) return Number(m[1]); const w = [/^перв/i, /^втор/i, /^треть/i, /^четв/i, /^пят/i].findIndex(r => r.test(t || '')); return w >= 0 ? w + 1 : /^(финальн|заключительн|последн|эпилог)/i.test(t || '') ? 999 : 0; };
function articleOf(m, chName) {
  const sig = /𝕹𝖊𝖜|𝕰𝖍𝖗𝖊|𝕸𝖊𝖒𝖊|𝕰𝖝𝖙𝖗𝖊𝖒𝖆|^⚜️\s*$|^🤎\s*$/;
  const tags = [], paras = [];
  for (const block of m.text.split(/\n\s*\n/)) {
    const lines = [];
    for (const raw of block.split('\n')) {
      const l = raw.trim();
      if (!l || sig.test(l) || /^https?:\/\/t\.me\/[\w/]+$/.test(l)) continue;
      if (/^(#[\wА-Яа-яЁё]+\s*)+$/.test(plainOf(l))) { tags.push(...plainOf(l).split(/\s+/).map(t => t.replace(/^#/, '')).filter(Boolean)); continue; }
      lines.push(l);
    }
    let p = lines.join(' ').replace(/\s+/g, ' ').trim();
    if ((p.match(/\*\*/g) || []).length % 2) p = p.replace(/\*\*/g, '');
    if (((p.replace(/\*\*/g, '')).match(/\*/g) || []).length % 2) p = p.replace(/(^|[^*])\*(?!\*)/g, '$1');
    if (p) paras.push(p);
  }
  if (paras.length < 2) return null;
  let title = plainOf(paras.shift());
  if (title.length > 160) { const s1 = /^(.{20,150}?[.!?])\s/.exec(title); paras.unshift(title); title = s1 ? s1[1] : title.slice(0, 140).replace(/\s+\S*$/, '') + '…'; }
  const fm = /^((?:\p{Regional_Indicator}{2}|[\u{1F300}-\u{1FAFF}\u2600-\u27BF]\uFE0F?)+)\s*/u.exec(title);
  const mark = fm ? fm[1] : '';
  if (fm) title = title.slice(fm[0].length);
  return { id: 'tg-' + m.user.toLowerCase().slice(0, 14) + '-' + m.id, kind: 'article', date: m.date, title: str(title.replace(/\.$/, ''), 400), mark, body: paras.slice(0, 200).map(x => str(x, 20000)),
    tags: tags.slice(0, 8).map(t => str(t, 60)), link: 'https://t.me/' + m.user + '/' + m.id, series: '' };
}
/* site articles are plain text: no Telegram bold/italic stars; a "Часть N. ..." line becomes the series label */
function cleanArticle(a) {
  const o = JSON.parse(JSON.stringify(a));
  o.body = (o.body || []).map(x => plainOf(x).replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (!o.series && o.body.length > 1 && PART_LINE.test(o.body[0]) && o.body[0].length < 200) o.series = o.body.shift().replace(/\.$/, '');
  /* other ways the channels write it: "HEADLINE:" with "Subtitle? Часть 1: ..." under it, or "Headline, часть 1" in one line */
  const caps = o.title === o.title.toUpperCase();
  if (!o.series && /:$/.test(o.title) && o.body.length > 2 && o.body[0].length < 220) o.title += ' ' + o.body.shift();
  const pt = !o.series && /^(.{8,}?)[\s,.:-]*\s\(?(часть\s+\d+)\)?\s*(?:[:.]\s*(.*))?$/i.exec(o.title);
  if (pt) { o.title = pt[1].trim(); o.series = pt[2] + (pt[3] ? '. ' + pt[3] : ''); }
  if (caps) o.title = o.title.toUpperCase();
  const sm = /^(часть\s+\d+)\s*[:.]?\s*(.*)$/i.exec(o.series || '');
  if (sm) { const rest = sm[2] === sm[2].toUpperCase() ? sm[2].toLowerCase() : sm[2]; o.series = 'Часть ' + sm[1].replace(/\D+/g, '') + (rest ? '. ' + rest[0].toUpperCase() + rest.slice(1) : ''); }
  return o;
}
const newFiles = new Map();
function keepFile(rel, buf) { newFiles.set(rel, buf); const f = path.join(REPO, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, buf); }
/* a smaller picture looks worse than the drawing the site puts in its place */
const COVER_MIN = 300;
function jpegSize(b) {
  for (let i = 2; i < b.length - 9;) {
    if (b[i] !== 0xff || b[i + 1] === 0xff) { i++; continue; }
    const m = b[i + 1];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
    i += (m >= 0xd0 && m <= 0xd9) || m === 1 ? 2 : 2 + b.readUInt16BE(i + 2);
  }
  return [0, 0];
}
async function saveCover(url, name) {
  if (!/^https:\/\/[\w.-]*(telesco\.pe|cdn-telegram\.org)\//.test(url)) return '';
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!r.ok) return '';
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 4 * 1024 * 1024 || !(buf[0] === 0xff && buf[1] === 0xd8)) return '';
    const [w, h] = jpegSize(buf);
    if (Math.min(w, h) < COVER_MIN) { log('cover: ' + name + ' is too small, ' + w + 'x' + h); return ''; }
    log('cover: ' + name + ' ' + w + 'x' + h);
    keepFile('media/tg/' + name + '.jpg', buf);
    return '/media/tg/' + name + '.jpg';
  } catch (e) { return ''; }
}
async function tmePage(user, before) {
  const r = await fetch(TME + '/s/' + user + (before ? '?before=' + before : ''), { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; EhreUndTreueSite/1.0)', 'Accept-Language': 'ru' }, signal: AbortSignal.timeout(20000) });
  return r.ok ? tmePosts(await r.text()).filter(m => m.user.toLowerCase() === user.toLowerCase()) : [];
}
/* audit=<pages>: which long posts of the article channels are not on the site yet; changes nothing */
async function taskAudit(pages) {
  const ci = CFG.channelImport || {}, letters = s => plainOf(s).toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/g, '');
  const arts = site.posts.filter(p => p.kind === 'article').map(p => ({ id: p.id, k: artKey(p), t: letters((p.body || []).join(' ')) }));
  for (const user of ci.articles || []) {
    let before = 0, n = 0, oldest = '-';
    const long = [];
    for (let i = 0; i < pages; i++) {
      const posts = await tmePage(user, before).catch(e => { log('audit', user, e.message); return []; });
      if (!posts.length) break;
      const low = Math.min(...posts.map(x => x.id));
      if (before && low >= before) break;
      before = low; n += posts.length; oldest = posts[0].date;
      long.push(...posts.filter(m => plainOf(m.text).length >= (ci.minChars || 1200)));
      await sleep(400);
    }
    log('audit: ' + user + ': ' + n + ' posts back to ' + oldest + ' (#' + before + '), long ones: ' + long.length);
    for (const m of long.sort((a, b) => b.id - a.id)) {
      const a0 = articleOf(m, user), a = a0 && cleanArticle(a0), t = letters(m.text), at = f => t.slice(Math.floor(t.length * f), Math.floor(t.length * f) + 50);
      const on = arts.find(x => (a && x.k === artKey(a)) || [0.35, 0.55, 0.75].some(f => x.t.includes(at(f))));
      log('audit: #' + m.id + ' ' + m.date + (m.fwd ? ' forwarded' : '') + ' ' + plainOf(m.text).length + ' ' + (on ? '= ' + on.id : 'NOT ON THE SITE') + ' | ' + str(a ? a.title + (a.series ? ' / ' + a.series : '') : plainOf(m.text).replace(/\s+/g, ' '), 130));
    }
  }
}
/* What never becomes an article by itself. Claude translates every article into six languages and the site is open to everyone;
   Claude's usage policy, GitHub's rules and Austrian law all forbid hatred of peoples and praise of Nazism. */
const SCREEN = 'Проверь пост из Telegram-канала перед автоматическим переносом на открытый сайт. Есть ли в нём хотя бы одно из этого:\n' +
  '1) вражда, презрение или обвинения в адрес людей из-за народности, расы, веры, происхождения, пола или ориентации, в том числе когда вина отдельных людей приписывается их народу;\n' +
  '2) теории заговора о евреях или другом народе, отрицание или преуменьшение Холокоста и других преступлений;\n' +
  '3) похвала, оправдание или романтизация национал-социализма, Гитлера, вермахта, СС и их деятелей, расовые программы и призывы к такой политике;\n' +
  '4) призывы к насилию.\n' +
  'Нейтральный рассказ об истории, искусстве, войне или идеологиях, критика политики и вероучений, спор о демографии и миграции без вражды к людям нарушением не считаются.\n' +
  'Верни только JSON: {"ok":true,"why":""}. Если нарушение есть: ok=false, а в why одна короткая фраза по-русски, что именно.';
async function screen(a) {
  const v = jsonOf(await S.claude(SCREEN + '\n\nПост:\n' + str([a.title, a.series].concat(a.body).filter(Boolean).join('\n\n'), 12000), 2000, 'screen'));
  if (typeof v.ok !== 'boolean') throw new Error('no verdict in the answer');
  return v.ok ? '' : str(v.why || 'не прошёл проверку', 200);
}
async function taskImport() {
  const ci = CFG.channelImport || {};
  if (!KEY || ci.enabled === false) return log('import: needs the bot token (for the saved position), skipped');
  if (Date.now() - (state.lastImport || 0) < (ci.everyMinutes || 30) * 60000 - 120000 && !TASKS.has('importnow') && !Array.from(TASKS).some(t => t.startsWith('importpost='))) return;
  state.lastImport = Date.now(); stateDirty = true;
  state.chImport = state.chImport || {};
  if ((state.articlesClean || 0) < 1) {                      /* articles imported before the clean-up existed */
    for (const p of site.posts.filter(p => p.kind === 'article' && /^tg-/.test(p.id))) {
      const c = cleanArticle(p);
      if (JSON.stringify(c.body) !== JSON.stringify(p.body) || c.series !== p.series) { delete c.i18n; op({ op: 'add', post: c }); log('import: cleaned ' + p.id); }
    }
    state.articlesClean = 1; stateDirty = true;
  }
  const known = new Set(site.posts.map(artKey));
  let added = 0;
  const page = tmePage;
  const take = async (m, user) => {
    const chName = (((site.site && site.site.channels) || []).find(c => (c.link || '').toLowerCase().endsWith('/' + user.toLowerCase())) || {}).name || user;
    const a0 = articleOf(m, chName), a = a0 && cleanArticle(a0);
    if (!a || site.posts.some(p => p.id === a.id) || known.has(artKey(a))) return null;
    const why = await screen(a);
    if (why) {
      log('import: ' + user + ' #' + m.id + ' stays in Telegram, it did not pass the check');
      for (const o of owners()) await say(o.id, 'Пост «' + str(a.title, 120) + '» (' + a.link + ') не перенесён на сайт.\nПричина: ' + why).catch(() => {});
      known.add(artKey(a));
      return null;
    }
    if (m.photo) { const c = await saveCover(m.photo, user.toLowerCase() + '-' + m.id); if (c) { a.cover = c; a.alt = ''; } }
    op({ op: 'add', post: a });
    known.add(artKey(a)); added++;
    log('import: article from ' + user + ' #' + m.id + ': ' + str(a.title, 70) + (a.series ? ' / ' + str(a.series, 60) : ''));
    return a;
  };
  /* a series must not start from the middle: when part 2 or the last part arrives, the earlier ones are looked up in the channel */
  const complete = async (a, m, user) => {
    const n = partNumber(a.series);
    if (n < 2) return;
    const have = () => new Set(site.posts.filter(p => p.kind === 'article' && keyOf(p.title) === keyOf(a.title)).map(p => partNumber(p.series)));
    const need = () => { const h = have(); for (let i = 1; i < (n === 999 ? 2 : n); i++) if (!h.has(i)) return true; return false; };
    let before = m.id;
    for (let i = 0; i < (ci.lookBackPages || 6) && need(); i++) {
      const posts = await page(user, before).catch(() => []);
      if (!posts.length) break;
      for (const x of posts) if (!x.fwd && keyOf(String(x.text).split('\n')[0]).includes(keyOf(a.title).slice(0, 40))) await take(x, user);
      const low = Math.min(...posts.map(x => x.id));
      if (low >= before) break;
      before = low;
    }
  };
  /* one named post: importpost=<channel>/<number> */
  for (const t of TASKS) {
    const w = /^importpost=(\w+)\/(\d+)$/.exec(t);
    if (!w) continue;
    const m = (await page(w[1], Number(w[2]) + 1).catch(e => { log('import', w[1], e.message); return []; })).find(x => x.id === Number(w[2]));
    if (!m) { log('import: post ' + w[1] + '/' + w[2] + ' not found'); continue; }
    const a = await take(m, w[1]).catch(e => { log('import: ' + w[1] + '/' + w[2] + ': ' + e.message); return null; });
    if (a) await complete(a, m, w[1]).catch(e => log('import: ' + e.message)); else log('import: ' + w[1] + '/' + w[2] + ' was not added: it is on the site already, is not an article or did not pass the check');
  }
  for (const user of ci.articles || []) {
    let posts = [];
    try { posts = await page(user); }
    catch (e) { log('import', user, e.message); continue; }
    if (!posts.length) continue;
    const last = state.chImport[user];
    const top = Math.max(...posts.map(m => m.id));
    if (last == null) { state.chImport[user] = top; log('import: ' + user + ' starts after post ' + top); continue; }   /* history stays as it is on the site */
    for (const m of posts.filter(m => m.id > last).sort((a, b) => a.id - b.id)) {
      const k = 'import|' + user + '|' + m.id, f = (state.fails || {})[k];
      if (!m.fwd && plainOf(m.text).length >= (ci.minChars || 1200) && !(f && f.n > RETRY_HOURS.length)) {
        if (resting(k)) break;                                                   /* the check could not be made: this post waits, and the later ones after it */
        try { const a = await take(m, user); if (a) { state.newArts = (state.newArts || []).concat({ id: a.id, at: Date.now() }).slice(-20); await complete(a, m, user); } noteDone(k); }
        catch (e) { noteFail(k, e); log('import: ' + user + ' #' + m.id + ' waits: ' + e.message); await aiTrouble(e); break; }
      }
      state.chImport[user] = Math.max(state.chImport[user], m.id);
    }
  }
  log('import: ' + added + ' new articles');
}

/* the owner hears of a new article when its page is really online, not when it is only saved: GitHub Pages needs a couple of minutes */
async function taskTell() {
  const list = state.newArts || [];
  if (!KEY || !SITE_URL || !list.length) return;
  let urls = {};
  try { urls = JSON.parse(fs.readFileSync(path.join(REPO, 'assets', 'urls.json'), 'utf8')).ru || {}; } catch (e) { return; }
  const wait = [];
  for (const w of list) {
    const p = site.posts.find(x => x.id === w.id), u = urls['a:' + w.id];
    if (!p) continue;                                                             /* taken off the site in the meantime */
    const r = u ? await fetch(SITE_URL + u, { method: 'HEAD', signal: AbortSignal.timeout(20000) }).catch(() => null) : null, on = !!(r && r.ok);
    if (!on && Date.now() - w.at < 3 * 3600000) { wait.push(w); continue; }
    const name = p.title + (p.series ? '\n' + p.series : '');
    for (const o of owners()) await say(o.id, on ? '📄 На сайте новая статья:\n\n' + name + '\n\n' + SITE_URL + u : '⚠️ Статья «' + name + '» сохранена, но её страница не открывается уже 3 часа.', { disable_web_page_preview: !on }).catch(() => {});
    log('import: ' + (on ? 'the owner knows that ' + w.id + ' is online' : 'the page of ' + w.id + ' is not online after 3 hours'));
  }
  if (wait.length !== list.length) { state.newArts = wait; stateDirty = true; }
}

/* ---------------- quotes and pictures: a little of each every day ---------------- */
/* jobs that run at fixed hours, Vienna time; state[name] remembers how many were done today */
function daySlot(name, hours) {
  const tz = (CFG.news && CFG.news.activeHours && CFG.news.activeHours.tz) || 'Europe/Vienna';
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: 'numeric', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date()).map(x => [x.type, x.value]));
  const day = p.year + '-' + p.month + '-' + p.day;
  if (!state[name] || state[name].day !== day) state[name] = { day, done: 0 };
  return { s: state[name], key: name + '|' + day + '|' + state[name].done, due: hours.filter(h => Number(p.hour) >= h).length > state[name].done };
}
const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const jsonOf = t => { const a = t.indexOf('{'), b = t.lastIndexOf('}'); if (a < 0 || b < a) throw new Error('no JSON in the answer'); return JSON.parse(t.slice(a, b + 1)); };
const undo = (kind, id) => ({ reply_markup: { inline_keyboard: [[{ text: '🗑 Убрать с сайта', callback_data: 'R:' + kind + ':' + id }]] } });
const owners = () => Object.values(state.users).filter(x => x.role === 'owner' && !x.blocked);

/* The quotation is chosen from the author's page in Wikiquote, so its text and source are real;
   Claude only picks one, gives the Russian wording and names the source. */
const QUOTE_RULES = 'Ты редактор сайта Ehre und Treue (философия, античность, история Европы, искусство). Ниже подлинные цитаты одного автора из Wikiquote с указанием источника. Выбери одну для раздела «Цитаты» и подготовь к публикации.\n' +
  'Как выбирать: ёмкая, понятная без контекста, о чести, долге, воле, мужестве, времени, смерти, свободе, судьбе, красоте, искусстве, истории, Европе, вере или познании. Не бери обрывки, реплики из диалога, злободневное и то, что унижает народ, расу, веру или женщин.\n' +
  '- n: номер выбранной цитаты. Если ни одна не подходит, верни {"n":0}.\n' +
  '- quote_ru: устоявшийся русский перевод именно этой цитаты, если он есть, иначе точный перевод; целиком, без сокращений и добавлений; в «ёлочках».\n' +
  '- quote_en: пустая строка, если цитата в списке на английском. Если она на латыни или другом языке, её английский перевод: из пояснений в скобках, если он там есть, иначе точный.\n' +
  '- source_ru, source_en: произведение и место в нём по данным ниже, например «Наедине с собой», книга IV, запись 17. Ничего не придумывай: если место не указано, назови только произведение.\n' +
  '- title_ru, title_en: 2-3 слова заглавными буквами в форме «О ВРЕМЕНИ», «ON TIME». mark: одно эмодзи по теме. tag: одно слово по-английски (philosophy, history, war, art, poetry).\n' +
  '- tr: та же цитата на uk (украинский), isv (межславянский, латиница с č, š, ž, ě), de, fr, it. Если автор писал на этом языке, дай его подлинный текст; если есть известный перевод, возьми его; иначе переведи точно и грамотно. q: цитата без кавычек, s: источник, t: заголовок, a: имя автора, всё на этом языке.\n' +
  '- Тире везде короткое: « - ».\n' +
  'Верни только JSON: {"n":1,"quote_ru":"","quote_en":"","source_ru":"","title_ru":"","source_en":"","title_en":"","mark":"","tag":"","tr":{"uk":{"q":"","s":"","t":"","a":""},"isv":{"q":"","s":"","t":"","a":""},"de":{"q":"","s":"","t":"","a":""},"fr":{"q":"","s":"","t":"","a":""},"it":{"q":"","s":"","t":"","a":""}}}.';
/* house style: a short dash, and the full stop after the closing quotation mark */
const QUOTE_MARKS = { ru: ['«', '»', 1], uk: ['«', '»', 1], it: ['«', '»', 1], fr: ['« ', ' »', 1], de: ['„', '“', 0], isv: ['„', '“', 0], en: ['“', '”', 0] };
const shortDash = s => String(s || '').replace(/\s+[—–]\s+/g, ' - ').replace(/\s+/g, ' ').trim();
function quoted(text, l) {
  const [a, b, outside] = QUOTE_MARKS[l], t = shortDash(text).replace(/^[«"“„‚\s]+|[»"”“‘\s]+$/g, '').trim();
  return outside ? (/[^.]\.$/.test(t) ? a + t.slice(0, -1) + b + '.' : a + t + b + (/[!?…]$|\.\.\.$/.test(t) ? '' : '.')) : a + t + (/[.!?…]$/.test(t) ? '' : '.') + b;
}
/* titles of works inside a source: the marks of its language */
const marked = (s, l) => String(s || '').replace(/[«„“"]\s*([^«»„“”"]+?)\s*[»“”"]/g, (m, t) => QUOTE_MARKS[l][0] + t + QUOTE_MARKS[l][1]);
/* Wikiquote gives some authors in Latin or Greek letters, with the translation below */
const isEnglish = t => (String(t || '').match(/\b(?:the|of|and|to|is|are|that|which|for|with|not|it|who|he|his|we|you|in|be|by)\b/gi) || []).length >= Math.max(2, String(t || '').split(/\s+/).length * 0.15);
async function taskQuotes() {
  const qc = CFG.quotes || {};
  if (!AI || qc.enabled === false) return;
  const slot = daySlot('quotes', qc.hours || [11, 19]);
  if (!TASKS.has('quotenow') && (!slot.due || resting(slot.key))) return;
  if (!KEY) return log('quotes: needs the bot token for the schedule, skipped');
  const have = site.posts.filter(p => p.kind === 'quote'), bodies = new Set(have.map(p => keyOf((p.body || [])[0] || '')));
  /* every author gets a turn before anyone comes back */
  let used = state.quoteAuthors || [];
  const latest = new Set(have.slice().sort((a, b) => String(b.date).localeCompare(String(a.date))).slice(0, 7).map(p => p.author));
  const free = () => Object.keys(AUTHORS).filter(a => !used.includes(a) && !latest.has(AUTHORS[a]));
  if (free().length < 5) used = used.slice(-10);
  let asked = 0;
  for (const page of shuffle(free()).slice(0, 8)) {
    let list = [];
    try { list = CULT.quoteCandidates(await CULT.wikiquotePage(page)).filter(q => !have.some(p => p.id === quoteId(page, q.text))); }
    catch (e) { log('quotes: ' + page + ': ' + e.message); continue; }
    used.push(page);
    if (list.length < 3) { log('quotes: too few on the page of ' + page + ' (' + list.length + ')'); continue; }
    list = shuffle(list).slice(0, 30);
    try {
      const v = jsonOf(await S.claude(QUOTE_RULES + '\n\nАвтор: ' + AUTHORS[page] + ' (' + page + ')\n\n' +
        list.map((q, i) => (i + 1) + '. [' + str(q.where.join(' / '), 160) + '] ' + q.text + (q.notes.length ? '\n   (' + str(q.notes.join('; '), 260) + ')' : '')).join('\n'), 6000, 'quote'));
      const q = list[Number(v.n) - 1];
      if (!q) { log('quotes: nothing suitable from ' + page); if (++asked >= 3) break; continue; }
      const ru = quoted(v.quote_ru, 'ru'), fits = t => t.length > q.text.length * 0.45 && t.length < q.text.length * 2.2;
      if (!/[а-яё]/i.test(ru) || !fits(ru)) throw new Error('the Russian text does not match the original');
      if (bodies.has(keyOf(ru))) { log('quotes: already on the site: ' + page); if (++asked >= 3) break; continue; }
      const post = { id: quoteId(page, q.text), kind: 'quote', date: today(), mark: str(v.mark, 8), title: str(String(v.title_ru || '').toUpperCase(), 80), body: [str(ru, 3000)], author: AUTHORS[page], source: str(shortDash(v.source_ru), 200),
        tags: ['quotes', str(String(v.tag || 'philosophy').toLowerCase().replace(/[^a-z]/g, ''), 30) || 'philosophy'] };
      /* the English version is the text of the source itself, not a translation of the translation, unless the source is in another language */
      const h = S.trHash(S.trSource(post)), tr = v.tr || {}, en = isEnglish(q.text) ? '“' + q.text + '”' : isEnglish(v.quote_en) ? quoted(v.quote_en, 'en') : '';
      post.i18n = {};
      if (en && v.title_en && v.source_en) post.i18n.en = { _h: h, title: str(String(v.title_en).toUpperCase(), 80), body: [str(en, 3000)], author: page.replace(/ of France$/, ''), source: str(shortDash(v.source_en), 200) };
      for (const l of ['uk', 'isv', 'de', 'fr', 'it']) {
        const t = tr[l] || {}, body = t.q ? quoted(t.q, l) : '';
        if (fits(body) && t.t && t.a && (t.s || !post.source)) post.i18n[l] = { _h: h, title: str(String(t.t).toUpperCase(), 80), body: [str(body, 3000)], author: str(t.a, 120), source: str(marked(shortDash(t.s), l), 200) };
      }
      op({ op: 'add', post });
      state.quoteAuthors = used.slice(-200); slot.s.done++; stateDirty = true; noteDone(slot.key);
      log('quotes: published ' + page + ' / ' + str(q.text, 70));
      for (const o of owners()) await say(o.id, '📜 На сайте новая цитата:\n\n' + post.mark + ' ' + post.title + '\n' + ru + '\n- ' + post.author + ', ' + post.source, undo('q', post.id)).catch(() => {});
      return;
    } catch (e) { log('quotes: ' + page + ': ' + e.message); await aiTrouble(e); if (NO_CREDIT.test(e.message)) return; if (++asked >= 3) break; }
  }
  state.quoteAuthors = used.slice(-200); stateDirty = true;
  noteFail(slot.key);
  log('quotes: nothing published this time');
}
const quoteId = (page, text) => 'q-' + sha(page + text).slice(0, 10);

/* Pictures for the gallery: public-domain works from Wikimedia Commons that fit the look of the channels. Claude sees each one. */
const PICTURE_TAGS = ['art', 'history', 'war', 'science', 'economics', 'philosophy', 'death', 'family', 'crisis', 'law', 'empire', 'myth', 'architecture', 'faith', 'beauty', 'politics', 'thoughts'];
async function lookAt(p, buf, style) {
  return jsonOf(await S.claude([
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: buf.toString('base64') } },
    { type: 'text', text: 'Ты отбираешь картины, скульптуру и гравюры для галереи сайта Ehre und Treue. Стиль сайта: ' + style + '\n' +
      'Сведения о файле из Wikimedia Commons:\nФайл: ' + p.title + '\nНазвание: ' + (p.name || '-') + '\nАвтор: ' + (p.artist || '-') + '\nДата: ' + (p.date || '-') + '\nОписание: ' + (p.about || '-') + '\n\n' +
      '- score: от 0 до 10, насколько изображение красиво само по себе и подходит стилю. Ставь 0-3, если это любительский снимок, музейный зал, рама, карта, герб, текст, монета, марка, чертёж, плохая репродукция, откровенная эротика, кровавая сцена, символика и деятели XX века.\n' +
      '- alt: подпись по-русски до 120 знаков. Для известного произведения: автор, «название», год, например: Каспар Давид Фридрих, «Странник над морем тумана», около 1818. Бери автора, название и год только из сведений выше. Если их нет, просто опиши, что изображено.\n' +
      '- tags: от одного до четырёх из списка: ' + PICTURE_TAGS.join(', ') + '.\n' +
      'Верни только JSON: {"score":0,"alt":"","tags":[]}.' },
  ], 3000, 'look'));
}
/* engravings weigh a lot: the runner has ImageMagick, without it the file stays as it is */
function lighter(buf) {
  if (buf.length < 300 * 1024) return buf;
  const a = path.join(require('os').tmpdir(), 'pic-' + process.pid + '.jpg'), b = a.replace('.jpg', '-s.jpg');
  try {
    fs.writeFileSync(a, buf);
    execFileSync('convert', [a, '-resize', '900x1000>', '-strip', '-interlace', 'Plane', '-sampling-factor', '4:2:0', '-quality', '76', b], { stdio: 'ignore', timeout: 30000 });
    const small = fs.readFileSync(b);
    return small.length > 10000 && small.length < buf.length ? small : buf;
  } catch (e) { return buf; } finally { fs.rmSync(a, { force: true }); fs.rmSync(b, { force: true }); }
}
async function taskImages() {
  const ic = CFG.images || {};
  if (!AI || ic.enabled === false) return;
  const slot = daySlot('images', ic.hours || [10, 17]);
  if (!TASKS.has('imagenow') && (!slot.due || resting(slot.key))) return;
  if (!KEY) return log('images: needs the bot token for the schedule, skipped');
  const lib = site.library || [];
  if (lib.length >= (ic.maxInGallery || 500)) return log('images: the gallery is full');
  const seen = new Set(state.imgSeen || []), known = new Set(lib.map(e => e.source).filter(Boolean)), names = new Set(lib.map(e => keyOf(e.alt)));
  const mark = p => sha(p.page).slice(0, 12);
  let looked = 0;
  const finish = () => { state.imgSeen = Array.from(seen).slice(-1500); stateDirty = true; };
  for (const q of shuffle(ic.queries || []).slice(0, 4)) {
    let found = [];
    try { const all = await CULT.searchPictures(q); found = all.filter(p => !seen.has(mark(p)) && !known.has(p.page)); found.why = all.why; }
    catch (e) { log('images: ' + q + ': ' + e.message); continue; }
    log('images: ' + q + ': ' + found.length + ' fit' + (found.why ? ' of ' + found.why : ''));
    for (const p of shuffle(found.slice(0, 15)).slice(0, 4)) {
      if (looked >= (ic.maxChecks || 10)) break;
      looked++; seen.add(mark(p));
      try {
        const buf = lighter(await CULT.download(p.url)), v = await lookAt(p, buf, ic.style || ''), score = Number(v.score) || 0, alt = str(plainOf(v.alt || '').replace(/\.$/, ''), 160);
        log('images: ' + score + ' ' + str(p.title, 80));
        if (score < (ic.minScore || 8) || alt.length < 8 || names.has(keyOf(alt))) continue;
        const key = sha(buf).slice(0, 16), src = '/media/commons/' + key + '.jpg';
        keepFile('media/commons/' + key + '.jpg', buf);
        op({ op: 'image', item: { src, alt, tags: (Array.isArray(v.tags) ? v.tags : []).map(x => String(x).toLowerCase()).filter(x => PICTURE_TAGS.includes(x)).slice(0, 4), w: p.w, h: p.h, credit: 'Wikimedia Commons, Public domain', source: p.page, added: new Date().toISOString() } });
        slot.s.done++; noteDone(slot.key); finish();
        log('images: added ' + alt);
        for (const o of owners()) await tg('sendPhoto', Object.assign({ chat_id: o.id, photo: p.url, caption: '🖼 В галерее новое изображение:\n\n' + alt + '\n\nWikimedia Commons, общественное достояние' }, undo('i', key)))
          .catch(() => say(o.id, '🖼 В галерее новое изображение:\n\n' + alt + '\n' + p.page, undo('i', key)).catch(() => {}));
        return;
      } catch (e) { log('images: ' + str(p.title, 60) + ': ' + e.message); await aiTrouble(e); if (NO_CREDIT.test(e.message)) return finish(); }
    }
  }
  finish(); noteFail(slot.key);
  log('images: nothing good enough this time, looked at ' + looked);
}

/* ---------------- channel statistics ---------------- */
async function taskChannels() {
  /* in combined runs (for example from an external timer every 10 minutes) the figures are refreshed every 3 hours */
  const every = Math.max(1, (CFG.channelStats && CFG.channelStats.refreshHours) || 3) * 3600000;
  if (KEY && TASKS.size > 1 && !TASKS.has('channelsnow') && Date.now() - (state.lastChannels || 0) < every - 5 * 60000) return;
  if (KEY) { state.lastChannels = Date.now(); stateDirty = true; }
  const data = {};
  let changed = 0;
  for (const ch of (site.site && site.site.channels) || []) {
    const m = /t\.me\/(?:s\/)?([A-Za-z0-9_]{4,64})/.exec(ch.link || '');
    if (!m) continue;
    const user = m[1], opts = { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; EhreUndTreueSite/1.0)', 'Accept-Language': 'en' }, signal: AbortSignal.timeout(20000) };
    let subs = null, last = null;
    try { const r = await fetch(TME + '/' + user, opts); if (r.ok) subs = C.parseSubs(await r.text()); } catch (e) { log('t.me', user, e.message); }
    if (subs == null && TOKEN) { try { subs = await tg('getChatMemberCount', { chat_id: '@' + user }); } catch (e) {} }
    try { const r = await fetch(TME + '/s/' + user, Object.assign({}, opts, { signal: AbortSignal.timeout(20000) })); if (r.ok) last = C.parseLast(await r.text(), user); } catch (e) {}
    const v = {};
    if (subs && subs !== ch.subs) { v.subs = subs; changed++; }
    if (last && JSON.stringify(last) !== JSON.stringify(ch.last || null)) { v.last = last; changed++; }
    if (Object.keys(v).length) { v.checked = Date.now(); data[ch.link] = v; }
    log('channel', user, subs, last ? last.date : '-');
    await sleep(1200);
  }
  if (changed) op({ op: 'channels', data });
  log('channels: ' + changed + ' changes');
}

/* ---------------- translations ---------------- */
async function translatePost(p, l) {
  const keys = ['title', 'lede', 'series', 'author', 'subtitle'];
  if (p.kind === 'quote') keys.push('source');
  if (p.cover) keys.push('alt');
  const segs = [];
  /* the parts of a series share one headline: take it from a part that is already translated, so it reads the same everywhere */
  const twin = p.kind === 'article' && site.posts.find(x => x !== p && x.title === p.title && x.i18n && x.i18n[l] && x.i18n[l].title && x.i18n[l]._h === S.trHash(S.trSource(x)));
  for (const k of keys) if (typeof p[k] === 'string' && p[k].trim() && !(twin && k === 'title')) segs.push([k, p[k]]);
  if (p.kind === 'news' && p.source && /[А-Яа-яЁё]/.test(p.source.name || '')) segs.push(['srcName', p.source.name]);
  (p.body || []).forEach((x, i) => { if (String(x).trim()) segs.push(['body.' + i, x]); });
  const r = await S.trStrings(l, segs.map(s => s[1]));
  const t = { _h: S.trHash(S.trSource(p)) };
  if (twin) t.title = twin.i18n[l].title;
  if (p.body && p.body.length) t.body = p.body.slice();
  segs.forEach((s, i) => { if (s[0].startsWith('body.')) t.body[Number(s[0].slice(5))] = r[i]; else t[s[0]] = r[i]; });
  return t;
}
async function translateChapter(c, l) {
  const segs = [];
  for (const k of ['title', 'sub', 'partLabel', 'partTitle', 'partSub']) if (typeof c[k] === 'string' && c[k].trim()) segs.push([k, c[k]]);
  if (c.epigraph) for (const k of ['motto', 'text', 'by']) if (typeof c.epigraph[k] === 'string' && c.epigraph[k].trim()) segs.push(['epigraph.' + k, c.epigraph[k]]);
  (c.blocks || []).forEach((b, i) => segs.push(['b.' + i, b.x]));
  const r = await S.trStrings(l, segs.map(s => s[1]));
  const t = { _h: S.trHash(S.chapSource(c)), blocks: (c.blocks || []).map(b => b.x) };
  segs.forEach((s, i) => {
    if (s[0].startsWith('b.')) t.blocks[Number(s[0].slice(2))] = r[i];
    else if (s[0].startsWith('epigraph.')) { t.epigraph = t.epigraph || {}; t.epigraph[s[0].slice(9)] = r[i]; }
    else t[s[0]] = r[i];
  });
  const lost = (c.blocks || []).filter((b, i) => (String(b.x).match(/\[\^\d+\]/g) || []).length !== (String(t.blocks[i]).match(/\[\^\d+\]/g) || []).length).length;
  if (lost) log('translate: footnote markers differ in ' + lost + ' blocks of "' + c.title + '" (' + l + ')');
  return t;
}
async function taskTranslate() {
  if (!AI) return log('translate: no ANTHROPIC_API_KEY, skipped');
  const all = trWaiting(), todo = all.filter(j => !resting(trKey(j)));
  /* new posts first, then the captions of pictures, then the book one language at a time */
  const turn = j => ['post', 'img', 'chapter'].indexOf(j.type);
  todo.sort((a, b) => turn(a) - turn(b) || TR_ORDER.indexOf(a.lang) - TR_ORDER.indexOf(b.lang) || (a.n || 0) - (b.n || 0));
  let done = 0, down = 0;
  for (const j of todo) {
    if (Date.now() - T0 > TR_BUDGET_MS) break;
    const p = site.posts.find(x => x.id === j.id), k = trKey(j);
    if (!p && j.type !== 'img') continue;
    try {
      if (j.type === 'img') { const left = captionsLeft(j.lang).slice(0, 40), r = await S.trStrings(j.lang, left); op({ op: 'captions', lang: j.lang, items: left.map((x, i) => [x, r[i]]) }); }
      else if (j.type === 'post') op({ op: 'i18n', id: p.id, lang: j.lang, t: await translatePost(p, j.lang) });
      else op({ op: 'i18n', id: p.id, lang: j.lang, n: j.n, t: await translateChapter(p.chapters[j.n], j.lang) });
      done++; noteDone(k);
    } catch (e) {
      noteFail(k, e); log('translate', j.type, j.id, j.lang, j.n == null ? '' : j.n, e.message);
      await aiTrouble(e);
      if (NO_CREDIT.test(e.message) || (e.code !== 'ai_format' && ++down >= 3)) break;          /* the service itself is down: no point in going on */
    }
  }
  const wait = all.filter(j => resting(trKey(j))).length;
  log('translate: ' + done + ' done, ' + (all.length - done) + ' left' + (wait ? ' (' + wait + ' wait after a failure)' : ''));
}

/* ---------------- commit and push ---------------- */
function git(...a) { return execFileSync('git', a, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
function describe() {
  const k = {};
  for (const o of ops) k[o.op] = (k[o.op] || 0) + 1;
  const parts = [];
  const kinds = {};
  for (const o of ops) if (o.op === 'add') kinds[o.post.kind] = (kinds[o.post.kind] || 0) + 1;
  if (kinds.news) parts.push('новости: ' + kinds.news);
  if (kinds.article) parts.push('статьи: ' + kinds.article);
  if (kinds.quote) parts.push('цитаты: ' + kinds.quote);
  if (k.remove) parts.push('снято: ' + k.remove);
  if (k.channels) parts.push('данные каналов');
  if (k.image) parts.push('картинки: ' + k.image);
  if (k.imageremove) parts.push('картинки убраны: ' + k.imageremove);
  if (k.i18n || k.captions) parts.push('переводы: ' + ((k.i18n || 0) + (k.captions || 0)));
  if (k.seo) parts.push('заголовки для поиска: ' + k.seo);
  return 'Автоматика: ' + (parts.join(', ') || 'состояние бота');
}
const SEO_FILE = path.join(HERE, 'pages', 'seo.json');
/* pages for search engines (see pages.js); a failure there must never hold back the news */
function buildPages() {
  try {
    const r = require('./pages.js').build({ repo: REPO, base: SITE_URL, indexNowKey: (CFG.seo || {}).indexNowKey, log });
    if (KEY && (CFG.seo || {}).indexNow) {
      state.ping = Array.from(new Set((state.ping || []).concat(r.changed, r.removed))).slice(-5000);
      state.pingAt = Date.now(); stateDirty = true;
    }
    return r.add.concat(fs.existsSync(SEO_FILE) ? ['automation/pages/seo.json'] : []);
  } catch (e) { log('pages failed: ' + (e.stack || e.message).split('\n').slice(0, 2).join(' ')); return []; }
}
/* IndexNow tells Bing, Yandex, Seznam and Naver about new and changed pages; Google reads sitemap.xml by itself */
async function taskPing() {
  const sc = CFG.seo || {};
  if (!sc.indexNow || !sc.indexNowKey || !SITE_URL) return;
  let list = state.ping || [];
  if (TASKS.has('pingall')) list = Array.from(fs.readFileSync(path.join(REPO, 'sitemap.xml'), 'utf8').matchAll(/<loc>([^<]+)<\/loc>/g), m => m[1]);
  else if (!KEY || !list.length || Date.now() - (state.pingAt || 0) < Number(process.env.PING_DELAY_MS || 4 * 60000)) return;        /* GitHub Pages needs a couple of minutes to publish */
  const host = new URL(SITE_URL).host;
  try {
    /* the engines read this file to check that the site is ours, so it has to be online first */
    const kf = await fetch((process.env.INDEXNOW_KEYFILE || SITE_URL + '/' + sc.indexNowKey + '.txt'), { signal: AbortSignal.timeout(20000) }), kt = kf.ok ? (await kf.text()).trim() : '';
    if (kt !== sc.indexNowKey) return log('indexnow: the key file is not online yet (' + kf.status + '), next time');
    const r = await fetch(process.env.INDEXNOW_URL || 'https://api.indexnow.org/indexnow', { method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8' }, signal: AbortSignal.timeout(20000),
      body: JSON.stringify({ host, key: sc.indexNowKey, keyLocation: SITE_URL + '/' + sc.indexNowKey + '.txt', urlList: list.slice(0, 5000) }) });
    log('indexnow: ' + list.length + ' addresses, answer ' + r.status + (r.ok ? '' : ' ' + (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300)));
    if (r.ok || r.status === 422) { state.ping = []; state.pingFails = 0; }
    else if ((state.pingFails = (state.pingFails || 0) + 1) > 20) { state.ping = []; state.pingFails = 0; }
  } catch (e) { log('indexnow: ' + e.message); }
  stateDirty = true;
}
/* headlines in the channel are written in capitals; search results need short ordinary titles */
async function taskSeo() {
  if (!AI) return;
  const seo = JSON.parse(fs.readFileSync(SEO_FILE, 'utf8'));
  const todo = site.posts.filter(p => p.kind === 'article' && (p.body || []).length && !seo[p.id] && !resting('seo|' + p.id)).slice(0, 2);
  for (const p of todo) {
    try {
      const t = await S.claude('Ты редактор сайта Ehre und Treue. Напиши заголовок и описание этой статьи для результатов поиска на семи языках.\n' +
        'Правила:\n- t: заголовок до 65 знаков, обычными буквами (не капсом), с именами собственными с большой буквы и ключевыми словами темы в начале. Если статья - часть серии, закончи его точкой и номером части («Часть 2», «Финальная часть»). Без названия сайта и без эмодзи.\n' +
        '- d: описание, 110-155 знаков, одно-два законченных предложения о содержании статьи. Только то, что есть в тексте, без рекламных слов и призывов.\n' +
        '- Языки: ru, uk, isv (межславянский, латиница: č, š, ž, ě), en, de, fr, it. В каждом языке свои кавычки и грамматика.\n' +
        'Верни только JSON: {"ru":{"t":"","d":""},"uk":{"t":"","d":""},"isv":{"t":"","d":""},"en":{"t":"","d":""},"de":{"t":"","d":""},"fr":{"t":"","d":""},"it":{"t":"","d":""}}.\n\n' +
        'Заголовок: ' + p.title + (p.series ? '\nСерия: ' + p.series : '') + '\n\n' + str((p.body || []).join('\n\n'), 5000), 8000);
      const j = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)), r = {};
      for (const l of ['ru', 'uk', 'isv', 'en', 'de', 'fr', 'it']) {
        const x = j[l] || {}, tt = plainOf(x.t || '').replace(/\s+/g, ' ').trim(), d = plainOf(x.d || '').replace(/\s+/g, ' ').trim();
        if (tt.length >= 10 && tt.length <= 110) r[l] = d.length >= 60 && d.length <= 220 ? { t: tt, d } : { t: tt };
      }
      if (!r.ru) throw new Error('no usable title in the answer');
      op({ op: 'seo', id: p.id, t: r }); noteDone('seo|' + p.id); log('seo: titles for ' + p.id);
    } catch (e) { noteFail('seo|' + p.id, e); log('seo ' + p.id + ': ' + e.message); await aiTrouble(e); if (NO_CREDIT.test(e.message)) return; }
  }
}
async function commit() {
  if (!ops.length && !stateDirty) return log('nothing to save');
  for (let attempt = 1; attempt <= 4; attempt++) {
    let extra = [];
    if (ops.length) { writeSite(site); extra = buildPages(); }
    if (stateDirty) saveState();
    if (NO_GIT) return log('saved locally (NO_GIT): ' + describe());
    try {
      const files = ['app/index.html'].concat(fs.existsSync(STATE_FILE) ? [path.relative(REPO, STATE_FILE)] : [], ['media/tg', 'media/commons'].filter(d => fs.existsSync(path.join(REPO, d))));
      for (const f of extra) if (!files.includes(f) && (fs.existsSync(path.join(REPO, f)) || git('ls-files', '--', f).trim())) files.push(f);
      git('add', '-A', '--', ...files);
      if (!git('status', '--porcelain', '--', ...files).trim()) return log('no changes');
      git('commit', '-q', '-m', describe());
      git('push', '-q', 'origin', 'HEAD:main');
      if (ops.length) git('push', '-q', '-f', 'origin', 'HEAD:gh-pages');
      return log('pushed: ' + describe());
    } catch (e) {
      log('push attempt ' + attempt + ' failed (' + String((e.stderr || e.message || '')).trim().split('\n').slice(-2).join(' ').slice(0, 300) + '), replaying on the newest version');
      await sleep(3000 * attempt);
      git('fetch', '-q', 'origin', 'main');
      git('reset', '-q', '--hard', 'origin/main');
      site = readSite();
      for (const [f, buf] of newFiles) { fs.mkdirSync(path.dirname(path.join(REPO, f)), { recursive: true }); fs.writeFileSync(path.join(REPO, f), buf); }          /* the reset has dropped the new pictures */
      for (const o of ops) applyOp(site, o);
    }
  }
  throw new Error('could not push after 4 attempts');
}

(async () => {
  log('tasks: ' + Array.from(TASKS).join(', ') + ' | bot ' + (TOKEN ? 'on' : 'off') + ', Claude ' + (AI ? 'on' : 'off'));
  const run = async (name, fn) => { if (!TASKS.has(name)) return; try { await fn(); } catch (e) { log(name + ' failed: ' + e.message); } };
  await taskPing().catch(e => log('indexnow: ' + e.message));
  await taskTell().catch(e => log('import: ' + e.message));
  await run('feeds', taskFeeds);
  await run('visitscheck', async () => { const t = await visitsText(); log('visits: ' + (/Посетители сайта/.test(t) && !/\?/.test(t) ? 'GoatCounter answers, the bot can show the figures' : 'no figures: ' + t.split('\n')[0])); });          /* the log is public: no numbers here */
  await run('channels', taskChannels);
  await run('bot', taskBot);
  await run('news', taskNews);
  await run('import', taskImport);
  await run('quotes', taskQuotes);
  await run('images', taskImages);
  for (const t of TASKS) if (/^audit=\d+$/.test(t)) await run(t, () => taskAudit(Number(t.slice(6))));
  for (const t of TASKS) if (/^posts=\w+(\/\d+)?$/.test(t)) await run(t, async () => {          /* what the public page of a channel gives for its last posts, and what the import makes of them */
    const w = /^posts=(\w+)(?:\/(\d+))?$/.exec(t), r = await fetch(TME + '/s/' + w[1] + (w[2] ? '?before=' + w[2] : ''), { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; EhreUndTreueSite/1.0)', 'Accept-Language': 'ru' }, signal: AbortSignal.timeout(20000) }), h = await r.text();
    const seen = tmePosts(h), min = (CFG.channelImport || {}).minChars || 1200;
    log('posts: ' + w[1] + ' answers ' + r.status + ', ' + h.length + ' characters; the import has read up to #' + ((state.chImport || {})[w[1]] || '-'));
    for (const b of h.split('tgme_widget_message_wrap').slice(1)) {
      const id = (/data-post="\w+\/(\d+)"/.exec(b) || [])[1], m = seen.find(x => String(x.id) === id) || { text: '' };
      const kinds = Array.from(new Set((b.match(/tgme_widget_message_(?:photo_wrap|video_wrap|video_player|document|poll|roundvideo_player|voice_player|sticker_wrap|link_preview|forwarded_from|grouped|unsupported\w*|reply)|message_media_not_supported\w*|js-message_\w+|blockquote|tg-spoiler/g) || []).map(x => x.replace('tgme_widget_message_', ''))));
      log('posts: #' + id + ' ' + ((/datetime="([^"]+)"/.exec(b) || [])[1] || '') + ' read ' + plainOf(m.text).length + ' of ' + b.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').length + (plainOf(m.text).length >= min ? ' LONG' : '') + ' [' + kinds.join(' ') + '] ' + str(plainOf(m.text).replace(/\s+/g, ' '), 90));
    }
  });
  for (const t of TASKS) if (/^peek=\w+\/\d+-\d+$/.test(t)) await run(t, async () => {          /* single posts by number: shows what exists although the page of the channel does not list it */
    const w = /^peek=(\w+)\/(\d+)-(\d+)$/.exec(t);
    for (let i = Number(w[2]); i <= Math.min(Number(w[3]), Number(w[2]) + 40); i++) {
      const h = await (await fetch(TME + '/' + w[1] + '/' + i + '?embed=1&mode=tme', { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; EhreUndTreueSite/1.0)', 'Accept-Language': 'ru' }, signal: AbortSignal.timeout(20000) })).text();
      const m = tmePosts('tgme_widget_message_wrap' + h).find(x => x.id === i), body = h.slice(Math.max(0, h.indexOf('<body'))).replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      log('peek: #' + i + ' ' + ((/datetime="([^"]+)"/.exec(h) || [])[1] || '-') + ' read ' + plainOf((m || {}).text || '').length + ' | ' + str(body, 170));
      await sleep(300);
    }
  });
  for (const t of TASKS) if (/^show=\w+\/\d+$/.test(t)) await run(t, async () => {          /* the text of one public post, for reading before importpost */
    const [user, id] = t.slice(5).split('/'), m = (await tmePage(user, Number(id) + 1)).find(x => x.id === Number(id));
    for (const l of (m ? plainOf(m.text) : 'not found').split('\n').filter(x => x.trim())) log('show ' + user + '/' + id + ' ' + l.trim());
  });
  for (const t of TASKS) if (t.startsWith('pics=')) await run(t, async () => {          /* free pictures on Wikimedia Commons for a cover: pics=<words>|<words> */
    for (const q of decodeURIComponent(t.slice(5)).split('|')) {
      const r = await CULT.searchPictures(q); log('pics: ' + q + ': ' + r.length + ' free of ' + r.why);
      for (const p of r.slice(0, 14)) log('P|' + [p.title, p.w + 'x' + p.h, str(p.artist, 50), str(p.date, 24), str(p.about.replace(/\s+/g, ' '), 90)].join('|'));
    }
  });
  for (const t of TASKS) if (/^coverfrom=[\w-]+\/./.test(t)) await run(t, async () => {          /* one of them becomes the cover: coverfrom=<article id>/<file name on Commons> */
    const w = /^coverfrom=([\w-]+)\/(.+)$/.exec(t), file = decodeURIComponent(w[2]), p = site.posts.find(x => x.id === w[1] && x.kind === 'article'), one = p && (await CULT.searchPictures('intitle:"' + file.replace(/\.\w+$/, '').replace(/"/g, ' ') + '"')).find(x => x.title === file.replace(/\.\w+$/, ''));
    if (!one) return log('cover: ' + (p ? 'no free picture with this name: ' + file : 'no such article: ' + w[1]));
    const buf = lighter(await CULT.download(one.url)), src = '/media/commons/' + sha(buf).slice(0, 16) + '.jpg';
    keepFile(src.slice(1), buf); op({ op: 'add', post: Object.assign({}, p, { cover: src, alt: '' }) });
    log('cover: ' + p.id + ' has ' + one.title + ' (' + one.license + ', ' + one.page + ')');
  });
  for (const t of TASKS) if (/^cover=\w+\/\d+$/.test(t)) await run(t, async () => {          /* the picture of a post for an article that has none: cover=<channel>/<number> */
    const w = /^cover=(\w+)\/(\d+)$/.exec(t), m = (await tmePage(w[1], Number(w[2]) + 1)).find(x => x.id === Number(w[2])), p = site.posts.find(x => String(x.link || '').toLowerCase().endsWith('/' + w[1].toLowerCase() + '/' + w[2]));
    if (!p || !m || !m.photo) return log('cover: ' + w[1] + '/' + w[2] + ': ' + (!p ? 'no such article' : !m ? 'no such post' : 'the post has no picture'));
    const c = await saveCover(m.photo, w[1].toLowerCase() + '-' + w[2]);
    if (c) { op({ op: 'add', post: Object.assign({}, p, { cover: c, alt: '' }) }); log('cover: ' + p.id + (m.still ? ' has a still of the film' : ' has the picture of the post')); }
  });
  for (const t of TASKS) if (/^live=[\w\/.-]*$/.test(t)) await run(t, async () => {          /* is a page of the site the same as in the repository: live=stati/ */
    const u = '/' + t.slice(5).replace(/^\/+/, ''), f = path.join(REPO, u, u.endsWith('/') ? 'index.html' : ''), r = await fetch(SITE_URL + u, { signal: AbortSignal.timeout(20000) }), x = await r.text();
    log('live: ' + u + ' ' + r.status + ', ' + (fs.existsSync(f) && x === fs.readFileSync(f, 'utf8') ? 'the newest version' : 'differs from the repository') + ', published ' + (r.headers.get('last-modified') || '-') + ', in the cache for ' + (r.headers.get('age') || 0) + ' s' +
      (/class="hero-latest"/.test(x) ? ', newest article: ' + plainOf(/class="hero-latest"[^>]*>([\s\S]*?)<\/a>/.exec(x)[1].replace(/<br>/g, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ') : ''));
  });
  for (const t of TASKS) if (t.startsWith('redraft=')) await run(t, () => taskRedraft(t.slice(8)));
  for (const t of TASKS) if (t.startsWith('audiofind=')) await run(t, () => require('./music.js').find(decodeURIComponent(t.slice(10)), log));
  for (const t of TASKS) if (t.startsWith('audioget=')) await run(t, () => require('./music.js').get(decodeURIComponent(t.slice(9)), log));
  await run('audiolive', () => require('./music.js').live(SITE_URL, log));
  for (const t of TASKS) if (t.startsWith('wikiscore=')) await run(t, () => require('./music.js').scores(decodeURIComponent(t.slice(10)), log));
  await run('translate', taskTranslate);
  if (TASKS.has('translate')) await taskSeo().catch(e => log('seo: ' + e.message));
  await commit();
})().catch(e => { console.error(e.message); process.exit(1); });
