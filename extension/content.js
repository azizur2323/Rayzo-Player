/* Watches the page for an incoming or running call, tells the island, and presses Accept / Decline / End when the island asks. */
(() => {
  const host = location.hostname;
  const APP = /whatsapp/.test(host) ? 'WhatsApp' : /messenger/.test(host) ? 'Messenger' : /facebook/.test(host) ? 'Facebook' : /instagram/.test(host) ? 'Instagram'
    : /meet\.google/.test(host) ? 'Google Meet' : /discord/.test(host) ? 'Discord' : /telegram/.test(host) ? 'Telegram' : /teams/.test(host) ? 'Teams' : /zoom/.test(host) ? 'Zoom' : host;
  let media = { mic: false, cam: false }, call = { state: 'idle', name: '', since: 0 }, cool = 0, rtc = { connected: false, flowing: false, pcs: 0, at: 0 };
  const send = m => { try { chrome.runtime.sendMessage(m); } catch (e) {} };
  window.addEventListener('message', e => {
    if (e.source !== window || !e.data || !e.data.__mmi) return;
    const d = e.data;
    if (d.type === 'media') { if (d.mic !== media.mic || d.cam !== media.cam) { media = { mic: d.mic, cam: d.cam }; send({ t: 'media', mic: d.mic, cam: d.cam, app: APP }); } }
    else if (d.type === 'rtc') rtc = { connected: !!d.connected, flowing: !!d.flowing, pcs: d.pcs | 0, at: Date.now() };
    else if (d.type === 'notif') send({ t: 'notif', app: APP, title: d.title, body: d.body });
  });
  const RE_ACC = /^(accept|answer|pick up|receive|join( now)?)(\b|$)|accept call|answer call|গ্রহণ|ধরুন/i;
  const RE_DEC = /^(decline|reject|dismiss|ignore|not now)(\b|$)|decline call|reject call|প্রত্যাখ্যান|বাতিল/i;
  const RE_END = /end call|hang up|leave call|^leave( call)?$|^end$|disconnect|call end|কল শেষ|কেটে দিন/i;
  const RE_DIAL = /calling|ringing|connecting|waiting|dialing|কল করা হচ্ছে/i;
  const RE_RING = /incoming (voice |video |audio |group )?call|is calling|calling you|ringing|\bcalling\b|কল করছে|ইনকামিং/i;
  const lab = el => String(el.getAttribute('aria-label') || el.getAttribute('title') || el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
  const vis = el => { const r = el.getBoundingClientRect(); if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.right < 0) return false; const cs = getComputedStyle(el); return cs.visibility !== 'hidden' && cs.display !== 'none'; };
  const cands = () => Array.from(document.querySelectorAll('button,[role="button"],[aria-label],div[tabindex]')).slice(0, 900).filter(vis);
  function findRing() {
    let acc = null, dec = null;
    for (const el of cands()) {
      const l = lab(el); if (!l || l.length > 40) continue;
      if (!acc && RE_ACC.test(l)) acc = el; else if (!dec && RE_DEC.test(l)) dec = el;
      if (acc && dec) break;
    }
    if (!acc || !dec) return null;
    let a = acc, card = null;
    for (let i = 0; a && i < 9; i++, a = a.parentElement) { if (a.contains(dec)) { card = a; break; } }
    if (!card) return null;
    const text = (card.innerText || '').replace(/\s+/g, ' ');
    if (!RE_RING.test(text) && !/call/i.test(text + ' ' + lab(acc) + ' ' + lab(dec))) return null;
    const lines = (card.innerText || '').split('\n').map(s => s.trim()).filter(s => s && s.length < 60 && !RE_RING.test(s) && !RE_ACC.test(s) && !RE_DEC.test(s) && !/^(voice|video|audio|call|group|whatsapp|messenger|facebook|instagram)( call)?$/i.test(s));
    return { acc, dec, name: lines[0] || document.title.replace(/^\(\d+\)\s*/, '') };
  }
  const findEnd = () => { for (const el of cands()) { const l = lab(el); if (l && l.length < 30 && RE_END.test(l)) return el; } return null; };
  const report = () => send({ t: 'call', state: call.state, name: call.name, app: APP, since: call.since });
  const idle = () => { call = { state: 'idle', name: '', since: 0 }; };
  function dialingText() {
    const e = findEnd(); if (!e) return false; let a = e, t = '';
    for (let i = 0; a && i < 7; i++, a = a.parentElement) { t = a.innerText || ''; if (t.length > 25) break; }
    return RE_DIAL.test(t);
  }
  const answered = now => (rtc.pcs > 0 && now - rtc.at < 4000) ? rtc.flowing : (!dialingText() && now - call.since > 4500);
  function scan() {
    if (document.hidden && call.state === 'idle' && !media.mic) return;
    const now = Date.now(), inMedia = media.mic || media.cam, ring = findRing();
    if (ring) {
      if (call.state !== 'ringing' || call.name !== ring.name) { call = { state: 'ringing', name: ring.name, since: now }; report(); }
      call.gone = 0; return;
    }
    if (call.state === 'ringing') {                                    // the ring card went away
      if (call.accepted || inMedia) { call = { state: 'connecting', name: call.name, since: now, ok: now }; report(); }
      else if (!call.gone) call.gone = now;
      else if (now - call.gone > 6000) { call.state = 'ended'; report(); idle(); }
      return;
    }
    if (call.state === 'connecting' || call.state === 'dialing') {      // not answered yet: no timer until the other person's voice arrives
      if (inMedia || findEnd()) call.ok = now;
      if (answered(now)) { call = { state: 'active', name: call.name, since: now, ok: now }; report(); }
      else if (now - (call.ok || now) > 6000 || now - call.since > 90000) { call.state = 'ended'; report(); idle(); }
      return;
    }
    if (call.state === 'active') {
      if (inMedia || findEnd()) call.ok = now;
      else if (now - (call.ok || now) > 5000) { call.state = 'ended'; report(); idle(); }
      return;
    }
    if (now > cool && inMedia && findEnd()) { call = { state: 'dialing', name: call.name || document.title.replace(/^\(\d+\)\s*/, ''), since: now, ok: now }; report(); }
  }
  setInterval(scan, 900);
  setInterval(() => { if (call.state !== 'idle') send({ t: 'ping' }); }, 10000);
  const click = el => { try { el.focus && el.focus(); } catch (e) {} ['pointerdown', 'mousedown', 'pointerup', 'mouseup'].forEach(t => el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window }))); el.click(); };
  chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (!msg) return;
    if (msg.cmd === 'call') {
      const r = findRing();
      if (msg.action === 'accept' && r) { click(r.acc); call = { state: 'connecting', name: r.name, since: Date.now(), ok: Date.now(), accepted: true }; report(); }
      else if (msg.action === 'decline' && r) { click(r.dec); call.state = 'ended'; report(); idle(); cool = Date.now() + 5000; }
      else if (msg.action === 'hangup') { const e = findEnd(); if (e) click(e); else if (r) click(r.dec); if (call.state !== 'idle') { call.state = 'ended'; report(); idle(); } cool = Date.now() + 5000; }
      setTimeout(scan, 300);
    } else if (msg.cmd === 'debug') {
      reply({ app: APP, url: location.hostname, call, media, ring: !!findRing(), end: !!findEnd(), labels: cands().map(lab).filter(Boolean).slice(0, 60) });
    }
  });
})();
