/* static pages: menu, language list, copy buttons and the visit counter */
(function () {
  'use strict';
  var d = document, $ = function (i) { return d.getElementById(i); };
  var menu = $('menu'), burger = $('burger'), lang = $('lang'), lb = $('langBtn'), ll = $('langList');
  function setMenu(open) {
    if (!menu) return;
    if (open) { try { menu.showModal(); } catch (e) { menu.setAttribute('open', ''); } }
    else { try { menu.close(); } catch (e) { menu.removeAttribute('open'); } }
    burger.setAttribute('aria-expanded', String(open));
    d.documentElement.classList.toggle('menu-open', open);
  }
  if (burger && menu) {
    burger.addEventListener('click', function () { setMenu(true); });
    $('menuX').addEventListener('click', function () { setMenu(false); });
    menu.addEventListener('close', function () { burger.setAttribute('aria-expanded', 'false'); d.documentElement.classList.remove('menu-open'); });
  }
  function setLang(open) { if (!ll) return; ll.hidden = !open; lb.setAttribute('aria-expanded', String(open)); lang.classList.toggle('open', open); }
  if (lb) {
    lb.addEventListener('click', function () { setLang(ll.hidden); });
    d.addEventListener('click', function (e) { if (!lang.contains(e.target)) setLang(false); });
    d.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !ll.hidden) { setLang(false); lb.focus(); } });
  }
  /* the application opens in the language chosen here */
  d.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[lang][href]');
    if (a && a.closest('.lang-list,.m-langs,.foot-langs')) try { localStorage.setItem('eut-lang', a.getAttribute('lang')); } catch (x) {}
  });
  var t = $('toast'), tm;
  function toast(m) { if (!t) return; t.textContent = m; t.hidden = false; clearTimeout(tm); tm = setTimeout(function () { t.hidden = true; }, 2600); }
  d.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('[data-copy]');
    if (!b || !navigator.clipboard) return;
    navigator.clipboard.writeText(b.getAttribute('data-copy')).then(function () { toast(b.getAttribute('data-msg') || '✓'); }, function () {});
  });
  /* one pageview without cookies; the owner's browsers are marked with /#nocount */
  var code = 'neweuropeworld';
  if (!/^[a-z0-9-]{2,50}$/.test(code) || location.origin !== 'https://neweuropeworld.duckdns.org' || navigator.webdriver) return;
  try { if (localStorage.getItem('skipgc')) return; } catch (e) {}
  var q = 'p=' + encodeURIComponent(location.pathname) + '&t=' + encodeURIComponent(d.title.slice(0, 200)) + '&s=' + encodeURIComponent([screen.width, screen.height, window.devicePixelRatio || 1].join(',')) + '&rnd=' + Math.random().toString(36).slice(2);
  try { if (d.referrer && new URL(d.referrer).origin !== location.origin) q += '&r=' + encodeURIComponent(d.referrer.slice(0, 500)); } catch (e) {}
  var i = new Image(); i.referrerPolicy = 'no-referrer'; i.src = 'https://' + code + '.goatcounter.com/count?' + q;
})();
