import * as acct from './lib/account.js';
import { allSegments, listProjects } from './lib/db.js';
// editz.fun service worker: owns recording state and the list of trade markers.
const KEEP_MS = 10 * 60 * 1000; // rolling buffer: last 10 minutes

const state = async () => (await chrome.storage.session.get({ rec: null, markers: [] }));
let layouts = [];   // where the position box / chart / header sit on screen over time (kept in memory + session)
const setState = (o) => chrome.storage.session.set(o);

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument?.()) return;
  await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['USER_MEDIA'], justification: 'Record the trading tab locally into a rolling buffer.' });
}

const SITES = /^https:\/\/([^/]*\.)?(axiom\.trade|padre\.gg|gmgn\.ai)\//;
// make sure trade detection is live in the tab (after an update the old copy is disconnected until the page reloads)
// how many capture pixels per DIP of the tab: the screen's scale (devicePixelRatio without the page zoom), divided by the
// page zoom when it is under 100 %. 1 when it can't be read.
async function captureScale(tabId) {
  try {
    const [{ result: dpr }] = await chrome.scripting.executeScript({ target: { tabId }, func: () => devicePixelRatio });
    const z = (await chrome.tabs.getZoom(tabId)) || 1, screen = dpr / z;
    const s = screen / Math.min(1, z);
    return Number.isFinite(s) ? Math.min(2, Math.max(1, s)) : 1;
  } catch (e) { return 1; }
}
async function ensureDetector(tabId) {
  try { const r = await chrome.tabs.sendMessage(tabId, { cmd: 'ping' }); if (r && r.ok) return r; } catch (e) {}
  try { await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content.js'] }); } catch (e) { return { ok: false, error: String(e.message || e) }; }
  await new Promise(r => setTimeout(r, 300));
  try { return await chrome.tabs.sendMessage(tabId, { cmd: 'ping' }); } catch (e) { return { ok: false }; }
}
chrome.runtime.onInstalled.addListener(async () => {
  for (const t of await chrome.tabs.query({})) if (t.url && SITES.test(t.url)) ensureDetector(t.id);
});

// The last recording that stopped: { tabId, site, since, stoppedAt, why, w, h }. Starting again on the same tab within
// 10 minutes CONTINUES it (its video and trades are kept). Before 0.9.29 every Start erased the buffer: a recording that
// stopped (17/12, page refreshed) then Start again = the last minutes gone.
async function lastRec() {
  const { last } = await chrome.storage.session.get({ last: null });
  if (!last || Date.now() - last.stoppedAt > KEEP_MS) return null;
  let segs = []; try { segs = (await allSegments()).filter(g => g.end > Date.now() - KEEP_MS); } catch (e) {}
  if (!segs.length) return null;
  const { markers = [] } = await chrome.storage.session.get({ markers: [] });
  return { ...last, from: segs[0].start, to: segs[segs.length - 1].end, trades: markers.filter(m => m.t >= segs[0].start - 2000).length };
}
async function start(tabId) {
  const { rec } = await state();
  if (rec) return { ok: true, rec };
  await ensureDetector(tabId);
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  await ensureOffscreen();
  const tab = await chrome.tabs.get(tabId);
  const last = await lastRec(), cont = !!(last && last.tabId === tabId && last.w && last.h);
  // capture at the tab's own shape (no black bars) and a size the editor can play smoothly
  // (going on with the last recording: same size as before, so both parts fit together in the editor)
  // Sharper than the tab's size in DIPs (before 0.9.34 = blurry): at the screen's real pixels (Windows 125 % / 150 %,
  // Retina) and more when the page is zoomed out (Terminal at 80 %: small text). Chrome renders the captured tab at that
  // scale (same layout, more pixels). Measured: 2.2x sharper text on a 125 % screen. Max 2560x1440.
  let w = tab.width || 1920, h = tab.height || 1080; const k = Math.min(await captureScale(tabId), 2560 / w, 1440 / h);
  w = Math.round(w * k / 2) * 2; h = Math.round(h * k / 2) * 2;
  if (cont) { w = last.w; h = last.h; }
  const r = await chrome.runtime.sendMessage({ to: 'offscreen', cmd: 'start', streamId, keepMs: KEEP_MS, w, h, keep: cont });
  if (!r?.ok) return { ok: false, error: r?.error || 'Could not start recording' };
  const recInfo = { tabId, since: cont ? Math.max(last.since, Date.now() - KEEP_MS) : Date.now(), site: siteOf(tab.url), title: tab.title, w, h, resumed: cont ? Date.now() : undefined };
  if (cont) {
    const cut = Date.now() - KEEP_MS - 60000, s0 = await chrome.storage.session.get({ markers: [], layouts: [], coins: [] });
    layouts = s0.layouts.filter(L => !(L.t < cut));
    await setState({ rec: recInfo, last: null, markers: s0.markers.filter(m => m.t >= cut), layouts });
  } else {
    try { clearTimeout(syncTimer); await syncTrades(); } catch (e) {}   // the last trades of the previous recording go to the account first
    layouts = []; await setState({ rec: recInfo, last: null, markers: [], layouts: [], coins: [], synced: {} });
  }
  chrome.action.setBadgeText({ text: 'REC' }); chrome.action.setBadgeBackgroundColor({ color: '#EF4444' });
  return { ok: true, rec: recInfo, continued: cont };
}

async function stop(why = 'user') {
  const { rec } = await state();
  try { await chrome.runtime.sendMessage({ to: 'offscreen', cmd: 'stop' }); } catch (e) {}
  await setState({ rec: null, last: rec ? { tabId: rec.tabId, site: rec.site, title: rec.title, since: rec.since, stoppedAt: Date.now(), why, w: rec.w, h: rec.h } : null });
  // stopped by the browser, not by you: say it on the icon
  if (why === 'ended') { chrome.action.setBadgeText({ text: 'OFF' }); chrome.action.setBadgeBackgroundColor({ color: '#F59E0B' }); }
  else chrome.action.setBadgeText({ text: '' });
  return { ok: true };
}

function siteOf(url = '') {
  if (/axiom\.trade/.test(url)) return 'Axiom';
  if (/padre\.gg/.test(url)) return 'Terminal';
  if (/gmgn\.ai/.test(url)) return 'GMGN';
  return 'Tab';
}

// Which of these trades (ids sent by editz.fun/account = the trade ids of this extension) still have their video on this
// computer: 'live' = in the recording buffer (last 10 min), 'saved:<edit id>' = in an edit saved here. Nothing else is read.
const CID = /^[A-Za-z0-9._:-]{1,80}$/;
export async function videoFor(cids, src = { segs: () => allSegments(), projects: () => listProjects(), markers: async () => (await chrome.storage.session.get({ markers: [] })).markers }) {
  const want = new Set(cids), out = {};
  const covered = (t, list) => (list || []).some(g => g.start - 1500 <= t && g.end + 500 >= t);
  let segs = [], markers = [], projects = [];
  try { segs = (await src.segs()).map(g => ({ start: g.start, end: g.end })); } catch (e) {}
  try { markers = await src.markers(); } catch (e) {}
  for (const m of markers || []) if (m && m.id && want.has(m.id) && covered(m.t, segs)) out[m.id] = 'live';
  if (cids.some(c => !out[c])) {
    try { projects = await src.projects(); } catch (e) {}
    for (const p of projects || []) for (const m of p.markers || []) if (m && m.id && want.has(m.id) && !out[m.id] && covered(m.t, p.segs)) out[m.id] = 'saved:' + p.id;
  }
  return out;
}
// editz.fun/account -> "Open" on a saved edit, or "Edit" on plays of the trade history: the page asks the extension to open
// the editor. Only editz.fun itself can ask (manifest externally_connectable + origin check), and only this: the version,
// which of its trades still have their video here, open the editor on an edit id or on trades that have their video.
if (chrome.runtime.onMessageExternal) chrome.runtime.onMessageExternal.addListener((msg, sender, reply) => {
  if (!sender || sender.origin !== 'https://editz.fun') return;
  if (msg && msg.cmd === 'ping') { reply({ ok: true, version: chrome.runtime.getManifest().version }); return; }
  const cids = msg && Array.isArray(msg.cids) && msg.cids.length && msg.cids.length <= 400 && msg.cids.every(c => typeof c === 'string' && CID.test(c)) ? msg.cids : null;
  if (msg && msg.cmd === 'canEdit' && cids) { videoFor(cids).then(v => reply({ ok: true, video: v }), () => reply({ ok: false })); return true; }
  if (msg && msg.cmd === 'editPlays' && cids) {
    (async () => {
      if ((await state()).rec) { try { await chrome.runtime.sendMessage({ to: 'offscreen', cmd: 'flush' }); } catch (e) {} }   // the last seconds on disk
      const v = await videoFor(cids), live = cids.filter(c => v[c] === 'live');
      let url = null, n = 0;
      if (live.length) { url = 'editor.html?pick=' + encodeURIComponent(live.join(',')); n = live.length; }
      else {   // no live video: the saved edit that holds the most of these trades
        const by = {}; for (const c of cids) if (v[c]) (by[v[c].slice(6)] = by[v[c].slice(6)] || []).push(c);
        const best = Object.keys(by).sort((a, b) => by[b].length - by[a].length)[0];
        if (best) { url = 'editor.html?project=' + encodeURIComponent(best) + '&pick=' + encodeURIComponent(by[best].join(',')); n = by[best].length; }
      }
      if (!url) return { ok: false, reason: 'novideo' };
      await chrome.tabs.create({ url: chrome.runtime.getURL(url) }); return { ok: true, trades: n, from: live.length ? 'live' : 'saved' };
    })().then(reply, () => reply({ ok: false }));
    return true;
  }
  if (msg && msg.cmd === 'openEdit' && typeof msg.id === 'string' && /^[0-9a-f-]{36}$/i.test(msg.id)) {
    chrome.tabs.create({ url: chrome.runtime.getURL('editor.html?project=' + msg.id) }).then(() => reply({ ok: true }), () => reply({ ok: false }));
    return true;
  }
  reply({ ok: false });
});

let markerQ = Promise.resolve();
function addMarker(m) { const p = markerQ.then(() => addMarker1(m)); markerQ = p.catch(() => {}); p.then(() => scheduleSync(), () => {}); return p; }
const newId = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

// ---- trade log on the account (editz.fun/account), when signed in and "Save my trades" is on (default).
// Sent a few seconds after the last change (the notification and the box are merged first), each trade once;
// a trade corrected later is sent again with the same id and updated, not doubled. Never the video.
let syncTimer = null;
function scheduleSync(ms = 4000) { clearTimeout(syncTimer); syncTimer = setTimeout(syncTrades, ms); }
async function syncTrades() {
  const { syncOff } = await chrome.storage.local.get('syncOff'); if (syncOff) return;
  const { markers, synced } = await chrome.storage.session.get({ markers: [], synced: {} });
  const todo = [];
  for (const m of markers) {
    if (!m.id || ((m.src === 'manual' || m.src === 'hotkey') && m.sol == null && m.pct == null)) continue;   // a bare "mark" without an amount is not a trade
    const row = { cid: m.id, t: m.t, side: m.side, sol: m.sol ?? null, pct: m.pct ?? null, token: m.token || null, mint: m.mint || null, mc: m.mc || null,
                  site: m.site || null, pos: Array.isArray(m.pos) ? m.pos.slice(0, 5).map(String) : null, paper: !!m.paper, blanks: !!m.blanks, src: m.src || null };
    const sig = JSON.stringify(row);
    if (synced[m.id] !== sig) todo.push([m.id, sig, row]);
  }
  if (!todo.length) return;
  const batch = todo.slice(0, 200), v = await acct.saveTrades(batch.map(x => x[2]));
  if (v && v.ok) {
    for (const [id, sig] of batch) synced[id] = sig;
    await chrome.storage.session.set({ synced, syncInfo: { at: Date.now(), ok: true } });
    if (todo.length > batch.length) scheduleSync(1000);
  } else if (v && v.signed_in === false) {
    await chrome.storage.session.set({ syncInfo: { at: Date.now(), ok: false, reason: 'signin' } });   // sent after the next sign-in
  } else {
    await chrome.storage.session.set({ syncInfo: { at: Date.now(), ok: false, reason: (v && v.reason) || 'offline' } });
    scheduleSync(60000);   // no network / server not updated yet: try again in a minute
  }
}
async function addMarker1(m) {
  const { markers, rec } = await state();
  if (!rec) return { ok: false, error: 'Not recording' };
  const t = m.t || Date.now(), fromPos = m.src === 'pos';
  // Blanks: the content script already made exactly one trade per press, checked against Blanks itself. Keep it as it is.
  if (m.blanks && m.src === 'blanks') {
    markers.push({ id: newId(), site: rec.site, side: m.side, t, sol: m.sol ?? null, pct: m.pct ?? null, token: m.token ?? null, mint: m.mint ?? null, mc: m.mc ?? null, src: 'blanks', clicked: true, paper: true, blanks: true, pos: m.pos || null });
    markers.sort((a, b) => a.t - b.t); if (m.layout) await pushLayout(m.layout); await setState({ markers }); return { ok: true };
  }
  // two signals for one trade: the notification (gives the %) and the position change (gives the SOL). merge them.
  // the closest one in time (with 3 quick sells, the first notification must meet the first box change)
  // never across a Blanks paper trade and a real one (Blanks installed while you trade for real: two different positions)
  const mate = markers.filter(x => x.side === m.side && !x.paired && x.src !== 'blanks' && !!x.paper === !!m.paper && Math.abs(x.t - t) < 2500 && (x.src === 'pos') !== fromPos).sort((p, q) => Math.abs(p.t - t) - Math.abs(q.t - t))[0];
  if (mate) {
    // two quick buys can show up as one notification + one bigger box change (both buys at once): split it back into two
    const toastSol = fromPos ? mate.sol : m.sol, boxSol = fromPos ? m.sol : mate.sol;
    const extra = m.side === 'buy' && toastSol > 0 && boxSol > toastSol * 1.4 + 1e-6 ? boxSol - toastSol : 0;
    mate.paired = true;
    mate.t = Math.min(mate.t, t); mate.clicked = mate.clicked || !!m.clicked;   // the earliest time is the click
    if (fromPos) { if (mate.sol == null) mate.sol = m.sol ?? null; mate.pos = m.pos || mate.pos; }
    else { mate.pct = mate.pct ?? m.pct ?? null; mate.token = mate.token || m.token || null; mate.mint = mate.mint || m.mint || null; if (mate.sol == null) mate.sol = m.sol ?? null; mate.t = Math.min(mate.t, t); mate.src = m.src || 'auto'; mate.paper = mate.paper || !!m.paper; mate.blanks = mate.blanks || !!m.blanks; }
    if (extra) { mate.sol = toastSol; markers.push({ id: newId(), site: rec.site, side: 'buy', t: Math.max(mate.t, t) + 150, sol: +extra.toFixed(6), pct: null, token: mate.token ?? m.token ?? null, mc: null, src: 'pos', paired: true, clicked: true, paper: mate.paper || !!m.paper, blanks: mate.blanks || !!m.blanks, pos: m.pos || mate.pos || null }); markers.sort((a, b) => a.t - b.t); }
    await setState({ markers }); return { ok: true, merged: true };
  }
  // same signal twice in a row (the notification re-rendered)
  // (box changes are deltas, so two of them are always two trades; only notifications can repeat)
  // two signals dated to two different clicks are two trades, even with the same amount
  if (!fromPos && markers.some(x => x.side === m.side && x.src !== 'blanks' && !!x.paper === !!m.paper && Math.abs(x.t - t) < 700 && (x.src === 'pos') === fromPos && (x.sol ?? x.pct) === (m.sol ?? m.pct) && !(m.clicked && x.clicked && x.t !== t))) return { ok: true, dup: true };
  markers.push({ id: newId(), site: rec.site, side: m.side, t, sol: m.sol ?? null, pct: m.pct ?? null, token: m.token ?? null, mint: m.mint ?? null, mc: m.mc ?? null, src: m.src || 'auto', clicked: !!m.clicked, paper: !!m.paper, blanks: !!m.blanks, pos: m.pos || null });
  if (m.layout) await pushLayout(m.layout);
  await setState({ markers });
  chrome.action.setBadgeText({ text: m.side === 'buy' ? 'BUY' : 'SELL' });
  chrome.action.setBadgeBackgroundColor({ color: m.side === 'buy' ? '#22C55E' : '#EF4444' });
  setTimeout(async () => { if ((await state()).rec) { chrome.action.setBadgeText({ text: 'REC' }); chrome.action.setBadgeBackgroundColor({ color: '#EF4444' }); } }, 2500);
  return { ok: true };
}

async function pushLayout(L) {
  if (!layouts.length) layouts = (await chrome.storage.session.get({ layouts: [] })).layouts;
  layouts.push(L); if (layouts.length > 900) layouts = layouts.slice(-900);
  await chrome.storage.session.set({ layouts });
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.to === 'offscreen') return; // not for us
  (async () => {
    switch (msg.cmd) {
      case 'start': return start(msg.tabId);
      case 'stop': return stop();
      case 'state': { const st = await state(); return { ...st, keepMs: KEEP_MS, last: st.rec ? null : await lastRec() }; }
      case 'detector': { const tabId = msg.tabId ?? (await state()).rec?.tabId; if (tabId == null) return { ok: false }; return ensureDetector(tabId); }
      case 'trade': {
        const { rec } = await state();
        if (!rec || !sender.tab || sender.tab.id !== rec.tabId) return { ok: false };
        if (msg.trade.paper) await setState({ paperSeen: true });
        return addMarker({ ...msg.trade, src: msg.trade.src || 'auto' });
      }
      case 'mark': return addMarker({ side: msg.side, t: Date.now(), src: 'manual' });
      case 'coin': {   // the coin's real picture, for the edit's opening (a few kept, newest first)
        const { rec } = await state();
        if (!rec || !sender.tab || sender.tab.id !== rec.tabId || !/^data:image\//.test(msg.data || '') || msg.data.length > 900000) return { ok: false };
        const { coins = [] } = await chrome.storage.session.get({ coins: [] });
        const next = [{ src: msg.src, token: msg.token, mint: msg.mint || null, data: msg.data, t: msg.t || Date.now() }, ...coins.filter(c => c.src !== msg.src)].slice(0, 6);
        await setState({ coins: next }); return { ok: true };
      }
      case 'layout': {
        const { rec } = await state();
        if (!rec || !sender.tab || sender.tab.id !== rec.tabId) return { ok: false };
        await pushLayout(msg.layout); return { ok: true };
      }
      // account (editz.fun): sign in, plan, clip counting
      case 'acct:plan': { const v = await acct.plan(!!msg.fresh); if (v && v.signed_in && !v.pro && !v.free_style) { const l = await acct.localFreeStyle(); if (l) return { ...v, free_style: l }; } return v; }
      case 'acct:google': try { const a = await acct.signInGoogle(); scheduleSync(500); return { ok: true, email: a.email, plan: await acct.plan(true) }; } catch (e) { return { ok: false, error: String(e.message || e) }; }
      case 'acct:send': try { await acct.sendCode(msg.email); return { ok: true }; } catch (e) { return { ok: false, error: String(e.message || e) }; }
      case 'acct:verify': try { const a = await acct.verifyCode(msg.email, msg.code); scheduleSync(500); return { ok: true, email: a.email, plan: await acct.plan(true) }; } catch (e) { return { ok: false, error: String(e.message || e) }; }
      case 'acct:signout': await acct.signOut(); return { ok: true };
      case 'acct:useClip': return acct.useClip(msg.style);
      case 'acct:chooseStyle': return acct.chooseStyle(msg.style);
      case 'acct:upgrade': await chrome.tabs.create({ url: acct.SITE + '/account/?upgrade=1' }); return { ok: true };
      // cloud save of the edits: the editor page (never a web page or a content script) gets a short-lived session token
      case 'cloud:info': {
        if (!sender.url || !sender.url.startsWith(chrome.runtime.getURL(''))) return { on: false, reason: 'origin' };
        const { syncOff } = await chrome.storage.local.get('syncOff'); if (syncOff) return { on: false, reason: 'off' };
        const a = await acct.session(); if (!a) return { on: false, reason: 'signin' };
        return { on: true, url: acct.SUPA, key: acct.KEY, token: a.access_token };
      }
      // your account name and logo (set on editz.fun/account), for the editor's Branding: extension pages only
      case 'profile:get': {
        if (!sender.url || !sender.url.startsWith(chrome.runtime.getURL(''))) return { ok: false, reason: 'origin' };
        const a = await acct.session(); if (!a) return { ok: false, reason: 'signin' };
        try {
          const r = await fetch(acct.SUPA + '/rest/v1/rpc/my_profile', { method: 'POST', headers: { apikey: acct.KEY, Authorization: 'Bearer ' + a.access_token, 'Content-Type': 'application/json' }, body: '{}' });
          const j = await r.json().catch(() => null);
          return r.ok && j && j.ok ? { ok: true, name: j.name || null, logo: typeof j.logo === 'string' && /^data:image\/(png|jpeg|webp);base64,/.test(j.logo) ? j.logo : null } : { ok: false };
        } catch (e) { return { ok: false }; }
      }
      case 'sync:set': await chrome.storage.local.set({ syncOff: !msg.on }); if (msg.on) scheduleSync(300); return { ok: true };
      case 'sync:info': { const { syncOff } = await chrome.storage.local.get('syncOff'); const { syncInfo = null, synced = {} } = await chrome.storage.session.get({ syncInfo: null, synced: {} }); return { on: !syncOff, info: syncInfo, n: Object.keys(synced).length }; }
      case 'clearMarkers': await setState({ markers: [] }); return { ok: true };
      case 'openEditor': {
        // save the segment being recorded right now, otherwise the last seconds (your sell) aren't on disk yet
        if ((await state()).rec) { try { await chrome.runtime.sendMessage({ to: 'offscreen', cmd: 'flush' }); } catch (e) {} }
        await chrome.tabs.create({ url: 'editor.html' }); return { ok: true };
      }
      case 'recError': if ((await state()).rec) await stop('ended'); return { ok: true };
    }
  })().then(reply, e => reply({ ok: false, error: String(e?.message || e) }));
  return true;
});

chrome.commands.onCommand.addListener((c) => {
  if (c === 'mark-buy') addMarker({ side: 'buy', t: Date.now(), src: 'hotkey' });
  if (c === 'mark-sell') addMarker({ side: 'sell', t: Date.now(), src: 'hotkey' });
});

chrome.tabs.onRemoved.addListener(async (id) => { const { rec } = await state(); if (rec && rec.tabId === id) stop('closed'); });
