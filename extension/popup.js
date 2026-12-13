const $ = id => document.getElementById(id);
function paint(r) {
  const ok = r && r.connected;
  $('d').className = 'dot ' + (ok ? 'on' : 'off');
  $('t').textContent = ok ? 'Connected to the Rayzo Player app' : 'Not connected: start the Rayzo Player app';
}
chrome.runtime.sendMessage({ t: 'status' }, r => paint(r));
$('re').onclick = () => { chrome.runtime.sendMessage({ t: 'status' }, r => { paint(r); setTimeout(() => chrome.runtime.sendMessage({ t: 'status' }, paint), 1200); }); };
$('dbg').onclick = async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  chrome.tabs.sendMessage(tab.id, { cmd: 'debug' }, async r => {
    if (chrome.runtime.lastError || !r) { $('m').textContent = 'Open WhatsApp Web, Messenger, Facebook or Instagram in this tab first, then try again.'; return; }
    try { await navigator.clipboard.writeText(JSON.stringify(r, null, 1)); $('m').textContent = 'Copied. Paste it in the chat if a call button is not found.'; } catch (e) { $('m').textContent = JSON.stringify(r).slice(0, 400); }
  });
};
