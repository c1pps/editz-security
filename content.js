// Watches the trading page for confirmed buys and sells, real ones and paper ones made with Blanks (trade-blanks.com).
// Read-only: it never clicks, types or sends anything.
// Signals: (1) the user clicks a Buy/Sell button, (2) a success toast appears.
// Paper-trading extensions (Simora, Reps, MockApe, TradeFlow…) inject their panels into the page, often
// inside shadow DOM, so we also look inside shadow roots (open or closed) and inside same-origin frames.
(() => {
  // one live copy per extension version: a copy left over from before an update stops itself
  const ME = 'editz:' + (chrome.runtime && chrome.runtime.getManifest ? chrome.runtime.getManifest().version : '0');
  if (window.__editzWatching === ME) return; window.__editzWatching = ME;
  const alive = () => { try { return !!chrome.runtime.id && window.__editzWatching === ME; } catch (e) { return false; } };
  try { chrome.runtime.onMessage.addListener((msg, _s, reply) => { if (msg && msg.cmd === 'ping') { checkBlanks(); reply({ ok: true, blanks: blanksOn, box: !!(lastL && lastL.pos), site: location.host }); } }); } catch (e) {}
  let lastL = null;
  let pending = null; // last Buy/Sell button click {side, sol, pct, t, paper}
  // real trades and Blanks paper trades live side by side on the same page: Blanks being installed must never hide a real trade.
  // boxPref = the panel you used last ('site' = the site's own buttons, 'blanks' = Blanks chips): its box goes in the edit
  let boxPref = null;

  const num = (s) => { if (s == null) return null; const n = parseFloat(String(s).replace(/,/g, '')); return isFinite(n) ? n : null; };
  const solIn = (txt) => { const m = txt.match(/([\d.,]+)\s*(?:SOL|◎)/i) || txt.match(/\bSOL\s*([\d.,]+)/i); return m ? num(m[1]) : null; };
  const pctIn = (txt) => { const m = txt.match(/(\d{1,3}(?:\.\d+)?)\s*%/); return m ? num(m[1]) : null; };
  const mcIn = (txt) => { const m = txt.match(/\bMC\s*\$?\s*([\d.,]+\s*[KMB]?)/i); return m ? m[1].replace(/\s/g, '') : null; };
  const PAPER = /\b(paper|simulat\w*|virtual|demo|mock|practice|fake\s*sol|blanks)\b/i;
  const AXIOM = /axiom\.trade/.test(location.host);
  // Blanks (trade-blanks.com) paper-trades on Terminal and Axiom with toasts that copy the site's own.
  let blanksOn = false;
  const checkBlanks = () => { blanksOn = !!document.querySelector('#papr-host, [id^="papr" i], [class*="blanks" i], [id*="blanks" i], [data-blanks]'); };
  // Terminal-style Blanks toasts: "Buy PEPE for 0.1 SOL" / "Sell 25% PEPE"
  const B_BUY = /\bBuy\s*\$?([A-Za-z0-9_.-]{1,24})\s*for\s*([\d.,]+)/i;
  const B_SELL = /\bSell\s*(\d{1,3}(?:\.\d+)?)\s*%\s*(?:of\s+)?\$?([A-Za-z0-9_.-]{1,24})/i;

  // the coin's own address in the page link (Terminal /trade/solana/<mint>, GMGN /sol/token/<mint>, Axiom /meme/<pair>):
  // it changes at once when you switch coin, unlike the tab title
  function coinKey() { const segs = location.pathname.split('/').filter(Boolean); const k = segs.reverse().find(x => /^[1-9A-HJ-NP-Za-km-z]{30,50}$/.test(x)); return k || null; }
  function tokenName() {
    const m = (document.title || '').match(/\$?([A-Za-z0-9_]{2,15})\b/);
    return m ? m[1].toUpperCase() : null;
  }

  const clicks = [];
  // the latest unused click on a quick-amount button for this side, in the last few seconds
  // the oldest click not yet matched: trades go through in the order you clicked them
  // (taking the newest one dated the first of 3 quick sells with the 3rd click)
  function takeClick(side, maxAge = 4000) {
    const k = clicks.find(k => k.side === side && !k.used && Date.now() - k.t <= maxAge);
    if (k) k.used = true; return k || null;
  }
  // same for the notification path, which has its own mark so the position box can still use the click
  function toastClick(side, maxAge = 4000) {
    const k = clicks.find(k => k.side === side && !k.toasted && Date.now() - k.t <= maxAge);
    if (k) k.toasted = true; return k || null;
  }
  function send(side, extra = {}) {
    if (!alive()) return;
    const t = extra.t || Date.now(); delete extra.t;
    // the coin now (not in a second: you may have switched coin by then)
    const token0 = extra.token || tokenName(), mint = extra.mint || coinKey(), nameFn = extra.nameFn, site = !!extra.site; delete extra.token; delete extra.mint; delete extra.nameFn; delete extra.site;
    // wait a beat so the position box shows the new numbers, then send the trade with a snapshot of it.
    // If the page goes away first (you open another coin right after your sell: bug 17/12 00:59, the 100 % sell was lost),
    // it is sent at once, with the box as it is.
    const go = () => {
      if (!outbox.has(go)) return; outbox.delete(go);
      let L = null; try { L = layout(); } catch (e) {}
      if (L && site && L.siteBox) L.pos = L.siteBox;   // a real trade: the site's own box, not the Blanks footer
      let token = token0; try { token = (nameFn && nameFn()) || token0; } catch (e) {}
      try { chrome.runtime.sendMessage({ cmd: 'trade', trade: { side, t, token, mint, ...extra, pos: L && L.pos ? L.pos.vals : null, layout: L } }); } catch (e) {}
    };
    outbox.add(go); setTimeout(go, 900);
  }
  // trades confirmed but not sent yet go out now when the page is left (a new coin opened, the tab reloaded or closed)
  const outbox = new Set();
  const leaving = () => {
    try { if (typeof blanksTick === 'function') { blanksTick(); for (const k of BL.q) if (!k.sent && k.ok && !k.failed) blanksSend(k); } } catch (e) {}
    for (const go of [...outbox]) go();
  };
  addEventListener('pagehide', leaving, true); addEventListener('beforeunload', leaving, true);

  // the coin's real picture (sharp, full size) for the edit's opening, fetched once per picture.
  // Works when the image host allows it (most token image hosts do); otherwise the edit uses the icon from the recording.
  const coinTried = new Set(), coinOut = new Map();
  // a recording may start after the picture was fetched: offer it again until the background keeps it
  function sendCoins() { for (const [src, m] of coinOut) { try { chrome.runtime.sendMessage(m, (r) => { if (chrome.runtime.lastError) return; if (r && r.ok) coinOut.delete(src); }); } catch (e) {} } }
  setInterval(() => { if (coinOut.size && alive()) sendCoins(); }, 3000);
  function grabCoin(el) {
    if (!el || window.top !== window || !alive()) return;
    let src = el.tagName === 'IMG' ? (el.currentSrc || el.src) : ((getComputedStyle(el).backgroundImage || '').match(/url\(["']?(.*?)["']?\)/) || [])[1];
    if (!src || /^data:image\/svg/i.test(src) || coinTried.has(src)) return; coinTried.add(src);
    (async () => {
      try {
        const res = await fetch(src, { mode: 'cors', credentials: 'omit' }); if (!res.ok) return;
        const bmp = await createImageBitmap(await res.blob()); const n = Math.min(512, Math.max(bmp.width, bmp.height));
        if (n < 48) return;
        const c = document.createElement('canvas'); c.width = c.height = n; const g = c.getContext('2d');
        const sc = Math.max(n / bmp.width, n / bmp.height); g.drawImage(bmp, (n - bmp.width * sc) / 2, (n - bmp.height * sc) / 2, bmp.width * sc, bmp.height * sc);
        coinOut.set(src, { cmd: 'coin', src, token: tokenName(), mint: coinKey(), data: c.toDataURL('image/png'), t: Date.now() }); sendCoins();
      } catch (e) { /* host doesn't allow it: keep the icon from the recording */ }
    })();
  }

  // ======================= Blanks (paper trading) =======================
  // Read straight from Blanks' own panel (shadow root #papr-host):
  //   preset chips  div.chip.pill.buy "0.2" / div.chip.pill.sell "10%"  (divs, not buttons)
  //   footer        .bxin invested · .bxout sold · .bxrest remaining · .bxpnl / .bxpct
  //   notification  one reused div.toast ("Buy bbCoin for 0.2 SOL", "Sell 10% bbCoin"), hidden with opacity 0
  // Read on the real Blanks (Dec 10 2026, a real session logged in Chrome):
  //   - Blanks makes the trade on POINTERDOWN; the click comes ~50 ms later.
  //   - notification classes: "toast on pend" (sent) -> "toast on good" (done) or "toast on bad" ("Failed to create Insufficient balance").
  //     A pending "Buy pat for 3 SOL" can still fail. Once hidden it keeps its text, class without "on".
  //   - after a 100% sell, the next buy starts a new position: Invested = that buy, Sold back to 0.
  // Rule: a trade = a press on a chip, dated to the press, sent only once Blanks shows it went through:
  //   a "good" notification with the same side and amount, or the footer moving by exactly that amount.
  //   A "bad" notification fails the last press. Nothing else ever makes a trade.
  const BL = { names: {}, q: [], orph: [], last: null, toastEl: null, toastObs: null, tsig: '', evT: 0, key: 0, ptr: 0, navT: 0 };
  const blanksRoot = () => { const h = document.getElementById('papr-host'); return h && h.shadowRoot; };
  function blanksFoot() {
    const sr = blanksRoot(); if (!sr) return null;
    const f = sr.querySelector('.foot'); const r = f && vis(f); if (!r) return null;
    const g = (c) => { const e = f.querySelector(c); return e ? (e.textContent || '').trim() : null; };
    const raw = [g('.bxin'), g('.bxout'), g('.bxrest'), g('.bxpnl'), g('.bxpct')];
    if (raw.slice(0, 3).some(v => v == null || /\$/.test(v))) return null;          // missing, or switched to $: not SOL amounts
    const n = (v) => { const m = String(v || '').replace(/,/g, '').match(/[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?/); if (!m) return NaN; let x = parseFloat(m[0]); if (/k\s*$/i.test(v)) x *= 1e3; return x; };
    const v = { inv: n(raw[0]), out: n(raw[1]), rest: n(raw[2]), rect: R(r), vals: [raw[0], raw[1], raw[2], raw[3], raw[4] != null ? String(raw[4]).replace(/[()%\s]/g, '') : null] };
    if (![v.inv, v.out, v.rest].every(isFinite)) return null;
    return v;
  }
  // a press (pointerdown) or click on a Blanks chip. The press makes the trade; its click is the same trade.
  function blanksPress(path, how) {
    const sr = blanksRoot(); if (!sr) return false;
    const inB = (el) => el instanceof Element && el.getRootNode() === sr;
    const chip = path.find(el => inB(el) && el.classList && el.classList.contains('chip') && (el.classList.contains('buy') || el.classList.contains('sell')) && el.closest('.buychips, .sellchips') && !el.closest('.hkcard'));
    // "Sell Init." (sell what you put in): a sell without a % on it
    const init = !chip && path.find(el => inB(el) && el.classList && (el.classList.contains('sinit') || el.classList.contains('sellinit')) && !el.closest('.hkcard'));
    const el = chip || init; if (!el) return false;
    const now = Date.now();
    if (how === 'click') { const k = BL.q.find(k => k.el === el && !k.clicked && now - k.t < 1500); if (k) { k.clicked = true; return true; } }
    let side = 'sell', val = null;
    if (chip) { side = chip.classList.contains('buy') ? 'buy' : 'sell'; val = parseFloat((chip.textContent || '').replace(/[^\d.]/g, '')); if (!isFinite(val) || val <= 0) return true; }
    const k = { side, sol: side === 'buy' ? val : null, pct: side === 'sell' ? val : null, t: now, el, clicked: how === 'click', mint: coinKey(), tok: tokenName() };
    BL.q.push(k); boxPref = 'blanks'; adopt(k); blanksTick(); return true;
  }
  // Blanks can confirm a trade before we see its click (the press was hidden from us): keep what nobody claimed for 600 ms,
  // and give it to the press that shows up right after, dated just before that confirmation
  function adopt(k) {
    const now = Date.now(); BL.orph = BL.orph.filter(o => now - o.t < 600);
    let first = null;
    const take = (o) => { BL.orph.splice(BL.orph.indexOf(o), 1); first = first == null ? o.t : Math.min(first, o.t); };
    const bad = BL.orph.find(o => o.kind === 'bad'); if (bad && now - bad.t < 300) { take(bad); k.failed = true; return; }
    const g = BL.orph.find(o => o.kind === 'good' && o.side === k.side && (o.amt == null || amtOf(k) == null || Math.abs(o.amt - amtOf(k)) < 1e-6));
    if (g) { take(g); k.good = true; k.goodT = g.t; k.ok = true; if (g.name) k.name = g.name; }
    const f = BL.orph.find(o => o.kind === 'foot' && o.side === k.side && (k.side === 'sell' || near(k.sol, o.amt)));
    if (f) { take(f); k.foot = true; k.ok = true; if (k.side === 'sell') k.solOut = f.amt; }
    if (first != null) k.t = Math.min(k.t, first - 25);
  }
  function blanksSend(k) {
    if (k.sent) return; k.sent = true;
    checkBlanks();
    send(k.side, { sol: k.solOut != null ? +k.solOut.toFixed(6) : k.sol, pct: k.pct, src: 'blanks', clicked: true, paper: true, blanks: true, t: k.t, token: k.tok || null, mint: k.mint || null, nameFn: () => k.name || (k.mint && BL.names[k.mint]) || null });
  }
  const amtOf = (k) => k.side === 'buy' ? k.sol : k.pct;
  const near = (a, b) => Math.abs(a - b) <= Math.max(0.0015, Math.abs(b) * 0.002);   // the footer shows 3 decimals
  // the notification's words with a space between its pieces (<span>Buy</span><img><span>coin for 0.2 SOL</span> -> "Buy coin for 0.2 SOL")
  const toastText = (t) => { const out = [], w = document.createTreeWalker(t, NodeFilter.SHOW_TEXT); let n; while ((n = w.nextNode())) { const x = n.nodeValue.trim(); if (x) out.push(x); } return out.join(' ').replace(/\s+/g, ' ').trim(); };
  const toastState = (t) => { const c = String(t.className || ''); return { on: /\b(pend|good|bad)\b/.test(c) ? /\bon\b/.test(c) : parseFloat(getComputedStyle(t).opacity || '0') > 0.05, kind: /\bgood\b/.test(c) ? 'good' : /\bbad\b/.test(c) ? 'bad' : /\bpend/.test(c) ? 'pend' : '', txt: toastText(t) }; };
  // a finished notification: "Buy pat for 0.2 SOL" / "Sell 10% pat" (good) or "Failed to create …" (bad)
  function blanksToast(kind, txt) {
    const now = Date.now(); BL.evT = now;
    if (kind === 'bad') {   // the last press failed (Blanks does them one after the other)
      const k = BL.q.slice().reverse().find(k => !k.ok && !k.failed && now - k.t < 1200); if (k) k.failed = true; else BL.orph.push({ kind: 'bad', t: now });
      return;
    }
    const side = /^\W*buy\b/i.test(txt) ? 'buy' : /^\W*sell\b/i.test(txt) ? 'sell' : null; if (!side) return;
    const m = side === 'buy' ? (txt.match(/for\s+([\d.]+)\s*SOL/i) || txt.match(/([\d.]+)\s*SOL/i)) : txt.match(/sell\s*([\d.]+)\s*%/i), amt = m ? parseFloat(m[1]) : null;
    const nm0 = (side === 'buy' ? txt.match(/^\W*buy\s+(.+?)\s+for\s+[\d.]+\s*SOL/i) : txt.match(/^\W*sell\s+[\d.]+\s*%\s+(.+?)\s*$/i)), nm = nm0, name = nm ? nm[1].replace(/^\$/, '').trim().toUpperCase().slice(0, 20) : null;
    if (name && coinKey()) BL.names[coinKey()] = name;
    const k = BL.q.find(k => k.side === side && !k.good && !k.failed && now - k.t < 8000 && (amt == null || amtOf(k) == null || Math.abs(amtOf(k) - amt) < 1e-6));
    if (k) { k.good = true; k.goodT = now; k.ok = true; if (name) k.name = name; return; }
    if (BL.q.some(k => k.side === side && !k.hot && now - k.t < 1500 && BL.key < k.t)) return;   // a click's notification seen twice, not a new trade
    // no press for it: a Blanks hotkey (Trigger + key), only right after a key press and never just after changing coin;
    // otherwise its click may still be coming
    if (now - BL.navT < 2000 || !(now - BL.key < 1500) || BL.q.some(k => k.hot && k.t === BL.key)) { BL.orph.push({ kind: 'good', side, amt, t: now, name }); return; }
    BL.q.push({ side, sol: side === 'buy' ? amt : null, pct: side === 'sell' ? amt : null, t: BL.key, good: true, goodT: now, ok: true, hot: true, name, mint: coinKey(), tok: tokenName() });
  }
  // every time Blanks finishes a notification (even with the same words as the last one) it is one event
  function toastSeen(t, changed) {
    const st = toastState(t), sig = st.on + '|' + st.kind + '|' + st.txt, now = Date.now();
    // observer: a real change; backup (timer only, after the observer already ran): a state the observer never reported
    if (st.on && (st.kind === 'good' || st.kind === 'bad') && st.txt && (changed || (sig !== BL.tsig && now - BL.evT > 300))) blanksToast(st.kind, st.txt);
    BL.tsig = sig;
  }
  function blanksWatchToast(t) {
    if (!t || BL.toastEl === t) return;
    if (BL.toastObs) BL.toastObs.disconnect();
    BL.toastEl = t; const st = toastState(t); BL.tsig = st.on + '|' + st.kind + '|' + st.txt;
    BL.toastObs = new MutationObserver((recs) => {
      // pend -> good (even back to the same class and words): a class that really changed, or new words written
      const changed = recs.some(r => r.type !== 'attributes' || (r.attributeName === 'class' && r.oldValue !== t.className));
      toastSeen(t, changed);
      if (BL.q.some(k => !k.sent)) blanksTick();
    });
    BL.toastObs.observe(t, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true });
  }
  function blanksTick() {
    const now = Date.now();
    const sr = blanksRoot(), t = sr && sr.querySelector('.toast');
    if (t) blanksWatchToast(t);
    // footer: Invested up (or a new position after a full sell) -> the buy of exactly that amount; Sold up -> the waiting sells
    const f = blanksFoot();
    if (f && !(f.inv === 0 && f.out === 0 && f.rest === 0 && BL.last && (BL.last.inv > 0 || BL.last.out > 0))) {
      const L0 = BL.last;
      if (L0 && now - BL.navT > 600) {   // right after changing coin Blanks flips between old and new numbers: not trades
        const dInv = f.inv - L0.inv, dOut = f.out - L0.out;
        // Blanks can redo its totals in one go: Invested AND Sold jump together with no buy waiting for that amount (seen 16/12:
        // closing a position added the coin's earlier position back in, 0.4 -> 0.8 invested, 0.358 -> 0.797 sold). That jump is
        // not a trade: the sells waiting get what was left in the position (Remaining, in SOL, just before), never the jump.
        const recalc = dInv > 1e-6 && dOut > 1e-6 && !BL.q.some(k => k.side === 'buy' && !k.foot && !k.failed && k.sol != null && now - k.t < 8000 && near(k.sol, dInv));
        if (recalc) {
          const w = BL.q.filter(k => k.side === 'sell' && !k.foot && !k.failed && now - k.t < 8000);
          let lf = 1; w.forEach(k => { const x = lf * Math.min(100, k.pct ?? 100) / 100; lf -= x; k.foot = true; k.ok = true; k.solOut = L0.rest > 0 ? L0.rest * x : null; });
        }
        const bought = recalc ? 0 : dOut < -1e-6 && f.inv > 0 ? f.inv : dInv > 1e-6 ? dInv : 0;
        if (bought) {
          const w = BL.q.filter(k => k.side === 'buy' && !k.foot && !k.failed && k.sol != null && now - k.t < 8000 && k.t < now - 5);
          const one = w.find(k => near(k.sol, bought));
          let done = false;
          if (one) { one.foot = true; one.ok = true; done = true; }
          else {   // several presses in one footer update: the oldest ones that add up to it
            let acc = 0; const use = []; for (const k of w) { acc += k.sol; use.push(k); if (near(acc, bought)) { use.forEach(k => { k.foot = true; k.ok = true; }); done = true; break; } if (acc > bought) break; }
          }
          if (!done) BL.orph.push({ kind: 'foot', side: 'buy', amt: bought, t: now });
        }
        if (dOut > 1e-6 && !recalc) {   // the oldest waiting sells: as many as this amount explains, the SOL split by their % of what was left
          const w = BL.q.filter(k => k.side === 'sell' && !k.foot && !k.failed && now - k.t < 8000);
          if (w.length) {
            let left = L0.rest, n = 1, best = Infinity, cum = 0;
            if (left > 0) w.forEach((k, i) => { const v = left * Math.min(100, k.pct ?? 100) / 100; left -= v; cum += v; const e = Math.abs(cum - dOut); if (e < best) { best = e; n = i + 1; } });
            const use = w.slice(0, n); let lf = 1; const parts = use.map(k => { const x = lf * Math.min(100, k.pct ?? 100) / 100; lf -= x; return x; }); const tot = parts.reduce((a, b) => a + b, 0) || 1;
            use.forEach((k, i) => { k.foot = true; k.ok = true; k.solOut = dOut * parts[i] / tot; });
          } else BL.orph.push({ kind: 'foot', side: 'sell', amt: dOut, t: now });
        }
      }
      BL.last = f;
    }
    // send what went through; a sell waits a moment for the footer to give its SOL
    for (const k of BL.q) {
      if (k.sent) continue;
      if (k.failed) { k.sent = true; continue; }
      if (k.ok && (k.side === 'buy' || k.foot || now - (k.goodT || 0) > 700)) blanksSend(k);
      else if (now - k.t > 8000) k.sent = true;   // Blanks never confirmed it: no trade
    }
    BL.q = BL.q.filter(k => !k.sent || now - k.t < 12000);
  }
  setInterval(() => { const sr = blanksRoot(); if (!sr) return; const t = sr.querySelector('.toast'); if (t) { blanksWatchToast(t); toastSeen(t, false); } blanksTick(); }, 120);
  // a different coin: start from what its footer shows
  let blPath = location.pathname; setInterval(() => { if (location.pathname !== blPath) { blPath = location.pathname; BL.last = null; BL.navT = Date.now(); } }, 100);

  // ---------- layout: where things are on screen, so the editor can crop them out of the recording ----------
  const roots = [];   // shadow roots we know about
  const vis = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return r.width > 4 && r.height > 4 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth ? r : null; };
  const R = (r) => r && [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)];
  const numsIn = (s) => (s.match(/[-+]?\d[\d,]*\.?\d*\s*[KMB]?/gi) || []).map(x => x.replace(/\s/g, ''));
  // the text of an element with a space between its pieces (textContent glues <span>0.4</span><span>0</span> into "0.40")
  const spacedText = (el) => { const out = []; const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT); let n; while ((n = w.nextNode())) { const t = n.nodeValue.trim(); if (t) out.push(t); } return out.join(' '); };
  function lca(els) {
    if (!els.length) return null;
    let a = els[0];
    while (a && !els.every(e => a.contains(e))) a = a.parentElement || (a.getRootNode() instanceof ShadowRoot ? a.getRootNode().host : null);
    return a;
  }
  function labelBox(root, re, need) {
    const leaves = [];
    for (const e of root.querySelectorAll('span, div, p, label, td, th')) {
      if (e.childElementCount) continue;
      const t = (e.textContent || '').trim();
      if (t.length < 14 && re.test(t) && vis(e)) leaves.push(e);
    }
    // group labels that sit on the same row, pick the tightest group with enough labels
    let best = null;
    for (const l of leaves) {
      const r0 = l.getBoundingClientRect();
      const row = leaves.filter(o => Math.abs(o.getBoundingClientRect().top - r0.top) < 6);
      const kinds = new Set(row.map(o => o.textContent.trim().toLowerCase().replace(/[^a-z]/g, '')));
      if (kinds.size < need) continue;
      const box = lca(row); const r = vis(box);
      if (r && r.height < 140 && (!best || r.width * r.height < best.r.width * best.r.height)) best = { el: box, r };
    }
    return best;
  }
  function layout() {
    const out = { t: Date.now(), site: /padre/.test(location.host) ? 'terminal' : /axiom/.test(location.host) ? 'axiom' : /gmgn/.test(location.host) ? 'gmgn' : '', vw: innerWidth, vh: innerHeight, dpr: devicePixelRatio, pos: null, head: null, chart: null };
    // 1) Blanks panel footer (paper position: invested · sold · remaining · pnl)
    for (const sr of roots) {
      const w = sr.querySelector('.wrap'), f = sr.querySelector('.foot');
      const rw = vis(w), rf = vis(f);
      if (rw && rf) { const bf = sr === blanksRoot() ? blanksFoot() : null; const cells = ['.bxin', '.bxout', '.bxrest', '.bxpnl'].map(c => { const e = f.querySelector(c); const r = e && e.getBoundingClientRect(); return r && r.width ? R(r) : null; });
        out.pos = { kind: 'blanks', rect: R(rf), cells: cells.every(Boolean) ? cells : null, vals: bf ? bf.vals : numsIn(spacedText(f)), labels: ['Invested', 'Sold', 'Holding', 'PnL'] }; break; }
    }
    // 2) the site's own position box (Axiom: Bought Sold Holding PnL · Terminal: Invested Sold Remaining T. PNL), read even when
    //    Blanks is there: real trades show up in it, and Blanks' footer must not hide it
    { const b = labelBox(document, /^(bought|invested|sold|holding|remaining|pnl|total pnl|t\. ?pnl|u\. pnl)$/i, 3);
      if (b) out.siteBox = { kind: 'site', rect: R(b.r), vals: numsIn(spacedText(b.el).replace(/bought|invested|sold|holding|remaining|total|t\. ?pnl|pnl/gi, ' ')) }; }
    if (out.siteBox && (!out.pos || boxPref === 'site')) out.pos = out.siteBox;
    // token header (name, price, MC, liquidity…) for the story card
    const h = labelBox(document, /^(liquidity|supply|price|mc|market cap|holders|b\. curve)$/i, 2);
    if (h) { let el = h.el; for (let i = 0; i < 3 && el.parentElement; i++) { const r = el.parentElement.getBoundingClientRect(); if (r.height < 110 && r.width < innerWidth * 0.9) el = el.parentElement; else break; } out.head = R(vis(el) || h.r);
      // market cap: the MC labelled value, else the first $…K/M/B amount of the header (Axiom and Terminal show the MC first, before the price)
      const ht = (el.innerText || '').replace(/\s+/g, ' '); const m = ht.match(/\b(?:MC|market cap)\s*\$?\s*([\d.,]+\s*[KMB])\b/i) || ht.match(/\$\s*([\d.,]+\s*[KMB])\b/i); if (m) out.mc = m[1].replace(/\s/g, '').toUpperCase(); }
    // chart: the biggest visible TradingView frame / canvas area
    let big = null;
    for (const f of document.querySelectorAll('iframe, canvas, [class*="chart" i]')) { const r = vis(f); if (r && r.width > 300 && r.height > 200 && (!big || r.width * r.height > big.width * big.height) && r.width < innerWidth * 0.95) big = r; }
    out.chart = R(big);
    // the coin's picture: a small square image near the top, next to the token header (name, price, MC…)
    let icon = null;
    for (const im of document.querySelectorAll('img, [style*="background-image"]')) {
      const r = vis(im); if (!r || r.width < 22 || r.width > 110 || Math.abs(r.width - r.height) > 6 || r.top > innerHeight * 0.4) continue;
      if (out.pos && r.top >= out.pos.rect[1] - 4 && r.top <= out.pos.rect[1] + out.pos.rect[3]) continue;
      // closest to the stats row (same height on screen, to its left), else the biggest one at the top of the chart area
      let score = r.width;
      if (out.head) { const [hx, hy, hw, hh] = out.head; const cy = hy + hh / 2; if (Math.abs(r.top + r.height / 2 - cy) > 70 || r.left > hx + hw) continue; score += 300 - Math.min(300, Math.abs(hx - r.right)) / 2; }
      else if (big && (r.left < big.left - 20 || r.left > big.left + big.width * 0.6)) continue;
      if (!icon || score > icon.score) icon = { r, score, el: im };
    }
    if (icon) {
      const r = icon.r; out.icon = R(r); grabCoin(icon.el);
      if (out.head) { const [hx, hy, hw, hh] = out.head; const x0 = Math.min(hx, r.left) - 6, y0 = Math.min(hy, r.top) - 6, x1 = Math.max(hx + hw, r.right) + 6, y1 = Math.max(hy + hh, r.bottom) + 6; out.head = [Math.max(0, Math.round(x0)), Math.max(0, Math.round(y0)), Math.round(x1 - x0), Math.round(y1 - y0)]; }
      else out.head = [Math.max(0, Math.round(r.left - 6)), Math.max(0, Math.round(r.top - 6)), Math.round(Math.min(innerWidth - r.left, 560)), Math.round(r.height + 12)];
    } else if (out.head && big) {
      const [hx, hy, hw, hh] = out.head;
      if (hy + hh <= big.top + 40 && hy > big.top - 260 && hx + hw > big.left && hx < big.right) {
        const x0 = Math.max(0, Math.round(big.left)), x1 = Math.max(hx + hw, Math.round(big.left + big.width * 0.75));
        const H = Math.max(hh, 46);
        out.head = [x0, Math.max(0, Math.round(hy + hh / 2 - H / 2) - 4), x1 - x0, H + 8];
      }
    }
    return out;
  }
  let lastSent = '';
  // trades seen from the position box itself: Invested going up = a buy, Sold going up = a sell.
  // works even when two identical notifications follow each other or one is missed.
  // each source (Blanks bar / the site's own box) is followed on its own, per token: switching between them is not a trade.
  // "Invested" and "Sold" only ever grow during a position, so only a value above the highest one seen is a new trade
  // (the box blinking to 0, or showing the other source for a moment, then coming back, is not a buy).
  const posState = new Map();
  function watchPosition(L) {
    // with Blanks on the page, Blanks' own engine reads its footer: here we follow the site's own box (your REAL trades)
    const P = blanksRoot() ? L.siteBox : L.pos;
    if (!P || !P.vals || P.vals.length < 2) return;
    const real = P.kind === 'site', paper = P.kind === 'blanks', MAXC = real ? 12000 : 6000;   // a real trade can take several seconds to land
    const key = location.pathname + '|' + (P.kind || 'site');
    const inv = parseFloat(String(P.vals[0]).replace(/,/g, '')), sold = parseFloat(String(P.vals[1]).replace(/,/g, ''));
    if (!isFinite(inv) || !isFinite(sold)) return;
    const hold0 = parseFloat(String(P.vals[2] ?? '').replace(/,/g, ''));
    let st = posState.get(key);
    if (!st) {
      // first look at this box: what it shows was already there, unless you just clicked a buy (the box appeared with your trade)
      const fresh = inv > 0 && sold < 1e-9 && clicks.some(k => k.side === 'buy' && !k.used && Date.now() - k.t < MAXC);
      st = fresh ? { inv: 0, sold: 0, hiInv: 0, hiSold: 0, hold: 0 } : { inv, sold, hiInv: inv, hiSold: sold, hold: hold0 };
      posState.set(key, st); if (!fresh) return;
    }
    if (inv < 1e-9 && sold < 1e-9) { st.inv = st.sold = st.hiInv = st.hiSold = 0; return; }  // position cleared (or box empty): start again from 0
    // a new position after a full sell: the box starts again (Invested = the new buy, Sold back to 0)
    if (real && sold < st.sold - 1e-6 && sold < 1e-9 && inv > 0) { st.hiInv = 0; st.hiSold = 0; }
    const dInv = inv > st.hiInv + 1e-6 ? inv - st.hiInv : 0, dSold = sold > st.hiSold + 1e-6 ? sold - st.hiSold : 0;
    st.prevHold = st.hold; st.hold = hold0;
    st.inv = inv; st.sold = sold; st.hiInv = Math.max(st.hiInv, inv); st.hiSold = Math.max(st.hiSold, sold);
    if (dInv > 0 && dSold > 0) return;   // both moved at once: the box was recalculated (position switched)
    const base = { src: 'pos', paper, blanks: false, site: real };
    let multi = false;
    // several quick-buy clicks for one box change (it updated once for all of them): one buy per click, at each click's time
    if (dInv > 0) {
      const ks = clicks.filter(k => k.side === 'buy' && !k.used && k.sol && Date.now() - k.t < MAXC);
      const sum = ks.reduce((a, k) => a + k.sol, 0);
      if (ks.length > 1 && Math.abs(sum - dInv) <= Math.max(0.002, dInv * 0.08)) {
        checkBlanks(); for (const k of ks) { k.used = true; send('buy', { ...base, sol: k.sol, clicked: true, t: k.t }); }
        multi = true;
      }
    }
    // the box updates a moment after the trade: date it to the click that made it, when there is one
    if (dInv > 0 && !multi) { checkBlanks(); const k = takeClick('buy', MAXC); send('buy', { ...base, sol: +dInv.toFixed(6), clicked: !!k, t: k ? k.t : undefined }); }
    // several sell clicks for one box change: one sell per click, the SOL split by their % (each % is of what was left)
    if (dSold > 0) {
      const all = clicks.filter(k => k.side === 'sell' && !k.used && Date.now() - k.t < MAXC);
      // how many of those clicks does this change explain? compare with what each % of the holding was worth
      let ks = all;
      if (all.length > 1 && st.prevHold > 0) {
        let left = st.prevHold, best = 1, bestErr = Infinity, cum = 0;
        all.forEach((k, i) => { const v = left * Math.min(100, k.pct || 0) / 100; left -= v; cum += v; const err = Math.abs(cum - dSold); if (err < bestErr) { bestErr = err; best = i + 1; } });
        ks = all.slice(0, best);
      }
      if (ks.length > 1 && ks.every(k => k.pct > 0)) {
        let left = 1; const parts = ks.map(k => { const f = left * Math.min(100, k.pct) / 100; left -= f; return f; }); const tot = parts.reduce((a, b) => a + b, 0) || 1;
        checkBlanks(); ks.forEach((k, i) => { k.used = true; send('sell', { ...base, sol: +(dSold * parts[i] / tot).toFixed(6), pct: k.pct, clicked: true, t: k.t }); });
        return;
      }
    }
    if (dSold > 0) { checkBlanks(); const k = takeClick('sell', MAXC); send('sell', { ...base, sol: +dSold.toFixed(6), pct: k ? k.pct : null, clicked: !!k, t: k ? k.t : undefined }); }
  }
  function reportLayout() {
    if (window.top !== window || !alive()) return;
    const L = layout(); lastL = L; watchPosition(L); const key = JSON.stringify([L.vw, L.vh, L.pos && L.pos.rect, L.pos && L.pos.vals, L.head, L.chart, L.mc]);
    if (key === lastSent) return; lastSent = key;
    try { chrome.runtime.sendMessage({ cmd: 'layout', layout: L }); } catch (e) {}
  }

  // is this click inside a paper-trading panel?
  function paperContext(path) {
    for (const el of path) {
      if (!(el instanceof Element)) { if (el instanceof ShadowRoot && el.host && /paper|sim|mock|reps|ghost|tradeflow|demo/i.test(el.host.tagName + ' ' + (el.host.id || '') + ' ' + (el.host.className || ''))) return true; continue; }
      const sig = `${el.id || ''} ${typeof el.className === 'string' ? el.className : ''} ${el.tagName}`;
      if (/paper|simora|mockape|reps|ghost|tradeflow|simul|demo/i.test(sig)) return true;
    }
    return false;
  }

  // (1) clicks on buy / sell buttons. composedPath() sees through shadow DOM, e.target does not.
  const clickSeen = new WeakSet();
  // a quick-amount button of the SITE ("0.3" buy, "25%" sell). Read on the press too: the site can trade on the press
  // and replace the label with a spinner before the click arrives
  function siteQuick(path, how) {
    const b = path.find(el => el instanceof Element && (el.tagName === 'BUTTON' || el.getAttribute?.('role') === 'button'));
    if (!b) return false;
    const txt = (b.innerText || b.textContent || '').trim().slice(0, 80);
    const qb = txt.match(/^(\d*\.?\d+)\s*(sol)?$/i), qs = txt.match(/^(\d{1,3})\s*%$/);
    const now = Date.now();
    if (how === 'click') { const k = clicks.find(k => k.el === b && k.down && !k.clickSeen && now - k.t < 1500); if (k) { k.clickSeen = true; return true; } }
    if (!txt) return false;
    // a % button counts as a sell preset when it sits in a row of % buttons (10% 25% 50% 100%, or 1% 3% 5% 10%),
    // so a lone slippage "1%" toggle is not taken for a sell
    const pctRow = qs && b.parentElement && [...b.parentElement.querySelectorAll('button, [role="button"]')].filter(x => /^\s*\d{1,3}\s*%\s*$/.test(x.innerText || x.textContent || '')).length >= 3;
    if (!(qb || (qs && (+qs[1] >= 5 || pctRow)))) return false;
    clicks.push({ side: qb ? 'buy' : 'sell', sol: qb ? +qb[1] : null, pct: qs ? +qs[1] : null, t: now, el: b, down: how === 'down' }); if (clicks.length > 20) clicks.shift();
    boxPref = 'site'; return true;
  }
  function onClick(e) {
    // we listen on the page AND on shadow roots (Blanks): the same click reaches us twice, count it once
    if (clickSeen.has(e)) return; clickSeen.add(e);
    if (blanksPress(e.composedPath ? e.composedPath() : [e.target], 'click')) return;   // Blanks chip: handled by the Blanks engine
    const path = e.composedPath ? e.composedPath() : [e.target];
    // quick-amount buttons of the site (Terminal presets): "0.1" = buy that much, "25%" = sell that share
    if (siteQuick(path, 'click')) return;
    const b = path.find(el => el instanceof Element && (el.tagName === 'BUTTON' || el.getAttribute?.('role') === 'button'));
    if (!b) return;
    const txt = (b.innerText || b.textContent || '').trim().slice(0, 80);
    if (!txt) return;
    if (/^(buy|sell)$/i.test(txt)) return;      // Buy / Sell tab switches, not a trade
    let side = null;
    if (/^(quick\s*|paper\s*|instant\s*)?buy\b/i.test(txt) || /\bbuy\s+\$?[A-Z0-9]/i.test(txt) || /^ape\b/i.test(txt)) side = 'buy';
    else if (/^(quick\s*|paper\s*|instant\s*)?sell\b/i.test(txt) || /\bsell\s+\d/i.test(txt) || /^(dump|close)\b/i.test(txt)) side = 'sell';
    if (!side) return;
    const box = b.closest('form, [class*="panel"], [class*="Panel"], [class*="trade"], [class*="Trade"], [class*="paper"], [class*="Paper"]') || b.parentElement;
    const active = box && box.querySelector('[aria-pressed="true"], [data-state="active"], [class*="selected"], [class*="active"]');
    const near = (active?.innerText || '') + ' ' + txt;
    const input = box && box.querySelector('input[type="text"], input[type="number"], input[inputmode="decimal"]');
    const sol = solIn(near) ?? (side === 'buy' ? num(input?.value) : null);
    const pct = side === 'sell' ? (pctIn(near) ?? null) : null;
    pending = { side, sol, pct, t: Date.now(), paper: paperContext(path) || PAPER.test(near) };
  }

  // (2) success toasts
  const OK = /(transaction|tx|order|swap|trade|buy|sell|position)?\s*(confirmed|success(ful)?|completed|filled|landed|executed)|\b(bought|sold)\b|\bpaper\s+fill\b|\bBuy\s*\S+\s*for\s*[\d.,]+|\bSell\s*\d{1,3}(\.\d+)?\s*%/i;
  const FAIL = /(fail|error|revert|insufficient|rejected|expired|cancel|not enough|order created|price alert|attempting)/i;
  const seen = new WeakSet();        // nodes already handled
  const lastText = new WeakMap(), shown = new Set();
  // once a notification is gone (emptied or hidden), the same text can count again
  setInterval(() => { for (const el of shown) { const r = el.getBoundingClientRect(); if (!el.isConnected || !(el.textContent || '').trim() || r.width < 2 || r.height < 2 || getComputedStyle(el).opacity === '0') { lastText.delete(el); shown.delete(el); } } }, 250);    // toast -> text we handled (Blanks reuses one toast for the next trade)

  function inspect(node) {
    if (!(node instanceof HTMLElement)) return;
    const br = blanksRoot();
    if (br && node.getRootNode() === br) { blanksTick(); return; }   // Blanks' own notification: its engine handles it (paper trades come from its chips only)
    // anything else is the SITE's notification: a real trade, even with Blanks installed
    const raw = node.textContent || '';
    if (raw.length > 400 || !OK.test(raw)) return;                       // cheap check first (no layout)
    if (node.closest('button, [role="button"], input, label')) return;  // a button label is not a fill
    const txt = (node.innerText || raw).trim();
    if (!txt || txt.length > 260 || !OK.test(txt) || FAIL.test(txt)) return;
    const toastish = node.closest('[role="status"], [role="alert"], [class*="toast"], [class*="Toast"], [class*="notif"], [class*="Notif"], [class*="snack"], [data-sonner-toast], ol[data-sonner-toaster] li') || (txt.length < 140 ? node : null);
    if (!toastish) return;
    const t = (toastish.innerText || toastish.textContent || txt).replace(/\s+/g, ' ').trim();
    const key = t.replace(/\(\d+s\)/, '');
    // Blanks reuses one notification: the same text again is a NEW trade if you clicked again for it (two 0.2 buys in a row)
    const sideNow = B_BUY.test(t) ? 'buy' : B_SELL.test(t) ? 'sell' : null;
    const freshClick = sideNow && clicks.some(k => k.side === sideNow && !k.toasted && Date.now() - k.t < 6000);
    if (lastText.get(toastish) === key && !freshClick) return;
    lastText.set(toastish, key); shown.add(toastish);
    const bb = t.match(B_BUY), bs = t.match(B_SELL);
    if (bb || bs) {   // Terminal-style toast (Blanks copies it): side, amount and token are in the text
      checkBlanks();
      // dated to its click, WITHOUT using it up: the position box change of the same trade needs that click too
      // (taking it here made the box grab the next trade's click: late texts, swapped amounts on quick trades)
      const k = toastClick(bb ? 'buy' : 'sell', 12000);
      const pp = PAPER.test(t) || (node.getRootNode() instanceof ShadowRoot && paperContext([node.getRootNode()]));
      if (bb) send('buy', { sol: num(bb[2]), token: bb[1].toUpperCase(), paper: pp, blanks: false, site: !pp, t: k ? k.t : undefined, clicked: !!k });
      else send('sell', { pct: num(bs[1]), token: bs[2].toUpperCase(), sol: null, paper: pp, blanks: false, site: !pp, t: k ? k.t : undefined, clicked: !!k });
      pending = null; return;
    }
    let side = /\bsold\b|\bsell/i.test(t) ? 'sell' : /\bbought\b|\bbuy|\baped\b/i.test(t) ? 'buy' : null;
    const fresh = pending && Date.now() - pending.t < 25000 ? pending : null;
    // a generic "bought / sold" notification with no trade of yours just before (no buy/sell click, no quick-amount click, no hotkey)
    // is someone else's trade: tracked wallets, the live trades feed, KOL alerts. Not yours.
    if (!fresh && !clicks.some(k => Date.now() - k.t < 25000)) return;
    if (!side && fresh) side = fresh.side;
    if (!side) return;
    const root = node.getRootNode();
    checkBlanks();
    const paper = PAPER.test(t) || !!fresh?.paper || (root instanceof ShadowRoot && paperContext([root]));
    // dated to the click that made it (the notification shows up a moment later)
    const kc = toastClick(side, 12000);
    send(side, { sol: solIn(t) ?? fresh?.sol ?? null, pct: side === 'sell' ? (pctIn(t) ?? fresh?.pct ?? kc?.pct ?? null) : null, mc: mcIn(t), paper, blanks: false, site: !paper, t: kc ? kc.t : (fresh && Date.now() - fresh.t < 4000 ? fresh.t : undefined), clicked: !!kc });
    if (fresh && fresh.side === side) pending = null;
  }

  // observe a root (document, shadow root) for new nodes; returns false if already watched
  const watched = new WeakSet();
  function watch(root) {
    if (!root || watched.has(root)) return;
    watched.add(root);
    if (root instanceof ShadowRoot) roots.push(root);
    if (root !== document) root.addEventListener('click', onClick, true);
    new MutationObserver((muts) => {
      for (const m of muts) {
        if (m.type === 'characterData') { if (OK.test(m.target.data || '') && m.target.parentElement) inspect(m.target.parentElement); continue; }  // Axiom edits its toast in place
        for (const n of m.addedNodes) {
          if (n.nodeType === 1) { inspect(n); n.querySelectorAll?.('[role="status"], [role="alert"], [class*="toast"], [class*="Toast"], [class*="notif"], [class*="Notif"], [data-sonner-toast]').forEach(inspect); findShadows(n); }
          else if (n.nodeType === 3 && n.parentElement) inspect(n.parentElement);
        }
      }
    }).observe(root, { childList: true, subtree: true, characterData: true });
  }

  // shadow roots: chrome.dom.openOrClosedShadowRoot also reaches closed roots from a content script
  function rootOf(el) { try { return chrome.dom?.openOrClosedShadowRoot ? chrome.dom.openOrClosedShadowRoot(el) : el.shadowRoot; } catch (e) { return el.shadowRoot; } }
  function findShadows(start) {
    const walker = document.createTreeWalker(start, NodeFilter.SHOW_ELEMENT);
    let el = start.nodeType === 1 ? start : walker.nextNode(), n = 0;
    while (el && n++ < 20000) { const sr = rootOf(el); if (sr && !watched.has(sr)) { watch(sr); findShadows(sr); } el = walker.nextNode(); }
  }

  // Blanks hotkeys on Axiom: hold Space + Q W E R buys, Space + A S D F sells, G sells the initials (by key position)
  let space = false;
  window.addEventListener('keydown', (e) => {
    if (e.code === 'Space') { space = true; return; }
    if (!space || !AXIOM) return;
    const tag = (e.target && e.target.tagName) || ''; if (/INPUT|TEXTAREA/.test(tag)) return;
    if (['KeyQ', 'KeyW', 'KeyE', 'KeyR'].includes(e.code)) pending = { side: 'buy', sol: null, pct: null, t: Date.now(), paper: blanksOn };
    if (['KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyG'].includes(e.code)) pending = { side: 'sell', sol: null, pct: null, t: Date.now(), paper: blanksOn };
  }, true);
  window.addEventListener('keyup', (e) => { if (e.code === 'Space') space = false; }, true);
  window.addEventListener('keydown', (e) => { const tag = (e.target && e.target.tagName) || ''; if (!/INPUT|TEXTAREA/.test(tag) && !e.repeat) BL.key = Date.now(); }, true);
  window.addEventListener('pointerdown', (e) => {
    const h = document.getElementById('papr-host'), path = e.composedPath();
    if (h && path.includes(h)) { BL.ptr = Date.now(); if (e.button === 0 && e.isTrusted) blanksPress(path, 'down'); return; }
    if (e.button === 0 && e.isTrusted) siteQuick(path, 'down');   // the site's own quick buttons: a real trade may start on the press
  }, true);
  window.addEventListener('click', onClick, true);   // window capture runs before page and extension handlers

  const boot = () => { checkBlanks(); watch(document); findShadows(document.documentElement); setInterval(checkBlanks, 5000); setInterval(reportLayout, 400); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true }); else boot();
  // panels injected later by other extensions
  setInterval(() => document.documentElement && findShadows(document.documentElement), 3000);
})();
