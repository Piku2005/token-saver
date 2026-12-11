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
  var downSince = Date.now();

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
      downSince = Date.now();
      beep([700, 400]);
      if (isAndroidApp) try { AndroidBridge.linkState(false); } catch (e) {}
    }
  }

  /* ---------- start / stop ---------- */
  var mode = 'online';
  function start(m) {
    mode = (typeof m === 'string') ? m : 'online';
    if (mode === 'online') {
      code = ($('code').value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (code.length < 3) { setStatus('bad', 'Code too short', 'Use at least 3 letters or numbers'); return; }
      try { localStorage.setItem('bkic-code', code); } catch (e) {}
    }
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
    if (mode === 'host') return offlineHost();
    if (mode === 'join') return offlineJoin();
    becomeHost();
    scheduleLoop();
  }

  /* ---------- no-internet mode over a phone hotspot (Android app only) ---------- */
  var off = { pc: null, timer: null, id: '' };
  function waitIce(pc) {
    return new Promise(function (res) {
      if (pc.iceGatheringState === 'complete') return res();
      var t = setTimeout(res, 3000);
      pc.addEventListener('icegatheringstatechange', function () { if (pc.iceGatheringState === 'complete') { clearTimeout(t); res(); } });
    });
  }
  function offNewPc() {
    if (off.pc) { try { off.pc.close(); } catch (e) {} }
    var pc = new RTCPeerConnection({ iceServers: [] });
    localStream.getTracks().forEach(function (t) { pc.addTrack(t, localStream); });
    pc.ontrack = function (ev) {
      if (off.pc !== pc) return;
      var st = ev.streams[0] || new MediaStream([ev.track]);
      var r = $('remote'); r.srcObject = st; r.play().catch(function () {});
      meter(st, 'mThem');
    };
    off.pc = pc;
    pcWatch(pc, function () { return off.pc === pc && running; }, function (why) {
      log(why);
      if (connected) setConnected(false);
      if (mode === 'join') { setStatus('wait', 'Reconnecting on hotspot…', why); setTimeout(offlineJoin, 1000); }
      else setStatus('wait', 'Waiting for your friend…', 'On your hotspot');
    });
    return pc;
  }
  function pcWatch(pc, current, onLost) {
    var lastBytes = 0, lastAt = Date.now(), born = Date.now();
    var iv = setInterval(function () {
      if (!current()) { clearInterval(iv); return; }
      pc.getStats().then(function (r) {
        var bytes = 0;
        r.forEach(function (st) { if (st.type === 'inbound-rtp' && (st.kind === 'audio' || st.mediaType === 'audio')) bytes += st.bytesReceived || 0; });
        var now = Date.now();
        if (bytes > lastBytes) { lastBytes = bytes; lastAt = now; if (!connected) { setStatus('ok', 'Connected (no internet)', 'Talking over the hotspot'); setConnected(true); } }
        if (!current()) return;
        if (connected && now - lastAt > 6000) { clearInterval(iv); onLost('no audio from friend'); }
        else if (!connected && lastBytes === 0 && now - born > 15000) { clearInterval(iv); onLost('could not link audio'); }
      }).catch(function () {});
    }, 1500);
  }
  function offlineHost() {
    var ips = AndroidBridge.offlineServe();
    if (/^err:/.test(ips)) { setStatus('bad', 'Could not start hotspot link', ips); return; }
    $('who').textContent = 'Hotspot phone';
    setStatus('wait', 'Waiting for your friend…', 'Your IP: ' + (ips || 'turn on your hotspot'));
    clearInterval(off.timer);
    off.timer = setInterval(function () {
      if (!running) return;
      var m = AndroidBridge.offlinePoll();
      if (!m) return;
      var i = m.indexOf('\n'), id = m.slice(0, i), sdp = m.slice(i + 1);
      log('friend found on hotspot');
      var pc = offNewPc();
      if (connected) setConnected(false);
      pc.setRemoteDescription({ type: 'offer', sdp: sdp })
        .then(function () { return pc.createAnswer(); })
        .then(function (a) { return pc.setLocalDescription({ type: 'answer', sdp: sdpTransform(a.sdp) }); })
        .then(function () { return waitIce(pc); })
        .then(function () { AndroidBridge.offlineAnswer(id, pc.localDescription.sdp); })
        .catch(function (e) { log('answer failed: ' + e.message); });
    }, 1000);
  }
  function offlineJoin() {
    if (!running || mode !== 'join') return;
    clearInterval(off.timer);
    var ipBox = ($('offIp').value || '').trim();
    AndroidBridge.offlineSetHost(ipBox);
    $('who').textContent = 'Joined hotspot';
    var host = AndroidBridge.offlineHostIp();
    if (!host) { setStatus('wait', 'Join your friend\'s hotspot', 'Connect this phone\'s Wi-Fi to the hotspot; retrying'); setTimeout(offlineJoin, 3000); return; }
    setStatus('wait', 'Linking over hotspot…', 'Hotspot phone ' + host);
    var pc = offNewPc();
    var id = Math.random().toString(36).slice(2, 10);
    off.id = id;
    pc.createOffer({ offerToReceiveAudio: true })
      .then(function (o) { return pc.setLocalDescription({ type: 'offer', sdp: sdpTransform(o.sdp) }); })
      .then(function () { return waitIce(pc); })
      .then(function () {
        if (off.pc !== pc || !running) return;
        var r = AndroidBridge.offlineOffer(id, pc.localDescription.sdp);
        if (r !== 'ok') {
          setStatus('wait', 'Hotspot phone not answering', 'Press "I have the hotspot" on the other phone. ' + host);
          setTimeout(offlineJoin, 3000); return;
        }
        var tries = 0;
        off.timer = setInterval(function () {
          if (off.pc !== pc || !running) { clearInterval(off.timer); return; }
          var ans = AndroidBridge.offlineGetAnswer(id);
          if (ans) {
            clearInterval(off.timer);
            pc.setRemoteDescription({ type: 'answer', sdp: ans }).catch(function (e) { log('link failed: ' + e.message); });
          } else if (++tries > 15) { clearInterval(off.timer); offlineJoin(); }
        }, 1000);
      }).catch(function (e) { log('offer failed: ' + e.message); setTimeout(offlineJoin, 3000); });
  }


  function stop() {
    running = false; connected = false;
    clearInterval(loopTimer); clearTimeout(callTimer); clearTimeout(signalTimer); clearTimeout(discTimer);
    try { call && call.close(); } catch (e) {}
    try { peer && peer.destroy(); } catch (e) {}
    call = null; peer = null; role = 0;
    clearInterval(off.timer); if (off.pc) { try { off.pc.close(); } catch (e) {} off.pc = null; }
    if (isAndroidApp) try { AndroidBridge.offlineStop(); } catch (e) {}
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
  $('join').addEventListener('click', function () { start('online'); });
  if (isAndroidApp) {
    $('offHost').addEventListener('click', function () { start('host'); });
    $('offJoin').addEventListener('click', function () { start('join'); });
  } else {
    $('offlineBox').classList.add('hidden'); $('offlineWeb').classList.remove('hidden');
  }

  /* ---------- friend tracker + phone call fallback ---------- */
  function partnerNum() { return ($('partnerNum').value || '').replace(/[^+0-9]/g, ''); }
  function savePartner() { try { localStorage.setItem('bkic-partner', $('partnerNum').value); } catch (e) {} }
  function trkMsg(t) { $('trkMsg').textContent = t || ''; }
  try { $('partnerNum').value = localStorage.getItem('bkic-partner') || ''; } catch (e) {}
  $('partnerNum').addEventListener('change', savePartner);
  $('trkOpen').addEventListener('click', function () { $('trk').classList.remove('hidden'); trkPoll(); });
  $('trkClose').addEventListener('click', function () { $('trk').classList.add('hidden'); });
  function callFriend(direct) {
    var n = partnerNum(); savePartner();
    if (n.length < 5) { $('trk').classList.remove('hidden'); trkMsg('Type your friend\'s phone number first.'); return; }
    if (isAndroidApp) {
      var r = AndroidBridge.callPartner(n, !!direct);
      if (r === 'perm') trkMsg('Allow phone calls for Bike Intercom, then it can call by itself.');
      else if (/^err:/.test(r)) trkMsg(r.slice(4));
    } else location.href = 'tel:' + n;
  }
  $('callNow').addEventListener('click', function () { callFriend(false); });
  $('callBtn').addEventListener('click', function () { callFriend(false); });
  if (!isAndroidApp) { $('trkAndroid').classList.add('hidden'); $('trkWeb').classList.remove('hidden'); }

  // auto call: only on the phone where it is ticked, at most 3 times in 15 minutes
  var autoCalls = [];
  try { $('autoCall').checked = localStorage.getItem('bkic-autocall') === '1'; } catch (e) {}
  $('autoCall').addEventListener('change', function () {
    try { localStorage.setItem('bkic-autocall', $('autoCall').checked ? '1' : '0'); } catch (e) {}
    if ($('autoCall').checked && isAndroidApp && !AndroidBridge.canCall()) AndroidBridge.askCallPermission();
  });
  setInterval(function () {
    if (!isAndroidApp || !running || connected || !$('autoCall').checked) return;
    if (partnerNum().length < 5 || Date.now() - downSince < 20000) return;
    var now = Date.now();
    autoCalls = autoCalls.filter(function (t) { return now - t < 15 * 60000; });
    if (autoCalls.length >= 3 || (autoCalls.length && now - autoCalls[autoCalls.length - 1] < 3 * 60000)) return;
    autoCalls.push(now);
    log('intercom down, calling friend by phone');
    callFriend(true);
  }, 2000);

  // tracker
  try { $('trkMin').value = localStorage.getItem('bkic-trkmin') || '5'; } catch (e) {}
  function trkPoll() {
    if (!isAndroidApp) return;
    var st; try { st = JSON.parse(AndroidBridge.trackState()); } catch (e) { return; }
    $('trkStart').textContent = st.running ? 'STOP TRACKING' : 'START TRACKING';
    $('trkStart').style.background = st.running ? '#7f1d1d' : '#0f766e';
    $('trkVoice').textContent = 'Voice: ' + (st.voice ? 'on' : 'off');
    var e = BKTrack.estimate(st);
    if (e) {
      $('gapBig').textContent = BKTrack.sayGap(e) + (e.ageSec > 60 ? ' (estimate)' : '');
      var mins = Math.round(e.ageSec / 60);
      var bits = ['Last message ' + (mins < 1 ? 'just now' : mins + ' min ago'), 'their speed ' + Math.round(e.friendSpeed) + ' km/h'];
      if (e.straightKm != null) bits.push('straight line ' + e.straightKm.toFixed(1) + ' km');
      if (e.minutesBehind) bits.push('you reach their spot in about ' + Math.round(e.minutesBehind) + ' min');
      if (e.stale) bits.unshift('OLD, no message for over 20 min');
      $('gapSub').textContent = bits.join(' · ');
      if (st.alerting) $('gapSub').textContent = 'STOP ALERT: gap over ' + st.alertKm + ' km · ' + $('gapSub').textContent;
    } else {
      $('gapBig').textContent = 'No message from your friend yet';
      $('gapSub').textContent = '';
    }
    var my = 'Your trip ' + Number(st.odoKm).toFixed(1) + ' km' + (st.me ? ' · GPS ok (' + Math.round(st.me.acc) + ' m)' : ' · waiting for GPS') + ' · sent ' + st.sent;
    trkMsg(st.err ? st.err + ' · ' + my : my);
  }
  setInterval(trkPoll, 2000);
  if (isAndroidApp) {
    $('trkStart').addEventListener('click', function () {
      var st = JSON.parse(AndroidBridge.trackState());
      if (st.running) { AndroidBridge.trackStop(); trkPoll(); return; }
      savePartner();
      try { localStorage.setItem('bkic-trkmin', $('trkMin').value); } catch (e) {}
      var r = AndroidBridge.trackStart(partnerNum(), parseInt($('trkMin').value, 10) || 5);
      if (r === 'perm') trkMsg('Allow SMS and location for Bike Intercom, then tap Start again.');
      else if (/^err:/.test(r)) trkMsg(r.slice(4));
      trkPoll();
    });
    $('trkAsk').addEventListener('click', function () {
      savePartner();
      var r = AndroidBridge.trackAsk();
      trkMsg(r === 'ok' ? 'Asked your friend\'s phone to send its position.' : r === 'perm' ? 'Allow SMS, then tap again.' : r.slice(4));
    });
    $('trkVoice').addEventListener('click', function () {
      var st = JSON.parse(AndroidBridge.trackState());
      AndroidBridge.trackVoice(!st.voice); trkPoll();
    });
    try { $('alertKm').value = String(JSON.parse(AndroidBridge.trackState()).alertKm || 3); } catch (e) {}
    $('alertKm').addEventListener('change', function () { AndroidBridge.trackAlertKm(parseFloat($('alertKm').value) || 3); });
    $('trkReset').addEventListener('click', function () {
      if (confirm('Reset trip distance to 0? Do this on both phones at the same spot.')) { AndroidBridge.trackReset(); trkPoll(); }
    });
  }

  /* ---------- SOS ---------- */
  var isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
  function openUrl(u) { if (isAndroidApp) { try { AndroidBridge.openUrl(u); return; } catch (e) {} } location.href = u; }
  try { $('sosNums').value = localStorage.getItem('bkic-sos') || ''; } catch (e) {}
  $('sosNums').addEventListener('change', function () { try { localStorage.setItem('bkic-sos', $('sosNums').value); } catch (e) {} });
  $('sosOpen').addEventListener('click', function () { $('sos').classList.remove('hidden'); });
  $('sosClose').addEventListener('click', function () { $('sos').classList.add('hidden'); });
  $('sosCall').addEventListener('click', function () { openUrl('tel:112'); });
  $('sosSms').addEventListener('click', function () {
    var nums = ($('sosNums').value || '').split(/[,;\s]+/).map(function (n) { return n.replace(/[^+0-9]/g, ''); }).filter(function (n) { return n.length >= 5; });
    try { localStorage.setItem('bkic-sos', $('sosNums').value); } catch (e) {}
    if (!nums.length) { $('sosInfo').textContent = 'Type at least one emergency number first.'; return; }
    $('sosInfo').textContent = 'Getting your location…';
    var sent = false;
    function send(pos) {
      if (sent) return; sent = true;
      var msg = 'SOS! I need help on my bike ride.';
      if (pos) {
        var la = pos.coords.latitude.toFixed(6), lo = pos.coords.longitude.toFixed(6);
        msg += ' My location: https://maps.google.com/?q=' + la + ',' + lo + ' (accuracy about ' + Math.round(pos.coords.accuracy) + ' m)';
      } else msg += ' (Location not available.)';
      var body = encodeURIComponent(msg);
      var url = isIOS ? 'sms:/open?addresses=' + nums.join(',') + '&body=' + body : 'sms:' + nums.join(';') + '?body=' + body;
      $('sosInfo').textContent = pos ? 'Message ready with your location. Press Send in your messages app.' : 'No location yet; message ready without it. Press Send.';
      openUrl(url);
    }
    if (!navigator.geolocation) return send(null);
    navigator.geolocation.getCurrentPosition(send, function () {
      navigator.geolocation.getCurrentPosition(send, function () { send(null); }, { enableHighAccuracy: false, timeout: 5000, maximumAge: 600000 });
    }, { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 });
  });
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
