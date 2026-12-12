// Tiny IndexedDB store shared by the offscreen recorder and the editor (same extension origin).
// segments: the rolling recording (last 10 minutes). projects + pfiles: your saved edits, kept on this computer
// (and, with cloud save on, copied to your editz.fun account by lib/cloud.js).
const DB_NAME = 'editz', VER = 2;

let conn = null;
export function openDB() {
  if (conn) return conn;
  conn = new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, VER);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains('segments')) db.createObjectStore('segments', { keyPath: 'id', autoIncrement: true }).createIndex('start', 'start');
      if (!db.objectStoreNames.contains('projects')) db.createObjectStore('projects', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('pfiles')) db.createObjectStore('pfiles', { keyPath: 'key' });
    };
    r.onsuccess = () => { const db = r.result; db.onversionchange = () => { db.close(); conn = null; }; res(db); };
    r.onerror = () => { conn = null; rej(r.error); };
    r.onblocked = () => {};
  });
  return conn;
}

const tx = (db, store, mode, fn) => new Promise((res, rej) => {
  const t = db.transaction(store, mode); const s = t.objectStore(store);
  const out = fn(s); t.oncomplete = () => res(out && out.result !== undefined ? out.result : out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
});
const all = (db, store) => new Promise((res, rej) => { const r = db.transaction(store).objectStore(store).getAll(); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export async function addSegment(seg) { const db = await openDB(); return tx(db, 'segments', 'readwrite', s => s.add(seg)); }

export async function allSegments() {
  const db = await openDB();
  return new Promise((res, rej) => {
    const r = db.transaction('segments').objectStore('segments').index('start').getAll();
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}

// keep only segments newer than `keepMs` (saved edits keep their own copy in pfiles)
export async function prune(keepMs) {
  const db = await openDB(); const cutoff = Date.now() - keepMs;
  return tx(db, 'segments', 'readwrite', s => { const req = s.index('start').openCursor(IDBKeyRange.upperBound(cutoff)); req.onsuccess = () => { const c = req.result; if (c) { if (c.value.end < cutoff) c.delete(); c.continue(); } }; });
}

export async function clearAll() { const db = await openDB(); return tx(db, 'segments', 'readwrite', s => s.clear()); }

// ---- saved edits
export async function putProject(p) { const db = await openDB(); return tx(db, 'projects', 'readwrite', s => s.put(p)); }
export async function getProject(id) { const db = await openDB(); return new Promise((res, rej) => { const r = db.transaction('projects').objectStore('projects').get(id); r.onsuccess = () => res(r.result || null); r.onerror = () => rej(r.error); }); }
export async function listProjects() { const db = await openDB(); return (await all(db, 'projects')).sort((a, b) => (b.updated || 0) - (a.updated || 0)); }
export async function putFile(key, blob, meta = {}) { const db = await openDB(); return tx(db, 'pfiles', 'readwrite', s => s.put({ key, blob, ...meta })); }
export async function getFile(key) { const db = await openDB(); return new Promise((res, rej) => { const r = db.transaction('pfiles').objectStore('pfiles').get(key); r.onsuccess = () => res(r.result || null); r.onerror = () => rej(r.error); }); }
export async function deleteProject(id) {
  const db = await openDB();
  await tx(db, 'projects', 'readwrite', s => s.delete(id));
  return tx(db, 'pfiles', 'readwrite', s => s.delete(IDBKeyRange.bound(id + '/', id + '/￿')));
}
