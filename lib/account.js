// editz.fun account, inside the extension. Runs in the background worker only, so a single place
// ever refreshes the session (Supabase refresh tokens can be used once).
export const SUPA = 'https://wtzjhqvzxbylpclbkusd.supabase.co';
export const KEY = 'sb_publishable_4Ja1PnYxh1oswtGJ4jPSTA_OnvUNgVY';
export const SITE = 'https://editz.fun';
export const FREE = { clips: 3, maxH: 720, formats: ['16:9'] };

const H = (token) => ({ apikey: KEY, 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) });
const store = (o) => chrome.storage.local.set(o);
const load = async (k) => (await chrome.storage.local.get(k))[k];

function keep(s) {
  if (!s || !s.access_token) throw new Error('No session');
  const auth = { access_token: s.access_token, refresh_token: s.refresh_token, expires_at: s.expires_at || Math.floor(Date.now() / 1000) + (s.expires_in || 3600), email: (s.user && s.user.email) || s.email || null };
  return store({ auth, plan: null }).then(() => auth);
}

let refreshing = null;
export async function session() {
  const a = await load('auth'); if (!a) return null;
  if (a.expires_at - 90 > Date.now() / 1000) return a;
  if (!refreshing) refreshing = (async () => {
    const r = await fetch(`${SUPA}/auth/v1/token?grant_type=refresh_token`, { method: 'POST', headers: H(), body: JSON.stringify({ refresh_token: a.refresh_token }) });
    if (!r.ok) { if (r.status === 400 || r.status === 401) await store({ auth: null, plan: null }); return null; }
    return keep({ ...(await r.json()), email: a.email });
  })().finally(() => { refreshing = null; });
  return refreshing;
}

// Google: Chrome opens Google in a small window and hands the result back to the extension
export async function signInGoogle() {
  const redirect = chrome.identity.getRedirectURL('auth');
  const url = `${SUPA}/auth/v1/authorize?provider=google&redirect_to=${encodeURIComponent(redirect)}`;
  const back = await chrome.identity.launchWebAuthFlow({ url, interactive: true });
  const p = new URLSearchParams((back.split('#')[1] || back.split('?')[1] || ''));
  if (p.get('error')) throw new Error(p.get('error_description') || p.get('error'));
  const s = { access_token: p.get('access_token'), refresh_token: p.get('refresh_token'), expires_at: +p.get('expires_at') || undefined, expires_in: +p.get('expires_in') || 3600 };
  const u = await fetch(`${SUPA}/auth/v1/user`, { headers: H(s.access_token) }).then(r => r.json()).catch(() => ({}));
  return keep({ ...s, email: u.email });
}
// email: a 6-digit code
export async function sendCode(email) {
  const r = await fetch(`${SUPA}/auth/v1/otp`, { method: 'POST', headers: H(), body: JSON.stringify({ email, create_user: true }) });
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.msg || j.error_description || 'Could not send the code'); }
  return true;
}
export async function verifyCode(email, token) {
  const r = await fetch(`${SUPA}/auth/v1/verify`, { method: 'POST', headers: H(), body: JSON.stringify({ type: 'email', email, token }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Wrong or expired code');
  return keep(j);
}
export async function signOut() {
  const a = await load('auth');
  if (a) fetch(`${SUPA}/auth/v1/logout`, { method: 'POST', headers: H(a.access_token) }).catch(() => {});
  await store({ auth: null, plan: null });
}

async function rpc(name, body = {}) {
  const a = await session(); if (!a) return { signed_in: false };
  const r = await fetch(`${SUPA}/rest/v1/rpc/${name}`, { method: 'POST', headers: H(a.access_token), body: JSON.stringify(body) });
  if (r.status === 401) { await store({ auth: null, plan: null }); return { signed_in: false }; }
  if (r.status === 404) { const e = new Error('missing'); e.missing = true; throw e; }   // the server doesn't have this function yet
  if (!r.ok) throw new Error('Account service unreachable');
  return r.json();
}
// plan + clips left. Cached a minute; if the service can't be reached, the last known plan is used.
export async function plan(fresh = false) {
  const c = await load('plan');
  if (!fresh && c && Date.now() - c.at < 60000) return c.v;
  try { const v = await rpc('my_plan'); await store({ plan: { at: Date.now(), v } }); return v; }
  catch (e) { if (c) return { ...c.v, offline: true }; const a = await load('auth'); return { signed_in: !!a, pro: false, offline: true, email: a && a.email }; }
}
// right before an export: counts the clip (Free: 3 a month, and only in the free style the user picked)
export async function useClip(style) {
  try {
    let v; try { v = await rpc('use_clip', { p_style: style || null }); } catch (e) { if (!e.missing) throw e; v = await rpc('use_clip'); }   // older server: no style check
    await store({ plan: null }); return v;
  } catch (e) { return { ok: false, reason: 'offline' }; }
}
// the free style, picked once for good. Kept on the account (and here too, for a server without it yet)
export async function chooseStyle(style) {
  try { const v = await rpc('choose_free_style', { p_style: style }); await store({ plan: null }); return v; }
  catch (e) {
    if (e.missing) { const c = await load('freeStyle'); if (!c) await store({ freeStyle: style }); return { ok: !c || c === style, free_style: c || style, local: true }; }
    return { ok: false, reason: 'offline' };
  }
}
export async function localFreeStyle() { return (await load('freeStyle')) || null; }

// the trade log on editz.fun/account: what was traded and when (coin, buy/sell, amount, MC). Never the video.
// A trade already saved is updated (same id), so a trade corrected after the merge stays one row.
export async function saveTrades(rows) {
  try { return await rpc('save_trades', { p_trades: rows }); }
  catch (e) { return { ok: false, reason: e.missing ? 'server' : 'offline' }; }
}
