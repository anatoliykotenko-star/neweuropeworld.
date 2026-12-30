/* Static pages: menu, languages, copy buttons, search on the articles page, the picture viewer, notes and progress in long texts, the visit counter.
   All of it is an addition: without scripts every page is complete and every link works.
   While music plays, m.js puts the next page into the same document. So the header is served by listeners on the document,
   and what belongs to one page is set up in page() and taken away in leave(). */
(function () {
  'use strict';
  var d = document, html = d.documentElement, W = window, $ = function (i) { return d.getElementById(i); };
  function all(q, e) { return [].slice.call((e || d).querySelectorAll(q)); }
  function near(e, q) { return e.target.closest ? e.target.closest(q) : null; }
  function get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function put(k, v) { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) {} }
  function el(tag, cls, text) { var x = d.createElement(tag); if (cls) x.className = cls; if (text) x.textContent = text; return x; }
  function btn(cls, text, label) { var b = el('button', cls, text); b.type = 'button'; if (label) b.setAttribute('aria-label', label); return b; }
  try { sessionStorage.setItem('eut-in', '1'); } catch (e) {}          /* see home.js */

  var t = $('toast'), tm;
  function toast(m) { if (!t) return; t.textContent = m; t.hidden = false; clearTimeout(tm); tm = setTimeout(function () { t.hidden = true; }, 2600); }

  /* menu and languages */
  function setMenu(open) {
    var menu = $('menu'), burger = $('burger');
    if (!menu || !burger) return;
    if (open) { try { menu.showModal(); } catch (e) { menu.setAttribute('open', ''); } }
    else { try { menu.close(); } catch (e) { menu.removeAttribute('open'); } }
    burger.setAttribute('aria-expanded', String(open));
    html.classList.toggle('menu-open', open);
  }
  function setLang(open) {
    var ll = $('langList');
    if (!ll || ll.hidden === !open) return;
    ll.hidden = !open; $('langBtn').setAttribute('aria-expanded', String(open)); $('lang').classList.toggle('open', open);
  }
  d.addEventListener('click', function (e) {
    if (near(e, '#burger')) setMenu(true);
    else if (near(e, '#menuX')) setMenu(false);
    if (near(e, '#langBtn')) setLang($('langList').hidden);
    else if (!near(e, '#lang')) setLang(false);
  });
  d.addEventListener('close', function (e) { if (e.target.id === 'menu') { $('burger').setAttribute('aria-expanded', 'false'); html.classList.remove('menu-open'); } }, true);
  d.addEventListener('keydown', function (e) { if (e.key === 'Escape' && $('langList') && !$('langList').hidden) { setLang(false); $('langBtn').focus(); } });
  /* the front page opens in the language chosen here */
  d.addEventListener('click', function (e) {
    var a = near(e, 'a[lang][href]');
    if (a && a.closest('.lang-list,.m-langs,.foot-langs,.offer')) put('eut-lang', a.getAttribute('lang'));
  });
  d.addEventListener('click', function (e) {
    var b = near(e, '[data-copy]');
    if (!b || !navigator.clipboard) return;
    navigator.clipboard.writeText(b.getAttribute('data-copy')).then(function () { toast(b.getAttribute('data-msg') || '✓'); }, function () {});
  });

  var bag = [], extra = [];
  function on(target, type, fn, opt) { target.addEventListener(type, fn, opt); bag.push([target, type, fn, opt]); }
  function add(node) { d.body.appendChild(node); extra.push(node); return node; }
  function leave() {
    bag.forEach(function (x) { x[0].removeEventListener(x[1], x[2], x[3]); }); bag = [];
    extra.forEach(function (x) { x.remove(); }); extra = [];
    html.classList.remove('menu-open');
  }

  function page() {
  /* a reader from abroad gets one quiet line in his language. Nothing switches by itself: search robots come with English */
  var OFFER = { ru: ['Эта страница есть на русском', 'Закрыть'], uk: ['Ця сторінка є українською', 'Закрити'], en: ['This page is available in English', 'Close'], de: ['Diese Seite gibt es auf Deutsch', 'Schließen'], fr: ['Cette page existe en français', 'Fermer'], it: ['Questa pagina è disponibile in italiano', 'Chiudi'] };
  if (!get('eut-lang') && !get('eut-offer')) (function () {
    var list = (navigator.languages || [navigator.language || '']).map(function (x) { x = String(x).slice(0, 2).toLowerCase(); return x === 'be' || x === 'kk' ? 'ru' : x; }), to = null, l;
    if (list.indexOf(html.lang) >= 0) return;
    for (var i = 0; i < list.length && !to; i++) if (OFFER[l = list[i]]) to = d.querySelector('link[rel="alternate"][hreflang="' + l + '"]');
    if (!to) return;
    var box = el('aside', 'offer'), a = el('a', '', OFFER[l][0]), x = btn('', '×', OFFER[l][1]);
    box.lang = a.lang = l; box.setAttribute('data-nosnippet', ''); a.href = new URL(to.href).pathname;
    x.addEventListener('click', function () { put('eut-offer', 'no'); box.remove(); });
    box.appendChild(a); box.appendChild(x); add(box);
  })();

  /* the news line moves at the same speed whatever its length */
  var tk = d.querySelector('.tk-move');
  function pace() { var w = tk.scrollWidth / 2; if (w > 0) tk.style.animationDuration = Math.max(60, Math.round(w / 30)) + 's'; }
  if (tk) { pace(); if (d.fonts && d.fonts.ready) d.fonts.ready.then(pace); }

  /* articles: search and topics */
  var q = $('q'), grid = $('artGrid');
  if (q && grid) {
    var tag = 'all', cards = all('.card', grid), chips = all('[data-tag]'), series = d.querySelector('#artGrid .series-row');
    var filter = function () {
      var v = q.value.trim().toLowerCase(), n = 0;
      cards.forEach(function (c) {
        var ok = (!v || c.getAttribute('data-text').indexOf(v) >= 0) && (tag === 'all' || (' ' + c.getAttribute('data-tags') + ' ').indexOf(' ' + tag + ' ') >= 0);
        c.hidden = !ok; if (ok) n++;
      });
      $('noRes').hidden = n > 0;
      if (series) series.hidden = !!v || tag !== 'all';
    };
    q.addEventListener('input', filter);
    on(W, 'pageshow', filter);          /* the browser puts the old words back after "back" */
    chips.forEach(function (b) {
      b.addEventListener('click', function () {
        tag = b.getAttribute('data-tag');
        chips.forEach(function (x) { x.setAttribute('aria-pressed', String(x === b)); });
        filter();
      });
    });
  }

  /* gallery: the pictures open in a viewer; a picture of the front page leads to /galereya/#pic-... */
  var wall = d.querySelector('.masonry[data-l]'), figs = wall ? all('.m-item', wall) : [];
  if (figs.length && W.HTMLDialogElement) (function () {
    var w = wall.getAttribute('data-l').split('|'), box = el('dialog', 'lb'), fig = el('figure'), im = el('img'), cap = el('figcaption'), at = 0, sx = null, sy = 0;
    var x = btn('lb-x', '×', w[1]), p = btn('lb-nav lb-p', '‹', w[2]), n = btn('lb-nav lb-n', '›', w[3]);
    box.setAttribute('aria-label', w[0]);
    fig.appendChild(im); fig.appendChild(cap);
    [x, p, fig, n].forEach(function (e) { box.appendChild(e); });
    add(box);
    function show(i, dir) {
      at = (i + figs.length) % figs.length;
      var a = figs[at].querySelector('.m-btn'), c = figs[at].querySelector('figcaption'), credit = c && c.querySelector('.credit');
      im.src = a.href; im.alt = a.querySelector('img').alt;
      cap.textContent = im.alt + (credit ? ' · ' + credit.textContent : '');
      im.className = ''; if (dir) { void im.offsetWidth; im.className = dir < 0 ? 'from-l' : 'from-r'; }
      if (!box.open) box.showModal();
    }
    function step(k) { show(at + k, k); }
    wall.addEventListener('click', function (e) {
      var a = near(e, '.m-btn');
      if (!a || e.button || e.ctrlKey || e.metaKey || e.shiftKey) return;
      e.preventDefault(); show(figs.indexOf(a.closest('.m-item')));
    });
    x.addEventListener('click', function () { box.close(); });
    p.addEventListener('click', function () { step(-1); });
    n.addEventListener('click', function () { step(1); });
    box.addEventListener('click', function (e) { if (e.target === box || e.target === fig) box.close(); });
    box.addEventListener('close', function () { if (location.hash) history.replaceState(null, '', location.pathname + location.search); });
    on(d, 'keydown', function (e) { if (box.open && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) step(e.key === 'ArrowLeft' ? -1 : 1); });
    box.addEventListener('touchstart', function (e) { sx = e.touches.length > 1 ? null : e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
    box.addEventListener('touchend', function (e) {
      if (sx === null) return;
      var dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy; sx = null;
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) step(dx < 0 ? 1 : -1);
      else if (dy > 90 && dy > Math.abs(dx) * 1.5) box.close();
    }, { passive: true });
    var from = /^#(pic-[\w-]+)$/.exec(location.hash), f = from && $(from[1]);
    if (f) show(figs.indexOf(f));
  })();

  /* long texts: how much is read */
  var bar = $('progBar'), text = d.querySelector('.r-body');
  if (bar && text) (function () {
    var tick = false;
    function move() {
      tick = false;
      var top = text.getBoundingClientRect().top + W.scrollY, h = text.offsetHeight - W.innerHeight * 0.6;
      bar.style.transform = 'scaleX(' + Math.min(1, Math.max(0, (W.scrollY - top + W.innerHeight * 0.3) / Math.max(1, h))).toFixed(3) + ')';
    }
    on(W, 'scroll', function () { if (!tick) { tick = true; requestAnimationFrame(move); } }, { passive: true });
    move();
  })();

  /* the book: a note opens in a small window, and the contents remember the last chapter */
  var notes = d.querySelector('.ch-notes[data-l]');
  if (notes) (function () {
    var w = notes.getAttribute('data-l').split('|'), pop = null, back = null;
    function shut(focus) { if (!pop) return; pop.remove(); pop = null; if (focus && back) back.focus({ preventScroll: true }); }
    on(d, 'click', function (e) {
      var a = near(e, 'a[href^="#note-"]'), li = a && $(a.getAttribute('href').slice(1));
      if (pop && pop.contains(e.target)) { if (a) shut(); return; }
      shut();
      if (!li) return;
      e.preventDefault(); back = a;
      var name = w[0].replace('{n}', a.textContent), body = li.cloneNode(true), p = el('p'), act = el('p', 'b-pop-act'), more = el('a', '', w[1]), ok = btn('mini', w[2]);
      body.removeChild(body.querySelector('.b-note-n'));
      while (body.firstChild) p.appendChild(body.firstChild);
      pop = el('aside', 'b-pop'); pop.setAttribute('role', 'dialog'); pop.setAttribute('aria-label', name);
      more.href = '#' + li.id; act.appendChild(more); act.appendChild(ok);
      [el('p', 'b-pop-h', name), p, act].forEach(function (y) { pop.appendChild(y); });
      ok.addEventListener('click', function (ev) { ev.stopPropagation(); shut(true); });
      add(pop); ok.focus({ preventScroll: true });
    });
    on(d, 'keydown', function (e) { if (e.key === 'Escape') shut(true); });
  })();
  var chap = d.querySelector('.book-reader[data-k]'), start = d.querySelector('.opus-act [data-cont]');
  if (chap) put('eut-book-last', chap.getAttribute('data-k'));
  if (start) {
    var k = Number(get('eut-book-last')) || 0, to = k > 1 ? all('.toc > li > a')[k - 1] : null;
    if (to) { start.href = to.href; start.textContent = start.getAttribute('data-cont') + to.querySelector('.toc-t').textContent; }
  }
  }

  /* one pageview without cookies; the owner's browsers are marked with /#nocount and unmarked with /#count */
  if (location.hash === '#nocount' || location.hash === '#count') {
    var off = location.hash === '#nocount';
    put('skipgc', off ? '1' : null);
    history.replaceState(null, '', location.pathname + location.search);
    toast(off ? 'Ваши посещения в этом браузере больше не считаются в статистике' : 'Ваши посещения снова считаются в статистике');
  }
  function count(from) {
    var code = 'neweuropeworld';
    if (!/^[a-z0-9-]{2,50}$/.test(code) || location.origin !== 'https://neweuropeworld.duckdns.org' || navigator.webdriver || get('skipgc')) return;
    var s = 'p=' + encodeURIComponent(location.pathname) + '&t=' + encodeURIComponent(d.title.slice(0, 200)) + '&s=' + encodeURIComponent([screen.width, screen.height, W.devicePixelRatio || 1].join(',')) + '&rnd=' + Math.random().toString(36).slice(2);
    try { if (from && new URL(from).origin !== location.origin) s += '&r=' + encodeURIComponent(from.slice(0, 500)); } catch (e) {}
    var i = new Image(); i.referrerPolicy = 'no-referrer'; i.src = 'https://' + code + '.goatcounter.com/count?' + s;
  }
  page(); count(d.referrer);
  W.eut = { get: get, put: put, near: near, el: el, btn: btn, toast: toast, page: page, leave: leave, count: count };
})();
