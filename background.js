import * as acct from './lib/account.js';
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
async function ensureDetector(tabId) {
  try { const r = await chrome.tabs.sendMessage(tabId, { cmd: 'ping' }); if (r && r.ok) return r; } catch (e) {}
  try { await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content.js'] }); } catch (e) { return { ok: false, error: String(e.message || e) }; }
  await new Promise(r => setTimeout(r, 300));
  try { return await chrome.tabs.sendMessage(tabId, { cmd: 'ping' }); } catch (e) { return { ok: false }; }
}
chrome.runtime.onInstalled.addListener(async () => {
  for (const t of await chrome.tabs.query({})) if (t.url && SITES.test(t.url)) ensureDetector(t.id);
});

async function start(tabId) {
  const { rec } = await state();
  if (rec) return { ok: true, rec };
  await ensureDetector(tabId);
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  await ensureOffscreen();
  const tab = await chrome.tabs.get(tabId);
  // capture at the tab's own shape (no black bars) and a size the editor can play smoothly
  let w = tab.width || 1920, h = tab.height || 1080; const k = Math.min(1, 2560 / w, 1440 / h);
  w = Math.round(w * k / 2) * 2; h = Math.round(h * k / 2) * 2;
  const r = await chrome.runtime.sendMessage({ to: 'offscreen', cmd: 'start', streamId, keepMs: KEEP_MS, w, h });
  if (!r?.ok) return { ok: false, error: r?.error || 'Could not start recording' };
  const recInfo = { tabId, since: Date.now(), site: siteOf(tab.url), title: tab.title };
  layouts = []; await setState({ rec: recInfo, markers: [], layouts: [], coins: [] });
  chrome.action.setBadgeText({ text: 'REC' }); chrome.action.setBadgeBackgroundColor({ color: '#EF4444' });
  return { ok: true, rec: recInfo };
}

async function stop() {
  try { await chrome.runtime.sendMessage({ to: 'offscreen', cmd: 'stop' }); } catch (e) {}
  await setState({ rec: null });
  chrome.action.setBadgeText({ text: '' });
  return { ok: true };
}

function siteOf(url = '') {
  if (/axiom\.trade/.test(url)) return 'Axiom';
  if (/padre\.gg/.test(url)) return 'Terminal';
  if (/gmgn\.ai/.test(url)) return 'GMGN';
  return 'Tab';
}

let markerQ = Promise.resolve();
function addMarker(m) { const p = markerQ.then(() => addMarker1(m)); markerQ = p.catch(() => {}); return p; }
async function addMarker1(m) {
  const { markers, rec } = await state();
  if (!rec) return { ok: false, error: 'Not recording' };
  const t = m.t || Date.now(), fromPos = m.src === 'pos';
  // Blanks: the content script already made exactly one trade per press, checked against Blanks itself. Keep it as it is.
  if (m.blanks && m.src === 'blanks') {
    markers.push({ side: m.side, t, sol: m.sol ?? null, pct: m.pct ?? null, token: m.token ?? null, mint: m.mint ?? null, mc: m.mc ?? null, src: 'blanks', clicked: true, paper: true, blanks: true, pos: m.pos || null });
    markers.sort((a, b) => a.t - b.t); if (m.layout) await pushLayout(m.layout); await setState({ markers }); return { ok: true };
  }
  // two signals for one trade: the notification (gives the %) and the position change (gives the SOL). merge them.
  // the closest one in time (with 3 quick sells, the first notification must meet the first box change)
  const mate = markers.filter(x => x.side === m.side && !x.paired && Math.abs(x.t - t) < 2500 && (x.src === 'pos') !== fromPos).sort((p, q) => Math.abs(p.t - t) - Math.abs(q.t - t))[0];
  if (mate) {
    // two quick buys can show up as one notification + one bigger box change (both buys at once): split it back into two
    const toastSol = fromPos ? mate.sol : m.sol, boxSol = fromPos ? m.sol : mate.sol;
    const extra = m.side === 'buy' && toastSol > 0 && boxSol > toastSol * 1.4 + 1e-6 ? boxSol - toastSol : 0;
    mate.paired = true;
    mate.t = Math.min(mate.t, t); mate.clicked = mate.clicked || !!m.clicked;   // the earliest time is the click
    if (fromPos) { if (mate.sol == null) mate.sol = m.sol ?? null; mate.pos = m.pos || mate.pos; }
    else { mate.pct = mate.pct ?? m.pct ?? null; mate.token = mate.token || m.token || null; mate.mint = mate.mint || m.mint || null; if (mate.sol == null) mate.sol = m.sol ?? null; mate.t = Math.min(mate.t, t); mate.src = m.src || 'auto'; mate.paper = mate.paper || !!m.paper; mate.blanks = mate.blanks || !!m.blanks; }
    if (extra) { mate.sol = toastSol; markers.push({ side: 'buy', t: Math.max(mate.t, t) + 150, sol: +extra.toFixed(6), pct: null, token: mate.token ?? m.token ?? null, mc: null, src: 'pos', paired: true, clicked: true, paper: mate.paper || !!m.paper, blanks: mate.blanks || !!m.blanks, pos: m.pos || mate.pos || null }); markers.sort((a, b) => a.t - b.t); }
    await setState({ markers }); return { ok: true, merged: true };
  }
  // same signal twice in a row (the notification re-rendered)
  // (box changes are deltas, so two of them are always two trades; only notifications can repeat)
  // two signals dated to two different clicks are two trades, even with the same amount
  if (!fromPos && markers.some(x => x.side === m.side && Math.abs(x.t - t) < 700 && (x.src === 'pos') === fromPos && (x.sol ?? x.pct) === (m.sol ?? m.pct) && !(m.clicked && x.clicked && x.t !== t))) return { ok: true, dup: true };
  markers.push({ side: m.side, t, sol: m.sol ?? null, pct: m.pct ?? null, token: m.token ?? null, mint: m.mint ?? null, mc: m.mc ?? null, src: m.src || 'auto', clicked: !!m.clicked, paper: !!m.paper, blanks: !!m.blanks, pos: m.pos || null });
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
      case 'state': return { ...(await state()), keepMs: KEEP_MS };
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
      case 'acct:google': try { const a = await acct.signInGoogle(); return { ok: true, email: a.email, plan: await acct.plan(true) }; } catch (e) { return { ok: false, error: String(e.message || e) }; }
      case 'acct:send': try { await acct.sendCode(msg.email); return { ok: true }; } catch (e) { return { ok: false, error: String(e.message || e) }; }
      case 'acct:verify': try { const a = await acct.verifyCode(msg.email, msg.code); return { ok: true, email: a.email, plan: await acct.plan(true) }; } catch (e) { return { ok: false, error: String(e.message || e) }; }
      case 'acct:signout': await acct.signOut(); return { ok: true };
      case 'acct:useClip': return acct.useClip(msg.style);
      case 'acct:chooseStyle': return acct.chooseStyle(msg.style);
      case 'acct:upgrade': await chrome.tabs.create({ url: acct.SITE + '/account/?upgrade=1' }); return { ok: true };
      case 'clearMarkers': await setState({ markers: [] }); return { ok: true };
      case 'openEditor': {
        // save the segment being recorded right now, otherwise the last seconds (your sell) aren't on disk yet
        if ((await state()).rec) { try { await chrome.runtime.sendMessage({ to: 'offscreen', cmd: 'flush' }); } catch (e) {} }
        await chrome.tabs.create({ url: 'editor.html' }); return { ok: true };
      }
      case 'recError': await stop(); return { ok: true };
    }
  })().then(reply, e => reply({ ok: false, error: String(e?.message || e) }));
  return true;
});

chrome.commands.onCommand.addListener((c) => {
  if (c === 'mark-buy') addMarker({ side: 'buy', t: Date.now(), src: 'hotkey' });
  if (c === 'mark-sell') addMarker({ side: 'sell', t: Date.now(), src: 'hotkey' });
});

chrome.tabs.onRemoved.addListener(async (id) => { const { rec } = await state(); if (rec && rec.tabId === id) stop(); });
