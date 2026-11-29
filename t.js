/* ICYAH 2027 site analytics: a small, cookie-free tracker.
   Records page visits, section views, button/download/registration clicks and engaged time.
   Nothing is stored on the visitor's device; no personal data is collected. */
(function () {
  'use strict';
  if (navigator.webdriver) return;
  var host = location.hostname;
  if (host !== 'icyah.org' && host !== 'www.icyah.org') return;

  var ENDPOINT = '/api/s'; // short, neutral path so common ad blockers do not drop it
  var pid = Math.random().toString(36).slice(2) + Date.now().toString(36);
  var params = new URLSearchParams(location.search);
  var src = (params.get('src') || params.get('utm_source') || '').slice(0, 40);
  var ref = '';
  try { if (document.referrer) { var r = new URL(document.referrer); if (r.hostname !== host) ref = r.hostname; } } catch (e) {}
  var queue = [];
  var timer = null;

  function currentView() { return document.documentElement.getAttribute('data-view') || 'home'; }

  function send(useBeacon) {
    if (!queue.length) return;
    var body = JSON.stringify({ pid: pid, src: src, ref: ref, w: window.innerWidth, e: queue.splice(0, 25) });
    try {
      if (useBeacon && navigator.sendBeacon) { navigator.sendBeacon(ENDPOINT, new Blob([body], { type: 'text/plain' })); }
      else { fetch(ENDPOINT, { method: 'POST', body: body, keepalive: true, headers: { 'Content-Type': 'text/plain' } }).catch(function () {}); }
    } catch (e) {}
    if (queue.length) send(useBeacon);
  }
  function track(type, name, value) {
    queue.push({ t: type, n: String(name || '').slice(0, 90), v: value | 0 });
    clearTimeout(timer);
    timer = setTimeout(function () { send(false); }, 1500);
  }

  // 1. page visit
  track('pv', currentView());

  // 2. section views (the site switches sections without reloading)
  var lastView = currentView();
  new MutationObserver(function () {
    var v = currentView();
    if (v !== lastView && !document.documentElement.hasAttribute('data-editing')) { lastView = v; track('view', v); }
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-view'] });

  // 3. clicks
  function label(el) { return (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60); }
  document.addEventListener('click', function (ev) {
    var el = ev.target && ev.target.closest ? ev.target.closest('a,button') : null;
    if (!el) return;
    var where = currentView();
    var href = el.getAttribute('href') || '';
    if (/forms\.gle|docs\.google\.com\/forms/.test(href)) { track('reg', label(el) + ' @ ' + where); return; }
    if (href.indexOf('/downloads/') > -1) { track('dl', decodeURIComponent(href.split('/').pop())); return; }
    if (href.indexOf('mailto:') === 0) { track('contact', 'Email'); return; }
    if (href.indexOf('tel:') === 0) { track('contact', 'Phone ' + href.slice(-5)); return; }
    if (/^https?:/.test(href)) {
      try { var u = new URL(href); if (u.hostname !== host) { track('out', u.hostname.replace(/^www\./, '')); return; } } catch (e) {}
    }
    if (el.classList.contains('tab')) { track('tab', label(el)); return; }
    if (el.matches('.btn,.xcard,.mainnav a,.crumb a,.foot-links a,.more a,.wordmark')) track('click', label(el) + ' @ ' + where);
  }, true);

  // 4. engaged time: seconds the page is visible and the visitor has interacted within the last 30 s
  var active = 0, lastInteract = Date.now(), reported = 0, maxScroll = 0;
  ['pointerdown', 'keydown', 'scroll', 'touchstart', 'mousemove'].forEach(function (n) {
    addEventListener(n, function () { lastInteract = Date.now(); }, { passive: true });
  });
  addEventListener('scroll', function () {
    var h = document.documentElement.scrollHeight - innerHeight;
    if (h > 0) maxScroll = Math.max(maxScroll, Math.round(100 * scrollY / h));
  }, { passive: true });
  setInterval(function () {
    if (document.visibilityState === 'visible' && Date.now() - lastInteract < 30000) active++;
  }, 1000);
  function flushEngagement() {
    var delta = active - reported;
    if (delta > 0) { queue.push({ t: 'eng', n: currentView(), v: delta }); reported = active; }
    if (maxScroll) { queue.push({ t: 'scroll', n: currentView(), v: maxScroll }); maxScroll = 0; }
    send(true);
  }
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') flushEngagement(); });
  addEventListener('pagehide', flushEngagement);
  setInterval(function () { if (active - reported >= 60) flushEngagement(); }, 15000);
})();
