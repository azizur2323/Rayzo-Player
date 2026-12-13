const { app, BrowserWindow, webContents, ipcMain, screen, globalShortcut, dialog, protocol, Tray, Menu, nativeImage, shell, powerSaveBlocker, net, desktopCapturer, session, powerMonitor, clipboard } = require('electron');
const path = require('path'), fs = require('fs'), crypto = require('crypto');
const { Readable } = require('stream');
const { spawn, execFile } = require('child_process');

protocol.registerSchemesAsPrivileged([{
  scheme: 'app',
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true }
}]);

if (!app.requestSingleInstanceLock()) app.quit();
app.setAppUserModelId('com.me.musicplayer');
process.on('uncaughtException', err => { try { fs.appendFileSync(path.join(app.getPath('userData'), 'errors.log'), new Date().toISOString() + ' ' + (err && err.stack || err) + '\n'); } catch (e) {} });   // a stray error must never open a pop-up
process.on('unhandledRejection', () => {});
// timers keep running when the window is hidden (backgroundThrottling:false below), but Chromium may stop DRAWING a window that is covered or minimized
// Windows media controls (lock screen, AirPods, volume flyout) come from the page's Media Session; keyboard keys also have a backup hotkey below.
// The page ignores the second of two identical commands that arrive within half a second, so nothing fires twice.
app.commandLine.appendSwitch('disable-features', 'MediaSessionService,IsolateOrigins,site-per-process');   // the YouTube player lives inside the main process instead of getting a process of its own
app.commandLine.appendSwitch('disable-site-isolation-trials');

const AUDIO = new Set(['.mp3', '.flac', '.wav', '.ogg', '.opus', '.m4a', '.aac', '.weba']);
const COVER_NAMES = ['cover.jpg', 'cover.png', 'folder.jpg', 'folder.png', 'front.jpg', 'album.jpg', 'albumart.jpg'];
const MIME = { '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.opus': 'audio/ogg',
  '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.weba': 'audio/webm', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.png': 'image/png', '.webp': 'image/webp', '.html': 'text/html; charset=utf-8' };
const bootLaunch = process.argv.includes('--boot') || process.argv.includes('--hidden');
const loginOpts = () => ({ path: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath, args: ['--boot'] });
const loginOn = () => { try { return app.getLoginItemSettings(loginOpts()).openAtLogin; } catch (e) { return false; } };
const setLogin = v => { try { app.setLoginItemSettings(Object.assign({ openAtLogin: v }, loginOpts())); } catch (e) {} };
const W = 740, H = 340;                       // island window (transparent, pill is drawn inside)
const preload = path.join(__dirname, 'preload.js');
const iconPath = path.join(__dirname, 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png');

let settings = { folder: null, known: null, island: true, bounds: null, bootMode: 'ask', askedStartup: false, folders: [], extra: [], dedupe: true };
let tagCache = {};
let main = null, island = null, tray = null, quitting = false, lastMeta = null, lastCfg = null;
let watcher = null, watchers = [], watchTimer = 0, lastSig = '', dragStart = null, askPending = false;
let libTracks = [];
let userClosing = false;
const lyIndex = new Map();

/* ---------------- settings + cache ---------------- */
const U = () => app.getPath('userData');
const COVERS = () => path.join(U(), 'covers');
const THUMBS = () => path.join(U(), 'thumbs');
function loadAll() {
  try { Object.assign(settings, JSON.parse(fs.readFileSync(path.join(U(), 'settings.json'), 'utf8'))); } catch (e) {}
  try { tagCache = JSON.parse(fs.readFileSync(path.join(U(), 'tags.json'), 'utf8')); } catch (e) { tagCache = {}; }
  fs.mkdirSync(COVERS(), { recursive: true });
  fs.mkdirSync(THUMBS(), { recursive: true });
}
const saveSettings = () => { try { fs.writeFileSync(path.join(U(), 'settings.json'), JSON.stringify(settings)); } catch (e) {} };
let tagTimer = 0;
const saveTags = () => { clearTimeout(tagTimer); tagTimer = setTimeout(() => { try { fs.writeFileSync(path.join(U(), 'tags.json'), JSON.stringify(tagCache)); } catch (e) {} }, 600); };
const roots = () => [settings.folder].concat(settings.folders || []).filter(Boolean);
const inFolder = p => {
  const rp = path.resolve(p).toLowerCase();
  if ((settings.extra || []).some(x => path.resolve(x).toLowerCase() === rp)) return true;
  return roots().some(r => rp.startsWith((path.resolve(r) + path.sep).toLowerCase()));
};

/* ---------------- ID3 tags (mp3) ---------------- */
function id3(buf) {
  const out = {};
  try {
    if (buf.length < 10 || buf.toString('latin1', 0, 3) !== 'ID3') return out;
    const ver = buf[3], sync = p => ((buf[p] & 127) << 21) | ((buf[p + 1] & 127) << 14) | ((buf[p + 2] & 127) << 7) | (buf[p + 3] & 127);
    const end = Math.min(10 + sync(6), buf.length);
    const dec = (b, enc) => {
      let s;
      if (enc === 1 || enc === 2) {
        let le = enc === 1, o = 0;
        if (b[0] === 0xFF && b[1] === 0xFE) { le = true; o = 2; } else if (b[0] === 0xFE && b[1] === 0xFF) { le = false; o = 2; }
        const bb = Buffer.from(b.subarray(o));
        s = le ? bb.toString('utf16le') : bb.swap16().toString('utf16le');
      } else s = b.toString(enc === 3 ? 'utf8' : 'latin1');
      return s.replace(/\0+$/, '').split('\0')[0].trim();
    };
    let p = 10;
    while (p + 10 < end) {
      const id = buf.toString('latin1', p, p + 4);
      const size = ver === 4 ? sync(p + 4) : buf.readUInt32BE(p + 4);
      if (!size || !/^[A-Z0-9]{4}$/.test(id)) break;
      const body = buf.subarray(p + 10, p + 10 + size), enc = body[0];
      if (id === 'TIT2') out.title = dec(body.subarray(1), enc);
      else if (id === 'TPE1') out.artist = dec(body.subarray(1), enc);
      else if (id === 'TALB') out.album = dec(body.subarray(1), enc);
      else if (id === 'APIC' && !out.cover) {
        let i = 1; while (body[i] !== 0 && i < body.length) i++;
        const mime = body.toString('latin1', 1, i) || 'image/jpeg'; i += 2;
        if (enc === 1 || enc === 2) { while (i < body.length - 1 && !(body[i] === 0 && body[i + 1] === 0)) i += 2; i += 2; }
        else { while (body[i] !== 0 && i < body.length) i++; i++; }
        if (i < body.length) out.cover = { mime, data: Buffer.from(body.subarray(i)) };
      }
      p += 10 + size;
    }
  } catch (e) {}
  return out;
}

async function readTags(p, st) {
  const key = p.toLowerCase(), c = tagCache[key];
  if (c && c.m === st.mtimeMs && c.s === st.size) return c;
  const out = { m: st.mtimeMs, s: st.size };
  if (path.extname(p).toLowerCase() === '.mp3') {
    let fh;
    try {
      fh = await fs.promises.open(p, 'r');
      const head = Buffer.alloc(10); await fh.read(head, 0, 10, 0);
      if (head.toString('latin1', 0, 3) === 'ID3') {
        const size = ((head[6] & 127) << 21) | ((head[7] & 127) << 14) | ((head[8] & 127) << 7) | (head[9] & 127);
        const total = Math.min(size + 10, 12e6), buf = Buffer.alloc(total);
        await fh.read(buf, 0, total, 0);
        const t = id3(buf);
        out.title = t.title; out.artist = t.artist; out.album = t.album;
        if (t.cover) {
          const ext = /png/i.test(t.cover.mime) ? 'png' : 'jpg';
          const f = path.join(COVERS(), crypto.createHash('md5').update(key + st.mtimeMs).digest('hex') + '.' + ext);
          try { if (!fs.existsSync(f)) await fs.promises.writeFile(f, t.cover.data); out.cover = f; } catch (e) {}
        }
      }
    } catch (e) {} finally { if (fh) await fh.close().catch(() => {}); }
  }
  tagCache[key] = out; saveTags();
  return out;
}

/* ---------------- library scan ---------------- */
async function walk(dir, out) {
  let ents; try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!e.name.startsWith('.') && !e.name.startsWith('$') && e.name !== 'System Volume Information') await walk(p, out); }
    else if (AUDIO.has(path.extname(e.name).toLowerCase())) out.push(p);
  }
}

/* ---------------- lyrics lookup (tolerant matching) ---------------- */
const normN = s => (s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const lyrDirCache = new Map();
function lyrIndex(dir) {
  if (!lyrDirCache.has(dir)) {
    const m = new Map();
    try {
      for (const n of fs.readdirSync(dir)) {
        const e = path.extname(n).toLowerCase();
        if (e === '.lrc' || e === '.txt') {
          const b = path.basename(n, path.extname(n)).replace(/\.(mp3|wav|ogg|m4a|aac|flac|opus|weba)$/i, '');
          const k = normN(b);
          if (k && (!m.has(k) || e === '.lrc')) m.set(k, path.join(dir, n));
        }
      }
    } catch (e) {}
    lyrDirCache.set(dir, m);
  }
  return lyrDirCache.get(dir);
}
function findLyrics(p, title, artist) {
  const ext = path.extname(p), bp = p.slice(0, -ext.length);
  for (const f of [bp + '.lrc', p + '.lrc', bp + '.txt', p + '.txt']) if (fs.existsSync(f)) return f;
  const idx = lyrIndex(path.dirname(p)), base = path.basename(p, ext);
  const keys = [normN(base), normN(title), normN((artist || '') + ' ' + (title || '')), normN((title || '') + ' ' + (artist || ''))];
  const m = /^(.+?)\s+-\s+(.+)$/.exec(base); if (m) keys.push(normN(m[2]));
  for (const k of keys) if (k && idx.has(k)) return idx.get(k);
  return null;
}

/* ---------------- cover images next to songs (songname.jpg) ---------------- */
const IMG_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const imgDirCache = new Map();
function imgIndex(dir) {
  if (!imgDirCache.has(dir)) {
    const m = new Map();
    try {
      for (const n of fs.readdirSync(dir)) {
        if (IMG_EXT.has(path.extname(n).toLowerCase())) {
          const k = normN(path.basename(n, path.extname(n)));
          if (k && !m.has(k)) m.set(k, path.join(dir, n));
        }
      }
    } catch (e) {}
    imgDirCache.set(dir, m);
  }
  return imgDirCache.get(dir);
}
function findImage(p, title, artist) {
  const ext = path.extname(p), bp = p.slice(0, -ext.length);
  for (const e of ['.jpg', '.jpeg', '.png', '.webp', '.JPG', '.PNG']) if (fs.existsSync(bp + e)) return bp + e;
  const idx = imgIndex(path.dirname(p)), base = path.basename(p, ext);
  const keys = [normN(base), normN(title), normN((artist || '') + ' ' + (title || '')), normN((title || '') + ' ' + (artist || ''))];
  const m = /^(.+?)\s+-\s+(.+)$/.exec(base); if (m) keys.push(normN(m[2]));
  for (const k of keys) if (k && idx.has(k)) return idx.get(k);
  return null;
}

/* ---- exact duplicate songs: same size and same content -> the extra copy goes to the Recycle Bin ---- */
async function quickHash(p, size) {
  let fh;
  try {
    fh = await fs.promises.open(p, 'r');
    const n = Math.min(262144, size), a = Buffer.alloc(n), b = Buffer.alloc(n);
    await fh.read(a, 0, n, 0); await fh.read(b, 0, n, Math.max(0, size - n));
    return crypto.createHash('md5').update(a).update(b).update(String(size)).digest('hex');
  } catch (e) { return null; } finally { if (fh) await fh.close().catch(() => {}); }
}
async function dedupeTracks(tracks) {
  const bySize = new Map(), removed = [];
  for (const t of tracks) { if (!bySize.has(t.size)) bySize.set(t.size, []); bySize.get(t.size).push(t); }
  for (const [sz, g] of bySize) {
    if (g.length < 2 || sz < 20000) continue;
    const byHash = new Map();
    for (const t of g) { const h = await quickHash(t.path, sz); if (!h) continue; if (!byHash.has(h)) byHash.set(h, []); byHash.get(h).push(t); }
    for (const grp of byHash.values()) {
      if (grp.length < 2) continue;
      grp.sort((a, b) => (a.path.length - b.path.length) || (a.added - b.added));      // keep the original: shortest name, then oldest
      for (const d of grp.slice(1)) {
        try { await shell.trashItem(d.path); removed.push({ name: path.basename(d.path), kept: path.basename(grp[0].path) }); d._gone = true; } catch (e) {}
      }
    }
  }
  return removed;
}

async function buildLibrary() {
  const folder = settings.folder;
  if (!roots().length && !(settings.extra || []).length) return { folder: null, folders: [], tracks: [], newIds: [], newCount: 0 };
  if (folder && !fs.existsSync(folder) && !(settings.folders || []).length && !(settings.extra || []).length) return { folder, folders: roots(), missing: true, tracks: [], newIds: [], newCount: 0 };
  const files = [];
  for (const r of roots()) if (fs.existsSync(r)) await walk(r, files);
  const seen = new Set(files.map(x => x.toLowerCase()));
  for (const x of settings.extra || []) if (fs.existsSync(x) && !seen.has(x.toLowerCase())) { files.push(x); seen.add(x.toLowerCase()); }
  lyrDirCache.clear(); imgDirCache.clear();
  const dirCovers = new Map(), tracks = []; let i = 0;
  async function worker() {
    while (i < files.length) {
      const p = files[i++];
      try {
        const st = await fs.promises.stat(p), tg = await readTags(p, st);
        const ext = path.extname(p), base = path.basename(p, ext).replace(/_/g, ' ');
        let title = tg.title, artist = tg.artist;
        if (!title) { const m = /^(.+?)\s+-\s+(.+)$/.exec(base); if (m && !artist) { artist = m[1].trim(); title = m[2].trim(); } else title = base; }
        const dir = path.dirname(p);
        let cover = findImage(p, title, artist) || (tg.cover && fs.existsSync(tg.cover) ? tg.cover : null);
        if (!cover) {
          if (!dirCovers.has(dir)) { let f = null; for (const n of COVER_NAMES) { const q = path.join(dir, n); if (fs.existsSync(q)) { f = q; break; } } dirCovers.set(dir, f); }
          cover = dirCovers.get(dir);
        }
        const bp = p.slice(0, -ext.length);
        tracks.push({
          id: crypto.createHash('md5').update(p.toLowerCase()).digest('hex').slice(0, 16), path: p, title,
          artist: artist || 'Unknown artist', album: tg.album || path.basename(dir), cover: cover || null,
          lyr: !!findLyrics(p, title, artist), sync: /\.lrc$/i.test(findLyrics(p, title, artist) || ''), size: st.size, added: st.birthtimeMs || st.mtimeMs
        });
      } catch (e) {}
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  let removed = [];
  if (settings.dedupe !== false) { removed = await dedupeTracks(tracks); for (let k = tracks.length - 1; k >= 0; k--) if (tracks[k]._gone) tracks.splice(k, 1); }
  tracks.sort((a, b) => b.added - a.added);
  const ids = tracks.map(t => t.id);
  let newIds = [];
  if (Array.isArray(settings.known)) { const k = new Set(settings.known); newIds = ids.filter(x => !k.has(x)); }
  settings.known = ids; saveSettings();
  lastSig = tracks.map(t => t.id + (t.lyr ? 1 : 0) + (t.sync ? 1 : 0) + (t.cover ? 'c' : '')).join();
  warmThumbs(tracks);
  libTracks = tracks; lyIndex.clear();
  return { folder, folders: roots(), tracks, newIds, newCount: newIds.length, removed };
}

function watchFolder() {
  for (const w of watchers) { try { w.close(); } catch (e) {} }
  watchers = [];
  for (const r of roots()) {
    if (!fs.existsSync(r)) continue;
    try {
      watchers.push(fs.watch(r, { recursive: true }, () => {
        clearTimeout(watchTimer);
        watchTimer = setTimeout(async () => {
          const before = lastSig, lib = await buildLibrary();
          if (lastSig !== before && main && !main.isDestroyed()) main.webContents.send('lib:changed', lib);
        }, 2500);
      }));
    } catch (e) {}
  }
}

/* ---------------- app:// protocol (same-origin audio so the visualizer works) ---------------- */
/* ---- cover thumbnails: huge embedded covers (3000px) are slow to decode, so 800px copies are made quietly in the background ---- */
const thumbQ = new Map(), thumbSkip = new Set();
let thumbBusy = false;
const thumbPath = (p, mt) => path.join(THUMBS(), crypto.createHash('md5').update(p + mt + 'w800').digest('hex') + '.jpg');
async function runThumbs() {
  if (thumbBusy) return; thumbBusy = true;
  try {
    while (thumbQ.size) {
      const [out, src] = thumbQ.entries().next().value; thumbQ.delete(out);
      try {
        if (!fs.existsSync(out)) {
          const img = nativeImage.createFromPath(src);
          const sz = img.isEmpty() ? null : img.getSize();
          if (sz && Math.max(sz.width, sz.height) > 800) {
            const r = sz.width >= sz.height ? img.resize({ width: 800, quality: 'good' }) : img.resize({ height: 800, quality: 'good' });
            await fs.promises.writeFile(out, r.toJPEG(86));
          } else thumbSkip.add(src);
        }
      } catch (e) { thumbSkip.add(src); }
      await sleep(40);
    }
  } finally { thumbBusy = false; }
}
async function warmThumbs(tracks) {
  for (const c of new Set(tracks.map(x => x.cover).filter(Boolean))) {
    if (!/\.(jpe?g|png)$/i.test(c) || thumbSkip.has(c)) continue;
    try { const st = await fs.promises.stat(c); const out = thumbPath(c, st.mtimeMs); if (!fs.existsSync(out)) thumbQ.set(out, c); } catch (e) {}
  }
  runThumbs();
}
/* small (160 px) copies for lists and grids: a 44 px thumbnail must not cost the memory of an 800 px picture */
const smallPath = (p, mt) => path.join(THUMBS(), crypto.createHash('md5').update(p + mt + 'w160').digest('hex') + '.jpg');
let smallChain = Promise.resolve();
const smallJobs = new Map();
function makeSmall(rp, out) {
  if (smallJobs.has(out)) return smallJobs.get(out);
  const job = smallChain.then(async () => {
    try {
      if (fs.existsSync(out)) return;
      const big = thumbPath(rp, (await fs.promises.stat(rp)).mtimeMs);
      const img = nativeImage.createFromPath(fs.existsSync(big) ? big : rp);
      if (img.isEmpty()) return;
      const sz = img.getSize();
      if (Math.min(sz.width, sz.height) <= 170) return;                                    // already small
      const r = sz.width < sz.height ? img.resize({ width: 160, quality: 'good' }) : img.resize({ height: 160, quality: 'good' });
      await fs.promises.writeFile(out, r.toJPEG(82));
    } catch (e) {}
    await sleep(8);
  }).finally(() => smallJobs.delete(out));
  smallChain = job.catch(() => {});
  smallJobs.set(out, job);
  return job;
}
async function serveCoverSmall(p, req) {
  const rp = path.resolve(p);
  try {
    const st = await fs.promises.stat(rp), out = smallPath(rp, st.mtimeMs);
    if (!fs.existsSync(out) && /\.(jpe?g|png|webp)$/i.test(rp)) await makeSmall(rp, out);
    if (fs.existsSync(out)) return serveFile(out, req);
  } catch (e) {}
  return serveCover(p, req);
}
async function serveCover(p, req) {
  const rp = path.resolve(p);
  try {
    const st = await fs.promises.stat(rp), out = thumbPath(rp, st.mtimeMs);
    if (fs.existsSync(out)) return serveFile(out, req);
    if (!thumbSkip.has(rp) && /\.(jpe?g|png)$/i.test(rp)) { thumbQ.set(out, rp); runThumbs(); }
  } catch (e) {}
  return serveFile(rp, req);
}

async function serveFile(p, req) {
  try {
    const st = await fs.promises.stat(p), size = st.size;
    const type = MIME[path.extname(p).toLowerCase()] || 'application/octet-stream';
    const range = req.headers.get('range');
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      let s = m && m[1] ? parseInt(m[1], 10) : 0, e = m && m[2] ? parseInt(m[2], 10) : size - 1;
      if (m && !m[1] && m[2]) { s = Math.max(0, size - parseInt(m[2], 10)); e = size - 1; }
      if (e >= size) e = size - 1;
      if (s > e || s >= size) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size } });
      return new Response(Readable.toWeb(fs.createReadStream(p, { start: s, end: e })), { status: 206,
        headers: { 'Content-Type': type, 'Content-Range': `bytes ${s}-${e}/${size}`, 'Accept-Ranges': 'bytes', 'Content-Length': String(e - s + 1) } });
    }
    return new Response(Readable.toWeb(fs.createReadStream(p)), { status: 200,
      headers: { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': String(size) } });
  } catch (e) { return new Response('Not found', { status: 404 }); }
}

function registerProtocol() {
  protocol.handle('app', req => {
    const u = new URL(req.url);
    if (u.pathname === '/media') {
      const p = u.searchParams.get('p');
      return p && inFolder(p) ? serveFile(p, req) : new Response('Forbidden', { status: 403 });
    }
    if (u.pathname === '/cover') {
      const p = u.searchParams.get('p'), rp = p ? path.resolve(p).toLowerCase() : '';
      const okCache = rp.startsWith((path.resolve(COVERS()) + path.sep).toLowerCase());
      return p && (okCache || inFolder(p)) ? (u.searchParams.get('s') === '160' ? serveCoverSmall(p, req) : serveCover(p, req)) : new Response('Forbidden', { status: 403 });
    }
    const f = u.pathname === '/' ? 'index.html' : u.pathname.slice(1);
    if (!['index.html', 'island.html'].includes(f)) return new Response('Not found', { status: 404 });
    return serveFile(path.join(__dirname, f), req);
  });
}

/* ---------------- windows ---------------- */
const cmd = c => { if (main && !main.isDestroyed()) main.webContents.send('cmd', c); };
const sendIsland = (ch, d) => { try { if (island && !island.isDestroyed()) island.webContents.send(ch, d); } catch (e) {} };
function islandLog(msg) {                                       // a small log so a "dead island" can always be explained
  try { const f = path.join(app.getPath('userData'), 'island.log'); try { if (fs.statSync(f).size > 150000) fs.writeFileSync(f, ''); } catch (e) {} fs.appendFileSync(f, new Date().toISOString() + ' ' + msg + '\n'); } catch (e) {}
}
let islAliveT = 0, islReloads = 0, lastFrameT = 0, lastKick = 0;

async function offerStartup() {
  settings.askedStartup = true; saveSettings();
  const r = await dialog.showMessageBox(main, {
    type: 'question', title: 'Start with Windows?', message: 'Show the Dynamic Island when Windows starts?',
    detail: 'Each time you turn on your laptop, a small prompt appears at the top of your screen asking if you want to start. Say yes and only the island opens, not the whole app. You can change this any time in the sidebar under Startup.',
    buttons: ['Yes, ask me at startup', 'No thanks'], defaultId: 0, cancelId: 1, noLink: true
  });
  if (r.response === 0) { settings.bootMode = 'ask'; saveSettings(); setLogin(true); }
}

function showMain() { if (!main) return; if (main.isMinimized()) main.restore(); main.show(); main.focus(); }

function createMain() {
  const b = settings.bounds || {};
  main = new BrowserWindow({
    width: b.width || 1320, height: b.height || 820, x: b.x, y: b.y, minWidth: 900, minHeight: 600,
    backgroundColor: '#121212', title: 'Rayzo Player', icon: iconPath, show: false,
    titleBarStyle: 'hidden', titleBarOverlay: { color: '#000000', symbolColor: '#ffffff', height: 34 },
    webPreferences: { preload, nodeIntegrationInSubFrames: true, contextIsolation: true, backgroundThrottling: false, spellcheck: false, autoplayPolicy: 'no-user-gesture-required' }
  });
  Menu.setApplicationMenu(null);
  main.loadURL('app://local/index.html');
  main.once('ready-to-show', () => {
    if (!bootLaunch || settings.bootMode === 'full') main.show();
    if (!bootLaunch && app.isPackaged && !settings.askedStartup) offerStartup();
  });
  main.on('close', e => {
    if (!main.isMaximized()) settings.bounds = main.getBounds();
    if (!quitting && settings.closeToTray) { e.preventDefault(); saveSettings(); main.hide(); return; }   // only when the person asked for it
    if (!quitting) {                                       // default: closing the window closes the whole app, helpers included
      quitting = true; saveSettings();
      setTimeout(() => app.exit(0), 2500);                 // safety net so nothing can stay behind in Task Manager
      setImmediate(() => app.quit());
    }
  });
}

function dockPos(display) { const b = display.bounds; return { x: Math.round(b.x + (b.width - W) / 2), y: b.y }; }

function openIsland() {
  if (island && !island.isDestroyed()) { island.showInactive(); return; }
  const p = dockPos(screen.getPrimaryDisplay());
  island = new BrowserWindow({
    width: W, height: H, x: p.x, y: p.y, frame: false, transparent: true, thickFrame: false, resizable: false, movable: false,
    alwaysOnTop: true, skipTaskbar: true, hasShadow: false, focusable: false, show: false,
    webPreferences: { preload, contextIsolation: true, backgroundThrottling: false, spellcheck: false, autoplayPolicy: 'no-user-gesture-required' }
  });
  island.setAlwaysOnTop(true, 'screen-saver');
  island.setIgnoreMouseEvents(true);                      // click-through except on the pill (see pollIsland)
  islInter = false; clearInterval(islPoll); islPoll = setInterval(pollIsland, 66);
  island.loadURL('app://local/island.html');
  islAliveT = 0; islReloads = 0; lastFrameT = Date.now();
  island.webContents.on('render-process-gone', (_e, d) => { islandLog('island renderer gone: ' + (d && d.reason)); try { island.destroy(); } catch (e) {} });
  island.webContents.on('unresponsive', () => { islandLog('island unresponsive, reloading'); try { island.webContents.reload(); } catch (e) {} });
  island.webContents.on('console-message', (...a) => { try { const ev = a[0], lvl = typeof a[1] === 'number' ? a[1] : ev.level, msg = typeof a[2] === 'string' ? a[2] : ev.message; if (lvl >= 2 || lvl === 'error') islandLog('page: ' + msg); } catch (e) {} });
  island.webContents.on('did-finish-load', () => { island.webContents.insertCSS('head,title,style,script,meta,link{display:none!important}').catch(() => {}); sendIsland('island:docked', true); if (lastMeta) sendIsland('island:meta', lastMeta); if (lastCfg) sendIsland('island:cfg', lastCfg); if (askPending) sendIsland('island:ask'); });
  island.once('ready-to-show', () => { setTimeout(() => { clipsPush(); sendIsland('island:bat', batInfo); if (mediaLast.mic || mediaLast.cam) sendIsland('island:media', mediaLast); }, 600); island.showInactive(); if (main && !main.isDestroyed()) main.webContents.send('island:opened'); applyLook(lastCfg && lastCfg.look); });
  island.on('closed', () => { clearInterval(islPoll); islPoll = 0; clearInterval(bdTimer); bdTimer = 0; island = null; const byUser = userClosing; userClosing = false; if (!byUser && !quitting && settings.island !== false && !askPending) setTimeout(() => { if (!island && !quitting) openIsland(); }, 700); if (main && !main.isDestroyed()) main.webContents.send('island:closed'); rebuildTray(); });
  rebuildTray();
}

function animateTo(x, y, done) {
  if (!island || island.isDestroyed()) return;
  x = Math.round(Number(x)); y = Math.round(Number(y));
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  const s = island.getBounds(), t0 = Date.now(), D = 240;
  const iv = setInterval(() => {
    try {
      if (!island || island.isDestroyed()) return clearInterval(iv);
      const k = Math.min(1, (Date.now() - t0) / D), e = 1 - Math.pow(1 - k, 3);
      const nx = Math.round(s.x + (x - s.x) * e), ny = Math.round(s.y + (y - s.y) * e);
      if (Number.isFinite(nx) && Number.isFinite(ny)) island.setPosition(nx, ny);
      if (k >= 1) { clearInterval(iv); island.setBounds({ x, y, width: W, height: H }); if (done) done(); }
    } catch (err) { clearInterval(iv); }
  }, 16);
}
/* ---- water style: a small blurred copy of the desktop behind the island (the island window itself is excluded from the capture) ---- */
let bdTimer = 0, lastLook = 'glass';
let lastCap = 0;
async function captureBackdrop(force) {
  return;                                                       // switched off: screen capturing made the cursor stick
  if (!island || island.isDestroyed() || lastLook !== 'water' || dragStart) return;
  if (!force && Date.now() - lastCap < 30000) return; lastCap = Date.now();
  try {
    const b = island.getBounds(), d = screen.getDisplayMatching(b), f = 0.2;
    const srcs = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: Math.max(64, Math.round(d.bounds.width * f)), height: Math.max(36, Math.round(d.bounds.height * f)) } });
    const src = srcs.find(s => String(s.display_id) === String(d.id)) || srcs[0];
    if (!src || src.thumbnail.isEmpty()) return;
    const sz = src.thumbnail.getSize(), kx = sz.width / d.bounds.width, ky = sz.height / d.bounds.height;
    const x = Math.max(0, Math.round((b.x - d.bounds.x) * kx)), y = Math.max(0, Math.round((b.y - d.bounds.y) * ky));
    const rect = { x, y, width: Math.max(8, Math.min(Math.round(b.width * kx), sz.width - x)), height: Math.max(8, Math.min(Math.round(b.height * ky), sz.height - y)) };
    sendIsland('island:backdrop', src.thumbnail.crop(rect).toDataURL());
  } catch (e) {}
}
function applyLook(look) {
  lastLook = look || 'glass';
  clearInterval(bdTimer); bdTimer = 0;
  sendIsland('island:backdrop', null);
}

function resetIsland() {
  if (!island) return;
  const p = dockPos(screen.getDisplayMatching(island.getBounds()));
  animateTo(p.x, p.y, () => sendIsland('island:docked', true));
}
function maybeSnap() {
  if (!island) return;
  const bnd = island.getBounds(), p = dockPos(screen.getDisplayMatching(bnd));
  if (Math.abs(bnd.x - p.x) < 150 && bnd.y - p.y < 80 && bnd.y - p.y > -40) animateTo(p.x, p.y, () => sendIsland('island:docked', true));
  else sendIsland('island:docked', false);
}
function setIsland(on) {
  settings.island = on; saveSettings();
  if (on) openIsland(); else if (island) { userClosing = true; island.close(); }
}

function rebuildTray() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Show Rayzo Player', click: showMain },
    { label: 'Settings', click: () => { showMain(); cmd('settings'); } },
    { type: 'separator' },
    { label: 'Play / Pause', click: () => cmd('play') },
    { label: 'Previous', click: () => cmd('prev') },
    { label: 'Next', click: () => cmd('next') },
    { type: 'separator' },
    { label: 'Dynamic Island', type: 'checkbox', checked: !!island, click: () => setIsland(!island) },
    { label: 'Reset island position', click: resetIsland },
    { label: 'Start with Windows', type: 'checkbox', checked: loginOn(), enabled: app.isPackaged, click: m => setLogin(m.checked) },
    { type: 'separator' },
    { label: 'Quit', click: () => { quitting = true; app.quit(); } }
  ]));
}

/* ---------------- taskbar: progress bar + thumbnail buttons ---------------- */
let thumbPlaying = null;
function updateThumb(playing) {
  if (!main || main.isDestroyed() || thumbPlaying === playing) return;
  const ic = n => nativeImage.createFromPath(path.join(__dirname, 'build', n + '.png'));
  try {
    main.setThumbarButtons([
      { tooltip: 'Previous', icon: ic('prev'), click: () => cmd('prev') },
      { tooltip: playing ? 'Pause' : 'Play', icon: ic(playing ? 'pause' : 'play'), click: () => cmd('play') },
      { tooltip: 'Next', icon: ic('next'), click: () => cmd('next') }
    ]);
    thumbPlaying = playing;
  } catch (e) {}
}

/* ---------------- IPC ---------------- */
ipcMain.handle('lib:get', async () => { const lib = await buildLibrary(); watchFolder(); return lib; });
ipcMain.handle('lib:rescan', () => buildLibrary());
ipcMain.handle('lib:pick', async () => {
  const r = await dialog.showOpenDialog(main, { title: 'Choose your music folder', properties: ['openDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  settings.folder = r.filePaths[0]; settings.known = null; saveSettings();
  const lib = await buildLibrary(); watchFolder(); return lib;
});
ipcMain.handle('lyrics:read', async (_e, p) => {
  try {
    const rp = path.resolve(p); if (!inFolder(rp)) return null;
    lyrDirCache.delete(path.dirname(rp));
    const tg = tagCache[rp.toLowerCase()] || {};
    const f = findLyrics(rp, tg.title, tg.artist);
    if (f) return decodeText(await fs.promises.readFile(f));
    try { const g = path.join(LYRICS_DIR(), sha1(rp.toLowerCase()) + '.lrc'); if (fs.existsSync(g)) return decodeText(await fs.promises.readFile(g)); } catch (e) {}
  } catch (e) {}
  return null;
});
function decodeText(b) {
  if (b[0] === 0xFF && b[1] === 0xFE) return b.subarray(2).toString('utf16le');
  if (b[0] === 0xFE && b[1] === 0xFF) return Buffer.from(b.subarray(2)).swap16().toString('utf16le');
  if (b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF) return b.subarray(3).toString('utf8');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch (e) { return new TextDecoder('windows-1252').decode(b); }
}
ipcMain.on('show:folder', (_e, p) => { if (p && inFolder(p)) shell.showItemInFolder(p); });
ipcMain.on('main:show', showMain);

ipcMain.handle('island:isOpen', () => !!(island && !island.isDestroyed()));
ipcMain.on('island:open', () => setIsland(true));
ipcMain.on('island:close', () => setIsland(false));
ipcMain.on('island:meta', (_e, m) => { lastMeta = m; sendIsland('island:meta', m); });
ipcMain.on('island:frame', (_e, f) => { lastFrameT = Date.now(); sendIsland('island:frame', f); });
ipcMain.on('island:alive', () => { islAliveT = Date.now(); islReloads = 0; });
ipcMain.on('island:note', (_e, t) => sendIsland('island:note', t));
ipcMain.on('island:queue', (_e, d) => sendIsland('island:queue', d));
ipcMain.on('island:bdRefresh', () => captureBackdrop(false));
ipcMain.on('island:cfg', (_e, c) => { lastCfg = c; sendIsland('island:cfg', c); isl.clip = c.clip !== false; isl.dots = c.dots !== false; if (c.dots === false && (mediaLast.mic || mediaLast.cam || extMedia.mic || extMedia.cam)) { mediaLast = { mic: false, cam: false, micApp: '', camApp: '' }; extMedia = { mic: false, cam: false }; mediaSent = ''; sendIsland('island:media', { mic: false, cam: false }); } const nn = c.notif !== false; if (nn !== isl.notif) { isl.notif = nn; if (nn) startNotif(); else stopNotif(); } if (c.look !== lastLook || !bdTimer && c.look === 'water') applyLook(c.look); });
let lastTip = '', lastPb = -2, lastPbMode = '';
ipcMain.on('player:state', (_e, s) => {
  if (!main || main.isDestroyed()) return;
  const pv = s.playing || s.progress > 0 ? Math.round(Math.max(0, Math.min(1, s.progress)) * 100) / 100 : -1, md = s.playing ? 'normal' : 'paused';
  if (pv !== lastPb || md !== lastPbMode) { lastPb = pv; lastPbMode = md; try { main.setProgressBar(pv, { mode: md }); } catch (e) {} }
  updateThumb(!!s.playing);
  const tip = s.title ? s.title + (s.artist ? ' \u2014 ' + s.artist : '') : 'Rayzo Player';
  if (tray && tip !== lastTip) { lastTip = tip; tray.setToolTip(tip); }
});
ipcMain.on('cmd', (_e, c) => cmd(c));
ipcMain.on('app:closeMode', (_e, toTray) => { settings.closeToTray = !!toTray; saveSettings(); });
ipcMain.handle('app:closeModeGet', () => !!settings.closeToTray);
let islRect = null, islInter = false, islPoll = 0;
ipcMain.on('island:rect', (_e, l, t, r, b) => { islRect = { l, t, r, b }; });
let islTick = 0, islDragT = 0;
function islandHealth() {                                      // the island must always be there, on top and on a screen
  if (quitting || settings.island === false || !island || island.isDestroyed()) return;
  try {
    if (!island.isVisible()) island.showInactive();
    island.setAlwaysOnTop(true, 'screen-saver');
    const b = island.getBounds();
    const onScreen = screen.getAllDisplays().some(d => { const q = d.bounds; return b.x + b.width > q.x + 40 && b.x < q.x + q.width - 40 && b.y + b.height > q.y - 5 && b.y < q.y + q.height - 20; });
    const dp = dockPos(screen.getPrimaryDisplay());
    if (!onScreen || Math.abs(b.x - dp.x) > 2 || Math.abs(b.y - dp.y) > 2 || b.width !== W || b.height !== H) island.setBounds({ x: dp.x, y: dp.y, width: W, height: H });
    islInter = null;                                           // forces the click-through state to be set again
    const now = Date.now();
    if (islAliveT && now - islAliveT > 14000) {                // the island's page stopped answering
      islandLog('island page silent for ' + Math.round((now - islAliveT) / 1000) + 's, reload #' + (islReloads + 1));
      islAliveT = now;
      if (++islReloads >= 3) { islReloads = 0; island.destroy(); return; }
      island.webContents.reload(); return;
    }
    if (lastFrameT && now - lastFrameT > 7000 && main && !main.isDestroyed() && now - lastKick > 12000) {   // the player stopped sending it updates
      lastKick = now; islandLog('no updates from the player for ' + Math.round((now - lastFrameT) / 1000) + 's, restarting the feed');
      main.webContents.send('island:opened');
    }
  } catch (e) {}
}
function pollIsland() {                                       // is the cursor over the pill? then let it catch the mouse, otherwise let clicks fall through
  if (!island || island.isDestroyed() || !island.isVisible() || !islRect) return;
  const c = screen.getCursorScreenPoint(), bd = island.getBounds(), x = c.x - bd.x, y = c.y - bd.y, mg = 10;
  if (dragStart && Date.now() - islDragT > 8000) dragStart = null;        // a drag whose mouse-up got lost
  const over = !!dragStart || (x >= islRect.l - mg && x <= islRect.r + mg && y >= islRect.t - mg - 6 && y <= islRect.b + mg);
  if (over && islInter === true && ++islTick % 15 === 0) { try { island.setIgnoreMouseEvents(false); } catch (e) {} }   // keeps it from drifting out of sync
  if (over !== islInter) { islInter = over; try { island.setIgnoreMouseEvents(!over); } catch (e) {} if (!over) sendIsland('island:leave'); }
}
ipcMain.on('island:interactive', (_e, on) => {
  if (!island || island.isDestroyed()) return;
  if (on && !islInter) { islInter = true; try { island.setIgnoreMouseEvents(false); } catch (e) {} }
});
ipcMain.on('island:dragStart', () => { if (island) { const [x, y] = island.getPosition(); dragStart = { x, y }; islDragT = Date.now(); } });
ipcMain.on('island:dragMove', (_e, dx, dy) => {
  islDragT = Date.now();
  if (!island || !dragStart) return;
  island.setPosition(Math.round(dragStart.x + dx), Math.round(dragStart.y + dy));
});
ipcMain.on('island:dragEnd', () => { if (dragStart) { dragStart = null; try { const b = island.getBounds(); island.setBounds({ x: b.x, y: b.y, width: W, height: H }); } catch (e) {} maybeSnap(); setTimeout(() => captureBackdrop(true), 400); } });
ipcMain.on('island:reset', resetIsland);
ipcMain.on('boot:answer', (_e, a) => {
  askPending = false;
  if (a === 'yes') { settings.island = true; saveSettings(); }
  else if (a === 'no') { quitting = true; app.quit(); }
  else if (island) { userClosing = true; island.close(); }   // no answer: tuck away and stay in the tray
});
ipcMain.handle('startup:get', () => ({ login: loginOn(), mode: settings.bootMode, packaged: app.isPackaged, dedupe: settings.dedupe !== false }));
ipcMain.on('startup:set', (_e, s) => {
  if (s.mode) settings.bootMode = s.mode;
  if (typeof s.dedupe === 'boolean') settings.dedupe = s.dedupe;
  saveSettings();
  if (typeof s.login === 'boolean') setLogin(s.login);
});

/* ---------------- find lyrics + covers + details online: many free sources, each one is tried until something is found ---------------- */
const UA = { 'User-Agent': 'MyMusicPlayer/1.0 (personal desktop player)' };
const SYNCED_ONLY = true;                       // plain (untimed) lyrics are never saved: they cannot follow the music
const sleep = ms => new Promise(r => setTimeout(r, ms));
const gate = {};
const https = require('https');
function nodeGet(url, headers, ms) {
  return new Promise((res, rej) => {
    try {
      const req = https.get(url, { headers: Object.assign({ 'Accept': '*/*' }, headers || {}), timeout: ms || 15000 }, r => {
        if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) { r.resume(); return nodeGet(new URL(r.headers.location, url).href, headers, ms).then(res, rej); }
        const ch = []; r.on('data', d => ch.push(d)); r.on('end', () => res({ status: r.statusCode, text: Buffer.concat(ch).toString('utf8') }));
      });
      req.on('timeout', () => { req.destroy(new Error('timed out')); }); req.on('error', rej);
    } catch (e) { rej(e); }
  });
}
const errWhy = e => String((e && ((e.cause && (e.cause.code || e.cause.message)) || (e.name === 'AbortError' ? 'timed out' : e.message))) || 'failed').slice(0, 60);
const hostOf = u => { try { return new URL(u).hostname; } catch (e) { return ''; } };
async function jget(ctx, url, opt = {}) {
  ctx.tries++;
  const host = hostOf(url);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (opt.host) { const t = Math.max(Date.now(), gate[opt.host] || 0); gate[opt.host] = t + (opt.gap || 0); if (t > Date.now()) await sleep(t - Date.now()); }
      const ac = new AbortController(), to = setTimeout(() => ac.abort(), 18000);
      let status = 0, txt = '';
      if (attempt === 0) { let r; try { r = await net.fetch(url, { headers: Object.assign({}, UA, opt.headers || {}), signal: ac.signal }); } finally { clearTimeout(to); } status = r.status; txt = r.ok ? await r.text() : ''; }
      if (attempt === 0 && (status === 429 || status === 403 || status >= 500)) { try { const r2 = await nodeGet(url, Object.assign({}, UA, opt.headers || {}), 16000); if (r2.status >= 200 && r2.status < 300) { status = r2.status; txt = r2.text; } } catch (e) {} }
      else if (attempt === 1) { clearTimeout(to); const r = await nodeGet(url, Object.assign({}, UA, opt.headers || {}), 16000); status = r.status; txt = r.status >= 200 && r.status < 300 ? r.text : ''; }   // the second try uses Node's own connection
      if (status < 200 || status >= 300) { (ctx.http = ctx.http || []).push(host + ' ' + status); return null; }
      if (opt.text) return txt;
      try { return JSON.parse(txt); } catch (e) { (ctx.bad = ctx.bad || []).push(host + ' sent a web page instead of data'); return null; }
    } catch (e) {
      if (attempt === 1) { ctx.fails++; (ctx.errs = ctx.errs || []).push(host + ': ' + errWhy(e)); return null; }
      await sleep(600);
    }
  }
  return null;
}
const srcNote = ctx => [].concat((ctx.http || []).map(x => x.replace(/^www\./, '')), (ctx.bad || []).map(x => x.split(' ')[0] + ' sent a web page'), (ctx.errs || [])).slice(0, 4).join(', ');
function finderFail(ctx) {                                       // why nothing was found, in words that help
  if (ctx.tries && ctx.fails === ctx.tries) return { ok: false, reason: 'network', why: (ctx.errs || []).slice(0, 2).join('; ') };
  if (ctx.bad && ctx.bad.length && ctx.bad.length >= Math.ceil(ctx.tries / 2)) return { ok: false, reason: 'blocked', why: ctx.bad[0] };
  return { ok: false, reason: 'notfound', why: srcNote(ctx) };
}
const normS = s => (s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const same = (a, b) => { a = normS(a); b = normS(b); return !!a && !!b && (a === b || a.includes(b) || b.includes(a)); };
const cleanTitle = s => (s || '').replace(/\s*[\(\[][^)\]]*(official|video|lyric|audio|hd|hq|4k|remaster|visuali[sz]er|m\/v|mv)[^)\]]*[\)\]]/gi, '')
  .replace(/\s*[\(\[]\s*(feat|ft)\.?[^)\]]*[\)\]]/gi, '').replace(/\s+-\s+(official|lyrics?)\b.*$/i, '').replace(/\s{2,}/g, ' ').trim();
const firstArtist = a => (a || '').split(/\s*(?:,|&|;|\bfeat\.?|\bft\.?|\bx\b)\s*/i)[0].trim();

/* lyrics: LRCLIB (exact) > LRCLIB (search) > NetEase (synced) > lyrics.ovh > ChartLyrics. Synced beats plain. */
async function lyricsFromWeb(o, ctx) {
  const title = cleanTitle(o.title), artist = firstArtist(o.artist && o.artist !== 'Unknown artist' ? o.artist : '');
  let plain = null;
  const keep = (txt, src) => { if (txt && txt.trim().length > 40 && !plain) plain = { text: txt, synced: false, source: src }; };
  const synced = (txt, src) => (txt && txt.length > 30 && /\[\d{1,3}:\d{2}/.test(txt)) ? { text: txt, synced: true, source: src } : null;
  if (artist) {
    const q = new URLSearchParams({ track_name: title, artist_name: artist });
    if (o.album && !/^unknown/i.test(o.album)) q.set('album_name', o.album);
    if (o.dur) q.set('duration', String(Math.round(o.dur)));
    const j = await jget(ctx, 'https://lrclib.net/api/get?' + q, { host: 'lrclib', gap: 200 });
    if (j) { const r = synced(j.syncedLyrics, 'LRCLIB'); if (r) return r; keep(j.plainLyrics, 'LRCLIB'); }
  }
  {
    const j = await jget(ctx, 'https://lrclib.net/api/search?' + new URLSearchParams(artist ? { track_name: title, artist_name: artist } : { q: title }), { host: 'lrclib', gap: 200 });
    if (Array.isArray(j)) { for (const x of j) { const r = synced(x.syncedLyrics, 'LRCLIB'); if (r) return r; } for (const x of j) keep(x.plainLyrics, 'LRCLIB'); }
  }
  try {
    { const j2 = await jget(ctx, 'https://lrclib.net/api/search?' + new URLSearchParams({ q: (artist ? artist + ' ' : '') + title }), { host: 'lrclib', gap: 200 });
      if (Array.isArray(j2)) for (const x of j2) { const r = synced(x.syncedLyrics, 'LRCLIB'); if (r) return r; } }
    const hd = { Referer: 'https://music.163.com/' };
    const s = await jget(ctx, 'https://music.163.com/api/search/get/web?csrf_token=&hlpretag=&hlposttag=&type=1&offset=0&total=true&limit=6&s=' + encodeURIComponent((artist ? artist + ' ' : '') + title), { host: 'netease', gap: 500, headers: hd });
    const list = (s && s.result && s.result.songs) || [], tn = normS(title), an = normS(artist);
    const hit = list.find(x => {
      const n = normS(x.name), names = (x.artists || x.ar || []).map(a => normS(a.name)).join(' ');
      return (n === tn || n.includes(tn) || tn.includes(n)) && (!an || names.includes(an) || an.split(' ').some(w => w.length > 2 && names.includes(w)));
    });
    if (hit) {
      const l = await jget(ctx, 'https://music.163.com/api/song/lyric?lv=1&kv=1&tv=-1&id=' + hit.id, { host: 'netease', gap: 500, headers: hd });
      const raw = l && l.lrc && l.lrc.lyric, r = synced(raw, 'NetEase'); if (r) return r;
      if (raw) keep(raw.replace(/\[[^\]]*\]/g, '').trim(), 'NetEase');
    }
  } catch (e) {}
  try {
    const kw = encodeURIComponent((artist ? artist + ' - ' : '') + title);
    const ks = await jget(ctx, 'https://lyrics.kugou.com/search?ver=1&man=yes&client=pc&keyword=' + kw + (o.dur ? '&duration=' + Math.round(o.dur * 1000) : ''), { host: 'kugou', gap: 400 });
    const kc = ks && ks.candidates && ks.candidates[0];
    if (kc && (!artist || same(kc.singer || '', artist) || same(kc.song || '', title))) {
      const kd = await jget(ctx, 'https://lyrics.kugou.com/download?ver=1&client=pc&fmt=lrc&charset=utf8&id=' + kc.id + '&accesskey=' + kc.accesskey, { host: 'kugou', gap: 400 });
      if (kd && kd.content) { const r = synced(Buffer.from(kd.content, 'base64').toString('utf8').replace(/^﻿/, ''), 'Kugou'); if (r) return r; }
    }
  } catch (e) {}
  try {
    const tx = await jget(ctx, 'https://api.textyl.co/api/lyrics?q=' + encodeURIComponent(((artist ? artist + ' ' : '') + title).trim()), { host: 'textyl', gap: 300 });
    if (Array.isArray(tx) && tx.length > 3 && tx[0] && typeof tx[0].seconds === 'number') {
      const f2 = n => String(Math.floor(n)).padStart(2, '0'), lrc = tx.map(l => { const s = Math.max(0, +l.seconds || 0); return '[' + f2(s / 60) + ':' + f2(s % 60) + '.00]' + String(l.lyrics || ''); }).join('\n');
      const r = synced(lrc, 'Textyl'); if (r) return r;
    }
  } catch (e) {}
  if (!SYNCED_ONLY && artist) { const j = await jget(ctx, 'https://api.lyrics.ovh/v1/' + encodeURIComponent(artist) + '/' + encodeURIComponent(title), { host: 'ovh', gap: 300 }); if (j) keep(j.lyrics, 'lyrics.ovh'); }
  if (!SYNCED_ONLY && artist && !plain) {
    const x = await jget(ctx, 'http://api.chartlyrics.com/apiv1.asmx/SearchLyricDirect?artist=' + encodeURIComponent(artist) + '&song=' + encodeURIComponent(title), { host: 'chart', gap: 300, text: true });
    const m = x && /<Lyric>([\s\S]*?)<\/Lyric>/.exec(x);
    if (m) keep(m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'"), 'ChartLyrics');
  }
  return plain;
}
const LYRICS_DIR = () => path.join(U(), 'lyrics');
const sha1 = s => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 24);
function ytSplit(title, author) {
  let t = String(title || ''), a = String(author || '').replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').replace(/\s*official$/i, '').trim();
  const mm = t.match(/^(.+?)\s+[-\u2013\u2014|]\s+(.+)$/); if (mm) { a = mm[1].trim(); t = mm[2]; }
  return { title: cleanTitle(t), artist: a };
}
function ytCands(title, author) {
  const t = String(title || '').replace(/\s+/g, ' ').trim(), a = String(author || '').replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').replace(/\s*(official|music)$/i, '').trim();
  const junk = /\b(official|music|video|lyrics?|lyric video|audio|hd|hq|4k|visuali[sz]er|remaster(?:ed)?(?:\s*\d{4})?|live|mv|m\/v|full song|explicit)\b/gi;
  const strip = x => x.replace(/[\(\[][^)\]]*[\)\]]/g, ' ').replace(junk, ' ').replace(/\s{2,}/g, ' ').replace(/^[\s\-\u2013\u2014|:]+|[\s\-\u2013\u2014|:]+$/g, '').trim();
  const out = [], add = (ar, ti) => { ti = strip(ti); ar = strip(ar); if (ti.length > 1 && !out.some(o => o.title.toLowerCase() === ti.toLowerCase() && o.artist.toLowerCase() === ar.toLowerCase())) out.push({ title: ti, artist: ar }); };
  const parts = t.split(/\s+[-\u2013\u2014|]\s+/);
  if (parts.length >= 2) { add(parts[0], parts[1]); add(parts[1], parts[0]); add(a, parts[1]); add('', parts[0] + ' ' + parts[1]); }
  else { add(a, t); add('', t); }
  return out.slice(0, 4);
}
const LIVE_LYR = new Map(), LIVE_MISS = new Map();
ipcMain.handle('lyrics:live', async (_e, o) => {              // synced lyrics for songs that are not files (YouTube / Spotify imports)
  try {
    const cs = ytCands(o.title, o.author); if (!cs.length) return { ok: false };
    const key = (cs[0].artist + '|' + cs[0].title).toLowerCase();
    if (LIVE_LYR.has(key)) return LIVE_LYR.get(key);
    if (LIVE_MISS.has(key) && Date.now() - LIVE_MISS.get(key) < 600000) return { ok: false };
    const f = path.join(LYRICS_DIR(), 'online-' + sha1(key) + '.lrc');
    try { const c = fs.readFileSync(f, 'utf8'); if (c) { const r = { ok: true, text: c, source: 'saved' }; LIVE_LYR.set(key, r); return r; } } catch (e) {}
    for (const c of cs) {
      const ctx = { tries: 0, fails: 0 }, hit = await lyricsFromWeb({ title: c.title, artist: c.artist, dur: 0 }, ctx);
      if (hit && hit.synced) {
        try { fs.mkdirSync(LYRICS_DIR(), { recursive: true }); fs.writeFileSync(f, hit.text, 'utf8'); } catch (e) {}
        const r = { ok: true, text: hit.text, source: hit.source }; LIVE_LYR.set(key, r); return r;
      }
    }
    LIVE_MISS.set(key, Date.now()); islandLog('no synced lyrics found for: ' + cs.map(c => c.artist + ' / ' + c.title).join(' | '));
    return { ok: false };
  } catch (e) { islandLog('lyrics:live ' + (e && e.message)); return { ok: false }; }
});
ipcMain.handle('doctor:lyrics', async (_e, o) => {
  try {
    const rp = path.resolve(o.path); if (!inFolder(rp)) return { ok: false };
    const ctx = { tries: 0, fails: 0 }, hit = await lyricsFromWeb(o, ctx);
    if (!hit || !hit.synced) return finderFail(ctx);
    let where = 'next to the song';
    try { await fs.promises.writeFile(rp.slice(0, -path.extname(rp).length) + (hit.synced ? '.lrc' : '.txt'), hit.text, 'utf8'); }
    catch (e) { fs.mkdirSync(LYRICS_DIR(), { recursive: true }); await fs.promises.writeFile(path.join(LYRICS_DIR(), sha1(rp.toLowerCase()) + '.lrc'), hit.text, 'utf8'); where = 'in the app folder (the music folder is read-only)'; }
    lyrDirCache.delete(path.dirname(rp));
    return { ok: true, synced: hit.synced, source: hit.source, where };
  } catch (e) { islandLog('lyrics finder error: ' + (e && e.stack || e)); return { ok: false, reason: 'error', why: String((e && (e.code || e.message)) || e).slice(0, 90) }; }
});

/* covers + details: iTunes > Deezer > MusicBrainz/Cover Art Archive > TheAudioDB > iTunes albums */
async function dlImage(ctx, url) {
  try {
    ctx.tries++;
    const ac = new AbortController(), to = setTimeout(() => ac.abort(), 20000);
    let r; try { r = await net.fetch(url, { headers: UA, signal: ac.signal }); } finally { clearTimeout(to); }
    if (!r.ok) { (ctx.http = ctx.http || []).push(hostOf(url) + ' ' + r.status); return null; }
    const type = r.headers.get('content-type') || '';
    if (!/^image\//i.test(type)) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 2500 || buf.length > 8e6) return null;
    return { buf, ext: /png/i.test(type) ? '.png' : '.jpg' };
  } catch (e) { ctx.fails++; (ctx.errs = ctx.errs || []).push(hostOf(url) + ': ' + errWhy(e)); return null; }
}
const SOURCES = [
  { name: 'iTunes', run: async (o, ctx) => {
    const j = await jget(ctx, 'https://itunes.apple.com/search?' + new URLSearchParams({ term: [o.artist, o.title].filter(Boolean).join(' '), entity: 'song', limit: '6' }), { host: 'itunes', gap: 350 });
    return ((j && j.results) || []).map(r => ({ tr: r.trackName, ar: r.artistName, al: r.collectionName, url: r.artworkUrl100 && r.artworkUrl100.replace(/\/\d+x\d+bb\./, '/600x600bb.') }));
  } },
  { name: 'Deezer', run: async (o, ctx) => {
    const j = await jget(ctx, 'https://api.deezer.com/search?limit=6&q=' + encodeURIComponent(o.artist ? 'artist:"' + o.artist + '" track:"' + o.title + '"' : o.title), { host: 'deezer', gap: 300 });
    return ((j && j.data) || []).map(x => ({ tr: x.title, ar: x.artist && x.artist.name, al: x.album && x.album.title, url: x.album && (x.album.cover_xl || x.album.cover_big) }));
  } },
  { name: 'MusicBrainz', needAlbum: true, run: async (o, ctx) => {
    const j = await jget(ctx, 'https://musicbrainz.org/ws/2/release/?' + new URLSearchParams({ query: 'release:"' + o.album + '" AND artist:"' + o.artist + '"', fmt: 'json', limit: '3' }), { host: 'mb', gap: 1100 });
    return ((j && j.releases) || []).map(r => ({ tr: null, ar: o.artist, al: r.title, url: 'https://coverartarchive.org/release/' + r.id + '/front-500' }));
  } },
  { name: 'TheAudioDB', needAlbum: true, run: async (o, ctx) => {
    const j = await jget(ctx, 'https://www.theaudiodb.com/api/v1/json/2/searchalbum.php?' + new URLSearchParams({ s: o.artist, a: o.album }), { host: 'audiodb', gap: 500 });
    return ((j && j.album) || []).map(a => ({ tr: null, ar: o.artist, al: a.strAlbum, url: a.strAlbumThumb }));
  } },
  { name: 'iTunes albums', needAlbum: true, run: async (o, ctx) => {
    const j = await jget(ctx, 'https://itunes.apple.com/search?' + new URLSearchParams({ term: o.artist + ' ' + o.album, entity: 'album', limit: '4' }), { host: 'itunes', gap: 350 });
    return ((j && j.results) || []).map(r => ({ tr: null, ar: r.artistName, al: r.collectionName, url: r.artworkUrl100 && r.artworkUrl100.replace(/\/\d+x\d+bb\./, '/600x600bb.') }));
  } }
];
const coverCache = new Map();
async function coverFromWeb(o, ctx) {
  const t = { title: cleanTitle(o.title), artist: firstArtist(o.artist && o.artist !== 'Unknown artist' ? o.artist : ''), album: o.album && !/^unknown/i.test(o.album) ? o.album : '' };
  const key = t.album && t.artist ? normS(t.artist) + '|' + normS(t.album) : null;
  if (key && !o.metaOnly && coverCache.has(key)) return { img: coverCache.get(key), source: 'same album', meta: null };
  let meta = null;
  for (const src of SOURCES) {
    if (src.needAlbum && (!(t.album && t.artist) || o.metaOnly)) continue;
    let cands = []; try { cands = await src.run(t, ctx); } catch (e) {}
    for (const c of cands) {
      const trOk = c.tr == null ? true : same(c.tr, t.title), arOk = !t.artist || !c.ar || same(c.ar, t.artist);
      if (!(trOk && arOk)) continue;
      if (!meta && !t.artist && c.tr && c.ar) meta = { artist: c.ar, album: c.al };
      if (o.metaOnly) { if (meta) return { img: null, source: src.name, meta }; continue; }
      if (!c.url) continue;
      const img = await dlImage(ctx, c.url);
      if (img) { if (key) coverCache.set(key, img); return { img, source: src.name, meta }; }
    }
  }
  return meta ? { img: null, source: '', meta } : null;
}
ipcMain.handle('doctor:cover', async (_e, o) => {
  try {
    const rp = path.resolve(o.path); if (!inFolder(rp)) return { ok: false };
    const ctx = { tries: 0, fails: 0 }, res = await coverFromWeb(o, ctx);
    if (!res) return finderFail(ctx);
    let cover = null;
    if (res.img) {
      cover = rp.slice(0, -path.extname(rp).length) + res.img.ext;
      try { await fs.promises.writeFile(cover, res.img.buf); imgDirCache.delete(path.dirname(rp)); }
      catch (e) { fs.mkdirSync(COVERS(), { recursive: true }); cover = path.join(COVERS(), 'found-' + sha1(rp.toLowerCase()) + res.img.ext); await fs.promises.writeFile(cover, res.img.buf); }   // read-only music folder: keep it in the app folder
    }
    return { ok: true, cover, source: res.source, meta: res.meta || null };
  } catch (e) { islandLog('cover finder error: ' + (e && e.stack || e)); return { ok: false, reason: 'error', why: String((e && (e.code || e.message)) || e).slice(0, 90) }; }
});

/* ---------------- search INSIDE lyrics: type a line you remember, jump to that moment ---------------- */
function parseLyricLines(txt) {
  const out = [];
  for (const raw of txt.replace(/\r/g, '').split('\n')) {
    const tm = [...raw.matchAll(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g)], text = raw.replace(/\[[^\]]*\]/g, '').trim();
    if (!text) continue;
    if (tm.length) for (const x of tm) out.push({ t: +x[1] * 60 + +x[2] + (x[3] ? +('0.' + x[3].padEnd(3, '0')) : 0), text, n: normS(text) });
    
  }
  return out;
}
ipcMain.handle('lyrics:search', async (_e, q) => {
  const nq = normS(q); if (nq.length < 3) return [];
  const hits = [];
  for (const t of libTracks) {
    if (!t.sync) continue;
    let lines = lyIndex.get(t.path);
    if (!lines) {
      try { const f = findLyrics(t.path, t.title, t.artist); lines = f ? parseLyricLines(decodeText(await fs.promises.readFile(f))) : []; } catch (e) { lines = []; }
      lyIndex.set(t.path, lines);
    }
    const h = lines.find(l => l.n.includes(nq));
    if (h) { hits.push({ id: t.id, t: h.t, text: h.text }); if (hits.length >= 8) break; }
  }
  return hits;
});

/* ---------------- several music folders, adding to playlists, importing lists ---------------- */
function addRoot(p) {
  const rp = path.resolve(p).toLowerCase();
  if (roots().some(x => path.resolve(x).toLowerCase() === rp)) return;
  if (!settings.folder) settings.folder = p; else (settings.folders = settings.folders || []).push(p);
  saveSettings();
}
ipcMain.handle('lib:addFolder', async () => {
  const r = await dialog.showOpenDialog(main, { title: 'Add a music folder', properties: ['openDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  addRoot(r.filePaths[0]); const lib = await buildLibrary(); watchFolder(); return lib;
});
ipcMain.handle('lib:removeFolder', async (_e, p) => {
  const rp = path.resolve(p).toLowerCase();
  settings.folders = (settings.folders || []).filter(x => path.resolve(x).toLowerCase() !== rp);
  if (settings.folder && path.resolve(settings.folder).toLowerCase() === rp) settings.folder = settings.folders.shift() || null;
  saveSettings(); const lib = await buildLibrary(); watchFolder(); return lib;
});
ipcMain.handle('pl:pick', async (_e, kind) => {
  const r = await dialog.showOpenDialog(main, kind === 'folder'
    ? { title: 'Add a folder of songs', properties: ['openDirectory'] }
    : { title: 'Add songs', properties: ['openFile', 'multiSelections'], filters: [{ name: 'Audio', extensions: ['mp3', 'flac', 'wav', 'ogg', 'opus', 'm4a', 'aac', 'weba'] }] });
  if (r.canceled || !r.filePaths.length) return null;
  let paths = [];
  if (kind === 'folder') { await walk(r.filePaths[0], paths); if (!inFolder(path.join(r.filePaths[0], 'x'))) addRoot(r.filePaths[0]); }
  else {
    paths = r.filePaths;
    for (const p of paths) if (!inFolder(p)) { settings.extra = settings.extra || []; if (!settings.extra.some(x => x.toLowerCase() === p.toLowerCase())) settings.extra.push(p); }
    saveSettings();
  }
  const lib = await buildLibrary(); watchFolder(); return { lib, paths, found: paths.length, ids: paths.map(p => crypto.createHash('md5').update(p.toLowerCase()).digest('hex').slice(0, 16)) };
});
ipcMain.handle('pl:importFile', async () => {
  const r = await dialog.showOpenDialog(main, { title: 'Import a playlist or a list of songs', properties: ['openFile'], filters: [{ name: 'Playlist or list', extensions: ['m3u', 'm3u8', 'txt', 'csv'] }] });
  if (r.canceled || !r.filePaths[0]) return null;
  try { return { name: path.basename(r.filePaths[0], path.extname(r.filePaths[0])), text: decodeText(await fs.promises.readFile(r.filePaths[0])) }; } catch (e) { return null; }
});
ipcMain.handle('lyrics:save', async (_e, o) => {
  try {
    const rp = path.resolve(o.path); if (!inFolder(rp)) return { ok: false };
    const text = String(o.text || ''), timed = /\[\d{1,3}:\d{2}/.test(text), bp = rp.slice(0, -path.extname(rp).length);
    if (!text.trim()) { for (const e of ['.lrc', '.txt']) { try { await fs.promises.unlink(bp + e); } catch (x) {} } }
    else {
      await fs.promises.writeFile(bp + (timed ? '.lrc' : '.txt'), text, 'utf8');
      if (!timed) { try { await fs.promises.unlink(bp + '.lrc'); } catch (x) {} }
    }
    lyrDirCache.delete(path.dirname(rp)); lyIndex.clear();
    return { ok: true, timed };
  } catch (e) { return { ok: false }; }
});
const YT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36';
const YT_KEY = 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8', YT_VER = '2.20260901.01.00';
function jsonAfterRe(html, re) {
  const mt = re.exec(html); if (!mt) return null;
  const i = html.indexOf('{', mt.index + mt[0].length - 1); if (i < 0) return null;
  let d = 0, str = false, esc = false;
  for (let j = i; j < html.length; j++) {
    const c = html[j];
    if (str) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') str = false; continue; }
    if (c === '"') str = true; else if (c === '{') d++; else if (c === '}' && --d === 0) { try { return JSON.parse(html.slice(i, j + 1)); } catch (e) { return null; } }
  }
  return null;
}
const ytText = o => (o && (o.simpleText || o.content || (o.runs ? o.runs.map(x => x.text).join('') : ''))) || '';
function ytCollect(o, items, seen) {
  if (!o || typeof o !== 'object') return;
  const v = o.playlistVideoRenderer;
  if (v && v.videoId) { if (!seen.has(v.videoId)) { seen.add(v.videoId); items.push({ vid: v.videoId, title: ytText(v.title), author: ytText(v.shortBylineText).replace(/\s*-\s*Topic$/i, ''), len: ytLen(ytText(v.lengthText)) || (+v.lengthSeconds || 0) }); } return; }
  const lv = o.lockupViewModel;                                   // YouTube's newer list-item format
  if (lv && lv.contentId && /VIDEO/i.test(lv.contentType || '')) {
    if (!seen.has(lv.contentId)) {
      seen.add(lv.contentId);
      const md = lv.metadata && lv.metadata.lockupMetadataViewModel;
      let au = ''; try { au = ytText(md.metadata.contentMetadataViewModel.metadataRows[0].metadataParts[0].text); } catch (e) {}
      items.push({ vid: lv.contentId, title: ytText(md && md.title), author: au.replace(/\s*-\s*Topic$/i, '') });
    }
    return;
  }
  for (const k in o) ytCollect(o[k], items, seen);
}
function ytNextToken(o) {
  let tok = null;
  const inside = x => {                                           // any continuation token anywhere inside this item
    if (tok || !x || typeof x !== 'object') return;
    if (x.continuationCommand && typeof x.continuationCommand.token === 'string') { tok = x.continuationCommand.token; return; }
    for (const k in x) inside(x[k]);
  };
  (function w(x) {
    if (tok || !x || typeof x !== 'object') return;
    if (x.continuationItemRenderer) { inside(x.continuationItemRenderer); if (tok) return; }
    for (const k in x) w(x[k]);
  })(o);
  return tok;
}
function ytAlertText(o) {
  let out = '';
  (function w(x, d) {
    if (out || !x || typeof x !== 'object' || d > 14) return;
    const a = x.alertRenderer || x.alertWithButtonRenderer || x.playlistUnavailableRenderer || x.simpleErrorRenderer;
    if (a) { const t = ytText(a.text || a.reason || a.errorMessage || a.title); if (t) { out = t; return; } }
    for (const k in x) w(x[k], d + 1);
  })(o, 0);
  return out;
}
function ytTitleOf(j) {
  const md = j && j.metadata && j.metadata.playlistMetadataRenderer, h = j && j.header && j.header.playlistHeaderRenderer;
  return (md && md.title) || ytText(h && h.title) || 'YouTube playlist';
}
ipcMain.handle('net:diag', async () => {                       // a plain list of which sites this computer can reach
  const tests = [['lrclib.net (lyrics)', 'https://lrclib.net/api/search?q=hello'], ['music.163.com (lyrics)', 'https://music.163.com/api/search/get?s=hello&type=1&limit=1'], ['itunes.apple.com (covers)', 'https://itunes.apple.com/search?term=hello&limit=1'], ['api.deezer.com (covers)', 'https://api.deezer.com/search?q=hello&limit=1'], ['musicbrainz.org (details)', 'https://musicbrainz.org/ws/2/artist?query=adele&fmt=json&limit=1'], ['translate.googleapis.com (dictionary)', 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=bn&dt=t&q=hello'], ['www.youtube.com', 'https://www.youtube.com/generate_204']];
  const one = async ([name, url]) => {
    const t0 = Date.now(), out = { name, net: '', node: '' };
    try { const ac = new AbortController(), to = setTimeout(() => ac.abort(), 12000); const r = await net.fetch(url, { headers: UA, signal: ac.signal }); clearTimeout(to); out.net = r.ok ? 'works' : 'answered ' + r.status; } catch (e) { out.net = errWhy(e); }
    try { const r = await nodeGet(url, UA, 12000); out.node = r.status >= 200 && r.status < 300 ? 'works' : 'answered ' + r.status; } catch (e) { out.node = errWhy(e); }
    out.ms = Date.now() - t0; return out;
  };
  return Promise.all(tests.map(one));
});
ipcMain.handle('yt:thumb', async (_e, vid) => {
  try {
    if (!/^[\w-]{6,20}$/.test(String(vid))) return null;
    const r = await net.fetch('https://i.ytimg.com/vi/' + vid + '/mqdefault.jpg'); if (!r.ok) return null;
    return 'data:image/jpeg;base64,' + Buffer.from(await r.arrayBuffer()).toString('base64');
  } catch (e) { return null; }
});
ipcMain.handle('yt:titles', async (_e, vids) => {          // titles/channels for videos the playlist page gave no text for
  const out = {}, list = (Array.isArray(vids) ? vids : []).filter(v => /^[\w-]{6,20}$/.test(String(v))).slice(0, 2000); let i = 0;
  const worker = async () => {
    while (i < list.length) {
      const v = list[i++];
      try {
        const r = await net.fetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + v));
        if (r.ok) { const j = await r.json(); out[v] = { title: j.title || '', author: String(j.author_name || '').replace(/\s*-\s*Topic$/i, '') }; }
      } catch (e) {}
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  return out;
});
function hiddenWin(w, h) {
  const win = new BrowserWindow({ show: false, width: w || 1280, height: h || 900, frame: false, skipTaskbar: true, focusable: false, hasShadow: false, webPreferences: { backgroundThrottling: false, sandbox: true, spellcheck: false } });
  try { win.setIgnoreMouseEvents(true); win.setOpacity(0); } catch (e) {}      // fully see-through and click-through, but on screen, so the page believes it is visible and keeps loading
  win.showInactive();
  return win;
}
async function spScrape(id, why) {
  let w = null;
  try {
    w = hiddenWin(1400, 1000);
    await Promise.race([w.loadURL('https://open.spotify.com/playlist/' + id, { userAgent: YT_UA }), new Promise((_, rj) => setTimeout(() => rj(new Error('page timeout')), 30000))]);
    const js = '(async()=>{var sleep=function(ms){return new Promise(function(r){setTimeout(r,ms)})};var ROW=\'[data-testid="tracklist-row"]\';' +
      'for(var i=0;i<50&&!document.querySelector(ROW);i++)await sleep(500);' +
      'if(!document.querySelector(ROW))return {items:[],why:"no song rows on the page"};' +
      'var map=new Map();' +
      'function grab(){document.querySelectorAll(ROW).forEach(function(r){var ix=parseInt(r.getAttribute("aria-rowindex")||(r.parentElement&&r.parentElement.getAttribute("aria-rowindex"))||"0",10);' +
      'var a=r.querySelector(\'a[data-testid="internal-track-link"]\');var title=a?a.textContent.trim():"";if(!title)return;' +
      'var ar=[];r.querySelectorAll(\'a[href*="/artist/"]\').forEach(function(x){var t=x.textContent.trim();if(t&&ar.indexOf(t)<0)ar.push(t)});' +
      'var d=0;r.querySelectorAll(\'[role="gridcell"]\').forEach(function(c){var m=/^(\\d{1,2}):(\\d{2})$/.exec(c.textContent.trim());if(m)d=(+m[1])*60+(+m[2])});' +
      'var key=ix||(title+"|"+ar.join());if(!map.has(key))map.set(key,{ix:ix,title:title,artists:ar.join(", "),dur:d})})}' +
      'function scroller(){var best=null,bs=0;document.querySelectorAll("div,main,section").forEach(function(e){if(e.scrollHeight<e.clientHeight+300)return;var o=getComputedStyle(e).overflowY;if(o!=="auto"&&o!=="scroll"&&o!=="overlay")return;var s=e.scrollHeight-e.clientHeight;if(s>bs){bs=s;best=e}});return best}' +
      'var sc=scroller(),same=0;for(var n=0;n<900&&same<4;n++){grab();if(n%15===0)sc=scroller()||sc;if(!sc)break;var t0=sc.scrollTop;sc.scrollTop=t0+Math.max(300,sc.clientHeight*0.8);await sleep(330);if(sc.scrollTop===t0)same++;else same=0}' +
      'grab();var out=Array.from(map.values());out.sort(function(a,b){return (a.ix||0)-(b.ix||0)});' +
      'var nm=document.querySelector(\'h1\');return {items:out,name:nm?nm.textContent.trim():""}})()';
    const r = await Promise.race([w.webContents.executeJavaScript(js, true), new Promise((_, rj) => setTimeout(() => rj(new Error('scroll timeout')), 240000))]);
    if (!r || !r.items || !r.items.length) { why.push('page: ' + ((r && r.why) || 'no songs')); return null; }
    return { name: r.name, items: r.items.map(t => ({ title: t.title, artists: t.artists, dur: t.dur })) };
  } catch (e) { why.push('page: ' + (e.message || e)); return null; }
  finally { try { if (w && !w.isDestroyed()) w.destroy(); } catch (e) {} }
}
ipcMain.handle('sp:playlist', async (_e, id) => {           // every song of a public Spotify playlist
  const why = [];
  if (!/^[A-Za-z0-9]{10,}$/.test(String(id))) return { ok: false, why: 'bad link' };
  let name = '', items = null;
  try {                                                         // 1) the quick way: the page Spotify offers for embedding (first 100 songs)
    const r = await net.fetch('https://open.spotify.com/embed/playlist/' + id, { headers: { 'User-Agent': YT_UA, 'Accept-Language': 'en-US,en;q=0.9' } });
    if (!r.ok) why.push('embed: HTTP ' + r.status);
    else {
      const mt = /<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(await r.text());
      if (!mt) why.push('embed: no data');
      else {
        const data = JSON.parse(mt[1]); let list = null;
        (function w(x, d) {
          if (!x || typeof x !== 'object' || d > 16) return;
          if (Array.isArray(x)) { if (!list && x.length && x.every(e => e && typeof e === 'object' && typeof e.title === 'string' && typeof e.uri === 'string' && e.uri.indexOf('spotify:track:') === 0)) { list = x; return; } }
          else if (!name && typeof x.uri === 'string' && x.uri.indexOf('spotify:playlist:') === 0 && (x.name || x.title)) name = String(x.name || x.title);
          for (const k in x) w(x[k], d + 1);
        })(data, 0);
        const fix = t => String(t || '').replace(/\u00a0/g, ' ').trim();
        if (list) items = list.map(t => ({ title: fix(t.title), artists: fix(t.subtitle), dur: +t.duration || 0 }));
        else why.push('embed: no songs');
      }
    }
  } catch (e) { why.push('embed: ' + (e.message || e)); }
  let limited = false;
  if (!items || items.length >= 100) {                          // 2) the full list: open the real playlist page and scroll through it
    const s = await spScrape(id, why);
    if (s && (!items || s.items.length > items.length)) { items = s.items; if (s.name && !name) name = s.name; }
    else if (items && items.length >= 100) limited = true;
  }
  if (!items || !items.length) return { ok: false, why: why.join('; ') };
  return { ok: true, name: name || 'Spotify playlist', items, limited, why: why.join('; ') };
});
const ytLen = t => { const a = String(t || '').split(':').map(Number); if (!a.length || a.some(isNaN)) return 0; return a.reduce((s, x) => s * 60 + x, 0); };
const ytNorm = s => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
async function ytSearchRaw(q) {
  const r = await net.fetch('https://www.youtube.com/results?hl=en&search_query=' + encodeURIComponent(String(q || '').slice(0, 200)) + '&sp=EgIQAQ%253D%253D', { credentials: 'include', headers: { 'User-Agent': YT_UA, 'Accept-Language': 'en-US,en;q=0.9' } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const html = await r.text();
  const data = jsonAfterRe(html, /(?:var\s+ytInitialData|window\[["']ytInitialData["']\]|ytInitialData)\s*=\s*/);
  if (!data) throw new Error('search page had no data');
  const res = [];
  (function w(x, d) {
    if (!x || typeof x !== 'object' || d > 30 || res.length >= 30) return;
    const v = x.videoRenderer;
    if (v && v.videoId) { res.push({ vid: v.videoId, title: ytText(v.title), author: ytText(v.ownerText || v.longBylineText).replace(/\s*-\s*Topic$/i, ''), len: ytLen(ytText(v.lengthText)) }); return; }
    for (const k in x) w(x[k], d + 1);
  })(data, 0);
  return res;
}
ipcMain.handle('yt:related', async (_e, o) => {            // the songs YouTube itself plays after this one (its "Mix" / up-next list)
  try {
    o = o || {}; const vid = String(o.vid || '');
    if (!/^[\w-]{6,20}$/.test(vid)) return { ok: false, why: 'bad id' };
    try { for (const [n, v] of [['SOCS', 'CAI'], ['CONSENT', 'YES+1']]) await session.defaultSession.cookies.set({ url: 'https://www.youtube.com', name: n, value: v, domain: '.youtube.com', path: '/', secure: true }); } catch (e) {}
    const items = [], seen = new Set([vid]);
    const take = (v, id, title, by, len) => { if (!id || seen.has(id) || !title) return; seen.add(id); items.push({ vid: id, title, author: String(by || '').replace(/\s*-\s*Topic$/i, ''), len: len || 0 }); };
    try {
      const r = await net.fetch('https://www.youtube.com/watch?v=' + vid + '&list=RD' + vid + '&hl=en', { credentials: 'include', headers: { 'User-Agent': YT_UA, 'Accept-Language': 'en-US,en;q=0.9' } });
      if (r.ok) {
        const data = jsonAfterRe(await r.text(), /(?:var\s+ytInitialData|window\[["']ytInitialData["']\]|ytInitialData)\s*=\s*/);
        if (data) (function w(x, d) {
          if (!x || typeof x !== 'object' || d > 40 || items.length >= 40) return;
          const a = x.playlistPanelVideoRenderer || x.compactVideoRenderer;
          if (a && a.videoId) { take(0, a.videoId, ytText(a.title), ytText(a.shortBylineText || a.longBylineText), ytLen(ytText(a.lengthText))); return; }
          const lv = x.lockupViewModel;
          if (lv && lv.contentId && /VIDEO/i.test(lv.contentType || '')) { const md = lv.metadata && lv.metadata.lockupMetadataViewModel; let au = ''; try { au = ytText(md.metadata.contentMetadataViewModel.metadataRows[0].metadataParts[0].text); } catch (e) {} take(0, lv.contentId, ytText(md && md.title), au, 0); return; }
          for (const k in x) w(x[k], d + 1);
        })(data, 0);
      }
    } catch (e) {}
    if (items.length < 3 && o.q) { try { (await ytSearchRaw(o.q)).forEach(s => take(0, s.vid, s.title, s.author, s.len)); } catch (e) {} }
    return items.length ? { ok: true, items: items.slice(0, 30) } : { ok: false, why: 'no similar songs found' };
  } catch (e) { return { ok: false, why: String(e.message || e) }; }
});
ipcMain.handle('yt:lens', async (_e, vids) => {
  const out = {}, list = (Array.isArray(vids) ? vids : []).filter(v => /^[\w-]{6,20}$/.test(String(v))).slice(0, 400); let i = 0;
  const worker = async () => { while (i < list.length) { const v = list[i++]; try { const r = await ytSearchRaw(v); const hit = r.find(x => x.vid === v); if (hit && hit.len) out[v] = hit.len; } catch (e) {} } };
  await Promise.all(Array.from({ length: 5 }, worker));
  return out;
});
async function ytSearchPl(q) {                               // playlists made by people, from YouTube search
  const r = await net.fetch('https://www.youtube.com/results?hl=en&search_query=' + encodeURIComponent(String(q).slice(0, 120)) + '&sp=EgIQAw%253D%253D', { credentials: 'include', headers: { 'User-Agent': YT_UA, 'Accept-Language': 'en-US,en;q=0.9' } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const data = jsonAfterRe(await r.text(), /(?:var\s+ytInitialData|window\[["']ytInitialData["']\]|ytInitialData)\s*=\s*/);
  if (!data) throw new Error('no data');
  const out = [];
  (function w(x, d) {
    if (!x || typeof x !== 'object' || d > 30 || out.length >= 24) return;
    const p = x.playlistRenderer;
    if (p && p.playlistId) { const th = (p.thumbnails && p.thumbnails[0] && p.thumbnails[0].thumbnails && p.thumbnails[0].thumbnails[0] && p.thumbnails[0].thumbnails[0].url) || ''; out.push({ id: p.playlistId, title: ytText(p.title), author: ytText(p.shortBylineText), count: parseInt(String(p.videoCount || '').replace(/\D/g, ''), 10) || 0, thumb: th.split('?')[0] }); return; }
    const lv = x.lockupViewModel;
    if (lv && lv.contentId && /PLAYLIST/i.test(lv.contentType || '')) { const md = lv.metadata && lv.metadata.lockupMetadataViewModel; out.push({ id: lv.contentId, title: ytText(md && md.title), author: '', count: 0, thumb: '' }); return; }
    for (const k in x) w(x[k], d + 1);
  })(data, 0);
  return out.filter(p => p.id && p.title);
}
const FEED_F = () => path.join(U(), 'home-feed.json');
let feedBusy = null;
ipcMain.handle('home:feed', async (_e, force, hints) => {
  hints = hints || {}; const yr = new Date().getFullYear(), key = JSON.stringify([hints.artists || [], yr, 3]);
  try { if (!force) { const c = JSON.parse(fs.readFileSync(FEED_F(), 'utf8')); if (c.key === key && Date.now() - c.at < 6 * 3600e3 && c.sections && c.sections.length) return { ok: true, sections: c.sections, at: c.at }; } } catch (e) {}
  if (feedBusy) return feedBusy;
  feedBusy = (async () => {
    const seen = new Set(), sections = [];
    const songs = async (id, title, q) => { try { const r = (await ytSearchRaw(q)).filter(x => x.len >= 90 && x.len <= 660 && !seen.has(x.vid) && !/\b(reaction|compilation|full album|hours?|nonstop|mix)\b/i.test(x.title)).slice(0, 14); r.forEach(x => seen.add(x.vid)); if (r.length >= 4) return { id, title, type: 'songs', items: r.map(x => ({ vid: x.vid, title: x.title, author: x.author, len: x.len })) }; } catch (e) { islandLog('feed ' + id + ': ' + errWhy(e)); } return null; };
    const jobs = [
      () => songs('trend', 'Trending now', 'top trending english songs this week ' + yr),
      () => songs('pop', 'Pop hits', 'pop hits ' + yr + ' official audio'),
      () => songs('hiphop', 'Hip hop and rap', 'best hip hop rap songs official audio'),
      () => songs('bntrend', 'Trending Bangla songs', 'trending bangla songs ' + yr),
      () => songs('bn90', 'Bangla 90s and old classics', 'bangla old classic songs 90s'),
      () => songs('bngems', 'Underrated Bangla songs', 'underrated bangla songs'),
      () => songs('en90', '90s English hits', '90s english hits songs'),
      () => songs('en80', '80s English hits', '80s english hits songs'),
      () => songs('old', 'Old era classics', '70s 60s classic hits songs'),
      () => songs('gems', 'Underrated English songs', 'underrated english songs you never heard of'),
      () => songs('jazz', 'Jazz and soul', 'best jazz soul classics songs'),
      () => songs('classic', 'Classical and piano', 'classical piano masterpieces relaxing'),
      () => songs('chill', 'Chill and lo-fi', 'chill lofi relaxing songs')
    ].concat((hints.artists || []).slice(0, 2).map((a, i) => () => songs('art' + i, 'Because you listen to ' + a, a + ' best songs')));
    const res = []; for (let i = 0; i < jobs.length; i += 3) res.push(...await Promise.all(jobs.slice(i, i + 3).map(f => f())));
    const order = ['trend'].concat((hints.artists || []).slice(0, 2).map((a, i) => 'art' + i), ['pop', 'hiphop', 'bntrend', 'bn90', 'bngems', 'en90', 'en80', 'old', 'gems', 'jazz', 'classic', 'chill']);
    order.forEach(id => { const s = res.find(x => x && x.id === id); if (s) sections.push(s); });
    try {
      const qs = ['best songs playlist', 'chill vibes playlist', 'workout motivation playlist', 'late night drive playlist', 'study focus playlist', 'party hits playlist'], pl = [], ids = new Set();
      const lists = await Promise.all(qs.map(q => ytSearchPl(q).catch(() => [])));
      lists.forEach(l => l.slice(0, 5).forEach(p => { if (!ids.has(p.id) && p.count >= 8) { ids.add(p.id); pl.push(p); } }));
      if (pl.length >= 4) sections.push({ id: 'pl', title: 'Playlists people love', type: 'playlists', items: pl.slice(0, 14) });
    } catch (e) {}
    if (sections.length) try { fs.writeFileSync(FEED_F(), JSON.stringify({ key, at: Date.now(), sections })); } catch (e) {}
    return sections.length ? { ok: true, sections, at: Date.now() } : { ok: false, why: 'YouTube did not answer' };
  })().finally(() => { feedBusy = null; });
  return feedBusy;
});
ipcMain.handle('yt:suggest', async (_e, q) => {
  q = String(q || '').trim().slice(0, 100); if (q.length < 2) return [];
  try { const j = await jget({ tries: 0, fails: 0 }, 'https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&hl=en&q=' + encodeURIComponent(q), { headers: { 'User-Agent': YT_UA } }); return Array.isArray(j) && Array.isArray(j[1]) ? j[1].slice(0, 8).map(String) : []; } catch (e) { return []; }
});
ipcMain.handle('yt:search', async (_e, q) => {
  try { const items = await ytSearchRaw(q); return items.length ? { ok: true, items } : { ok: false, why: 'no results' }; }
  catch (e) { return { ok: false, why: String(e.message || e) }; }
});
ipcMain.handle('yt:find', async (_e, o) => {              // the best YouTube video for "artist - title"
  try {
    o = o || {};
    const res = (await ytSearchRaw(o.q)).slice(0, 10);
    if (!res.length) return { ok: false, why: 'no results' };
    const art = ytNorm(o.artist), tit = ytNorm(o.title), dur = +o.dur || 0, bad = /\b(live|cover|karaoke|remix|reaction|slowed|sped|8d|nightcore)\b/;
    let best = null, bs = -1e9;
    res.forEach((r, i) => {
      let s = -i * 0.6;
      const t = ytNorm(r.title), a = ytNorm(r.author);
      if (dur && r.len) { const df = Math.abs(r.len - dur); s += df <= 4 ? 6 : df <= 12 ? 3 : df <= 30 ? 0 : -6; }
      if (art && (a.includes(art) || t.includes(art))) s += 3;
      if (/topic$/.test(a) || /vevo$/.test(a)) s += 2;
      if (tit && t.includes(tit)) s += 3;
      if (/official (audio|music video|video)|lyrics?/.test(t)) s += 1;
      if (bad.test(t) && !bad.test(ytNorm(o.title))) s -= 5;
      if (s > bs) { bs = s; best = r; }
    });
    return { ok: true, vid: best.vid, title: best.title, author: best.author, len: best.len || 0 };
  } catch (e) { return { ok: false, why: String(e.message || e) }; }
});
async function ytScrape(listId, why) {          // last real resort: open the playlist like a person would and scroll until every song is loaded
  let w = null;
  try {
    w = hiddenWin(1280, 900);
    await Promise.race([w.loadURL('https://www.youtube.com/playlist?list=' + encodeURIComponent(listId) + '&hl=en', { userAgent: YT_UA }), new Promise((_, rj) => setTimeout(() => rj(new Error('page timeout')), 30000))]);
    const js = '(async()=>{var sleep=function(ms){return new Promise(function(r){setTimeout(r,ms)})};var want=' + JSON.stringify(listId) + ';' +
      'function grab(){var m=new Map();document.querySelectorAll(\'a[href*="watch?v="]\').forEach(function(a){try{var u=new URL(a.href,location.href);if(u.searchParams.get("list")!==want)return;var id=u.searchParams.get("v");if(!id)return;' +
      'var row=a.closest("ytd-playlist-video-renderer,yt-lockup-view-model,ytd-playlist-panel-video-renderer")||a.parentElement;var t=row&&row.querySelector("#video-title");var title=((t&&(t.getAttribute("title")||t.textContent))||a.getAttribute("title")||"").trim();' +
      'var ch=row&&row.querySelector("ytd-channel-name a,a[href^=\\"/@\\"],a[href*=\\"/channel/\\"]");var author=ch?ch.textContent.trim():"";var dt=row&&row.querySelector(".badge-shape-wiz__text,.yt-badge-shape__text,ytd-thumbnail-overlay-time-status-renderer #text");var dm=dt?/(?:(\\d+):)?(\\d{1,2}):(\\d{2})/.exec(dt.textContent.trim()):null;var len=dm?((+dm[1]||0)*3600+(+dm[2])*60+(+dm[3])):0;var old=m.get(id);if(!old||(!old.title&&title))m.set(id,{vid:id,title:title,len:len,author:author.replace(/\\s*-\\s*Topic$/i,"")})}catch(e){}});return Array.from(m.values())}' +
      'var last=-1,same=0;for(var i=0;i<500&&same<4;i++){window.scrollTo(0,(document.documentElement.scrollHeight||1e6));window.dispatchEvent(new Event("scroll"));await sleep(750);var n=grab().length;if(n===last){same+=document.querySelector("ytd-continuation-item-renderer")?0.25:1}else{same=0;last=n}}' +
      'return {items:grab(),title:document.title.replace(/\\s*-\\s*YouTube$/,"")}})()';
    const r = await Promise.race([w.webContents.executeJavaScript(js, true), new Promise((_, rj) => setTimeout(() => rj(new Error('scroll timeout')), 150000))]);
    if (!r || !r.items || !r.items.length) { why.push('window: no videos on the page'); return null; }
    return { title: r.title || 'YouTube playlist', items: r.items, complete: true };
  } catch (e) { why.push('window: ' + (e.message || e)); return null; }
  finally { try { if (w && !w.isDestroyed()) w.destroy(); } catch (e) {} }
}
ipcMain.handle('yt:playlist', async (_e, listId) => {
  const why = [];
  try { for (const [n, v] of [['SOCS', 'CAI'], ['CONSENT', 'YES+1']]) await session.defaultSession.cookies.set({ url: 'https://www.youtube.com', name: n, value: v, domain: '.youtube.com', path: '/', secure: true }); } catch (e) {}
  const get = async u => { const r = await net.fetch(u, { credentials: 'include', headers: { 'User-Agent': YT_UA, 'Accept-Language': 'en-US,en;q=0.9' } }); if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); };
  let pageCtx = null;
  const post = async (body, ver, key) => {
    const r = await net.fetch('https://www.youtube.com/youtubei/v1/browse?prettyPrint=false&key=' + encodeURIComponent(key || YT_KEY), {
      method: 'POST', credentials: 'include',
      headers: Object.assign({ 'Content-Type': 'application/json', 'User-Agent': YT_UA, 'Accept-Language': 'en-US,en;q=0.9', 'X-Youtube-Client-Name': '1', 'X-Youtube-Client-Version': ver }, pageCtx && pageCtx.client && pageCtx.client.visitorData ? { 'X-Goog-Visitor-Id': pageCtx.client.visitorData } : {}),
      body: JSON.stringify(Object.assign({ context: pageCtx || { client: { clientName: 'WEB', clientVersion: ver, hl: 'en', gl: 'US' } } }, body))
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  };
  const follow = async (first, items, seen, ver, key, tag) => {
    let tok = ytNextToken(first), pages = 0;
    while (tok && pages++ < 100) {
      try {
        const j = await post({ continuation: tok }, ver, key), before = items.length;
        ytCollect(j, items, seen); tok = ytNextToken(j);
        if (items.length === before) return !ytNextToken(j);
      } catch (e) { why.push(tag + ' next page: ' + (e.message || e)); return false; }
    }
    return !tok;
  };
  let best = null, ver = YT_VER, key = YT_KEY;
  const consider = (title, items, complete) => { if (items.length && (!best || items.length > best.items.length)) best = { title, items, complete }; };
  const keys = o => o && typeof o === 'object' ? Object.keys(o).slice(0, 6).join(',') : '';
  try {                                                         // 1) the playlist page (also tells us YouTube's current client version)
    const html = await get('https://www.youtube.com/playlist?list=' + encodeURIComponent(listId) + '&hl=en&persist_hl=1');
    const k2 = (/"INNERTUBE_API_KEY":"([^"]+)"/.exec(html) || [])[1], v2 = (/"INNERTUBE_CONTEXT_CLIENT_VERSION":"([^"]+)"/.exec(html) || [])[1];
    if (k2) key = k2; if (v2) ver = v2;
    try { const cx = jsonAfterRe(html, /"INNERTUBE_CONTEXT":\s*/); if (cx && cx.client) pageCtx = cx; } catch (e) {}
    const data = jsonAfterRe(html, /(?:var\s+ytInitialData|window\[["']ytInitialData["']\]|ytInitialData)\s*=\s*/);
    if (!data) why.push('page: no data (' + (/consent|before you continue/i.test(html) ? 'consent page' : 'unknown page') + ')');
    else {
      const items = [], seen = new Set(); ytCollect(data, items, seen);
      if (!items.length) why.push('page: no videos (' + (ytAlertText(data) || 'no alert') + '; ' + keys(data) + ')');
      else { const complete = await follow(data, items, seen, ver, key, 'page'); consider(ytTitleOf(data), items, complete && items.length % 100 !== 0); }
    }
  } catch (e) { why.push('page: ' + (e.message || e)); }
  if (!best || !best.complete) {                                // 2) YouTube's API with that current version
    try {
      const j = await post({ browseId: 'VL' + listId }, ver, key), items = [], seen = new Set();
      ytCollect(j, items, seen);
      if (!items.length) why.push('api: no videos (' + (ytAlertText(j) || 'no alert') + ')');
      else { const complete = await follow(j, items, seen, ver, key, 'api'); consider(ytTitleOf(j), items, complete && items.length % 100 !== 0); }
    } catch (e) { why.push('api: ' + (e.message || e)); }
  }
  if (!best || !best.complete) {                                // 3) a hidden window that scrolls the real page
    const s = await ytScrape(listId, why); if (s) consider(s.title, s.items, s.complete);
  }
  if (!best) {                                                  // 4) the public feed (newest 15)
    try {
      const xml = await get('https://www.youtube.com/feeds/videos.xml?playlist_id=' + encodeURIComponent(listId));
      const dec = t => t.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
      const items = [], re = /<entry>([\s\S]*?)<\/entry>/g; let mm;
      while ((mm = re.exec(xml))) {
        const vid = (/<yt:videoId>([^<]+)</.exec(mm[1]) || [])[1], t = (/<title>([^<]*)</.exec(mm[1]) || [])[1], au = (/<author>\s*<name>([^<]*)</.exec(mm[1]) || [])[1];
        if (vid) items.push({ vid, title: dec(t || ''), author: dec(au || '').replace(/\s*-\s*Topic$/i, '') });
      }
      consider(dec((/<title>([^<]*)</.exec(xml.split('<entry>')[0]) || [])[1] || 'YouTube playlist'), items, false);
      if (!items.length) why.push('feed: no videos');
    } catch (e) { why.push('feed: ' + (e.message || e)); }
  }
  return best ? { ok: true, title: best.title, items: best.items, partial: !best.complete, why: why.join('; ') } : { ok: false, why: why.join('; ') };
});

/* Windows lock screen / headphone controls: a small helper program (built once on this PC with the C# compiler that ships with Windows)
   owns one real Windows media session; it is started automatically and talks to the app through plain text lines */
const SMTC_CS = String.raw`using System;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Windows.Media;
using Windows.Media.Playback;
[assembly: AssemblyTitle("Rayzo Player")]
[assembly: AssemblyProduct("Rayzo Player")]
public static class SmtcHelper
{
    static readonly object gate = new object();
    static MediaPlayer mp;
    static SystemMediaTransportControls c;
    static System.Threading.Timer hb;
    [DllImport("shell32.dll")]
    static extern int SetCurrentProcessExplicitAppUserModelID([MarshalAs(UnmanagedType.LPWStr)] string id);
    static void Say(string s) { lock (gate) { Console.Out.WriteLine(s); Console.Out.Flush(); } }
    static Type WinT(string name, string asm) { return Type.GetType(name + ", " + asm + ", ContentType=WindowsRuntime"); }
    static object MakeThumb(string s)
    {
        Type rasr = WinT("Windows.Storage.Streams.RandomAccessStreamReference", "Windows.Storage");
        if (s.StartsWith("http", StringComparison.OrdinalIgnoreCase))
            return rasr.GetMethod("CreateFromUri").Invoke(null, new object[] { new Uri(s) });
        try
        {
            Assembly wrt = Assembly.Load("System.Runtime.WindowsRuntime, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089");
            MethodInfo asras = wrt.GetType("System.IO.WindowsRuntimeStreamExtensions").GetMethod("AsRandomAccessStream", new Type[] { typeof(Stream) });
            object ras = asras.Invoke(null, new object[] { new MemoryStream(File.ReadAllBytes(s)) });
            return rasr.GetMethod("CreateFromStream").Invoke(null, new object[] { ras });
        }
        catch (Exception) { }
        Type sf = WinT("Windows.Storage.StorageFile", "Windows.Storage");
        object op = sf.GetMethod("GetFileFromPathAsync").Invoke(null, new object[] { s });
        PropertyInfo status = WinT("Windows.Foundation.IAsyncInfo", "Windows.Foundation").GetProperty("Status");
        int guard = 0;
        while ((int)status.GetValue(op, null) == 0 && guard++ < 400) Thread.Sleep(10);
        Type aop = WinT("Windows.Foundation.IAsyncOperation" + (char)96 + "1", "Windows.Foundation").MakeGenericType(sf);
        object file = aop.GetMethod("GetResults").Invoke(op, null);
        return rasr.GetMethod("CreateFromFile").Invoke(null, new object[] { file });
    }
    static void Main()
    {
        string stage = "start";
        try
        {
            try { SetCurrentProcessExplicitAppUserModelID("com.me.musicplayer"); } catch (Exception) { }
            Console.InputEncoding = new UTF8Encoding(false);
            stage = "create media player";
            mp = new MediaPlayer();
            mp.CommandManager.IsEnabled = false;
            stage = "open media session";
            c = mp.SystemMediaTransportControls;
            c.IsEnabled = true;
            c.IsPlayEnabled = true;
            c.IsPauseEnabled = true;
            c.IsNextEnabled = true;
            c.IsPreviousEnabled = true;
            SystemMediaTransportControlsDisplayUpdater u = c.DisplayUpdater;
            u.Type = MediaPlaybackType.Music;
            u.MusicProperties.Title = "Rayzo Player";
            u.Update();
            c.PlaybackStatus = MediaPlaybackStatus.Paused;
            stage = "listen for buttons";
            c.ButtonPressed += delegate(SystemMediaTransportControls s, SystemMediaTransportControlsButtonPressedEventArgs a) { Say("btn:" + a.Button.ToString()); };
            stage = "running";
            hb = new System.Threading.Timer(delegate(object o) { Say("hb"); }, null, 4000, 4000);
            Say("ready");
            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                string[] p = line.Split('\t');
                if (p[0] == "meta" && p.Length >= 5)
                {
                    u.Type = MediaPlaybackType.Music;
                    u.MusicProperties.Title = p[1];
                    u.MusicProperties.Artist = p[2];
                    u.MusicProperties.AlbumTitle = p[3];
                    try
                    {
                        object th = p[4].Length > 0 ? MakeThumb(p[4]) : null;
                        u.GetType().GetProperty("Thumbnail").SetValue(u, th, null);
                    }
                    catch (Exception e) { Say("warn:cover " + (e.InnerException != null ? e.InnerException.Message : e.Message)); }
                    u.Update();
                }
                else if (p[0] == "artist" && p.Length >= 2)
                {
                    u.MusicProperties.Artist = p[1];
                    u.Update();
                }
                else if (p[0] == "state" && p.Length >= 2)
                {
                    c.PlaybackStatus = p[1] == "playing" ? MediaPlaybackStatus.Playing : MediaPlaybackStatus.Paused;
                }
                else if (p[0] == "quit") break;
            }
            GC.KeepAlive(mp); GC.KeepAlive(c); GC.KeepAlive(hb);
        }
        catch (Exception e) { Say("error:" + stage + ": " + e.Message); }
    }
}
`;
const NET_CS = String.raw`using System;
using System.Collections.Generic;
using System.Reflection;
using Windows.Devices.Bluetooth;
using Windows.Devices.Enumeration;
using Windows.Networking.Connectivity;
[assembly: AssemblyTitle("Rayzo Player")]
[assembly: AssemblyProduct("Rayzo Player")]
public static class NetHelper
{
    static readonly object gate = new object();
    static DeviceWatcher w1, w2;
    static System.Threading.Timer hb;
    static Dictionary<string, string> names = new Dictionary<string, string>();
    static bool[] ready = new bool[2];
    static string lastSsid = "";
    static bool lastWifi = false;
    static void Say(string s) { lock (gate) { Console.Out.WriteLine(s); Console.Out.Flush(); } }
    static string San(string s) { return (s ?? "").Replace("\t", " ").Replace("\r", " ").Replace("\n", " "); }
    static string CurrentSsid()
    {
        try
        {
            foreach (ConnectionProfile p in NetworkInformation.GetConnectionProfiles())
            {
                if (p != null && p.IsWlanConnectionProfile && p.GetNetworkConnectivityLevel() != NetworkConnectivityLevel.None)
                {
                    string s = p.WlanConnectionProfileDetails.GetConnectedSsid();
                    if (!string.IsNullOrEmpty(s)) return s;
                }
            }
        }
        catch (Exception) { }
        return "";
    }
    static void WifiCheck(bool announce)
    {
        string ssid = CurrentSsid();
        bool on = ssid.Length > 0;
        if (announce)
        {
            if (on && (!lastWifi || ssid != lastSsid)) Say("wifi\ton\t" + San(ssid));
            else if (!on && lastWifi) Say("wifi\toff\t" + San(lastSsid));
        }
        if (on) lastSsid = ssid;
        lastWifi = on;
    }
    static void Wire(DeviceWatcher w, int which)
    {
        w.Added += delegate(DeviceWatcher s, DeviceInformation info)
        {
            lock (names) { names[info.Id] = info.Name; }
            if (ready[which] && !string.IsNullOrEmpty(info.Name)) Say("bt\ton\t" + San(info.Name));
        };
        w.Updated += delegate(DeviceWatcher s, DeviceInformationUpdate u) { };
        w.Removed += delegate(DeviceWatcher s, DeviceInformationUpdate u)
        {
            string n = "";
            lock (names) { if (!names.TryGetValue(u.Id, out n)) n = ""; names.Remove(u.Id); }
            if (ready[which] && n.Length > 0) Say("bt\toff\t" + San(n));
        };
        w.EnumerationCompleted += delegate(DeviceWatcher s, object o) { ready[which] = true; };
        w.Start();
    }
    static void Main()
    {
        string stage = "start";
        try
        {
            stage = "wifi";
            WifiCheck(false);
            NetworkInformation.NetworkStatusChanged += delegate(object sender) { try { WifiCheck(true); } catch (Exception) { } };
            stage = "bluetooth";
            try
            {
                w1 = DeviceInformation.CreateWatcher(BluetoothDevice.GetDeviceSelectorFromConnectionStatus(BluetoothConnectionStatus.Connected));
                Wire(w1, 0);
            }
            catch (Exception e) { Say("warn:bt " + San(e.Message)); }
            try
            {
                w2 = DeviceInformation.CreateWatcher(BluetoothLEDevice.GetDeviceSelectorFromConnectionStatus(BluetoothConnectionStatus.Connected));
                Wire(w2, 1);
            }
            catch (Exception e) { Say("warn:ble " + San(e.Message)); }
            hb = new System.Threading.Timer(delegate(object o) { Say("hb"); }, null, 4000, 4000);
            stage = "running";
            Say("ready");
            string line;
            while ((line = Console.In.ReadLine()) != null) { if (line == "quit") break; }
            GC.KeepAlive(w1); GC.KeepAlive(w2); GC.KeepAlive(hb);
        }
        catch (Exception e) { Say("error:" + stage + ": " + San(e.Message)); }
    }
}
`;
function buildHelper(exeName, srcText, allWinmd) {
  return new Promise(res => {
    try {
      const dir = U(), exe = path.join(dir, exeName + '.exe'), srcf = path.join(dir, exeName + '.cs'), stamp = path.join(dir, exeName + '.stamp');
      const hash = crypto.createHash('md5').update(srcText).digest('hex');
      try { if (fs.existsSync(exe) && fs.readFileSync(stamp, 'utf8') === hash) return res({ ok: true, exe }); } catch (e) {}
      const win = process.env.windir || 'C:\\Windows';
      const fw = [path.join(win, 'Microsoft.NET', 'Framework64', 'v4.0.30319'), path.join(win, 'Microsoft.NET', 'Framework', 'v4.0.30319')].find(d => fs.existsSync(path.join(d, 'csc.exe')));
      if (!fw) return res({ ok: false, msg: 'the Windows C# compiler (csc.exe) was not found' });
      fs.writeFileSync(srcf, srcText, 'utf8');
      const wm = path.join(win, 'System32', 'WinMetadata');
      let refs = [];
      try { refs = fs.readdirSync(wm).filter(f => /\.winmd$/i.test(f) && !/Xaml/i.test(f)).map(f => path.join(wm, f)); } catch (e) {}
      ['System.Runtime.dll', 'System.Runtime.InteropServices.WindowsRuntime.dll'].forEach(f => { [path.join(fw, f), path.join(fw, 'Facades', f)].forEach(q => { if (fs.existsSync(q) && !refs.some(r => path.basename(r) === f)) refs.push(q); }); });
      try { fs.unlinkSync(exe); } catch (e) {}
      execFile(path.join(fw, 'csc.exe'), ['/nologo', '/target:exe', '/optimize+', '/out:' + exe].concat(refs.map(r => '/r:' + r), [srcf]), { windowsHide: true, timeout: 120000 }, (err, so, se) => {
        if (fs.existsSync(exe)) { try { fs.writeFileSync(stamp, hash); } catch (e) {} res({ ok: true, exe }); }
        else { const all = (String(so || '') + '\n' + String(se || '')), errs = all.split(/\r?\n/).filter(l => /error CS\d+/.test(l)).map(l => l.replace(/^.*?(error CS)/, '$1')).slice(0, 3).join(' | '); res({ ok: false, msg: (errs || all.replace(/\s+/g, ' ').trim() || (err ? err.message : '')).slice(0, 400) }); }
      });
    } catch (e) { res({ ok: false, msg: String(e.message || e) }); }
  });
}
/* ---------- Wi-Fi + Bluetooth events for the island ---------- */
let netp = null, netInfo = { state: 'off', msg: '' }, netTries = 0, netHb = 0, wifiPoll = 0, wifiLast = null, ssidLast = '';
const evSeen = new Map();
function netEvent(k, on, sub) {
  const key = k + on + sub, now = Date.now();
  if (evSeen.has(key) && now - evSeen.get(key) < 3500) return;                 // the same thing reported twice
  evSeen.set(key, now);
  islandLog('event ' + k + ' ' + (on ? 'on' : 'off') + ' ' + sub);
  sendIsland('island:event', { k, on, sub });
}
function startNetFallback() {                                                  // no helper: Wi-Fi can still be watched with a light check every few seconds
  if (wifiPoll || process.platform !== 'win32') return;
  const tick = () => execFile('netsh', ['wlan', 'show', 'interfaces'], { windowsHide: true, timeout: 6000 }, (err, so) => {
    if (err) return;
    const mt = /^\s*SSID\s*:\s*(.+)$/mi.exec(String(so || '')), ssid = mt ? mt[1].trim() : '', on = !!ssid;
    if (wifiLast !== null) { if (on && (!wifiLast || ssid !== ssidLast)) netEvent('wifi', true, ssid); else if (!on && wifiLast) netEvent('wifi', false, ssidLast); }
    wifiLast = on; if (on) ssidLast = ssid;
  });
  wifiPoll = setInterval(tick, 6000); tick();
}
async function startNetHelper() {
  if (process.platform !== 'win32' || netp) return;
  const b = await buildHelper('MyMusicNet', NET_CS);
  if (!b.ok) { netInfo = { state: 'error', msg: b.msg }; islandLog('net helper could not be built: ' + b.msg); startNetFallback(); return; }
  try {
    netp = spawn(b.exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    netp.stdout.on('data', d => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n')) >= 0) { const ln = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1); const p = ln.split('\t');
      if (p[0] === 'ready') { netInfo = { state: 'running', msg: '' }; netTries = 0; netHb = Date.now(); }
      else if (p[0] === 'hb') netHb = Date.now();
      else if (p[0] === 'wifi' || p[0] === 'bt') netEvent(p[0], p[1] === 'on', p[2] || '');
      else if (p[0].startsWith('error:')) { netInfo = { state: 'error', msg: p[0].slice(6) }; islandLog('net helper ' + p[0]); startNetFallback(); }
      else if (p[0].startsWith('warn:')) islandLog('net helper ' + p[0]); } });
    netp.stderr.on('data', () => {});
    netp.on('error', () => { netp = null; });
    netp.on('exit', () => { netp = null; if (quitting || netInfo.state === 'error') return; setTimeout(startNetHelper, Math.min(30000, 2000 * (++netTries))); });
  } catch (e) { netp = null; islandLog('net helper start: ' + (e.message || e)); startNetFallback(); }
}
function stopNet() { if (netp) { try { netp.stdin.write('quit\n'); } catch (e) {} try { netp.kill(); } catch (e) {} netp = null; } if (wifiPoll) { clearInterval(wifiPoll); wifiPoll = 0; } }
setInterval(() => { if (!quitting && netp && netInfo.state === 'running' && Date.now() - netHb > 25000) { try { netp.kill(); } catch (e) {} } }, 10000);
/* ---------- weather (Open-Meteo, no key needed) ---------- */
let wxCache = null, wxAt = 0, wxKey = '', locCache = null, locAt = 0;
async function wxGet(url, ms) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), ms || 12000);
  try { const r = await net.fetch(url, { signal: ctl.signal, headers: { 'User-Agent': YT_UA } }); if (!r.ok) throw new Error('HTTP ' + r.status); return await r.json(); }
  finally { clearTimeout(t); }
}
async function getLocation() {
  const w = settings.weather || {};
  if (w.loc && w.loc.lat != null) return w.loc;
  if (locCache && Date.now() - locAt < 6 * 3600e3) return locCache;
  for (const u of ['https://ipwho.is/', 'https://ipapi.co/json/', 'https://get.geojs.io/v1/ip/geo.json']) {
    try {
      const j = await wxGet(u, 8000), lat = +j.latitude, lon = +j.longitude;
      if (isFinite(lat) && isFinite(lon) && j.latitude !== null && j.latitude !== '') { locCache = { name: j.city || j.region || j.region_name || 'Your location', lat, lon }; locAt = Date.now(); return locCache; }
    } catch (e) {}
  }
  return locCache;
}
async function getWeather(force) {
  const w = settings.weather || {}, units = w.units === 'f' ? 'f' : 'c', loc = await getLocation();
  if (!loc) return { ok: false, why: 'Could not work out where you are' };
  const key = loc.lat + ',' + loc.lon + units;
  if (!force && wxCache && wxKey === key && Date.now() - wxAt < 12 * 60e3) return wxCache;
  const j = await wxGet('https://api.open-meteo.com/v1/forecast?latitude=' + loc.lat + '&longitude=' + loc.lon + '&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,is_day&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset&timezone=auto&forecast_days=6' + (units === 'f' ? '&temperature_unit=fahrenheit&wind_speed_unit=mph' : ''));
  const c = j.current, d = j.daily, day = i => new Date(d.time[i] + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short' }), hm = s => String(s || '').slice(11, 16), rain = i => (d.precipitation_probability_max && d.precipitation_probability_max[i]) || 0;
  const out = { ok: true, loc: loc.name, u: units === 'f' ? 'F' : 'C', wu: units === 'f' ? 'mph' : 'km/h', t: Math.round(c.temperature_2m), feels: Math.round(c.apparent_temperature), hum: Math.round(c.relative_humidity_2m), wind: Math.round(c.wind_speed_10m), code: c.weather_code, day: c.is_day === 1,
    hi: Math.round(d.temperature_2m_max[0]), lo: Math.round(d.temperature_2m_min[0]), rain: rain(0), sunrise: hm(d.sunrise[0]), sunset: hm(d.sunset[0]),
    days: [1, 2, 3, 4, 5].filter(i => d.time[i]).map(i => ({ d: day(i), code: d.weather_code[i], hi: Math.round(d.temperature_2m_max[i]), lo: Math.round(d.temperature_2m_min[i]), rain: rain(i) })) };
  wxCache = out; wxAt = Date.now(); wxKey = key; return out;
}
ipcMain.handle('weather:get', async (_e, force) => { try { return await getWeather(!!force); } catch (e) { return wxCache || { ok: false, why: String(e.message || e) }; } });
ipcMain.handle('weather:cfg', () => ({ loc: (settings.weather && settings.weather.loc && settings.weather.loc.name) || '', units: (settings.weather && settings.weather.units) || 'c', auto: locCache ? locCache.name : '' }));
ipcMain.handle('weather:setLoc', async (_e, name) => {
  name = String(name || '').trim(); settings.weather = settings.weather || {};
  if (!name) { settings.weather.loc = null; saveSettings(); wxCache = null; return { ok: true, name: '' }; }
  try {
    const j = await wxGet('https://geocoding-api.open-meteo.com/v1/search?count=1&language=en&format=json&name=' + encodeURIComponent(name)), r = j.results && j.results[0];
    if (!r) return { ok: false, why: 'Could not find that place' };
    settings.weather.loc = { name: r.name + (r.country ? ', ' + r.country : ''), lat: r.latitude, lon: r.longitude }; saveSettings(); wxCache = null;
    return { ok: true, name: settings.weather.loc.name };
  } catch (e) { return { ok: false, why: String(e.message || e) }; }
});
ipcMain.on('weather:units', (_e, u) => { settings.weather = settings.weather || {}; settings.weather.units = u === 'f' ? 'f' : 'c'; saveSettings(); wxCache = null; });
ipcMain.on('island:kbd', (_e, on) => {                       // typing in the island: it must become a normal, focusable window for a moment
  if (!island || island.isDestroyed()) return;
  try {
    if (on) { islInter = true; island.setIgnoreMouseEvents(false); island.setFocusable(true); island.show(); island.focus(); island.webContents.focus(); setTimeout(() => islandLog('keyboard focus: ' + (island && !island.isDestroyed() && island.isFocused())), 200); }
    else island.setFocusable(false);
  } catch (e) {}
});
/* ---------- island data: notes, files, clipboard history ---------- */
const STORE_F = () => path.join(U(), 'island-data.json');
let store = { notes: [], files: [], clips: [], clipCap: true }, storeT = 0, isl = { notif: true, dots: true, clip: true };
try { Object.assign(store, JSON.parse(fs.readFileSync(STORE_F(), 'utf8'))); } catch (e) {}
function saveStore() { clearTimeout(storeT); storeT = setTimeout(() => { try { const f = STORE_F(); fs.writeFileSync(f + '.tmp', JSON.stringify(store)); fs.renameSync(f + '.tmp', f); } catch (e) {} }, 400); }
const clipsPush = () => sendIsland('island:clips', { list: store.clips, cap: store.clipCap !== false });
ipcMain.handle('store:get', () => ({ notes: store.notes, files: store.files }));
ipcMain.on('store:set', (_e, k, v) => {
  if (!Array.isArray(v)) return;
  if (k === 'notes') store.notes = v.slice(0, 500).map(n => ({ id: String(n.id), x: String(n.x || '').slice(0, 100000), t: +n.t || Date.now() }));
  else if (k === 'files') store.files = v.slice(0, 200).map(f => ({ path: String(f.path), name: String(f.name || ''), ts: +f.ts || Date.now() }));
  saveStore();
});
let lastClip = '';
function clipTick() {
  if (!isl.clip || store.clipCap === false) return;
  let t = ''; try { t = clipboard.readText(); } catch (e) { return; }
  if (!t || t === lastClip) return; lastClip = t;
  try { if (clipboard.readBuffer('ExcludeClipboardContentFromMonitorProcessing').length) return; } catch (e) {}   // password managers mark their copies as private
  if (!t.trim()) return; if (t.length > 20000) t = t.slice(0, 20000);
  const ex = store.clips.find(c => c.text === t);
  if (ex) ex.ts = Date.now();
  else {
    store.clips.unshift({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), text: t, ts: Date.now(), pin: false });
    store.clips.sort((a, b) => b.ts - a.ts);
    const un = store.clips.filter(c => !c.pin);
    if (un.length > 150) { const drop = new Set(un.slice(150).map(c => c.id)); store.clips = store.clips.filter(c => !drop.has(c.id)); }
  }
  saveStore(); clipsPush();
}
setInterval(clipTick, 900);
ipcMain.on('clip:cmd', (_e, m) => {
  if (!m) return;
  if (m.c === 'copy') { const t = String(m.text || ''); lastClip = t; try { clipboard.writeText(t); } catch (e) {} const c = store.clips.find(x => x.text === t); if (c) c.ts = Date.now(); }
  else if (m.c === 'pin') { const c = store.clips.find(x => x.id === m.id); if (c) c.pin = !c.pin; }
  else if (m.c === 'del') store.clips = store.clips.filter(x => x.id !== m.id);
  else if (m.c === 'clear') store.clips = store.clips.filter(x => x.pin);
  else if (m.c === 'cap') store.clipCap = !!m.on;
  saveStore(); clipsPush();
});
ipcMain.handle('tray:info', (_e, paths) => (Array.isArray(paths) ? paths : []).slice(0, 200).map(p => { try { const st = fs.statSync(String(p)); return { path: p, size: st.size, exists: true }; } catch (e) { return { path: p, size: 0, exists: false }; } }));
ipcMain.handle('tray:add', async () => { try { const r = await dialog.showOpenDialog({ properties: ['openFile', 'multiSelections'] }); return r.canceled ? [] : r.filePaths; } catch (e) { return []; } });
ipcMain.on('tray:drag', (e, p, icon) => {                       // drag a stored file out of the island into any page or message
  try {
    if (typeof p !== 'string' || !fs.existsSync(p)) return;
    let img = nativeImage.createFromDataURL(String(icon || '')); if (img.isEmpty()) img = nativeImage.createFromDataURL('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=');
    e.sender.startDrag({ file: p, icon: img.resize({ width: 40 }) });
  } catch (err) { islandLog('drag: ' + (err.message || err)); }
});
ipcMain.on('tray:open', (_e, p) => { try { shell.openPath(String(p)); } catch (e) {} });
ipcMain.on('tray:reveal', (_e, p) => { try { shell.showItemInFolder(String(p)); } catch (e) {} });
ipcMain.on('app:openExternal', (_e, u) => { if (/^https?:\/\/\S+$/i.test(String(u))) shell.openExternal(String(u)); });
/* ---------- Windows notifications -> island (read from Windows' own notification list), microphone / camera in use ---------- */
const NOTIF_CS = String.raw`using System;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
[assembly: AssemblyTitle("Rayzo Player")]
[assembly: AssemblyProduct("Rayzo Player")]
public static class NotifHelper
{
    const string DLL = "winsqlite3.dll";
    [DllImport(DLL, CallingConvention = CallingConvention.Cdecl)] static extern int sqlite3_open_v2(byte[] filename, out IntPtr db, int flags, IntPtr vfs);
    [DllImport(DLL, CallingConvention = CallingConvention.Cdecl)] static extern int sqlite3_close(IntPtr db);
    [DllImport(DLL, CallingConvention = CallingConvention.Cdecl)] static extern int sqlite3_busy_timeout(IntPtr db, int ms);
    [DllImport(DLL, CallingConvention = CallingConvention.Cdecl)] static extern int sqlite3_prepare_v2(IntPtr db, byte[] sql, int n, out IntPtr stmt, IntPtr tail);
    [DllImport(DLL, CallingConvention = CallingConvention.Cdecl)] static extern int sqlite3_step(IntPtr stmt);
    [DllImport(DLL, CallingConvention = CallingConvention.Cdecl)] static extern int sqlite3_finalize(IntPtr stmt);
    [DllImport(DLL, CallingConvention = CallingConvention.Cdecl)] static extern int sqlite3_bind_int64(IntPtr stmt, int idx, long v);
    [DllImport(DLL, CallingConvention = CallingConvention.Cdecl)] static extern long sqlite3_column_int64(IntPtr stmt, int col);
    [DllImport(DLL, CallingConvention = CallingConvention.Cdecl)] static extern IntPtr sqlite3_column_blob(IntPtr stmt, int col);
    [DllImport(DLL, CallingConvention = CallingConvention.Cdecl)] static extern int sqlite3_column_bytes(IntPtr stmt, int col);
    static readonly object gate = new object();
    static System.Threading.Timer hb;
    static void Say(string s) { lock (gate) { Console.Out.WriteLine(s); Console.Out.Flush(); } }
    static byte[] U8(string s) { return Encoding.UTF8.GetBytes(s + "\0"); }
    static byte[] Col(IntPtr st, int c)
    {
        IntPtr p = sqlite3_column_blob(st, c);
        int n = sqlite3_column_bytes(st, c);
        if (p == IntPtr.Zero || n <= 0) return new byte[0];
        byte[] b = new byte[n];
        Marshal.Copy(p, b, 0, n);
        return b;
    }
    static string Dec(byte[] b)
    {
        if (b.Length == 0) return "";
        if (b.Length >= 2 && b[0] == 0xFF && b[1] == 0xFE) return Encoding.Unicode.GetString(b, 2, b.Length - 2);
        if (b.Length >= 3 && b[0] == 0xEF && b[1] == 0xBB && b[2] == 0xBF) return Encoding.UTF8.GetString(b, 3, b.Length - 3);
        if (b.Length >= 2 && b[1] == 0 && b[0] != 0) return Encoding.Unicode.GetString(b);
        return Encoding.UTF8.GetString(b);
    }
    static string San(string s) { return (s ?? "").Replace("\t", " ").Replace("\r", " ").Replace("\n", " ").Trim(); }
    static string DbPath()
    {
        return Path.Combine(Environment.GetEnvironmentVariable("LOCALAPPDATA") ?? "", "Microsoft", "Windows", "Notifications", "wpndatabase.db");
    }
    static void Emit(string app, string xml)
    {
        MatchCollection mc = Regex.Matches(xml, "<text([^>]*)>(.*?)</text>", RegexOptions.Singleline | RegexOptions.IgnoreCase);
        string title = "", body = "", attrib = "";
        for (int i = 0; i < mc.Count; i++)
        {
            string t = San(System.Net.WebUtility.HtmlDecode(mc[i].Groups[2].Value));
            if (t.Length == 0) continue;
            if (mc[i].Groups[1].Value.IndexOf("attribution", StringComparison.OrdinalIgnoreCase) >= 0) { attrib = t; continue; }
            if (title.Length == 0) title = t;
            else body = body.Length == 0 ? t : body + " " + t;
        }
        if (title.Length == 0 && body.Length == 0) return;
        if (body.Length > 400) body = body.Substring(0, 400);
        string icon = "";
        Match im = Regex.Match(xml, "<image[^>]*placement=\"appLogoOverride\"[^>]*src=\"([^\"]+)\"", RegexOptions.IgnoreCase);
        if (!im.Success) im = Regex.Match(xml, "<image[^>]*src=\"([^\"]+)\"[^>]*placement=\"appLogoOverride\"", RegexOptions.IgnoreCase);
        if (im.Success) icon = San(System.Net.WebUtility.HtmlDecode(im.Groups[1].Value));
        Say("notif\t" + San(app) + "\t" + title + "\t" + body + "\t" + San(attrib) + "\t" + icon);
    }
    static long MaxId(string path)
    {
        IntPtr db;
        if (sqlite3_open_v2(U8(path), out db, 1, IntPtr.Zero) != 0) { sqlite3_close(db); throw new Exception("cannot open the notification database"); }
        long m = 0;
        try
        {
            sqlite3_busy_timeout(db, 800);
            IntPtr st;
            if (sqlite3_prepare_v2(db, U8("SELECT IFNULL(MAX(Id),0) FROM Notification"), -1, out st, IntPtr.Zero) == 0)
            {
                if (sqlite3_step(st) == 100) m = sqlite3_column_int64(st, 0);
                sqlite3_finalize(st);
            }
        }
        finally { sqlite3_close(db); }
        return m;
    }
    static long Poll(string path, long last)
    {
        IntPtr db;
        if (sqlite3_open_v2(U8(path), out db, 1, IntPtr.Zero) != 0) { sqlite3_close(db); return last; }
        try
        {
            sqlite3_busy_timeout(db, 400);
            IntPtr st;
            string sql = "SELECT n.Id, IFNULL(h.PrimaryId,''), n.Payload FROM Notification n LEFT JOIN NotificationHandler h ON n.HandlerId = h.RecordId WHERE n.Type = 'toast' AND n.Id > ?1 ORDER BY n.Id LIMIT 40";
            if (sqlite3_prepare_v2(db, U8(sql), -1, out st, IntPtr.Zero) == 0)
            {
                sqlite3_bind_int64(st, 1, last);
                while (sqlite3_step(st) == 100)
                {
                    long id = sqlite3_column_int64(st, 0);
                    string app = Dec(Col(st, 1));
                    string xml = Dec(Col(st, 2));
                    if (id > last) last = id;
                    try { Emit(app, xml); } catch (Exception) { }
                }
                sqlite3_finalize(st);
            }
        }
        finally { sqlite3_close(db); }
        return last;
    }
    static void Main()
    {
        string stage = "start";
        try
        {
            string path = DbPath();
            stage = "find the notification database";
            if (!File.Exists(path)) { Say("error:the Windows notification database was not found"); return; }
            stage = "read the notification database";
            long last = MaxId(path);
            Thread rd = new Thread(delegate() { while (Console.In.ReadLine() != null) { } Environment.Exit(0); });
            rd.IsBackground = true;
            rd.Start();
            hb = new System.Threading.Timer(delegate(object o) { Say("hb"); }, null, 4000, 4000);
            stage = "running";
            Say("ready");
            while (true)
            {
                Thread.Sleep(1100);
                try { last = Poll(path, last); } catch (Exception e) { Say("warn:poll " + San(e.Message)); }
            }
        }
        catch (Exception e) { Say("error:" + stage + ": " + San(e.Message)); }
    }
}
`;
let ntp = null, ntInfo = { state: 'off', msg: '' }, ntTries = 0, ntHb = 0;
async function startNotif() {
  if (process.platform !== 'win32' || ntp || !isl.notif) return;
  const b = await buildHelper('MyMusicNotif', NOTIF_CS);
  if (!b.ok) { ntInfo = { state: 'error', msg: b.msg }; islandLog('notification helper could not be built: ' + b.msg); return; }
  try {
    ntp = spawn(b.exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    ntp.stdout.on('data', d => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n')) >= 0) { const ln = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1); const p = ln.split('\t');
      if (p[0] === 'ready') { ntInfo = { state: 'running', msg: '' }; ntTries = 0; ntHb = Date.now(); islandLog('notification helper running'); }
      else if (p[0] === 'hb') ntHb = Date.now();
      else if (p[0] === 'notif') {
        let icon = ''; const ip = (p[5] || '').replace(/^file:\/\/\//i, '').replace(/\//g, '\\');
        try { if (/^[A-Za-z]:\\/.test(ip) && fs.existsSync(ip) && fs.statSync(ip).size < 3e6) icon = 'file:///' + ip.replace(/\\/g, '/'); } catch (e) {}
        if (isl.notif && settings.island !== false) sendIsland('island:notif', { app: p[1] || '', title: p[2] || '', body: p[3] || '', attrib: p[4] || '', icon });
      }
      else if (p[0].startsWith('error:')) { ntInfo = { state: 'error', msg: p[0].slice(6) }; islandLog('notification helper ' + p[0]); }
      else if (p[0].startsWith('warn:')) islandLog('notification helper ' + p[0]); } });
    ntp.stderr.on('data', () => {});
    ntp.on('error', () => { ntp = null; });
    ntp.on('exit', () => { ntp = null; if (quitting || ntInfo.state === 'error' || !isl.notif) return; setTimeout(startNotif, Math.min(30000, 2000 * (++ntTries))); });
  } catch (e) { ntp = null; islandLog('notification helper start: ' + (e.message || e)); }
}
function stopNotif() { if (ntp) { try { ntp.stdin.end(); } catch (e) {} try { ntp.kill(); } catch (e) {} ntp = null; } }
setInterval(() => { if (!quitting && ntp && ntInfo.state === 'running' && Date.now() - ntHb > 25000) { try { ntp.kill(); } catch (e) {} } }, 10000);
ipcMain.handle('notif:status', () => ntInfo);
const CAP_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\';
const selfExe = () => path.basename(process.execPath).toLowerCase();
function parseConsent(text) {
  let cur = '', start = null, stop = null, use = false, app = '';
  const flush = () => { if (cur && start !== null && start > 0n && (stop === null || stop === 0n || stop < start)) { const a = cur.split('\\').pop().replace(/#/g, '\\'); if (!a.toLowerCase().includes(selfExe())) { use = true; app = a.split('\\').pop(); } } };
  for (const ln of String(text || '').split(/\r?\n/)) {
    const t = ln.trim();
    if (/^HKEY_/i.test(t)) { flush(); cur = t; start = null; stop = null; continue; }
    let m = /^LastUsedTimeStart\s+REG_QWORD\s+(0x[0-9a-f]+)/i.exec(t); if (m) { start = BigInt(m[1]); continue; }
    m = /^LastUsedTimeStop\s+REG_QWORD\s+(0x[0-9a-f]+)/i.exec(t); if (m) stop = BigInt(m[1]);
  }
  flush(); return { use, app };
}
let mediaLast = { mic: false, cam: false, micApp: '', camApp: '' }, mediaBusy = false, mediaAt = 0, mediaErr = '', mediaSent = '';
function pushIslandMedia() {
  const n = { mic: mediaLast.mic || extMedia.mic, cam: mediaLast.cam || extMedia.cam, micApp: mediaLast.micApp, camApp: mediaLast.camApp }, k = JSON.stringify([n.mic, n.cam]);
  if (k === mediaSent) return; mediaSent = k; sendIsland('island:media', n);
}
function mediaTick() {
  if (process.platform !== 'win32' || mediaBusy || !isl.dots || quitting || !island || island.isDestroyed()) return;
  mediaBusy = true;
  const q = k => new Promise(res => execFile('reg', ['query', CAP_KEY + k, '/s'], { windowsHide: true, timeout: 5000, maxBuffer: 8e6 }, (err, so) => res(err ? { use: false, app: '', bad: String(err.message || err).slice(0, 80) } : parseConsent(so))));
  Promise.all([q('microphone'), q('webcam')]).then(([mi, ca]) => {
    mediaBusy = false;
    mediaAt = Date.now(); mediaErr = (mi.bad && ca.bad) ? mi.bad : '';
    const n = { mic: mi.use, cam: ca.use, micApp: mi.app, camApp: ca.app };
    if (n.mic !== mediaLast.mic || n.cam !== mediaLast.cam) { mediaLast = n; islandLog('media mic=' + n.mic + ' (' + n.micApp + ') cam=' + n.cam + ' (' + n.camApp + ')'); }
    pushIslandMedia();
  }).catch(() => { mediaBusy = false; });
}
setInterval(mediaTick, 6000);
/* ---------- browser extension bridge: calls and microphone / camera in web pages ---------- */
const WS_PORT = 8788;
let wsSrv = null, extSeen = 0, extErr = '', extMedia = { mic: false, cam: false };
const extClients = new Set();
function wsFrame(obj) {
  const p = Buffer.from(JSON.stringify(obj)), n = p.length; let h;
  if (n < 126) h = Buffer.from([0x81, n]); else if (n < 65536) h = Buffer.from([0x81, 126, n >> 8, n & 255]); else { h = Buffer.alloc(10); h[0] = 0x81; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([h, p]);
}
function wsSendAll(obj) { const f = wsFrame(obj); extClients.forEach(c => { try { c.sock.write(f); } catch (e) {} }); }
function wsParse(c) {
  while (c.buf.length >= 2) {
    const op = c.buf[0] & 15, masked = !!(c.buf[1] & 128); let len = c.buf[1] & 127, off = 2;
    if (len === 126) { if (c.buf.length < 4) return; len = c.buf.readUInt16BE(2); off = 4; } else if (len === 127) { if (c.buf.length < 10) return; len = Number(c.buf.readBigUInt64BE(2)); off = 10; }
    if (len > 2e6) { c.sock.destroy(); return; }
    const need = off + (masked ? 4 : 0) + len; if (c.buf.length < need) return;
    let payload = Buffer.from(c.buf.slice(off + (masked ? 4 : 0), need));
    if (masked) { const key = c.buf.slice(off, off + 4); for (let i = 0; i < payload.length; i++) payload[i] ^= key[i & 3]; }
    c.buf = c.buf.slice(need);
    if (op === 8) { try { c.sock.end(); } catch (e) {} return; }
    if (op === 9) { try { c.sock.write(Buffer.concat([Buffer.from([0x8A, payload.length]), payload])); } catch (e) {} continue; }
    if (op === 1) { try { onExtMsg(JSON.parse(payload.toString('utf8')), c); } catch (e) {} }
  }
}
function onExtMsg(m, c) {
  if (!m || typeof m !== 'object') return; extSeen = Date.now();
  if (m.t === 'hello') { c.browser = String(m.browser || ''); islandLog('extension connected (' + c.browser + ')'); sendIsland('island:ext', { on: true }); }
  else if (m.t === 'call') sendIsland('island:call', { state: String(m.state || ''), name: String(m.name || ''), app: String(m.app || ''), since: +m.since || 0 });
  else if (m.t === 'media') { extMedia = { mic: !!m.mic, cam: !!m.cam }; pushIslandMedia(); }
  else if (m.t === 'notif') { if (isl.notif && settings.island !== false) sendIsland('island:notif', { app: String(m.app || ''), title: String(m.title || ''), body: String(m.body || ''), web: true }); }
}
function startExtServer() {
  if (wsSrv) return;
  wsSrv = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  wsSrv.on('upgrade', (req, sock) => {
    const origin = String(req.headers.origin || ''), key = req.headers['sec-websocket-key'];
    if (!key || !/^(chrome|edge|moz)-extension:\/\//i.test(origin) || !privIp(req.socket.remoteAddress)) { sock.destroy(); return; }       // only a browser extension on this computer may connect
    sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64') + '\r\n\r\n');
    const c = { sock, buf: Buffer.alloc(0), browser: '' }; extClients.add(c);
    sock.on('data', d => { c.buf = Buffer.concat([c.buf, d]); wsParse(c); });
    const gone = () => { if (!extClients.delete(c)) return; if (!extClients.size) { extMedia = { mic: false, cam: false }; sendIsland('island:ext', { on: false }); sendIsland('island:call', { state: 'ended', gone: true }); pushIslandMedia(); } };
    sock.on('close', gone); sock.on('error', gone);
  });
  wsSrv.on('error', e => { extErr = e.code === 'EADDRINUSE' ? 'port ' + WS_PORT + ' is used by another program' : String(e.message || e); wsSrv = null; });
  wsSrv.listen(WS_PORT, '127.0.0.1');
}
ipcMain.on('call:action', (_e, a) => { if (['accept', 'decline', 'hangup'].includes(a)) wsSendAll({ t: 'call', action: a }); });
ipcMain.handle('ext:status', () => ({ clients: extClients.size, last: extSeen, err: extErr, browsers: [...extClients].map(c => c.browser).filter(Boolean) }));
ipcMain.on('app:openExtFolder', () => { try { const d = path.join(app.isPackaged ? process.resourcesPath : __dirname, 'extension'); shell.openPath(fs.existsSync(d) ? d : path.join(__dirname, 'extension')); } catch (e) {} });
/* ---------- system monitor ---------- */
let sysTimer = 0, cpuPrev = null, netPrev = null, gpuAt = 0, gpuCache = { name: '', use: null, temp: null }, sysBusy = false;
function cpuPct() {
  const cs = os.cpus(); let idle = 0, total = 0;
  cs.forEach(x => { for (const k in x.times) total += x.times[k]; idle += x.times.idle; });
  if (!cpuPrev) { cpuPrev = { idle, total }; return 0; }
  const di = idle - cpuPrev.idle, dt = total - cpuPrev.total; cpuPrev = { idle, total };
  return dt > 0 ? Math.max(0, Math.min(100, Math.round(100 * (1 - di / dt)))) : 0;
}
const netBytes = () => new Promise(res => execFile('netstat', ['-e'], { windowsHide: true, timeout: 4000 }, (err, so) => { if (err) return res(null); const mt = /(\d{4,})\s+(\d{4,})/.exec(String(so)); res(mt ? { rx: +mt[1], tx: +mt[2] } : null); }));
const gpuQuery = () => new Promise(res => {
  execFile('nvidia-smi', ['--query-gpu=name,temperature.gpu,utilization.gpu', '--format=csv,noheader,nounits'], { windowsHide: true, timeout: 4000 }, (err, so) => {
    if (!err && so) { const p = String(so).trim().split('\n')[0].split(',').map(x => x.trim()); if (p.length >= 3 && isFinite(+p[1])) return res({ name: p[0], temp: +p[1], use: +p[2] }); }
    execFile('typeperf', ['\\GPU Engine(*)\\Utilization Percentage', '-sc', '1'], { windowsHide: true, timeout: 6000, maxBuffer: 4e6 }, (e2, o2) => {
      const none = { name: '', temp: null, use: null };
      if (e2 || !o2) return res(none);
      const lines = String(o2).split(/\r?\n/).filter(l => l.startsWith('"')); if (lines.length < 2) return res(none);
      const cut = l => l.split('","').map(s => s.replace(/^"|"$/g, '')), hdr = cut(lines[0]), val = cut(lines[1]), by = {};
      for (let i = 1; i < hdr.length; i++) { const t = (/engtype_(\w+)/.exec(hdr[i]) || [])[1] || 'x'; by[t] = (by[t] || 0) + (parseFloat(val[i]) || 0); }
      res({ name: '', temp: null, use: Math.round(Math.min(100, Math.max(0, ...Object.values(by), 0))) });
    });
  });
});
async function sysTick() {
  if (sysBusy || !island || island.isDestroyed()) return; sysBusy = true;
  try {
    const cpu = cpuPct(), tot = os.totalmem(), free = os.freemem(), now = Date.now(), nt = { down: 0, up: 0 }, nb = await netBytes();
    if (nb && netPrev) { const dt = (now - netPrev.t) / 1000; if (dt > 0) { nt.down = Math.max(0, (nb.rx - netPrev.rx) / dt * 8 / 1e6); nt.up = Math.max(0, (nb.tx - netPrev.tx) / dt * 8 / 1e6); } }
    if (nb) netPrev = { rx: nb.rx, tx: nb.tx, t: now };
    if (now - gpuAt > 3500) { gpuAt = now; gpuCache = await gpuQuery(); }
    sendIsland('island:sys', { cpu, ramUsed: tot - free, ramTotal: tot, gpu: gpuCache, net: nt });
  } catch (e) {} finally { sysBusy = false; }
}
ipcMain.on('sys:sub', (_e, on) => { clearInterval(sysTimer); sysTimer = 0; if (on) { cpuPrev = null; netPrev = null; sysTick(); sysTimer = setInterval(sysTick, 1500); } });
ipcMain.handle('sys:speedtest', async () => {
  try { const t0 = Date.now(), ac = new AbortController(), to = setTimeout(() => ac.abort(), 25000); const r = await net.fetch('https://speed.cloudflare.com/__down?bytes=15000000', { signal: ac.signal }); const b = await r.arrayBuffer(); clearTimeout(to); return { ok: true, mbps: +(b.byteLength * 8 / 1e6 / ((Date.now() - t0) / 1000)).toFixed(1) }; }
  catch (e) { return { ok: false, why: errWhy(e) }; }
});
/* ---------- quick controls: system volume, microphone mute, Bluetooth, Wi-Fi, night light ---------- */
const AUDIO_PS = String.raw`$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioEndpointVolume {
  int RegisterControlChangeNotify(IntPtr p);
  int UnregisterControlChangeNotify(IntPtr p);
  int GetChannelCount(out uint c);
  int SetMasterVolumeLevel(float l, ref Guid g);
  int SetMasterVolumeLevelScalar(float l, ref Guid g);
  int GetMasterVolumeLevel(out float l);
  int GetMasterVolumeLevelScalar(out float l);
  int SetChannelVolumeLevel(uint n, float l, ref Guid g);
  int SetChannelVolumeLevelScalar(uint n, float l, ref Guid g);
  int GetChannelVolumeLevel(uint n, out float l);
  int GetChannelVolumeLevelScalar(uint n, out float l);
  int SetMute([MarshalAs(UnmanagedType.Bool)] bool m, ref Guid g);
  int GetMute([MarshalAs(UnmanagedType.Bool)] out bool m);
}
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice {
  int Activate(ref Guid iid, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o);
  int OpenPropertyStore(int access, out IntPtr store);
  int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
}
[Guid("F8679F50-850A-41CF-9C72-430F290290C8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IPolicyConfig {
  int M1(); int M2(); int M3(); int M4(); int M5(); int M6(); int M7(); int M8(); int M9(); int M10();
  int SetDefaultEndpoint([MarshalAs(UnmanagedType.LPWStr)] string id, int role);
  int M12();
}
[ComImport, Guid("870AF99C-171D-4F9E-AF0D-E63DF40C2BC9")] class PolicyConfigCom { }
[StructLayout(LayoutKind.Sequential)]
struct GRAMP {
  [MarshalAs(UnmanagedType.ByValArray, SizeConst = 256)] public ushort[] R;
  [MarshalAs(UnmanagedType.ByValArray, SizeConst = 256)] public ushort[] G;
  [MarshalAs(UnmanagedType.ByValArray, SizeConst = 256)] public ushort[] B;
}
public static class Gam {
  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr h);
  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr h, IntPtr dc);
  [DllImport("gdi32.dll")] static extern bool SetDeviceGammaRamp(IntPtr dc, ref GRAMP r);
  public static bool Set(double rm, double gm, double bm) {
    GRAMP r = new GRAMP(); r.R = new ushort[256]; r.G = new ushort[256]; r.B = new ushort[256];
    for (int i = 0; i < 256; i++) { double v = i / 255.0 * 65535.0; r.R[i] = (ushort)(v * rm); r.G[i] = (ushort)(v * gm); r.B[i] = (ushort)(v * bm); }
    IntPtr dc = GetDC(IntPtr.Zero); bool ok = SetDeviceGammaRamp(dc, ref r); ReleaseDC(IntPtr.Zero, dc); return ok;
  }
}
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator {
  int EnumAudioEndpoints(int flow, int mask, out IntPtr d);
  int GetDefaultAudioEndpoint(int flow, int role, out IMMDevice d);
}
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorCom { }
public static class MMAudio {
  static IAudioEndpointVolume Ep(int flow) {
    IMMDeviceEnumerator e = (IMMDeviceEnumerator)(new MMDeviceEnumeratorCom());
    IMMDevice d; e.GetDefaultAudioEndpoint(flow, 1, out d);
    Guid iid = typeof(IAudioEndpointVolume).GUID; object o;
    d.Activate(ref iid, 23, IntPtr.Zero, out o);
    return (IAudioEndpointVolume)o;
  }
  public static float GetVol() { float v; Ep(0).GetMasterVolumeLevelScalar(out v); return v; }
  public static void SetVol(float v) { Guid g = Guid.Empty; Ep(0).SetMasterVolumeLevelScalar(v, ref g); }
  public static bool GetMicMute() { bool m; Ep(1).GetMute(out m); return m; }
  public static void SetMicMute(bool m) { Guid g = Guid.Empty; Ep(1).SetMute(m, ref g); }
  public static bool GetMute() { bool m; Ep(0).GetMute(out m); return m; }
  public static string DefaultId() { IMMDeviceEnumerator e = (IMMDeviceEnumerator)(new MMDeviceEnumeratorCom()); IMMDevice d; e.GetDefaultAudioEndpoint(0, 1, out d); string id; d.GetId(out id); return id; }
  public static void SetDefaultDevice(string id) { IPolicyConfig p = (IPolicyConfig)(new PolicyConfigCom()); p.SetDefaultEndpoint(id, 0); p.SetDefaultEndpoint(id, 1); p.SetDefaultEndpoint(id, 2); }
  public static void SetMute(bool m) { Guid g = Guid.Empty; Ep(0).SetMute(m, ref g); }
}
"@
function Get-Outs {
  $def = ''; try { $def = [MMAudio]::DefaultId() } catch { }
  $list = @(Get-PnpDevice -Class AudioEndpoint -PresentOnly -ErrorAction SilentlyContinue | Where-Object { $_.InstanceId -match '\{0\.0\.0\.00000000\}' -and $_.Status -eq 'OK' } | ForEach-Object {
    $id = ($_.InstanceId -split '\\')[-1]
    [pscustomobject]@{ id = $id; name = [string]$_.FriendlyName; def = ($id -ieq $def) } })
  ConvertTo-Json -InputObject $list -Compress
}
function Get-Bri { try { [int](Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness -ErrorAction Stop | Select-Object -First 1).CurrentBrightness } catch { -1 } }
function Set-Bri($v) { Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods -ErrorAction Stop | Invoke-CimMethod -MethodName WmiSetBrightness -Arguments @{ Timeout = [uint32]1; Brightness = [byte]$v } | Out-Null }
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::Out.WriteLine('ready'); [Console]::Out.Flush()
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($line -eq $null) { break }
  try {
    $p = $line.Split(' ')
    if ($p[0] -eq 'get') {
      $v = [MMAudio]::GetVol(); $mm = 'na'; try { $mm = [int][MMAudio]::GetMicMute() } catch { }
      $sm = 0; try { $sm = [int][MMAudio]::GetMute() } catch { }
      [Console]::Out.WriteLine('state ' + [math]::Round($v, 3).ToString([Globalization.CultureInfo]::InvariantCulture) + ' ' + $mm + ' ' + $sm + ' ' + (Get-Bri))
    } elseif ($p[0] -eq 'vol') { [MMAudio]::SetVol([float]::Parse($p[1], [Globalization.CultureInfo]::InvariantCulture)); [Console]::Out.WriteLine('ok') }
    elseif ($p[0] -eq 'mic') { [MMAudio]::SetMicMute([bool][int]$p[1]); [Console]::Out.WriteLine('ok') }
    elseif ($p[0] -eq 'dev') {
      if ($p[1] -eq 'list') { [Console]::Out.WriteLine('devs ' + (Get-Outs)) }
      else { [MMAudio]::SetDefaultDevice(($line.Substring(8)).Trim()); [Console]::Out.WriteLine('ok') }
    }
    elseif ($p[0] -eq 'gam') {
      $lv = [int]$p[1]; $t = @(@(1.0,1.0,1.0), @(1.0,0.93,0.82), @(1.0,0.84,0.67), @(1.0,0.76,0.57))[$lv]
      if ([Gam]::Set($t[0], $t[1], $t[2])) { [Console]::Out.WriteLine('ok') } else { [Console]::Out.WriteLine('error the screen driver refused the colour change') }
    }
    elseif ($p[0] -eq 'bri') { Set-Bri ([int]$p[1]); [Console]::Out.WriteLine('ok') }
    elseif ($p[0] -eq 'mute') { [MMAudio]::SetMute([bool][int]$p[1]); [Console]::Out.WriteLine('ok') }
  } catch { [Console]::Out.WriteLine('error ' + $_.Exception.Message) }
  [Console]::Out.Flush()
}
`;
const BT_PS = String.raw`$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $null = [Windows.Devices.Radios.Radio, Windows.System.Devices, ContentType = WindowsRuntime]
  $null = [Windows.Devices.Radios.RadioAccessStatus, Windows.System.Devices, ContentType = WindowsRuntime]
  $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq ('IAsyncOperation' + [char]96 + '1') })[0]
  function Await($op, $type) { $t = $asTask.MakeGenericMethod($type); $n = $t.Invoke($null, @($op)); $n.Wait(-1) | Out-Null; $n.Result }
  $null = Await ([Windows.Devices.Radios.Radio]::RequestAccessAsync()) ([Windows.Devices.Radios.RadioAccessStatus])
  $radios = Await ([Windows.Devices.Radios.Radio]::GetRadiosAsync()) ([System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]])
  $kind = if ($args.Count -gt 0) { $args[0] } else { 'Bluetooth' }
  $act = if ($args.Count -gt 1) { $args[1] } else { 'get' }
  $bt = $radios | Where-Object { $_.Kind -eq $kind } | Select-Object -First 1
  if (-not $bt) { Write-Output 'na'; exit 0 }
  if ($act -ne 'get') {
    $want = if ($act -eq 'on') { [Windows.Devices.Radios.RadioState]::On } else { [Windows.Devices.Radios.RadioState]::Off }
    $null = Await ($bt.SetStateAsync($want)) ([Windows.Devices.Radios.RadioAccessStatus])
    Start-Sleep -Milliseconds 400
    $radios = Await ([Windows.Devices.Radios.Radio]::GetRadiosAsync()) ([System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]])
    $bt = $radios | Where-Object { $_.Kind -eq $kind } | Select-Object -First 1
  }
  Write-Output ($bt.State.ToString().ToLower())
} catch { Write-Output ('error ' + $_.Exception.Message) }
`;
const NIGHT_PS = String.raw`$ErrorActionPreference = 'Stop'
try {
  $k = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\CloudStore\Store\DefaultAccount\Current\default$windows.data.bluelightreduction.bluelightreductionstate\windows.data.bluelightreduction.bluelightreductionstate'
  if (-not (Test-Path -LiteralPath $k)) { Write-Output 'na'; exit 0 }
  $d = [byte[]](Get-ItemProperty -LiteralPath $k -Name Data).Data
  $isOn = ($d.Length -ge 43) -and ($d[18] -eq 0x15)
  $isOff = ($d.Length -eq 41) -and ($d[18] -eq 0x13)
  if (-not ($isOn -or $isOff)) { Write-Output 'na'; exit 0 }
  $act = if ($args.Count -gt 0) { $args[0] } else { 'get' }
  if ($act -eq 'on' -and $isOff) {
    $n = New-Object byte[] 43
    [Array]::Copy($d, 0, $n, 0, 23); $n[23] = 0x10; $n[24] = 0x00; [Array]::Copy($d, 23, $n, 25, 18); $n[18] = 0x15
    Set-ItemProperty -LiteralPath $k -Name Data -Value $n -Type Binary; $isOn = $true
  } elseif ($act -eq 'off' -and $isOn) {
    $n = New-Object byte[] 41
    [Array]::Copy($d, 0, $n, 0, 23); [Array]::Copy($d, 25, $n, 23, 18); $n[18] = 0x13
    Set-ItemProperty -LiteralPath $k -Name Data -Value $n -Type Binary; $isOn = $false
  }
  Write-Output $(if ($isOn) { 'on' } else { 'off' })
} catch { Write-Output ('error ' + $_.Exception.Message) }
`;
const LOCK_PS = String.raw`Add-Type -AssemblyName System.Runtime.WindowsRuntime
$ErrorActionPreference = 'Stop'
try {
  $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
  $null = [Windows.System.UserProfile.LockScreen, Windows.System.UserProfile, ContentType = WindowsRuntime]
  if ($args[0] -eq 'orig') { $u = [Windows.System.UserProfile.LockScreen]::OriginalImageFile; if ($u) { Write-Output $u.LocalPath }; exit 0 }
  $gen = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq ('IAsyncOperation' + [char]96 + '1') })[0]
  $act = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' })[0]
  $t = $gen.MakeGenericMethod([Windows.Storage.StorageFile]).Invoke($null, @([Windows.Storage.StorageFile]::GetFileFromPathAsync($args[1])))
  $t.Wait(-1) | Out-Null
  $a = [Windows.System.UserProfile.LockScreen]::SetImageFileAsync($t.Result)
  $act.Invoke($null, @($a)).Wait(-1) | Out-Null
  Write-Output 'ok'
} catch { Write-Output ('error ' + $_.Exception.Message) }
`;
let audP = null, audWait = [], audIdle = 0, audInfo = { state: 'off', msg: '' };
function psFile(name, text) { const f = path.join(U(), name); try { fs.writeFileSync(f, '\ufeff' + text, 'utf8'); } catch (e) {} return f; }
function audStart() {
  if (audP || process.platform !== 'win32') return;
  const f = psFile('audio-helper.ps1', AUDIO_PS); let buf = '';
  audInfo = { state: 'starting', msg: '' };
  audP = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', f], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  audP.stdout.on('data', d => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n')) >= 0) { const ln = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (ln === 'ready') audInfo = { state: 'ready', msg: '' }; else if (ln) { const w = audWait.shift(); if (w) w(ln); } } });
  audP.stderr.on('data', d => { audInfo = { state: 'error', msg: String(d).trim().slice(0, 200) }; });
  audP.on('exit', () => { audP = null; audWait.splice(0).forEach(w => w('error the audio helper stopped')); });
}
function audCmd(line) {
  return new Promise(res => {
    audStart(); if (!audP) return res('error no audio helper');
    clearTimeout(audIdle); audIdle = setTimeout(() => { try { audP.kill(); } catch (e) {} audP = null; }, 120000);
    let done = false; const w = r => { if (!done) { done = true; res(r); } };
    audWait.push(w); try { audP.stdin.write(line + '\n'); } catch (e) { w('error write failed'); }
    setTimeout(() => w('error timed out'), 20000);
  });
}
const wifiNow = () => new Promise(res => execFile('netsh', ['wlan', 'show', 'interfaces'], { windowsHide: true, timeout: 5000 }, (err, so) => {
  if (err) return res({ ssid: '', signal: 0 });
  const s = String(so), a = /^\s*SSID\s*:\s*(.+)$/mi.exec(s), b = /^\s*Signal\s*:\s*(\d+)\s*%/mi.exec(s);
  res({ ssid: a ? a[1].trim() : '', signal: b ? +b[1] : 0 });
}));
const btRun = (kind, arg) => new Promise(res => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psFile('radio-helper.ps1', BT_PS), kind, arg], { windowsHide: true, timeout: 25000 }, (err, so) => res(err ? 'error ' + (err.message || '') : String(so || '').trim().split(/\r?\n/).pop())));
ipcMain.handle('qc:get', async () => {
  const out = { vol: null, micMute: null, mute: null, bri: null, wifi: await wifiNow(), night: nightLvl, err: '' };
  const a = String(await audCmd('get')).split(' ');
  if (a[0] === 'state') { out.vol = +a[1]; out.micMute = a[2] === 'na' ? null : a[2] === '1'; out.mute = a[3] === '1'; out.bri = +a[4] >= 0 ? +a[4] : null; } else out.err = a.join(' ');
  out.night = nightLvl;
  return out;
});
ipcMain.handle('qc:radio', async (_e, kind, arg) => btRun(kind === 'WiFi' ? 'WiFi' : 'Bluetooth', arg === 'on' || arg === 'off' ? arg : 'get'));
ipcMain.handle('qc:vol', async (_e, v) => audCmd('vol ' + Math.max(0, Math.min(1, +v || 0)).toFixed(3)));
ipcMain.handle('qc:mic', async (_e, mute) => audCmd('mic ' + (mute ? 1 : 0)));
ipcMain.handle('qc:mute', async (_e, mute) => audCmd('mute ' + (mute ? 1 : 0)));
let nightLvl = Math.max(0, Math.min(3, (settings.nightLevel | 0)));
const applyNight = () => audCmd('gam ' + nightLvl);
ipcMain.handle('qc:night', async (_e, lv) => { nightLvl = Math.max(0, Math.min(3, lv | 0)); settings.nightLevel = nightLvl; saveSettings(); const r = String(await applyNight()); return r === 'ok' ? nightLvl : 'error ' + r; });
ipcMain.handle('audio:devices', async () => { try { const r = String(await audCmd('dev list')); if (!r.startsWith('devs ')) return { ok: false, why: r }; let l = JSON.parse(r.slice(5)); if (!Array.isArray(l)) l = l ? [l] : []; return { ok: true, list: l }; } catch (e) { return { ok: false, why: String(e.message || e) }; } });
ipcMain.handle('audio:setdef', async (_e, id) => { if (!/^\{[0-9.]+\}\.\{[0-9a-fA-F-]+\}$/.test(String(id))) return { ok: false, why: 'bad id' }; const r = String(await audCmd('dev set ' + id)); return { ok: r === 'ok', why: r }; });
ipcMain.handle('qc:bri', async (_e, v) => audCmd('bri ' + Math.max(1, Math.min(100, Math.round(+v || 0)))));
ipcMain.on('qc:nightSettings', () => { try { shell.openExternal('ms-settings:nightlight'); } catch (e) {} });
ipcMain.on('qc:wifiSettings', () => { try { shell.openExternal('ms-settings:network-wifi'); } catch (e) {} });
/* ---------- dictionary and translation (English <-> Bangla) ---------- */
ipcMain.handle('dict:lookup', async (_e, q, dir) => {
  q = String(q || '').trim().slice(0, 400); if (!q) return { ok: false, why: 'empty' };
  const sl = dir === 'bn' ? 'bn' : 'en', tl = dir === 'bn' ? 'en' : 'bn', ctx = { tries: 0, fails: 0 }, out = { ok: false, q, dir: sl, tr: '', translit: '', alt: [], defs: [], phon: '' };
  const j = await jget(ctx, 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=' + sl + '&tl=' + tl + '&dt=t&dt=bd&dt=rm&q=' + encodeURIComponent(q), { headers: { 'User-Agent': YT_UA } });
  if (Array.isArray(j) && Array.isArray(j[0])) {
    out.tr = j[0].map(x => (x && x[0]) || '').join('').trim();
    const last = j[0][j[0].length - 1]; if (last && last[0] == null && last[1] == null && typeof last[3] === 'string') out.translit = last[3]; else if (last && typeof last[2] === 'string' && last[0] == null) out.translit = last[2];
    if (Array.isArray(j[1])) out.alt = j[1].slice(0, 4).map(e => ({ pos: e[0], words: (e[1] || []).slice(0, 6) }));
    out.ok = !!out.tr;
  }
  if (!out.ok) {
    const k = await jget(ctx, 'https://api.mymemory.translated.net/get?langpair=' + sl + '|' + tl + '&q=' + encodeURIComponent(q), { headers: { 'User-Agent': YT_UA } });
    if (k && k.responseData && k.responseData.translatedText) { out.tr = String(k.responseData.translatedText); out.ok = true; }
  }
  if (!out.ok) {
    const k = await jget(ctx, 'https://lingva.ml/api/v1/' + sl + '/' + tl + '/' + encodeURIComponent(q), { headers: { 'User-Agent': YT_UA } });
    if (k && k.translation) { out.tr = String(k.translation); out.ok = true; }
  }
  if (sl === 'en' && /^[A-Za-z][A-Za-z'-]{1,30}$/.test(q)) {
    const d = await jget(ctx, 'https://api.dictionaryapi.dev/api/v2/entries/en/' + encodeURIComponent(q.toLowerCase()));
    if (Array.isArray(d) && d[0]) {
      out.phon = d[0].phonetic || ((d[0].phonetics || []).find(x => x.text) || {}).text || '';
      (d[0].meanings || []).slice(0, 3).forEach(mn => { const df = (mn.definitions || [])[0]; if (df) out.defs.push({ pos: mn.partOfSpeech, def: df.definition, ex: df.example || '' }); });
      if (out.defs.length) out.ok = true;
    }
  }
  if (!out.ok) { const f = finderFail(ctx); out.why = f.reason === 'network' ? 'Could not reach the translation sites: ' + f.why : (f.why || 'No translation was found for that.'); islandLog('dictionary: ' + out.why); }
  return out;
});
/* ---------- voice recorder: saving ---------- */
ipcMain.handle('rec:save', async (_e, buf) => {
  try {
    const dir = path.join(app.getPath('documents'), 'Rayzo Recordings'); fs.mkdirSync(dir, { recursive: true });
    const d = new Date(), pad = n => String(n).padStart(2, '0');
    const f = path.join(dir, 'Recording ' + d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + '-' + pad(d.getMinutes()) + '-' + pad(d.getSeconds()) + '.wav');
    fs.writeFileSync(f, Buffer.from(buf)); return { ok: true, path: f };
  } catch (e) { return { ok: false, why: String(e.message || e) }; }
});
/* ---------- lock screen: keep the display awake while lyrics are shown, optional lock screen picture ---------- */
let lyrAwake = 0;
ipcMain.on('awake:set', (_e, on) => {
  if (on && !lyrAwake) lyrAwake = powerSaveBlocker.start('prevent-display-sleep');
  else if (!on && lyrAwake) { try { powerSaveBlocker.stop(lyrAwake); } catch (e) {} lyrAwake = 0; }
});
const psRun = (name, text, args) => new Promise(res => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psFile(name, text)].concat(args), { windowsHide: true, timeout: 30000 }, (err, so) => res(err ? 'error ' + (err.message || '') : String(so || '').trim().split(/\r?\n/).pop())));
let lockN = 0;
ipcMain.handle('lock:set', async (_e, dataUrl) => {
  try {
    if (!settings.lockOrig) { const o = await psRun('lock-helper.ps1', LOCK_PS, ['orig']); if (o && !/^error/.test(o) && fs.existsSync(o)) { const keep = path.join(U(), 'lockscreen-original' + path.extname(o)); try { fs.copyFileSync(o, keep); settings.lockOrig = keep; saveSettings(); } catch (e) {} } else settings.lockOrig = ''; }
    const img = nativeImage.createFromDataURL(String(dataUrl || '')); if (img.isEmpty()) return { ok: false, why: 'empty picture' };
    const f = path.join(U(), 'lockscreen-' + (lockN++ % 2) + '.jpg'); fs.writeFileSync(f, img.toJPEG(90));
    const r = await psRun('lock-helper.ps1', LOCK_PS, ['set', f]); return r === 'ok' ? { ok: true } : { ok: false, why: r };
  } catch (e) { return { ok: false, why: String(e.message || e) }; }
});
ipcMain.handle('lock:restore', async () => {
  try { if (settings.lockOrig && fs.existsSync(settings.lockOrig)) { const r = await psRun('lock-helper.ps1', LOCK_PS, ['set', settings.lockOrig]); return { ok: r === 'ok', why: r }; } return { ok: false, why: 'The original picture was not saved. Choose a lock screen picture in Windows Settings, Personalization.' }; }
  catch (e) { return { ok: false, why: String(e.message || e) }; }
});
let batInfo = { has: null };
function detectBattery() {
  if (process.platform !== 'win32') return;
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '@(Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue).Count'], { windowsHide: true, timeout: 20000 }, (err, so) => {
    if (err) return; batInfo = { has: parseInt(String(so).trim(), 10) > 0 }; sendIsland('island:bat', batInfo);
  });
}
setTimeout(detectBattery, 3000);
setTimeout(() => { if (nightLvl) applyNight(); }, 5000);
ipcMain.handle('bt:battery', (_e, name) => new Promise(res => {
  const n = String(name || '').replace(/[^\w .()-]/g, '').slice(0, 60); if (!n) return res(null);
  const cmd = "$n='" + n + "'; foreach ($d in (Get-PnpDevice -Class Bluetooth -PresentOnly -ErrorAction SilentlyContinue | Where-Object { $_.FriendlyName -like ('*' + $n + '*') })) { $p = Get-PnpDeviceProperty -InstanceId $d.InstanceId -KeyName '{104EA319-6EE2-4701-BD47-8DDBF425BBE5} 2' -ErrorAction SilentlyContinue; if ($p -and $p.Data -ne $null) { Write-Output $p.Data; break } }";
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true, timeout: 15000 }, (err, so) => { const v = parseInt(String(so || '').trim(), 10); res(!err && v >= 0 && v <= 100 ? v : null); });
}));
const guideFile = () => { const a = path.join(app.isPackaged ? process.resourcesPath : __dirname, 'guide', 'guide.html'); return fs.existsSync(a) ? a : path.join(__dirname, 'guide', 'guide.html'); };
const openGuide = () => { try { shell.openExternal(require('url').pathToFileURL(guideFile()).href); } catch (e) { islandLog('guide: ' + e.message); } };
ipcMain.on('guide:open', openGuide);
ipcMain.handle('app:version', () => app.getVersion());
setTimeout(() => { try { if (settings.guideSeen !== app.getVersion()) { settings.guideSeen = app.getVersion(); saveSettings(); openGuide(); } } catch (e) {} }, 6000);
app.on('browser-window-created', (_e, w) => {                    // tell the page when it cannot be seen, so it stops drawing
  const f = () => { try { if (main && !main.isDestroyed() && w === main) main.webContents.send('win:vis', main.isVisible() && !main.isMinimized()); } catch (e) {} };
  ['minimize', 'restore', 'show', 'hide'].forEach(ev => w.on(ev, f));
});
ipcMain.on('yt:h264', e => { e.returnValue = settings.ytH264 !== false; });
ipcMain.on('yt:h264set', (_e, v) => { settings.ytH264 = !!v; saveSettings(); });
ipcMain.handle('perf:report', () => {                           // what each part of the app really costs, right now
  const names = {};
  try { webContents.getAllWebContents().forEach(w => { try { const u = w.getURL() || ''; names[w.getOSProcessId()] = (main && w === main.webContents ? 'Main window' : island && w === island.webContents ? 'Dynamic island' : 'Page') + (/youtube/.test(u) ? ' (YouTube)' : ''); } catch (e) {} }); } catch (e) {}
  return app.getAppMetrics().map(x => ({ pid: x.pid, type: x.type, name: x.name || names[x.pid] || '', cpu: +(x.cpu.percentCPUUsage || 0).toFixed(1), mem: Math.round((x.memory.privateBytes || x.memory.workingSetSize || 0) / 1024) }));
});
ipcMain.handle('media:status', () => ({ mic: mediaLast.mic, cam: mediaLast.cam, micApp: mediaLast.micApp, camApp: mediaLast.camApp, at: mediaAt, err: mediaErr, ext: extClients.size }));
let smtc = null, smtcInfo = { state: 'off', msg: '' }, smtcTries = 0, smtcBuilding = false, lastMedia = null, smtcHb = 0;
function buildSmtc() {
  return new Promise(res => {
    try {
      const dir = U(), exe = path.join(dir, 'MyMusicMedia.exe'), srcf = path.join(dir, 'MyMusicMedia.cs'), stamp = path.join(dir, 'MyMusicMedia.stamp');
      const hash = crypto.createHash('md5').update(SMTC_CS).digest('hex');
      try { if (fs.existsSync(exe) && fs.readFileSync(stamp, 'utf8') === hash) return res({ ok: true, exe }); } catch (e) {}
      const win = process.env.windir || 'C:\\Windows';
      const fw = [path.join(win, 'Microsoft.NET', 'Framework64', 'v4.0.30319'), path.join(win, 'Microsoft.NET', 'Framework', 'v4.0.30319')].find(d => fs.existsSync(path.join(d, 'csc.exe')));
      if (!fw) return res({ ok: false, msg: 'the Windows C# compiler (csc.exe) was not found' });
      fs.writeFileSync(srcf, SMTC_CS, 'utf8');
      const refs = ['Windows.Foundation.winmd', 'Windows.Media.winmd', 'Windows.Storage.winmd'].map(f => path.join(win, 'System32', 'WinMetadata', f));
      ['System.Runtime.dll', 'System.Runtime.InteropServices.WindowsRuntime.dll'].forEach(f => {
        [path.join(fw, f), path.join(fw, 'Facades', f)].forEach(q => { if (fs.existsSync(q) && !refs.some(r => path.basename(r) === f)) refs.push(q); });
      });
      try { fs.unlinkSync(exe); } catch (e) {}
      execFile(path.join(fw, 'csc.exe'), ['/nologo', '/target:exe', '/optimize+', '/out:' + exe].concat(refs.map(r => '/r:' + r), [srcf]), { windowsHide: true, timeout: 90000 }, (err, so, se) => {
        if (fs.existsSync(exe)) { try { fs.writeFileSync(stamp, hash); } catch (e) {} res({ ok: true, exe }); }
        else { const all = (String(so || '') + '\n' + String(se || '')), errs = all.split(/\r?\n/).filter(l => /error CS\d+/.test(l)).map(l => l.replace(/^.*?(error CS)/, '$1')).slice(0, 3).join(' | '); res({ ok: false, msg: (errs || all.replace(/\s+/g, ' ').trim() || (err ? err.message : '')).slice(0, 400) }); }
      });
    } catch (e) { res({ ok: false, msg: String(e.message || e) }); }
  });
}
const clean = s => String(s || '').replace(/[\t\r\n]+/g, ' ').slice(0, 300);
let lastMetaKey = '';
function pushMedia() {
  if (!smtc || !lastMedia) return;
  try {
    const art = clean(lastMedia.lyr && lastMedia.line ? '\u266a ' + lastMedia.line : lastMedia.artist), key = [lastMedia.title, lastMedia.album, lastMedia.cover].join('|');
    if (key !== lastMetaKey) { lastMetaKey = key; smtc.stdin.write('meta\t' + clean(lastMedia.title) + '\t' + art + '\t' + clean(lastMedia.album) + '\t' + clean(lastMedia.cover) + '\n'); }
    else smtc.stdin.write('artist\t' + art + '\n');                 // only the line under the title changes: do not reload the cover
    smtc.stdin.write('state\t' + (lastMedia.playing ? 'playing' : 'paused') + '\n');
  } catch (e) {}
}
function handleSmtcLine(ln) {
  if (ln === 'hb') { smtcHb = Date.now(); return; }
  if (ln.startsWith('warn:')) { islandLog('media helper ' + ln); return; }
  if (ln === 'ready') { smtcInfo = { state: 'running', msg: '' }; smtcTries = 0; smtcHb = Date.now(); lastMetaKey = ''; pushMedia(); return; }
  if (ln.startsWith('error:')) { smtcInfo = { state: 'error', msg: ln.slice(6) }; return; }
  if (ln.startsWith('btn:')) {
    const b = ln.slice(4);
    if (b === 'Play') cmd('mkx:play'); else if (b === 'Pause' || b === 'Stop') cmd('mkx:pause');
    else if (b === 'Next') cmd('mk:next'); else if (b === 'Previous') cmd('mk:prev');
  }
}
async function startSmtc() {
  if (process.platform !== 'win32' || smtc || smtcBuilding) return;
  smtcBuilding = true; smtcInfo = { state: 'starting', msg: '' };
  const bld = await buildSmtc(); smtcBuilding = false;
  if (!bld.ok) { smtcInfo = { state: 'error', msg: 'could not build the Windows helper: ' + bld.msg }; return; }
  try {
    smtc = spawn(bld.exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    smtc.stdout.on('data', d => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n')) >= 0) { handleSmtcLine(buf.slice(0, i).trim()); buf = buf.slice(i + 1); } });
    smtc.stderr.on('data', d => { smtcInfo = { state: 'error', msg: String(d).trim().slice(0, 240) }; });
    smtc.on('error', e => { smtc = null; smtcInfo = { state: 'error', msg: String(e.message || e) }; });
    smtc.on('exit', () => {
      smtc = null;
      if (quitting || smtcInfo.state === 'error') return;
      setTimeout(startSmtc, Math.min(30000, 1500 * (++smtcTries)));         // it always comes back by itself
    });
  } catch (e) { smtc = null; smtcInfo = { state: 'error', msg: String(e.message || e) }; }
}
function restartSmtc() { if (quitting) return; stopSmtc(); smtcTries = 0; setTimeout(startSmtc, 900); }
setInterval(() => {                                           // watchdog: no heartbeat for a while means the Windows session is gone, so make a new one
  if (quitting) return;
  if (smtc && smtcInfo.state === 'running' && Date.now() - smtcHb > 20000) restartSmtc();
  else if (smtc && lastMedia) { try { smtc.stdin.write('state\t' + (lastMedia.playing ? 'playing' : 'paused') + '\n'); } catch (e) {} }
}, 8000);
function stopSmtc() { if (smtc) { try { smtc.stdin.write('quit\n'); } catch (e) {} try { smtc.kill(); } catch (e) {} smtc = null; } }
ipcMain.on('media:set', (_e, mm) => { lastMedia = Object.assign({}, lastMedia, mm); pushMedia(); });
ipcMain.handle('smtc:status', () => smtcInfo);
ipcMain.on('smtc:enable', () => {});

let awakeId = null;
ipcMain.on('awake', (_e, on) => {
  if (on && awakeId === null) awakeId = powerSaveBlocker.start('prevent-display-sleep');
  else if (!on && awakeId !== null) { powerSaveBlocker.stop(awakeId); awakeId = null; }
});

/* ---------------- lifecycle ---------------- */
app.on('second-instance', showMain);
app.on('child-process-gone', (_e, d) => { if (d && d.type === 'GPU') { islandLog('graphics process gone (' + d.reason + ')'); setTimeout(() => { try { if (island && !island.isDestroyed()) island.destroy(); } catch (e) {} }, 600); } });
app.on('before-quit', () => { quitting = true; try { if (audP) audP.kill(); } catch (e) {} stopNotif(); stopNet(); stopSmtc(); stopRemote(); try { if (island && !island.isDestroyed()) island.destroy(); } catch (e) {} try { if (tray) tray.destroy(); } catch (e) {} });
app.on('window-all-closed', () => { if (quitting || !settings.closeToTray) app.quit(); });
/* ---------------- control from a phone on the same Wi-Fi ---------------- */
const http = require('http'), os = require('os');
let remoteSrv = null, remoteState = null, remotePin = '', remoteErr = '';
function remotePinLoad() {
  const f = path.join(U(), 'remote-pin.txt');
  try { remotePin = fs.readFileSync(f, 'utf8').trim(); } catch (e) {}
  if (!/^\d{6}$/.test(remotePin)) { remotePin = String(100000 + Math.floor(Math.random() * 900000)); try { fs.writeFileSync(f, remotePin); } catch (e) {} }
}
const privIp = a => /^(::ffff:)?(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(a || '') || a === '::1' || /^fe80/i.test(a || '');
const REMOTE_HTML = String.raw`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1"><title>Rayzo Player remote</title>
<style>*{box-sizing:border-box}body{margin:0;background:#121212;color:#f1f1f1;font:16px system-ui,sans-serif;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:22px;gap:16px}
#cv{width:min(72vw,300px);aspect-ratio:1;border-radius:18px;background:#222 center/cover;box-shadow:0 14px 40px #0008}
#t{font-size:1.25rem;font-weight:700;text-align:center;max-width:90vw}#a{color:#aaa;text-align:center;margin-top:-8px}
input[type=range]{width:min(86vw,360px);accent-color:#c0486a}
.r{display:flex;gap:14px;align-items:center}.b{width:56px;height:56px;border-radius:50%;border:0;background:#2a2a2a;color:#fff;font-size:1.3rem}.b.big{width:72px;height:72px;background:#fff;color:#000;font-size:1.7rem}
#tm{color:#aaa;font-size:.85rem}#pin{font-size:1.6rem;text-align:center;width:200px;padding:12px;border-radius:12px;border:0;background:#2a2a2a;color:#fff;letter-spacing:.3em}
.hid{display:none!important}</style></head><body>
<div id="lock"><h2>Rayzo Player remote</h2><p style="color:#aaa">Enter the 6-digit code shown in the app (Settings)</p><input id="pin" inputmode="numeric" maxlength="6" placeholder="------"><p id="er" style="color:#e66"></p></div>
<div id="app" class="hid" style="display:contents"><div id="cv"></div><div id="t">-</div><div id="a"></div>
<input type="range" id="sk" min="0" max="1000" value="0"><div id="tm">0:00 / 0:00</div>
<div class="r"><button class="b" id="pv">&#9198;</button><button class="b big" id="pp">&#9654;</button><button class="b" id="nx">&#9197;</button><button class="b" id="lk">&#9825;</button></div>
<div class="r" style="gap:10px"><span>&#128264;</span><input type="range" id="vl" min="0" max="100" value="80" style="width:min(60vw,260px)"></div></div>
<script>
var K=localStorage.getItem('k')||'',busy=0,lastCover='';
function $(i){return document.getElementById(i)}
function api(p){return fetch(p+(p.indexOf('?')<0?'?':'&')+'k='+encodeURIComponent(K)).then(function(r){if(r.status==401){K='';localStorage.removeItem('k');show();throw 0}return r})}
function cmd(c){api('/api/cmd?c='+encodeURIComponent(c)).then(function(){setTimeout(poll,250)})}
function show(){var ok=!!K;$('lock').className=ok?'hid':'';$('app').className=ok?'':'hid'}
function fmt(s){s=Math.max(0,Math.round(s||0));return Math.floor(s/60)+':'+('0'+s%60).slice(-2)}
function poll(){if(!K)return;api('/api/state').then(function(r){return r.json()}).then(function(s){
 $('t').textContent=s.title||'Nothing playing';$('a').textContent=s.artist||'';$('pp').innerHTML=s.playing?'&#10074;&#10074;':'&#9654;';
 if(!busy){$('sk').value=s.dur?Math.round(s.cur/s.dur*1000):0;$('vl').value=Math.round((s.vol||0)*100)}
 $('tm').textContent=fmt(s.cur)+' / '+fmt(s.dur);
 var c=s.hasCover?'/api/cover?k='+encodeURIComponent(K)+'&t='+encodeURIComponent(s.title||''):'';
 if(c!==lastCover){lastCover=c;$('cv').style.backgroundImage=c?'url("'+c+'")':'none'}
}).catch(function(){})}
$('pin').oninput=function(){if(this.value.length==6){K=this.value;fetch('/api/state?k='+K).then(function(r){if(r.status==200){localStorage.setItem('k',K);show();poll()}else{K='';$('er').textContent='Wrong code';$('pin').value=''}})}};
$('pp').onclick=function(){cmd('toggle')};$('nx').onclick=function(){cmd('next')};$('pv').onclick=function(){cmd('prev')};$('lk').onclick=function(){cmd('like')};
$('sk').onpointerdown=function(){busy=1};$('sk').onchange=function(){cmd('seek:'+(this.value/1000));busy=0};
$('vl').onpointerdown=function(){busy=1};$('vl').onchange=function(){cmd('vol:'+this.value);busy=0};
show();poll();setInterval(poll,1200);
</script></body></html>`;
function startRemote() {
  if (remoteSrv) return;
  remotePinLoad(); remoteErr = '';
  const fails = new Map();
  remoteSrv = http.createServer((req, res) => {
    const ip = req.socket.remoteAddress || '';
    if (!privIp(ip)) { res.writeHead(403); return res.end(); }
    let u; try { u = new URL(req.url, 'http://x'); } catch (e) { res.writeHead(400); return res.end(); }
    if (u.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(REMOTE_HTML); }
    const f = fails.get(ip) || { n: 0, t: 0 };
    if (f.n >= 8 && Date.now() - f.t < 60000) { res.writeHead(429); return res.end(); }
    if (u.searchParams.get('k') !== remotePin) { f.n++; f.t = Date.now(); fails.set(ip, f); res.writeHead(401); return res.end(); }
    fails.set(ip, { n: 0, t: 0 });
    if (u.pathname === '/api/state') {
      const s = remoteState || {};
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ title: s.title || '', artist: s.artist || '', playing: !!s.playing, cur: s.cur || 0, dur: s.dur || 0, vol: s.vol == null ? 0.8 : s.vol, hasCover: !!s.cover }));
    }
    if (u.pathname === '/api/cmd') {
      const c = u.searchParams.get('c') || '';
      if (/^(toggle|next|prev|like|vol:\d{1,3}|seek:\d?\.?\d{1,4})$/.test(c)) { cmd('rc:' + c); res.writeHead(200); return res.end('ok'); }
      res.writeHead(400); return res.end();
    }
    if (u.pathname === '/api/cover') {
      const c = remoteState && remoteState.cover;
      if (!c) { res.writeHead(404); return res.end(); }
      if (/^https:\/\/i\.ytimg\.com\//.test(c)) { res.writeHead(302, { Location: c }); return res.end(); }
      try {
        const st = fs.statSync(c);
        if (!st.isFile() || st.size > 12e6) throw new Error('size');
        const ext = path.extname(c).toLowerCase();
        res.writeHead(200, { 'Content-Type': ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg', 'Cache-Control': 'max-age=60' });
        return fs.createReadStream(c).pipe(res);
      } catch (e) { res.writeHead(404); return res.end(); }
    }
    res.writeHead(404); res.end();
  });
  remoteSrv.on('error', e => { remoteErr = String(e.code === 'EADDRINUSE' ? 'port 8787 is already used by another program' : (e.message || e)); remoteSrv = null; });
  remoteSrv.listen(8787, '0.0.0.0');
}
function stopRemote() { if (remoteSrv) { try { remoteSrv.close(); } catch (e) {} remoteSrv = null; } }
function remoteInfo() {
  const urls = [];
  const ifs = os.networkInterfaces();
  Object.keys(ifs).forEach(n => (ifs[n] || []).forEach(a => { if (a.family === 'IPv4' && !a.internal && privIp(a.address)) urls.push('http://' + a.address + ':8787'); }));
  return { on: !!remoteSrv, pin: remotePin, urls, err: remoteErr };
}
ipcMain.handle('remote:set', async (_e, on) => { if (on) startRemote(); else stopRemote(); await new Promise(r => setTimeout(r, 400)); return remoteInfo(); });
ipcMain.handle('remote:info', () => remoteInfo());
ipcMain.on('remote:state', (_e, s) => { remoteState = s; });
app.on('will-quit', () => { globalShortcut.unregisterAll(); stopSmtc(); stopRemote(); });

app.whenReady().then(() => {
  loadAll(); registerProtocol(); createMain(); startSmtc(); startNetHelper(); startNotif(); startExtServer();
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['https://www.youtube.com/embed/*', 'https://www.youtube-nocookie.com/embed/*'] }, (d, cb) => { d.requestHeaders['Referer'] = 'https://music.local/'; cb({ requestHeaders: d.requestHeaders }); });
  powerSaveBlocker.start('prevent-app-suspension');
  setInterval(islandHealth, 6000);
  const reviveIsland = () => { setTimeout(() => { if (quitting || settings.island === false || askPending) return; try { if (island && !island.isDestroyed()) { island.destroy(); island = null; } } catch (e) {} setTimeout(() => { if (!island && !quitting) openIsland(); applyNight(); }, 500); }, 1800); };
  const afterWake = () => { setTimeout(restartSmtc, 1500); reviveIsland(); };
  try { powerMonitor.on('resume', afterWake); powerMonitor.on('unlock-screen', afterWake); } catch (e) {}
  try { ['display-added', 'display-removed', 'display-metrics-changed'].forEach(ev => screen.on(ev, () => setTimeout(islandHealth, 800))); } catch (e) {}
  setInterval(() => { if (!quitting && settings.island !== false && !island && !askPending && main) openIsland(); }, 15000);   // safety net: the island comes back by itself
  tray = new Tray(nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 }));
  tray.setToolTip('Rayzo Player'); tray.on('click', showMain);
  if (bootLaunch && settings.bootMode === 'ask') { askPending = true; openIsland(); }
  else if (settings.island !== false) openIsland(); else rebuildTray();
  [['MediaPlayPause', 'mk:play'], ['MediaNextTrack', 'mk:next'], ['MediaPreviousTrack', 'mk:prev'],
   ['Control+Alt+Space', 'play'], ['Control+Alt+Right', 'next'], ['Control+Alt+Left', 'prev']].forEach(([k, c]) => globalShortcut.register(k, () => cmd(c)));
  globalShortcut.register('Control+Alt+I', () => setIsland(!island));
});
