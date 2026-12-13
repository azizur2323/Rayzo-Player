/* Runs inside the web page itself: it can see when the page opens your microphone or camera, and when it shows a notification. */
(() => {
  if (window.__mmIsland) return;
  window.__mmIsland = true;
  const live = new Set();
  const post = () => {
    let mic = false, cam = false;
    live.forEach(t => {
      if (t.readyState === 'live') { if (t.kind === 'audio') mic = true; else if (t.kind === 'video') cam = true; }
      else live.delete(t);
    });
    try { window.postMessage({ __mmi: 1, type: 'media', mic, cam }, '*'); } catch (e) {}
  };
  try {
    const md = navigator.mediaDevices;
    if (md && md.getUserMedia) {
      const orig = md.getUserMedia.bind(md);
      md.getUserMedia = function (c) {
        return orig(c).then(s => { s.getTracks().forEach(t => { live.add(t); t.addEventListener('ended', post); }); post(); return s; });
      };
    }
  } catch (e) {}
  setInterval(post, 1500);
  /* Real calls use WebRTC: when audio from the other person is really arriving, the call is answered (before that it is only ringing or dialing). */
  const pcs = new Set();
  try {
    const NativePC = window.RTCPeerConnection;
    if (NativePC) {
      const W = function (...a) { const pc = new NativePC(...a); pcs.add(pc); return pc; };
      W.prototype = NativePC.prototype; Object.setPrototypeOf(W, NativePC);
      window.RTCPeerConnection = W; if (window.webkitRTCPeerConnection) window.webkitRTCPeerConnection = W;
    }
  } catch (e) {}
  let lastPk = 0;
  setInterval(async () => {
    if (!pcs.size) return;
    let pk = 0, conn = false;
    for (const pc of [...pcs]) {
      if (pc.connectionState === 'closed') { pcs.delete(pc); continue; }
      if (pc.connectionState === 'connected' || pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') conn = true;
      try { const st = await pc.getStats(); st.forEach(r => { if (r.type === 'inbound-rtp' && (r.kind === 'audio' || r.mediaType === 'audio')) pk += r.packetsReceived || 0; }); } catch (e) {}
    }
    const flowing = pk > lastPk + 2; lastPk = pk;
    try { window.postMessage({ __mmi: 1, type: 'rtc', connected: conn, flowing, pcs: pcs.size }, '*'); } catch (e) {}
  }, 1000);

  try {
    const N = window.Notification;
    if (N) {
      const W = function (title, opts) {
        try { window.postMessage({ __mmi: 1, type: 'notif', title: String(title || ''), body: String((opts && opts.body) || '') }, '*'); } catch (e) {}
        return new N(title, opts);
      };
      W.prototype = N.prototype;
      Object.defineProperty(W, 'permission', { get: () => N.permission });
      W.requestPermission = N.requestPermission.bind(N);
      window.Notification = W;
    }
  } catch (e) {}
})();
