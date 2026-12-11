/* Bike Intercom: 2-phone WebRTC voice link.
   Signalling: free PeerJS cloud server. Audio: direct phone-to-phone (Opus),
   with STUN + public TURN fallback for mobile networks. */
(function () {
  'use strict';
  var PREFIX = 'bkic7-';
  var ICE = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun2.l.google.com:19302'] },
    { urls: 'stun:global.stun.twilio.com:3478' },
    // free public relays (no account) for networks that block direct phone-to-phone links (CGNAT)
    { urls: ['turn:freeturn.net:3478', 'turn:freeturn.net:3478?transport=tcp', 'turns:freeturn.net:5349'], username: 'free', credential: 'free' },
    { urls: ['turn:freestun.net:3478', 'turn:freestun.net:3478?transport=tcp'], username: 'free', credential: 'free' },
    { urls: ['turn:openrelay.metered.ca:80', 'turn:openrelay.metered.ca:443', 'turn:openrelay.metered.ca:443?transport=tcp'],
      username: 'openrelayproject', credential: 'openrelayproject' }
  ];

  var $ = function (id) { return document.getElementById(id); };
  var isAndroidApp = typeof window.AndroidBridge !== 'undefined';

  var code = '', localStream = null, peer = null, role = 0, call = null;
  var running = false, connected = false, ptt = false, muted = false, speaker = false;
  var callTimer = null, loopTimer = null, signalTimer = null, discTimer = null;
  var failCount = 0, wakeLock = null, ac = null, lastConnectedAt = 0;

  function log(m) {
    var t = new Date().toTimeString().slice(0, 8);
    var el = $('log'); el.textContent = (t + ' ' + m + '\n' + el.textContent).slice(0, 1500);
    try { console.log('[intercom] ' + m); } catch (e) {}
  }
  function setStatus(kind, text, sub) {
    $('status').className = 'status s-' + kind;
    $('statusText').textContent = text;
    if (sub !== undefined) $('statusSub').textContent = sub;
  }

  /* ---------- sounds so riders know the link state without looking ---------- */
  function getAC() {
    if (!ac) { var C = window.AudioContext || window.webkitAudioContext; if (C) ac = new C(); }
    if (ac && ac.state === 'suspended') ac.resume();
    return ac;
  }
  function beep(freqs) {
    var a = getAC(); if (!a) return;
    var t = a.currentTime;
    freqs.forEach(function (f, i) {
      var o = a.createOscillator(), g = a.createGain();
      o.frequency.value = f; o.type = 'sine';
      g.gain.setValueAtTime(0.0001, t + i * 0.18);
      g.gain.exponentialRampToValueAtTime(0.35, t + i * 0.18 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.18 + 0.16);
      o.connect(g); g.connect(a.destination);
      o.start(t + i * 0.18); o.stop(t + i * 0.18 + 0.17);
    });
  }

  /* ---------- level meters ---------- */
  function meter(stream, barId) {
    var a = getAC(); if (!a || !stream) return;
    try {
      var src = a.createMediaStreamSource(stream), an = a.createAnalyser();
      an.fftSize = 512; src.connect(an);
      var buf = new Uint8Array(an.fftSize), bar = $(barId);
      (function tick() {
        an.getByteTimeDomainData(buf);
        var max = 0; for (var i = 0; i < buf.length; i++) { var v = Math.abs(buf[i] - 128); if (v > max) max = v; }
        bar.style.width = Math.min(100, max * 1.6) + '%';
        if (bar.dataset.stream === stream.id) requestAnimationFrame(tick);
      })();
      bar.dataset.stream = stream.id;
    } catch (e) { log('meter: ' + e.message); }
  }

  /* ---------- keep the screen awake ---------- */
  function keepAwake() {
    if (!('wakeLock' in navigator)) return;
    navigator.wakeLock.request('screen').then(function (w) { wakeLock = w; }).catch(function () {});
  }
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && running) {
      keepAwake();
      var r = $('remote'); if (r.srcObject && r.paused) r.play().catch(function () {});
      if (peer && peer.disconnected && !peer.destroyed) { try { peer.reconnect(); } catch (e) {} }
    }
  });

  /* ---------- lower bitrate + loss protection for weak mobile signal ---------- */
  function sdpTransform(sdp) {
    var m = sdp.match(/a=rtpmap:(\d+) opus\/48000/i);
    if (!m) return sdp;
    var pt = m[1];
    var re = new RegExp('a=fmtp:' + pt + ' ([^\\r\\n]*)');
    var extra = 'useinbandfec=1;usedtx=1;stereo=0;sprop-stereo=0;maxaveragebitrate=16000;maxplaybackrate=16000;sprop-maxcapturerate=16000;ptime=40';
    if (re.test(sdp)) return sdp.replace(re, function (all, p) {
      p = p.split(';').filter(function (x) { return !/^(useinbandfec|usedtx|stereo|sprop-stereo|maxaveragebitrate|maxplaybackrate|sprop-maxcapturerate|ptime)=/.test(x); }).join(';');
      return 'a=fmtp:' + pt + ' ' + (p ? p + ';' : '') + extra;
    });
    return sdp.replace('a=rtpmap:' + pt + ' opus/48000/2', 'a=rtpmap:' + pt + ' opus/48000/2\r\na=fmtp:' + pt + ' ' + extra);
  }

  /* ---------- mic ---------- */
  function applyMic() {
    if (!localStream) return;
    var on = ptt ? false : !muted;
    localStream.getAudioTracks().forEach(function (t) { t.enabled = on; });
    updateTalkUI(on);
  }
  function updateTalkUI(on) {
    var b = $('talk');
    b.classList.toggle('muted', !on);
    $('talkLabel').textContent = on ? 'MIC ON' : (ptt ? 'HOLD TO TALK' : 'MUTED');
    $('talkHint').textContent = ptt ? 'Hold the button while you speak' : (on ? 'Tap to mute' : 'Tap to unmute');
  }

  /* ---------- signalling ---------- */
  function hostId() { return PREFIX + code + '-host'; }
  function rnd() { return Math.random().toString(36).slice(2, 8); }

  function newPeer(id, onOpen) {
    if (peer && !peer.destroyed) { try { peer.destroy(); } catch (e) {} }
    var p = new Peer(id, { debug: 1, pingInterval: 5000, config: { iceServers: ICE, sdpSemantics: 'unified-plan' } });
    peer = p;
    p.on('open', function (got) { if (p !== peer) return; log('signal open as ' + got); onOpen(p); });
    p.on('call', function (c) { if (p !== peer) return; onIncoming(c); });
    p.on('disconnected', function () {
      if (p !== peer || p.destroyed || !running) return;
      log('signal lost, retrying');
      clearTimeout(signalTimer);
      signalTimer = setTimeout(function () { if (p === peer && !p.destroyed && p.disconnected) { try { p.reconnect(); } catch (e) { restartSignal(2000); } } }, 2000);
    });
    p.on('error', function (err) {
      if (p !== peer) return;
      var type = err && err.type;
      log('error: ' + type);
      if (type === 'unavailable-id') {
        // someone (the other phone) is already the host: become the caller
        becomeCaller();
      } else if (type === 'peer-unavailable') {
        // the host isn't there: try to become the host ourselves
        if (role === 2) { clearTimeout(callTimer); call = null; becomeHost(); }
      } else if (type === 'browser-incompatible') {
        setStatus('bad', 'This browser cannot do calls', 'Use Chrome on Android or Safari on iPhone');
      } else {
        restartSignal(3000);
      }
    });
    return p;
  }

  function restartSignal(delay) {
    if (!running) return;
    clearTimeout(signalTimer);
    signalTimer = setTimeout(function () {
      if (!running) return;
      if (connected) {
        // keep the live audio; only re-open signalling when it's dead
        if (peer && peer.disconnected && !peer.destroyed) { try { peer.reconnect(); } catch (e) {} }
        return;
      }
      becomeHost();
    }, delay);
  }

  function becomeHost() {
    if (!running) return;
    role = 0;
    setStatus('wait', 'Waiting for your friend…', 'Code ' + code + ' · searching');
    newPeer(hostId(), function () { role = 1; $('who').textContent = 'Phone A'; failCount = 0; });
  }
  function becomeCaller() {
    if (!running) return;
    newPeer(PREFIX + code + '-g' + rnd(), function () {
      role = 2; $('who').textContent = 'Phone B'; failCount = 0;
      placeCall();
    });
  }

  function placeCall() {
    if (!running || role !== 2 || !peer || peer.destroyed || peer.disconnected) return;
    if (call && connected) return;
    if (call) { try { call.close(); } catch (e) {} call = null; }
    setStatus('wait', 'Calling your friend…', 'Code ' + code);
    var c = peer.call(hostId(), localStream, { sdpTransform: sdpTransform });
    if (!c) { scheduleLoop(); return; }
    attachCall(c);
    clearTimeout(callTimer);
    callTimer = setTimeout(function () {
      if (call === c && !connected) {
        failCount++;
        log('no answer (' + failCount + ')');
        try { c.close(); } catch (e) {}
        call = null;
        if (failCount >= 3) { failCount = 0; becomeHost(); } else placeCall();
      }
    }, 10000);
  }

  function scheduleLoop() {
    clearInterval(loopTimer);
    loopTimer = setInterval(function () {
      if (!running) return;
      if (role === 2 && !connected && !call) placeCall();
      if (peer && peer.disconnected && !peer.destroyed) { try { peer.reconnect(); } catch (e) {} }
      if (peer && peer.destroyed && !connected) becomeHost();
    }, 3000);
  }

  function onIncoming(c) {
    log('incoming call');
    if (call && call !== c) { try { call.close(); } catch (e) {} }
    c.answer(localStream, { sdpTransform: sdpTransform });
    attachCall(c);
  }

  function attachCall(c) {
    call = c;
    c.on('stream', function (s) {
      if (call !== c) return;
      var r = $('remote');
      if (r.srcObject !== s) { r.srcObject = s; }
      r.play().catch(function (e) { log('play blocked: ' + e.message); });
      meter(s, 'mThem');
      setConnected(true);
    });
    c.on('close', function () { if (call === c) lost('call closed'); });
    c.on('error', function (e) { if (call === c) lost('call error ' + (e && e.type)); });
    var pc = c.peerConnection;
    if (pc) { watchdog(c, pc); setTimeout(function () { capBitrate(pc); }, 1500); }
    if (pc) {
      var watch = function () {
        var st = pc.iceConnectionState;
        if (call !== c) return;
        if (st === 'connected' || st === 'completed') {
          clearTimeout(discTimer);
          if (!connected && $('remote').srcObject) setConnected(true);
        } else if (st === 'disconnected') {
          setStatus('wait', 'Weak signal…', 'Holding the line');
          clearTimeout(discTimer);
          discTimer = setTimeout(function () {
            if (call === c && pc.iceConnectionState !== 'connected' && pc.iceConnectionState !== 'completed') {
              try { pc.restartIce && pc.restartIce(); } catch (e) {}
              discTimer = setTimeout(function () {
                if (call === c && pc.iceConnectionState !== 'connected' && pc.iceConnectionState !== 'completed') lost('signal dropped');
              }, 5000);
            }
          }, 3000);
        } else if (st === 'failed' || st === 'closed') {
          lost('link ' + st);
        }
      };
      pc.addEventListener('iceconnectionstatechange', watch);
    }
  }

  function capBitrate(pc) {
    try {
      pc.getSenders().forEach(function (snd) {
        if (!snd.track || snd.track.kind !== 'audio' || !snd.getParameters) return;
        var prm = snd.getParameters();
        if (!prm.encodings || !prm.encodings.length) prm.encodings = [{}];
        prm.encodings[0].maxBitrate = 16000;
        prm.encodings[0].priority = 'high';
        prm.encodings[0].networkPriority = 'high';
        snd.setParameters(prm).catch(function () {});
      });
    } catch (e) {}
  }

  /* when the phone switches network (tower change, 4G to 3G), refresh the link at once */
  function onNetChange() {
    if (!running) return;
    log('network changed');
    if (peer && peer.disconnected && !peer.destroyed) { try { peer.reconnect(); } catch (e) {} }
    if (call && call.peerConnection && call.peerConnection.restartIce) { try { call.peerConnection.restartIce(); } catch (e) {} }
    if (!call && role === 2) setTimeout(placeCall, 500);
  }
  window.addEventListener('online', onNetChange);
  if (navigator.connection && navigator.connection.addEventListener) navigator.connection.addEventListener('change', onNetChange);

  /* audio watchdog: if no audio packets arrive for a while, the link is dead */
  function watchdog(c, pc) {
    var lastBytes = 0, lastAt = Date.now(), born = Date.now();
    var iv = setInterval(function () {
      if (call !== c || !running) { clearInterval(iv); return; }
      pc.getStats().then(function (r) {
        var bytes = 0;
        r.forEach(function (st) { if (st.type === 'inbound-rtp' && (st.kind === 'audio' || st.mediaType === 'audio')) bytes += st.bytesReceived || 0; });
        var now = Date.now();
        if (bytes > lastBytes) {
          lastBytes = bytes; lastAt = now;
          if (!connected && $('remote').srcObject) setConnected(true);
        }
        if (call !== c) return;
        if (connected && now - lastAt > 8000) { clearInterval(iv); lost('no audio from friend'); }
        else if (!connected && lastBytes === 0 && now - born > 15000) { clearInterval(iv); lost('could not link audio'); }
      }).catch(function () {});
    }, 2000);
  }

  function lost(why) {
    log(why);
    var c = call; call = null;
    clearTimeout(discTimer);
    try { c && c.close(); } catch (e) {}
    if (connected) setConnected(false);
    if (!running) return;
    setStatus('wait', 'Reconnecting…', why);
    if (role === 2) setTimeout(placeCall, 1500);
    if (peer && peer.disconnected && !peer.destroyed) { try { peer.reconnect(); } catch (e) {} }
  }

  function setConnected(on) {
    if (on === connected) return;
    connected = on;
    if (on) {
      lastConnectedAt = Date.now();
      setStatus('ok', 'Connected', 'Talking with your friend');
      beep([660, 990]);
      clearTimeout(callTimer); failCount = 0;
      if (isAndroidApp) try { AndroidBridge.linkState(true); } catch (e) {}
    } else {
      beep([700, 400]);
      if (isAndroidApp) try { AndroidBridge.linkState(false); } catch (e) {}
    }
  }

  /* ---------- start / stop ---------- */
  function start() {
    code = ($('code').value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length < 3) { setStatus('bad', 'Code too short', 'Use at least 3 letters or numbers'); return; }
    try { localStorage.setItem('bkic-code', code); } catch (e) {}
    getAC(); beep([880]);
    var r = $('remote'); r.play().catch(function () {});
    setStatus('wait', 'Starting mic…', '');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setStatus('bad', 'Mic not available', 'Open this page over https in Chrome or Safari');
      return;
    }
    navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1, sampleRate: { ideal: 16000 } },
      video: false
    }).then(gotStream).catch(function (e) {
      if (/[?&]test=1/.test(location.search)) { // test mode only: a tone instead of a mic
        var a = getAC(), o = a.createOscillator(), d = a.createMediaStreamDestination();
        o.frequency.value = 300 + Math.random() * 400; o.connect(d); o.start();
        return gotStream(d.stream);
      }
      setStatus('bad', 'Microphone blocked', 'Allow the microphone and try again (' + e.name + ')');
    });
  }

  function gotStream(s) {
    localStream = s;
    running = true;
    $('setup').classList.add('hidden');
    $('live').classList.remove('hidden');
    applyMic();
    meter(s, 'mMe');
    keepAwake();
    if (isAndroidApp) try { AndroidBridge.started(); } catch (e) {}
    becomeHost();
    scheduleLoop();
  }


  function stop() {
    running = false; connected = false;
    clearInterval(loopTimer); clearTimeout(callTimer); clearTimeout(signalTimer); clearTimeout(discTimer);
    try { call && call.close(); } catch (e) {}
    try { peer && peer.destroy(); } catch (e) {}
    call = null; peer = null; role = 0;
    if (localStream) localStream.getTracks().forEach(function (t) { t.stop(); });
    localStream = null;
    $('remote').srcObject = null;
    if (wakeLock) { try { wakeLock.release(); } catch (e) {} wakeLock = null; }
    if (isAndroidApp) try { AndroidBridge.linkState(false); AndroidBridge.stopped(); } catch (e) {}
    $('live').classList.add('hidden'); $('setup').classList.remove('hidden');
    $('who').textContent = '';
    setStatus('bad', 'Not connected', 'Enter the same code on both phones');
  }

  /* ---------- UI wiring ---------- */
  $('join').addEventListener('click', start);
  $('code').addEventListener('keydown', function (e) { if (e.key === 'Enter') start(); });
  $('leave').addEventListener('click', stop);

  var talk = $('talk');
  talk.addEventListener('click', function () { if (!ptt) { muted = !muted; applyMic(); } });
  function pttDown(e) { if (!ptt || !localStream) return; e.preventDefault(); localStream.getAudioTracks().forEach(function (t) { t.enabled = true; }); updateTalkUI(true); }
  function pttUp() { if (!ptt || !localStream) return; localStream.getAudioTracks().forEach(function (t) { t.enabled = false; }); updateTalkUI(false); }
  talk.addEventListener('pointerdown', pttDown);
  ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (ev) { talk.addEventListener(ev, pttUp); });

  $('modeBtn').addEventListener('click', function () {
    ptt = !ptt; muted = false;
    $('modeBtn').textContent = 'Mode: ' + (ptt ? 'Push to talk' : 'Open mic');
    applyMic();
  });

  if (isAndroidApp) {
    $('spkBtn').addEventListener('click', function () {
      speaker = !speaker;
      try { AndroidBridge.setSpeaker(speaker); } catch (e) {}
      $('spkBtn').textContent = 'Speaker: ' + (speaker ? 'on' : 'off');
      $('spkBtn').classList.toggle('on', speaker);
    });
  } else {
    $('spkBtn').classList.add('hidden');
  }

  window.addEventListener('pagehide', function () { try { peer && peer.destroy(); } catch (e) {} });

  try { var saved = localStorage.getItem('bkic-code'); if (saved) $('code').value = saved; } catch (e) {}
  if (!window.Peer) setStatus('bad', 'App failed to load', 'Check your internet and reopen');
  window.__intercom = { start: start, stop: stop, state: function () { return { role: role, connected: connected, running: running }; } };
})();
