/* Music: the button with a note in the header, its panel, the page "Music", and pages that change without cutting the music off.
   Music begins quietly after the first click on the site (music.json: auto) with an offer to turn it off; the choice is remembered in this browser.
   Every page names its own recordings (main[data-mus]); titles come from /assets/music/<language>.json, asked for only when they are needed.
   Runs after p.js. */
(function () {
  'use strict';
  var C = {"auto":true,"volume":30}, d = document, W = window, html = d.documentElement, E = W.eut, $ = function (i) { return d.getElementById(i); };
  if (!E || !$('mus') || !W.Audio || !W.fetch || !W.Promise) return;
  function all(q, e) { return [].slice.call((e || d).querySelectorAll(q)); }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function session(v) { try { if (v === undefined) return JSON.parse(sessionStorage.getItem('eut-mus') || 'null'); if (v) sessionStorage.setItem('eut-mus', JSON.stringify(v)); else sessionStorage.removeItem('eut-mus'); } catch (e) {} return null; }

  /* what the reader has chosen: on (true, false or nothing yet), vol, era ("" by the page, "+all", "+rome"), told (has seen the message) */
  var S = {}; try { S = JSON.parse(E.get('eut-mus') || '{}') || {}; } catch (e) {}
  function save() { E.put('eut-mus', JSON.stringify(S)); }
  function vol() { return (S.vol == null ? C.volume : S.vol) / 100; }
  function want() { var c = navigator.connection; return S.on == null ? C.auto && !(c && c.saveData) && !navigator.webdriver : S.on; }

  /* titles in the language of the page */
  var lib = null, from = '', coming = null;
  function load() {
    var url = $('musBtn').getAttribute('data-lib');
    if (url !== from) {
      from = url;
      coming = fetch(url).then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); }).then(function (j) { if (from === url) lib = j; return j; });
      coming.catch(function () { if (from === url) from = ''; });
    }
    return coming;
  }
  function eraOf(id) { var s = lib && lib.sets.filter(function (x) { return x[2].indexOf(id) >= 0; })[0]; return s ? s[0] : ''; }

  /* ---------------- the player ---------------- */
  var P = { on: false, soon: false, id: '', el: null, hist: [], mine: false, bad: 0 }, ctx = null, out = null, armed = false, back = null;
  function list() {
    var own = ($('view').getAttribute('data-mus') || '').split(' ').filter(Boolean), e = S.era || '', s;
    if (!e || !lib) return own;
    if (e === '+all') return lib.sets.reduce(function (a, x) { return a.concat(x[2]); }, []);
    s = lib.sets.filter(function (x) { return '+' + x[0] === e; })[0];
    return s ? s[2] : own;
  }
  /* an age goes in its order, a page goes at random without repeating itself soon */
  function pick() {
    var L = list(), fresh;
    if (S.era && lib) return L[(L.indexOf(P.id) + 1) % L.length];
    fresh = L.filter(function (x) { return P.hist.indexOf(x) < 0; });
    if (fresh.length === L.length) return L[0];
    if (!fresh.length) fresh = L.filter(function (x) { return x !== P.id; });
    return fresh[Math.floor(Math.random() * fresh.length)] || L[0];
  }
  /* two players for the whole visit, so that one piece can fade into the next. Safari lets a player sound without a click only
     if it was touched during a click once: load() is that touch, and it costs nothing */
  var pool = [];
  function boot() {
    if (!pool.length) {
      try { ctx = new (W.AudioContext || W.webkitAudioContext)(); out = ctx.createGain(); out.gain.value = vol(); out.connect(ctx.destination); } catch (e) { ctx = null; }
      for (var i = 0; i < 2; i++) {
        var a = new Audio(); a.preload = 'auto'; a.use = 0;
        if (ctx) try { a.g = ctx.createGain(); a.g.gain.value = 0; ctx.createMediaElementSource(a).connect(a.g); a.g.connect(out); } catch (e) { a.g = null; }
        pool.push(a);
      }
    }
    if (ctx && ctx.state !== 'running') ctx.resume().catch(function () {});
    pool.forEach(function (x) { if (!x.busy) x.load(); });
  }
  function fade(a, to, sec, end) {
    clearInterval(a.tm); clearTimeout(a.te);
    if (a.g) { var t = ctx.currentTime, g = a.g.gain; g.cancelScheduledValues(t); g.setValueAtTime(g.value, t); g.linearRampToValueAtTime(to, t + sec); }
    else {
      var v0 = a.volume, t0 = Date.now();
      a.tm = setInterval(function () { var k = Math.min(1, (Date.now() - t0) / sec / 1000); try { a.volume = Math.max(0, Math.min(1, v0 + (to * vol() - v0) * k)); } catch (e) {} if (k >= 1) clearInterval(a.tm); }, 60);
    }
    if (end) a.te = setTimeout(end, sec * 1000 + 80);
  }
  function drop(a, sec) { a.onended = a.onerror = a.ontimeupdate = null; fade(a, 0, sec, function () { a.pause(); a.removeAttribute('src'); a.load(); a.busy = false; }); }
  function play(id, at) {
    if (!id) return;
    boot();
    var old = P.el, a = pool[0] === old ? pool[1] : pool[0], n = ++a.use, p;
    if (old) drop(old, 1.6);
    clearInterval(a.tm); clearTimeout(a.te);          /* it may still be fading after the piece before the last */
    if (a.g) { a.g.gain.cancelScheduledValues(ctx.currentTime); a.g.gain.value = 0; } else a.volume = 0;
    a.busy = true; a.src = '/media/music/' + id + '.mp3';
    if (at) a.currentTime = at;
    P.el = a; P.id = id; P.on = true; P.soon = false;
    P.hist = P.hist.filter(function (x) { return x !== id; }).concat(id).slice(-Math.max(1, Math.min(12, list().length - 1)));
    a.onended = function () { if (P.el === a && P.on) play(pick()); };
    a.onerror = function () {
      if (P.el !== a) return;
      P.el = a.onerror = null; a.busy = false; a.pause(); a.removeAttribute('src');
      if (++P.bad < 3) play(pick()); else { stop(); if (P.mine && lib) E.toast(lib.ui.bad); }
    };
    a.ontimeupdate = function () { if (P.el === a && a.duration) { var b = d.querySelector('.mp-b[aria-pressed="true"]'); if (b) b.style.setProperty('--p', (a.currentTime / a.duration).toFixed(4)); } };
    p = a.play();
    if (p) p.then(function () {
      if (P.el !== a || a.use !== n) return;
      P.bad = 0; fade(a, 1, at ? 1 : 2.6); alone(); show();
      load().then(function () { if (P.el === a && a.use === n) { show(); tell(id); } }, function () {});
    }, function (e) {
      if (P.el !== a || a.use !== n || e.name !== 'NotAllowedError') return;          /* the browser wants a click first */
      a.onerror = null; a.busy = false;
      P.on = false; P.el = null; back = at ? { id: id, t: at } : null; arm(); show();
    });
    show();
  }
  function stop() { var a = P.el; P.on = P.soon = false; P.el = null; if (a) drop(a, 0.5); show(); }
  function turn(on) {
    S.on = on; save(); back = null;
    all('.mu-t').forEach(function (x) { x.remove(); });
    if (!on) stop(); else { P.mine = true; if (!P.on) play(P.id && list().indexOf(P.id) >= 0 ? P.id : pick()); }
  }
  function loud(v) { S.vol = v; save(); if (out) out.gain.setTargetAtTime(vol(), ctx.currentTime, 0.04); if (P.el && !P.el.g) P.el.volume = vol(); all('.mu-v input').forEach(function (x) { if (+x.value !== v) x.value = v; }); }
  function tell(id) {
    if (!('mediaSession' in navigator)) return;
    try {
      var t = lib.t[id], h = { pause: function () { turn(false); }, play: function () { turn(true); }, nexttrack: function () { P.mine = true; play(pick()); } };
      navigator.mediaSession.metadata = new MediaMetadata({ title: t[0], artist: t[1], album: 'Ehre und Treue', artwork: [{ src: '/assets/icon-512.png', sizes: '512x512', type: 'image/png' }] });
      Object.keys(h).forEach(function (k) { navigator.mediaSession.setActionHandler(k, h[k]); });
    } catch (e) {}
  }
  /* two windows of the site do not play at once */
  var chan = null; try { chan = new BroadcastChannel('eut-mus'); chan.onmessage = function () { if (P.on) stop(); }; } catch (e) {}
  function alone() { if (chan) chan.postMessage(1); }

  /* ---------------- the beginning ---------------- */
  function arm() {
    if (armed) return;
    armed = true;
    function go(e) {
      var a = E.near(e, 'a[href]'), next = e.type === 'click' && soft(e);
      if (E.near(e, '#mus,.mp-b,.mp-top,.mu-t') || (e.type === 'keydown' && (e.ctrlKey || e.metaKey || e.altKey || /^(Tab|Escape|Shift|Control|Alt|Meta|F\d+)$/.test(e.key)))) return;
      if (a && !next && a.getAttribute('href').charAt(0) !== '#') return;          /* a way out of the site or a file */
      W.removeEventListener('click', go, true); W.removeEventListener('keydown', go, true); armed = false;
      if (!want() || P.on) return;
      var first = S.on == null && !S.told, b = back;
      back = null;
      if (next && !b) { boot(); P.on = P.soon = true; show(); }          /* the page behind the link chooses the piece */
      else play(b ? b.id : pick(), b ? b.t : 0);
      if (first) say();
    }
    W.addEventListener('click', go, true); W.addEventListener('keydown', go, true);
  }
  function say() {
    S.told = 1; save();
    load().then(function (j) {
      var x = E.el('div', 'mu-t'), b = E.btn('', j.ui.off);
      x.setAttribute('role', 'status'); x.appendChild(E.el('span', '', j.ui.on)); x.appendChild(b); d.body.appendChild(x);
      b.addEventListener('click', function () { turn(false); });
      setTimeout(function () { x.remove(); }, 10000);
    }, function () {});
  }
  /* music that nobody has asked for keeps silent in a window nobody sees */
  d.addEventListener('visibilitychange', function () {
    if (!d.hidden && P.on && ctx && ctx.state !== 'running') ctx.resume().catch(function () {});          /* a phone stops the sound when its screen goes dark */
    if (!P.on || P.mine || !P.el) return;
    if (d.hidden) P.el.pause(); else P.el.play().catch(function () {});
  });
  W.addEventListener('pagehide', function () { session(P.on ? { id: P.soon ? '' : P.id, t: P.el ? P.el.currentTime : 0, m: P.mine, at: Date.now() } : null); if (P.on && P.el) P.el.pause(); });
  W.addEventListener('pageshow', function (e) { if (e.persisted && P.on && P.el) P.el.play().catch(function () { stop(); arm(); }); });

  /* ---------------- the panel and the page "Music" ---------------- */
  function choice() {
    var v = S.era || '';
    return '<label class="mu-e"><span>' + esc(lib.ui.era) + '</span><select><option value="">' + esc(lib.ui.page) + '</option><option value="+all"' + (v === '+all' ? ' selected' : '') + '>' + esc(lib.ui.all) + '</option>' +
      lib.sets.map(function (s) { return '<option value="+' + s[0] + '"' + (v === '+' + s[0] ? ' selected' : '') + '>' + esc(s[1]) + '</option>'; }).join('') + '</select></label>';
  }
  function range() { return '<label class="mu-v"><span>' + esc(lib.ui.vol) + '</span><input type="range" min="0" max="100" step="5" value="' + Math.round(vol() * 100) + '"></label>'; }
  function wire(root) {
    root.querySelector('.mu-v input').addEventListener('input', function () { loud(+this.value); });
    root.querySelector('.mu-e select').addEventListener('change', function () {
      S.era = this.value; save(); P.mine = true;
      all('.mu-e select').forEach(function (x) { x.value = S.era; });
      if (!P.on) turn(true); else if (list().indexOf(P.id) < 0) play(S.era ? list()[0] : pick());
    });
  }
  function panel(open) {
    var p = $('musP'), b = $('musBtn');
    if (!p || p.hidden === !open) return;
    p.hidden = !open; b.setAttribute('aria-expanded', String(open));
    if (!open) { p.innerHTML = ''; return; }
    load().then(function () {
      if (p.hidden) return;
      p.innerHTML = '<label class="mu-r"><span>' + esc(lib.ui.menu) + '</span><input type="checkbox" role="switch" id="muOn"></label>' + range() + choice() +
        '<p class="mu-n" id="muNow" aria-live="polite"></p><button type="button" class="btn mu-next" id="muNext">' + esc(lib.ui.next) + '</button><p class="mu-all"><a href="' + b.getAttribute('href') + '">' + esc(lib.ui.more) + '</a></p>';
      wire(p);
      $('muOn').addEventListener('change', function () { turn(this.checked); });
      $('muNext').addEventListener('click', function () { P.mine = true; play(pick()); });
      show();
    }, function () { location.href = b.href; });
  }
  function show() {
    var m = $('mus'), p = $('musP');
    if (!m) return;
    m.classList.toggle('on', P.on);
    all('.mp-b').forEach(function (b) { var on = P.on && b.getAttribute('data-m') === P.id; b.setAttribute('aria-pressed', String(on)); if (!on) b.style.removeProperty('--p'); });
    if (p.hidden || !$('muOn')) return;
    var t = lib.t[P.id];
    $('muOn').checked = P.on; $('muNext').hidden = !P.on;
    $('muNow').innerHTML = P.on && t ? '<span>' + esc(lib.ui.now) + '</span><b>' + esc(t[0]) + '</b><small>' + esc(t[1]) + '</small>' : '';
  }
  d.addEventListener('click', function (e) {
    if (e.button || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    var b = E.near(e, '#musBtn'), c = E.near(e, '.mp-b'), id;
    if (b) { e.preventDefault(); panel($('musP').hidden); return; }
    if (!E.near(e, '#musP')) panel(false);
    if (!c) return;
    e.preventDefault(); id = c.getAttribute('data-m');
    if (P.on && P.id === id) return turn(false);
    S.on = true; P.mine = true; back = null;
    all('.mu-t').forEach(function (x) { x.remove(); });
    S.era = '+' + c.closest('.mp-s').id; save(); all('.mu-e select').forEach(function (x) { x.value = S.era; });
    play(id);
  });
  d.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !$('musP').hidden) { panel(false); $('musBtn').focus(); }
    if (e.key === ' ' && e.target.classList && (e.target.classList.contains('mp-b') || e.target.id === 'musBtn')) { e.preventDefault(); e.target.click(); }
  });
  /* called for every new page */
  function enter() {
    var top = $('mpTop');
    $('musBtn').setAttribute('role', 'button'); $('musBtn').setAttribute('aria-expanded', 'false'); $('musBtn').setAttribute('aria-controls', 'musP');
    all('.mp-b').forEach(function (b) { b.setAttribute('role', 'button'); b.setAttribute('aria-pressed', 'false'); });
    if (top) load().then(function () { if (top.isConnected && !top.firstChild) { top.innerHTML = choice() + range(); wire(top); } }, function () {});
    show();
  }

  /* ---------------- pages without a break in the music ----------------
     While music plays, a link of the site brings the next page into this document. Anything unexpected, a new version of the site included, opens it in the ordinary way. */
  var here = location.pathname + location.search, turnNo = 0;
  function look(x) { return all('link[rel="stylesheet"],script[src*="/assets/"]', x).map(function (y) { return y.getAttribute('href') || y.getAttribute('src'); }).filter(function (y) { return !/home\.js/.test(y); }).join(); }
  /* the address of a link that can be opened in this document */
  function soft(e) {
    var a = !e.defaultPrevented && !e.button && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && E.near(e, 'a[href]'), u;
    if (!a || (a.target && a.target !== '_self') || a.hasAttribute('download')) return null;
    u = new URL(a.href, location.href);
    return u.origin !== location.origin || !/\/$/.test(u.pathname) || /^\/(app|api|automation|media|assets)\//.test(u.pathname) || (u.pathname + u.search === here && u.hash) ? null : u;
  }
  function go(href, push, y) {
    var my = ++turnNo, u = new URL(href);
    html.classList.add('going');
    fetch(u.pathname + u.search, { credentials: 'same-origin' }).then(function (r) {
      if (!r.ok || r.redirected || !/text\/html/.test(r.headers.get('content-type') || '')) throw new Error(r.status);
      return r.text();
    }).then(function (t) {
      if (my !== turnNo) return;
      var n = new DOMParser().parseFromString(t, 'text/html'), meta = 'link[rel="canonical"],link[rel="alternate"],meta[name="description"],meta[name="robots"],meta[property]', goal;
      if (!n.getElementById('view') || !n.getElementById('mus') || look(n) !== look(d)) throw new Error('another version');
      E.leave(); panel(false);
      if (push) { history.scrollRestoration = 'manual'; history.replaceState({ y: W.scrollY }, ''); history.pushState({ y: 0 }, '', href); }
      here = u.pathname + u.search;
      html.lang = n.documentElement.lang; d.title = n.title;
      all(meta + ',script[type="application/ld+json"]', d.head).forEach(function (x) { x.remove(); });
      all(meta, n.head).forEach(function (x) { d.head.appendChild(d.importNode(x, true)); });
      ['.skip', '#head', '#menu', '#view', '#foot'].forEach(function (q) { var a = d.querySelector(q), b = n.querySelector(q); if (a && b) a.replaceWith(d.importNode(b, true)); });
      html.classList.remove('going');
      goal = u.hash.length > 1 && $(decodeURIComponent(u.hash.slice(1)));
      if (goal && !y) goal.scrollIntoView({ behavior: 'instant' }); else W.scrollTo({ top: y || 0, behavior: 'instant' });
      $('view').focus({ preventScroll: true });
      E.page(); E.count(''); enter();
      if (P.soon || (P.on && !S.era && list().indexOf(P.id) < 0)) play(pick());
    }).catch(function () { if (my === turnNo) { html.classList.remove('going'); location.href = href; } });
  }
  d.addEventListener('click', function (e) {
    var u = P.on && soft(e);
    if (!u) return;
    e.preventDefault(); go(u.href, u.pathname + u.search !== here);
  });
  W.addEventListener('popstate', function (e) { if (location.pathname + location.search !== here) go(location.href, false, e.state && e.state.y); });

  /* ---------------- start ---------------- */
  enter();
  if (want()) {
    var was = session();
    if (S.era) load().catch(function () {});
    session(null);
    /* the page was loaded anew in the middle of a piece: go on from the same place, if the browser allows it */
    if (was && Date.now() - was.at < 1200000) { P.mine = !!was.m; play(was.id || pick(), was.t); } else arm();
  }
})();
