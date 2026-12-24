'use strict';
/* Members, Telegram sign-in, news approval by editors in Telegram, channel statistics.
   Everything here talks to Telegram through one bot (TELEGRAM_BOT_TOKEN), polled with getUpdates.
   The core server passes in what this module needs (storage, Telegram, publishing), see init(). */
const crypto = require('crypto');
const path = require('path');

const ROLES = ['member', 'editor', 'owner'];
const LOGIN_TTL = 5 * 60 * 1000;

let X = null;                    /* helpers from server.js */
let users = {};                  /* tg id -> { id, username, name, role, blocked, created, last } */
let auto = { day: '', found: 0 };/* daily counter of auto-found news */
const logins = new Map();        /* sha(nonce) -> pending sign-in */
const sentTexts = new Set();     /* hashes of texts the bot posted itself, so channel_post echoes are not imported again */
const BOT = { username: process.env.TELEGRAM_BOT_USERNAME || '', offset: 0, running: false, ok: false, error: '' };

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const OWNER_IDS = new Set((process.env.OWNER_TELEGRAM_ID || '').split(',').map(s => s.trim()).filter(Boolean));
const OWNER_NAME = (process.env.OWNER_TELEGRAM_USERNAME || '').replace(/^@/, '').trim().toLowerCase();

function init(helpers) {
  X = helpers;
  users = X.readJSON(path.join(X.DATA, 'users.json'), { users: {} }).users || {};
  auto = X.readJSON(path.join(X.DATA, 'autopost.json'), auto);
}
const saveUsers = () => X.writeJSON(path.join(X.DATA, 'users.json'), { users });
const saveAuto = () => X.writeJSON(path.join(X.DATA, 'autopost.json'), auto);

/* ---------- roles ---------- */
function roleOf(uid) {
  if (uid === 'password') return 'owner';                    /* break-glass login with the owner password */
  const u = users[uid];
  if (!u || u.blocked) return null;
  if (OWNER_IDS.has(String(u.id))) return 'owner';
  return ROLES.includes(u.role) ? u.role : 'member';
}
const atLeast = (role, need) => !!role && ROLES.indexOf(role) >= ROLES.indexOf(need);
function hasOwner() { return OWNER_IDS.size > 0 || Object.values(users).some(u => u.role === 'owner' && !u.blocked); }
function publicUser(uid) {
  if (uid === 'password') return { id: 'password', name: 'Владелец (вход по паролю)', username: '', role: 'owner' };
  const u = users[uid]; if (!u) return null;
  return { id: String(u.id), name: u.name, username: u.username || '', role: roleOf(uid) };
}
function listUsers() {
  return Object.values(users).map(u => ({ id: String(u.id), name: u.name, username: u.username || '', role: roleOf(String(u.id)) || 'member',
    blocked: !!u.blocked, created: u.created, last: u.last, fixedOwner: OWNER_IDS.has(String(u.id)) })).sort((a, b) => (b.last || 0) - (a.last || 0));
}
async function setUser(actorUid, id, patch) {
  const u = users[id];
  if (!u) throw X.fail('not_found', 'Участник не найден', 404);
  if (String(id) === String(actorUid)) throw X.fail('self', 'Свою роль менять нельзя', 400);
  if (OWNER_IDS.has(String(id)) || u.role === 'owner') throw X.fail('owner', 'Роль владельца меняется только в настройках сервера', 400);
  if (patch.role != null) { if (!['member', 'editor'].includes(patch.role)) throw X.fail('bad_role', 'Недопустимая роль', 400); u.role = patch.role; }
  if (patch.blocked != null) u.blocked = !!patch.blocked;
  await saveUsers();
  if (patch.role === 'editor') tell(u.id, 'Вам выдан доступ редактора сайта ' + host() + '. Теперь сюда будут приходить новости на одобрение, а на сайте открыта редакция.').catch(() => {});
  return listUsers().find(x => x.id === String(id));
}
async function upsertUser(from) {
  const id = String(from.id), now = Date.now();
  const u = users[id] || { id: from.id, created: now, role: 'member' };
  u.username = String(from.username || '').slice(0, 64);
  u.name = [from.first_name, from.last_name].filter(Boolean).join(' ').slice(0, 120) || (u.username ? '@' + u.username : 'Участник');
  u.last = now;
  if (!hasOwner() && OWNER_NAME && u.username.toLowerCase() === OWNER_NAME) u.role = 'owner';   /* first sign-in of the configured owner binds the account id */
  users[id] = u;
  await saveUsers();
  return id;
}
function approvers() { return Object.values(users).filter(u => atLeast(roleOf(String(u.id)), 'editor')); }

/* ---------- Telegram sign-in: site -> bot deep link -> confirm button -> site polls ---------- */
function host() { try { return new URL(X.CFG.siteUrl).host; } catch (e) { return 'сайт'; } }
function device(ua) {
  ua = String(ua || '');
  const os = /Windows/.test(ua) ? 'Windows' : /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : 'устройство';
  const br = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'браузер';
  return br + ', ' + os;
}
function loginStart(uaHash, ua) {
  if (!process.env.TELEGRAM_BOT_TOKEN) throw X.fail('tg_disabled', 'Вход через Telegram ещё не настроен', 503);
  if (!BOT.username) throw X.fail('tg_starting', 'Бот ещё запускается, попробуйте через минуту', 503);
  if (logins.size > 500) { const now = Date.now(); for (const [k, v] of logins) if (v.exp < now) logins.delete(k); if (logins.size > 500) throw X.fail('busy', 'Слишком много входов, попробуйте позже', 429); }
  const nonce = crypto.randomBytes(18).toString('base64url');
  const code = String(crypto.randomInt(1000, 10000));
  const ref = sha(nonce).slice(0, 16);
  logins.set(sha(nonce), { ref, code, ua: uaHash, dev: device(ua), exp: Date.now() + LOGIN_TTL, status: 'wait', tg: null, uid: null });
  return { url: 'https://t.me/' + BOT.username + '?start=L' + nonce, nonce, code, bot: BOT.username };
}
function loginPoll(nonce, uaHash) {
  const k = sha(String(nonce || '')), L = logins.get(k);
  if (!L || L.exp < Date.now()) { logins.delete(k); return { status: 'expired' }; }
  if (L.ua !== uaHash) return { status: 'expired' };
  if (L.status === 'ok') { logins.delete(k); return { status: 'ok', uid: L.uid }; }
  if (L.status === 'denied') { logins.delete(k); return { status: 'denied' }; }
  return { status: 'wait' };
}
const findLogin = ref => { for (const v of logins.values()) if (v.ref === ref) return v; return null; };

/* ---------- bot plumbing ---------- */
function tell(chat, text, extra) { return X.telegram('sendMessage', Object.assign({ chat_id: chat, text: String(text).slice(0, 4000), disable_web_page_preview: true }, extra || {})); }
async function onUpdate(u) {
  if (u.message && u.message.chat && u.message.chat.type === 'private') return onPrivate(u.message);
  if (u.callback_query) return onCallback(u.callback_query);
  if (u.channel_post) return onChannelPost(u.channel_post);
}
async function onPrivate(m) {
  const text = String(m.text || '').trim();
  const mm = /^\/start L([\w-]{20,40})$/.exec(text);
  if (mm) {
    const L = logins.get(sha(mm[1]));
    if (!L || L.exp < Date.now() || L.status !== 'wait') return tell(m.chat.id, 'Ссылка для входа устарела. Начните вход на сайте заново.');
    L.tg = m.from;
    return tell(m.chat.id, 'Вход на сайт ' + host() + '\n\nКод на сайте: ' + L.code + '\nУстройство: ' + L.dev +
      '\n\nСверьте код с тем, что показан на сайте. Если вход начинали не вы, нажмите «Это не я».',
      { reply_markup: { inline_keyboard: [[{ text: '✅ Войти', callback_data: 'L:ok:' + L.ref }, { text: '❌ Это не я', callback_data: 'L:no:' + L.ref }]] } });
  }
  if (/^\/start\b/.test(text) || text === '/help') {
    const r = roleOf(String(m.from.id));
    return tell(m.chat.id, 'Это бот сайта ' + host() + '. Через него участники входят на сайт' +
      (atLeast(r, 'editor') ? ', а вы как редактор получаете найденные новости на одобрение.' : '. Чтобы войти, нажмите «Войти через Telegram» на сайте.'));
  }
}
async function onCallback(q) {
  const data = String(q.data || ''), who = String(q.from.id);
  const answer = (text, alert) => X.telegram('answerCallbackQuery', { callback_query_id: q.id, text: text || '', show_alert: !!alert }).catch(() => {});
  let mm = /^L:(ok|no):([0-9a-f]{16})$/.exec(data);
  if (mm) {
    const L = findLogin(mm[2]);
    if (!L || L.exp < Date.now() || L.status !== 'wait' || !L.tg || String(L.tg.id) !== who) { await answer('Запрос на вход устарел', true); return; }
    if (mm[1] === 'ok') {
      const uid = await upsertUser(q.from);
      if (!roleOf(uid)) { L.status = 'denied'; await answer('Доступ к сайту для этого аккаунта закрыт', true); return; }
      L.status = 'ok'; L.uid = uid;
      X.audit(null, 'tg_login', publicUser(uid).name + (q.from.username ? ' @' + q.from.username : '') + ', ' + L.dev);
    } else { L.status = 'denied'; X.audit(null, 'tg_login_denied', who); }
    await answer(mm[1] === 'ok' ? 'Готово' : 'Вход отменён');
    await X.telegram('editMessageText', { chat_id: q.message.chat.id, message_id: q.message.message_id,
      text: mm[1] === 'ok' ? '✅ Вход подтверждён. Вернитесь на сайт, страница обновится сама.' : '❌ Вход отменён. Если это повторится, просто не нажимайте «Войти».' }).catch(() => {});
    return;
  }
  mm = /^D:(ok|no):([\w-]{1,40})$/.exec(data);
  if (mm) {
    if (!atLeast(roleOf(who), 'editor')) { await answer('Одобрять новости могут только редакторы', true); return; }
    const d = X.drafts().find(x => x.id === mm[2]);
    if (!d) { await answer('Эту новость уже обработали', true); return; }
    const name = publicUser(who) ? publicUser(who).name : who;
    try {
      if (mm[1] === 'ok') { await X.publishDraft(d, true); X.audit(null, 'draft_publish', d.id + ' (Telegram, ' + name + ')'); }
      else { await X.dropDraft(d.id); X.audit(null, 'draft_delete', d.id + ' (Telegram, ' + name + ')'); }
    } catch (e) { await answer('Не получилось: ' + e.message, true); return; }
    await answer(mm[1] === 'ok' ? 'Опубликовано на сайте и в канале' : 'Отклонено');
    const mark = mm[1] === 'ok' ? '✅ Опубликовал(а): ' + name : '❌ Отклонил(а): ' + name;
    for (const [chat, mid] of d.msgs || []) {
      await X.telegram('editMessageText', { chat_id: chat, message_id: mid, text: (approvalText(d) + '\n\n' + mark).slice(0, 4000), disable_web_page_preview: true }).catch(() => {});
    }
  }
}

/* ---------- approval of auto-found news ---------- */
function approvalText(d) {
  return ['🆕 Новость на одобрение', (d.mark ? d.mark + ' ' : '') + d.title, (d.body || []).join('\n\n'),
    'Источник: ' + ((d.source && d.source.name) || '') + (d.source && d.source.url ? '\n' + d.source.url : '')].filter(Boolean).join('\n\n');
}
async function sendForApproval(d) {
  const list = approvers();
  if (!list.length || !process.env.TELEGRAM_BOT_TOKEN) return false;
  const site = X.CFG.siteUrl || '';
  const row2 = /^https:\/\//.test(site) && !/example\.com/.test(site) ? [[{ text: '✏️ Править на сайте', url: site.replace(/\/$/, '') + '/#admin' }]] : [];
  const kb = { inline_keyboard: [[{ text: '✅ Опубликовать', callback_data: 'D:ok:' + d.id }, { text: '❌ Отклонить', callback_data: 'D:no:' + d.id }]].concat(row2) };
  d.msgs = [];
  for (const u of list) {
    try { const m = await tell(u.id, approvalText(d), { reply_markup: kb }); d.msgs.push([u.id, m.message_id]); }
    catch (e) { X.log('approval send', u.id, e.message); }
  }
  d.sentAt = Date.now();
  return d.msgs.length > 0;
}
/* the daily cap counts every news item the bot finds and formats */
function autoLeft() {
  const lim = Math.max(0, Number((X.CFG.news || {}).dailyLimit) || 10), day = X.today();
  if (auto.day !== day) { auto = { day, found: 0 }; }
  return Math.max(0, lim - auto.found);
}
async function autoCount(n) { autoLeft(); auto.found += n; await saveAuto(); }
function autoStatus() {
  const left = autoLeft();
  return { limit: Math.max(0, Number((X.CFG.news || {}).dailyLimit) || 10), found: auto.found, left, approval: (X.CFG.news || {}).approval || 'telegram',
    approvers: approvers().length, bot: BOT.username, botOk: BOT.ok, botError: BOT.error };
}

/* ---------- posts written straight into the news channel appear on the site ---------- */
function rememberSent(text) { sentTexts.add(sha(String(text).trim().slice(0, 500))); if (sentTexts.size > 500) sentTexts.delete(sentTexts.values().next().value); }
function parseChannelPost(text) {
  const lines = String(text).split('\n').map(l => l.trim());
  const sig = /𝕹𝖊𝖜|𝕰𝖍𝖗𝖊|^⚜️\s*$/;
  const tags = [];
  const paras = []; let cur = [];
  for (const l of lines) {
    if (!l) { if (cur.length) { paras.push(cur.join(' ')); cur = []; } continue; }
    if (sig.test(l) || /^https?:\/\/t\.me\/[\w/]+$/.test(l)) continue;      /* signature and the channel link under it */
    if (/^(#[\wА-Яа-яЁё]+\s*)+$/.test(l)) { tags.push(...l.split(/\s+/).map(t => t.replace(/^#/, '')).filter(Boolean)); continue; }
    cur.push(l);
  }
  if (cur.length) paras.push(cur.join(' '));
  if (!paras.length) return null;
  let title = paras.shift();
  const fm = /^((?:\p{Regional_Indicator}{2}|[\u{1F300}-\u{1FAFF}\u2600-\u27BF]\uFE0F?)+)\s*/u.exec(title);
  const mark = fm ? fm[1] : '';
  if (fm) title = title.slice(fm[0].length);
  return { mark, title: title.replace(/\.$/, '').slice(0, 400), body: paras.slice(0, 12), tags: tags.slice(0, 8) };
}
async function onChannelPost(m) {
  const cfg = X.CFG.telegram || {};
  if (cfg.importNewsChannel === false) return;
  const want = String((cfg.channels || {}).news || '').replace(/^@/, '').toLowerCase();
  if (!want || String(m.chat.username || '').toLowerCase() !== want) return;
  const text = m.text || m.caption || '';
  if (!text || sentTexts.has(sha(String(text).trim().slice(0, 500)))) return;
  const p = parseChannelPost(text);
  if (!p || !p.title) return;
  const url = 'https://t.me/' + m.chat.username + '/' + m.message_id;
  const id = 'tg' + m.message_id;
  const c = X.content();
  if (c.posts.some(x => x.id === id || (x.kind === 'news' && x.title === p.title))) return;
  const post = { id, kind: 'news', title: p.title, mark: p.mark, body: p.body, date: X.today(), source: { name: c.site && c.site.channels && c.site.channels[1] ? c.site.channels[1].name : 'New Europe News', url }, tags: p.tags };
  const next = await X.validateContent(Object.assign({}, c, { posts: c.posts.concat([post]) }));
  await X.saveContent(next);
  X.translateSoon();
  X.audit(null, 'channel_import', id);
}

async function botLoop() {
  if (!process.env.TELEGRAM_BOT_TOKEN || BOT.running) return;
  BOT.running = true;
  for (let i = 0; ; i++) {
    try { const me = await X.telegram('getMe', {}); BOT.username = me.username; BOT.ok = true; BOT.error = ''; break; }
    catch (e) { BOT.error = e.message; X.log('bot getMe', e.message); await sleep(Math.min(300000, 5000 * (i + 1))); }
  }
  X.log('bot @' + BOT.username + ' started');
  for (;;) {
    try {
      const ups = await X.telegram('getUpdates', { offset: BOT.offset, timeout: 50, allowed_updates: ['message', 'callback_query', 'channel_post'] }, 70000);
      BOT.ok = true; BOT.error = '';
      for (const u of ups) { BOT.offset = u.update_id + 1; await onUpdate(u).catch(e => X.log('bot update', e.message)); }
    } catch (e) {
      BOT.ok = false; BOT.error = e.message;
      const conflict = /conflict|webhook/i.test(e.message);
      if (conflict) X.log('bot: этот токен уже используется другим сервисом (webhook или второй сервер). Нужен отдельный бот для сайта.');
      await sleep(conflict ? 60000 : 5000);
    }
  }
}

/* ---------- channel statistics from public t.me pages ---------- */
const TME = (process.env.TME_BASE || 'https://t.me').replace(/\/$/, '');
function decode(s) { return String(s).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(+n)).trim(); }
function parseSubs(html) {
  const m = /tgme_page_extra"?[^>]*>\s*([\d\s\u00a0.,]+?)\s*(subscribers|members|подписчик|участник)/i.exec(html);
  return m ? Number(m[1].replace(/[^\d]/g, '')) || null : null;
}
function parseLast(html, user) {
  const blocks = html.split('tgme_widget_message_wrap').slice(1);
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    const id = /data-post="([\w]+\/\d+)"/.exec(b);
    const tx = /tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>/.exec(b);
    const dt = /<time[^>]*datetime="([^"]+)"/.exec(b);
    if (!id) continue;
    let text = tx ? decode(tx[1]) : '';
    /* drop the signature and hashtag-only lines, keep the first lines as one short paragraph */
    text = text.split('\n').map(l => l.trim()).filter(l => l && !/𝕹𝖊𝖜|𝕰𝖍𝖗𝖊|𝕸𝖊𝖒𝖊/.test(l) && !/^https?:\/\/t\.me\/[\w/]+$/.test(l) && !/^(#[\wА-Яа-яЁё]+\s*)+[^\wА-Яа-яЁё]*$/.test(l)).reduce((acc, l) => acc ? acc + (/[.!?…:;»"]$/.test(acc) ? ' ' : '. ') + l : l, '').replace(/\s+/g, ' ').trim();
    return { url: 'https://t.me/' + id[1], date: dt ? dt[1].slice(0, 10) : '', text: text.length > 220 ? text.slice(0, 217).replace(/\s+\S*$/, '') + '…' : text };
  }
  return null;
}
let refreshing = false;
async function refreshChannels() {
  if (refreshing) return { busy: true };
  refreshing = true;
  try {
    const c = X.content(), site = JSON.parse(JSON.stringify(c.site || {}));
    let changed = 0;
    for (const ch of site.channels || []) {
      const m = /t\.me\/(?:s\/)?([A-Za-z0-9_]{4,64})/.exec(ch.link || '');
      if (!m) continue;
      const user = m[1], ua = { headers: { 'User-Agent': X.CFG.userAgent || 'Mozilla/5.0', 'Accept-Language': 'en' } };
      let subs = null, last = null;
      try { const r = await X.fetchWithTimeout(TME + '/' + user, ua); if (r.ok) subs = parseSubs(await r.text()); } catch (e) { X.log('t.me', user, e.message); }
      if (subs == null && process.env.TELEGRAM_BOT_TOKEN) { try { subs = await X.telegram('getChatMemberCount', { chat_id: '@' + user }); } catch (e) {} }
      try { const r = await X.fetchWithTimeout(TME + '/s/' + user, ua); if (r.ok) last = parseLast(await r.text(), user); } catch (e) {}
      if (subs && subs !== ch.subs) { ch.subs = subs; changed++; }
      if (last && JSON.stringify(last) !== JSON.stringify(ch.last || null)) { ch.last = last; changed++; }
      ch.checked = Date.now();
      await sleep(1500);
    }
    if (changed) {
      const next = await X.validateContent(Object.assign({}, X.content(), { site: Object.assign({}, X.content().site, { channels: site.channels }) }));
      await X.saveContent(next, { noBackup: true });
      X.log('channels refreshed', changed);
    }
    return { changed, channels: (site.channels || []).map(ch => ({ name: ch.name, subs: ch.subs, last: ch.last || null })) };
  } finally { refreshing = false; }
}

/* ---------- validation of channel extras (kept by the core validator) ---------- */
function cleanLast(v) {
  if (!v || typeof v !== 'object') return null;
  const url = X.safeUrl(v.url);
  if (!/^https:\/\/t\.me\//.test(url)) return null;
  return { url, date: /^\d{4}-\d{2}-\d{2}$/.test(v.date) ? v.date : '', text: X.str(v.text, 300) };
}

module.exports = { init, roleOf, atLeast, publicUser, listUsers, setUser, loginStart, loginPoll, botLoop, sendForApproval, autoLeft, autoCount, autoStatus,
  refreshChannels, cleanLast, rememberSent, parseChannelPost, parseSubs, parseLast, onUpdate, BOT, _users: () => users };
