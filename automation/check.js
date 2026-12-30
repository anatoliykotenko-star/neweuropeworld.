#!/usr/bin/env node
/* Checks the built site before it is published: node automation/check.js
   app/index.html (the data and the templates) is whole, the front page is an ordinary light page, every address of the sitemap has a page,
   and each page has a title, a description, a canonical address, mutual hreflang links, valid JSON-LD, one h1 and no dead internal links
   or anchors. Exit code 1 if anything is wrong. */
'use strict';
const fs = require('fs'), path = require('path');
const REPO = path.resolve(__dirname, '..'), BASE = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')).siteUrl.replace(/\/$/, '');
const bad = {}, note = (k, v) => (bad[k] = bad[k] || []).push(v);
const un = s => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const isFile = p => { try { return fs.statSync(p).isFile(); } catch (e) { return false; } };
function fileOf(p) { p = decodeURIComponent(p.split(/[?#]/)[0]); const f = path.join(REPO, p); return isFile(f) ? f : isFile(path.join(f, 'index.html')) ? path.join(f, 'index.html') : null; }

const index = fs.readFileSync(path.join(REPO, 'app', 'index.html'), 'utf8'), front = fs.readFileSync(path.join(REPO, 'index.html'), 'utf8');
if (/^(<{7}|={7}|>{7})( |$)/m.test(index)) note('app/index.html holds the traces of a merge conflict', '');
if (!/^<!doctype html>\n<html lang="ru">/.test(front) || /<script[^>]* id="data"/.test(front) || front.length > 200000) note('the front page has to be a light page in Russian', front.length + ' bytes');
for (const id of ['data', 'media', 'app']) {
  const m = index.match(new RegExp('^\\s*<script[^>]* id="' + id + '"[^>]*>', 'gm')) || [];
  if (m.length !== 1) note('app/index.html: the block "' + id + '" has to be there once', m.length);
}
try { const d = JSON.parse(/<script type="application\/json" id="data">([\s\S]*?)<\/script>/.exec(index)[1]); if (!(d.posts || []).length) note('app/index.html: no posts', ''); } catch (e) { note('app/index.html: the data cannot be read', e.message); }

for (const t of JSON.parse(fs.readFileSync(path.join(__dirname, 'music.json'), 'utf8')).tracks) if (!isFile(path.join(REPO, 'media', 'music', t.id + '.mp3'))) note('music.json: no recording', t.id);
const pages = new Map();
for (const m of fs.readFileSync(path.join(REPO, 'sitemap.xml'), 'utf8').matchAll(/<loc>([^<]+)<\/loc>/g)) {
  const u = un(m[1]), f = u.startsWith(BASE) && fileOf(u.slice(BASE.length));
  if (!f) { note('sitemap address without a page', u); continue; }
  const s = fs.readFileSync(f, 'utf8'), h = s.slice(0, s.indexOf('</head>')), one = re => un((re.exec(h) || [])[1] || '');
  pages.set(u, { s, title: one(/<title>([\s\S]*?)<\/title>/), desc: one(/<meta name="description" content="([^"]*)"/), canon: one(/<link rel="canonical" href="([^"]+)"/), robots: one(/<meta name="robots" content="([^"]*)"/),
    alts: Array.from(h.matchAll(/<link rel="alternate" hreflang="([^"]+)" href="([^"]+)"/g), x => [x[1], un(x[2])]) });
}
const titles = {}, ids = {};
const hasId = (f, id) => (ids[f] = ids[f] || new Set(Array.from(fs.readFileSync(f, 'utf8').matchAll(/ id="([^"]+)"/g), x => un(x[1])))).has(id);
for (const [u, p] of pages) {
  const lang = (/<html[^>]* lang="([\w-]+)"/.exec(p.s) || [])[1] || '?';          /* the same word may be right in two languages */
  if (!p.title) note('no title', u); else (titles[lang + ': ' + p.title] = titles[lang + ': ' + p.title] || []).push(u);
  if (p.desc.length < 40) note('short description', u);
  if (p.canon !== u) note('another canonical address', u + ' -> ' + p.canon);
  if (/noindex/.test(p.robots)) note('noindex page in the sitemap', u);
  for (const [l, a] of p.alts) if (!pages.has(a)) note('hreflang to a missing page', u + ' ' + l); else if (l !== 'x-default' && !pages.get(a).alts.some(x => x[1] === u)) note('hreflang without a link back', u + ' ' + l);
  for (const m of p.s.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) try { JSON.parse(m[1]); } catch (e) { note('broken JSON-LD', u); }
  const body = p.s.slice(p.s.indexOf('<body')), h1 = (body.match(/<h1[ >]/g) || []).length;
  if (h1 !== 1) note('h1 headings: ' + h1, u);
  const mus = (/<main[^>]* data-mus="([^"]*)"/.exec(body) || [])[1];
  if (!mus) note('no music for the page', u); else for (const x of mus.split(' ')) if (!fileOf('/media/music/' + x + '.mp3')) note('no recording', x);
  for (const a of new Set(Array.from(body.matchAll(/(?:href|src)="(\/[^"#?]*)/g), x => un(x[1])))) if (!fileOf(a)) note('dead link', u + ' -> ' + a);
  for (const a of new Set(Array.from(body.matchAll(/href="(\/[^"#?]*|)#([^"]+)"/g), x => x[1] + '#' + un(x[2])))) {
    const [to, id] = a.split('#'), f = fileOf(to || u.slice(BASE.length));
    if (f && !hasId(f, id)) note('link to a missing place on the page', u + ' -> ' + a);
  }
}
for (const [t, us] of Object.entries(titles)) if (us.length > 1) note('the same title', t + ' (' + us.length + ')');
const n = Object.values(bad).reduce((a, b) => a + b.length, 0);
console.log('check: ' + pages.size + ' pages, ' + n + ' problems');
for (const [k, v] of Object.entries(bad)) console.log('- ' + k + ': ' + v.length + '\n    ' + v.slice(0, 5).join('\n    '));
process.exit(n ? 1 : 0);
