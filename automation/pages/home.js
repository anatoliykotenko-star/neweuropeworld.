/* The front page only, before anything is drawn. Old addresses of the site (/#stati, /#a-<post>, /#kniga-3, /?lang=de) lead to the pages
   that replaced them, and a reader who has chosen another language gets the front page in it when he comes back.
   The language of the browser is never used here: search robots come with English and would not see the Russian page at all. */
(function () {
  'use strict';
  var root = document.documentElement, q = /[?&]lang=(ru|uk|isv|en|de|fr|it)\b/.exec(location.search), saved = '', inside = null, h = '', key = '', m;
  try { saved = localStorage.getItem('eut-lang') || ''; inside = sessionStorage.getItem('eut-in'); } catch (e) {}
  try { h = decodeURIComponent(location.hash.slice(1)); } catch (e) {}
  if (!/^(ru|uk|isv|en|de|fr|it)$/.test(saved)) saved = '';
  var l = q ? q[1] : saved || 'ru';
  if (h === 'admin') { location.replace('/app/#admin'); return; }
  if (/^(stati|kniga|novosti|citaty|galereya|kanaly|podderzhka|kontakty)$/.test(h)) key = 's:' + h;
  else if ((m = /^a-(.+)$/.exec(h))) key = 'a:' + m[1];
  else if ((m = /^kniga-(\d{1,3})$/.exec(h))) key = 'k:' + m[1];
  if (key) {
    var show = function () { root.style.visibility = ''; };
    root.style.visibility = 'hidden';
    setTimeout(show, 5000);
    fetch('/assets/urls.json').then(function (r) { return r.json(); }).then(function (u) {
      var own = u[l] || {}, spare = key.charAt(0) === 'a' ? 's:stati' : 's:kniga', to = own[key] || u.ru[key] || own[spare];
      if (to) location.replace(to); else show();
    }).catch(show);
    return;
  }
  /* a saved choice counts on arrival, not on the way back to the front page from another page of the site */
  if (l !== 'ru' && (q || (!inside && !h))) location.replace('/' + l + '/');
})();
