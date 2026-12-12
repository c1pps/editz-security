// Cloud save of your edits on your editz.fun account (editz.fun/account), used by the editor page.
// Only when signed in in the extension with "Save my edits, clips and trades" on. What goes up: the edit
// (timeline, texts, styles), the recording segments the edit uses, your music / sounds / PnL card, a thumbnail and
// the clips you export. Files go to your own private folder; the server checks the space left (see 004_cloud.sql).
const ask = (m) => window.__editzAcct ? Promise.resolve(window.__editzAcct(m)) : chrome.runtime.sendMessage(m);   // __editzAcct: the test harness only

// { on, url, key, token } when cloud save can run, else { on:false, reason }
export async function cloudInfo() {
  try { const c = await ask({ cmd: 'cloud:info' }); return c && c.on && c.url && c.token ? c : { on: false, reason: (c && c.reason) || 'off' }; }
  catch (e) { return { on: false, reason: 'offline' }; }
}
const H = (c, extra = {}) => ({ apikey: c.key, Authorization: 'Bearer ' + c.token, ...extra });

async function rpc(c, name, body) {
  const r = await fetch(`${c.url}/rest/v1/rpc/${name}`, { method: 'POST', headers: H(c, { 'Content-Type': 'application/json' }), body: JSON.stringify(body) });
  if (r.status === 404) throw Object.assign(new Error('The editz.fun server is not updated yet'), { missing: true });
  if (!r.ok) throw new Error('Cloud save failed (' + r.status + ')');
  return r.json();
}

// upload with progress (fetch has none)
function put(c, path, blob, onp) {
  return new Promise((res, rej) => {
    const x = new XMLHttpRequest();
    x.open('POST', `${c.url}/storage/v1/object/media/${path}`);
    for (const [k, v] of Object.entries(H(c, { 'x-upsert': 'true', 'Content-Type': (blob.type || 'application/octet-stream').split(';')[0] }))) x.setRequestHeader(k, v);
    if (onp) x.upload.onprogress = (e) => { if (e.lengthComputable) onp(e.loaded / e.total); };
    x.onload = () => (x.status >= 200 && x.status < 300) ? res(true) : rej(Object.assign(new Error('Upload failed (' + x.status + ')'), { status: x.status, body: x.responseText }));
    x.onerror = () => rej(new Error('Upload failed (network)'));
    x.send(blob);
  });
}

export async function saveState(c, id, title, coin, state) {
  const v = await rpc(c, 'project_save', { p_id: id, p_title: title || null, p_coin: coin || null, p_state: state });
  if (!v || !v.ok) throw new Error((v && v.reason) === 'signin' ? 'Signed out' : 'Cloud save refused (' + ((v && v.reason) || '?') + ')');
  return v;
}

// one file of an edit; a file already on the account with the same size is skipped (segments never change)
export async function uploadFile(c, project, kind, name, blob, meta, onp) {
  const s = await rpc(c, 'file_slot', { p_project: project, p_kind: kind, p_name: name, p_size: blob.size, p_meta: meta || null });
  if (!s || !s.ok) return { ok: false, reason: (s && s.reason) || 'refused', used: s && s.used, quota: s && s.quota };
  if (s.exists) return { ok: true, skipped: true, path: s.path };
  try { await put(c, s.path, blob, onp); }
  catch (e) { if (e.status === 413 || /too large|maximum allowed size/i.test(e.body || '')) return { ok: false, reason: 'toolarge' }; throw e; }   // above the server's file size limit
  const d = await rpc(c, 'file_done', { p_id: s.id });
  return { ok: !!(d && d.ok), path: s.path, used: s.used, quota: s.quota };
}

export async function listCloud(c) {
  const r = await fetch(`${c.url}/rest/v1/projects?select=id,title,coin,size,status,updated_at&order=updated_at.desc&limit=100`, { headers: H(c) });
  if (!r.ok) return [];
  return r.json();
}

// a saved edit from the account: its state, and every file it has
export async function loadCloud(c, id, onp) {
  const r = await fetch(`${c.url}/rest/v1/projects?id=eq.${encodeURIComponent(id)}&select=id,title,coin,state,updated_at`, { headers: H(c) });
  const row = r.ok ? (await r.json())[0] : null;
  if (!row || !row.state) return null;
  const f = await fetch(`${c.url}/rest/v1/files?project_id=eq.${encodeURIComponent(id)}&status=eq.ready&select=kind,name,path,size,meta`, { headers: H(c) });
  const files = f.ok ? await f.json() : [];
  const total = files.filter(x => x.kind !== 'clip').reduce((a, x) => a + x.size, 0) || 1; let got = 0;
  const out = {};
  for (const x of files) {
    if (x.kind === 'clip' || x.kind === 'thumb') continue;
    const g = await fetch(`${c.url}/storage/v1/object/authenticated/media/${x.path}`, { headers: H(c) });
    if (!g.ok) continue;
    out[x.name] = await g.blob(); got += x.size; if (onp) onp(got / total);
  }
  return { row, files: out };
}
