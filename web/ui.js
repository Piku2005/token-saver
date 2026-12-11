/* Look-and-feel only: onboarding, home cards, live call screen. App logic stays in app.js. */
(function () {
  function $(id) { return document.getElementById(id); }
  var isAndroidApp = typeof window.AndroidBridge !== 'undefined';

  /* greeting */
  var h = new Date().getHours();
  $('greet').textContent = h < 12 ? 'Good morning, rider' : h < 17 ? 'Good afternoon, rider' : 'Good evening, rider';

  /* home cards */
  $('sosCard').addEventListener('click', function () { $('sosOpen').click(); });
  $('trkOpen2').addEventListener('click', function () { $('trkOpen').click(); });
  $('callBtn2').addEventListener('click', function () { $('callBtn').click(); });
  $('hotspotOpen').addEventListener('click', function () {
    var box = isAndroidApp ? $('offlineBox') : $('offlineWeb');
    box.classList.toggle('hidden');
    if (!box.classList.contains('hidden')) box.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  if (!isAndroidApp) $('offlineWeb').classList.add('hidden'); // shown from the card instead

  /* live call card mirrors the status line, the tracker gap and the call time */
  function mirror() {
    $('liveStatus').textContent = $('statusText').textContent;
    var gap = $('gapBig').textContent;
    var sub = $('statusSub').textContent;
    $('liveGap').textContent = /^Friend|Your friend/.test(gap) ? gap : sub;
  }
  new MutationObserver(mirror).observe($('status'), { subtree: true, childList: true, characterData: true });
  new MutationObserver(mirror).observe($('gapBig'), { subtree: true, childList: true, characterData: true });
  mirror();

  var since = 0;
  setInterval(function () {
    var ok = $('status').classList.contains('s-ok');
    if (ok && !since) since = Date.now();
    if (!ok) since = 0;
    if (!since) { $('callTimer').textContent = '--:--'; return; }
    var s = Math.floor((Date.now() - since) / 1000);
    var m = Math.floor(s / 60), hh = Math.floor(m / 60);
    $('callTimer').textContent = (hh ? hh + ':' + String(m % 60).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0');
  }, 1000);

  /* orb grows with the friend's voice */
  setInterval(function () {
    var w = parseFloat($('mThem').style.width) || 0;
    $('orb').style.transform = 'scale(' + (1 + Math.min(w, 100) / 350) + ')';
  }, 90);

  /* onboarding: dark aurora slides, shown once */
  var slides = [
    { a: 'i-wave', b: 'i-mic', h: 'Talk bike<br>to bike,<br><em>hands free</em>',
      p: 'Open-mic voice between two phones over mobile data. Earphones in, phone in the mount, eyes on the road.' },
    { a: 'i-tower', b: 'i-wifi', h: 'No internet?<br>Still<br><em>connected</em>',
      p: 'Hotspot mode, a one-tap phone call, and a GPS tracker that talks over plain SMS through the nearest tower.' },
    { a: 'i-shield', b: 'i-pin', h: 'Stay together,<br><em>stay safe</em>',
      p: 'Both phones say “please stop” when you drift 3 km apart. One tap sends your location to your emergency contacts.' }
  ];
  var idx = 0;
  function show(i) {
    idx = i;
    var s = slides[i], el = $('onbSlide');
    $('gA').innerHTML = '<svg><use href="#' + s.a + '"/></svg>';
    $('gB').innerHTML = '<svg><use href="#' + s.b + '"/></svg>';
    el.innerHTML = '<h2>' + s.h + '</h2><p>' + s.p + '</p>';
    el.classList.remove('fade'); void el.offsetWidth; el.classList.add('fade');
    var dots = $('onbDots').children;
    for (var k = 0; k < dots.length; k++) dots[k].classList.toggle('on', k === i);
    $('onbNext').firstChild.nodeValue = i === slides.length - 1 ? 'Get started ' : 'Next ';
    $('onbSkip').style.visibility = i === slides.length - 1 ? 'hidden' : 'visible';
  }
  function done() {
    try { localStorage.setItem('bkic-onb', '1'); } catch (e) {}
    $('onb').classList.add('hidden');
  }
  var seen = false;
  try { seen = localStorage.getItem('bkic-onb') === '1'; } catch (e) {}
  if (/[?&]onb=1/.test(location.search)) seen = false;
  if (/[?&]test=1/.test(location.search)) seen = true;
  if (!seen) { $('onb').classList.remove('hidden'); show(0); }
  $('onbNext').addEventListener('click', function () { if (idx < slides.length - 1) show(idx + 1); else done(); });
  $('onbSkip').addEventListener('click', done);
  var x0 = null;
  $('onb').addEventListener('touchstart', function (e) { x0 = e.touches[0].clientX; }, { passive: true });
  $('onb').addEventListener('touchend', function (e) {
    if (x0 === null) return;
    var dx = e.changedTouches[0].clientX - x0; x0 = null;
    if (dx < -50 && idx < slides.length - 1) show(idx + 1);
    else if (dx > 50 && idx > 0) show(idx - 1);
  });
  window.__ui = { show: show, done: done };
})();
