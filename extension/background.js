/* Connects the browser to the Rayzo Player app on this computer (ws://127.0.0.1:8788) and passes calls and microphone/camera state along. */
let ws = null, connected = false, lastMsg = 0, lastCallTab = null;
const states = new Map();
function send(m) { try { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); } catch (e) {} }
function flushMedia() { let mic = false, cam = false; states.forEach(s => { mic = mic || s.mic; cam = cam || s.cam; }); send({ t: 'media', mic, cam }); }
function connect() {
  if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
  try { ws = new WebSocket('ws://127.0.0.1:8788'); } catch (e) { ws = null; return; }
  ws.onopen = () => { connected = true; send({ t: 'hello', browser: /Edg\//.test(navigator.userAgent) ? 'Edge' : 'Chrome', v: chrome.runtime.getManifest().version }); flushMedia(); };
  ws.onmessage = e => {
    try {
      const m = JSON.parse(e.data);
      if (m.t === 'call' && lastCallTab) chrome.tabs.sendMessage(lastCallTab.tab, { cmd: 'call', action: m.action }, { frameId: lastCallTab.frame }).catch(() => {});
    } catch (err) {}
  };
  ws.onclose = () => { connected = false; ws = null; };
  ws.onerror = () => { try { ws.close(); } catch (e) {} };
}
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (!m) return;
  if (m.t === 'status') { reply({ connected, lastMsg }); return; }
  const key = (sender.tab ? sender.tab.id : 'x') + ':' + (sender.frameId || 0);
  connect();
  if (m.t === 'media') { states.set(key, { mic: !!m.mic, cam: !!m.cam }); flushMedia(); return; }
  if (m.t === 'call' && m.state !== 'ended' && m.state !== 'idle' && sender.tab) lastCallTab = { tab: sender.tab.id, frame: sender.frameId || 0 };
  lastMsg = Date.now();
  if (m.t !== 'ping') send(m);
});
chrome.tabs.onRemoved.addListener(id => { let ch = false; for (const k of [...states.keys()]) if (k.startsWith(id + ':')) { states.delete(k); ch = true; } if (ch) flushMedia(); });
chrome.alarms.create('mm-keep', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => connect());
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
connect();
