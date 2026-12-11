// Tiny IndexedDB store shared by the offscreen recorder and the editor (same extension origin).
// Nothing ever leaves the computer: no network calls anywhere in the extension.
const DB_NAME = 'editz', VER = 1;

export function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, VER);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains('segments')) db.createObjectStore('segments', { keyPath: 'id', autoIncrement: true }).createIndex('start', 'start');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

const tx = (db, mode, fn) => new Promise((res, rej) => {
  const t = db.transaction('segments', mode); const s = t.objectStore('segments');
  const out = fn(s); t.oncomplete = () => res(out && out.result !== undefined ? out.result : out); t.onerror = () => rej(t.error);
});

export async function addSegment(seg) { const db = await openDB(); return tx(db, 'readwrite', s => s.add(seg)); }

export async function allSegments() {
  const db = await openDB();
  return new Promise((res, rej) => {
    const r = db.transaction('segments').objectStore('segments').index('start').getAll();
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}

// keep only segments newer than `keepMs`
export async function prune(keepMs) {
  const db = await openDB(); const cutoff = Date.now() - keepMs;
  return tx(db, 'readwrite', s => { const req = s.index('start').openCursor(IDBKeyRange.upperBound(cutoff)); req.onsuccess = () => { const c = req.result; if (c) { if (c.value.end < cutoff) c.delete(); c.continue(); } }; });
}

export async function clearAll() { const db = await openDB(); return tx(db, 'readwrite', s => s.clear()); }
