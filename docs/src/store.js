// IndexedDB: liste e meta, tutto locale. (Il dispositivo e' considerato fidato: lo stato locale non e' cifrato a riposo.)

const DB_NAME = 'liste-privacy';
const DB_VERSION = 1;

function req(r) {
  return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}

export async function openStore(idb = globalThis.indexedDB) {
  const db = await new Promise((res, rej) => {
    const o = idb.open(DB_NAME, DB_VERSION);
    o.onupgradeneeded = () => {
      const d = o.result;
      if (!d.objectStoreNames.contains('lists')) d.createObjectStore('lists', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta');
    };
    o.onsuccess = () => res(o.result);
    o.onerror = () => rej(o.error);
  });
  const tx = (store, mode = 'readonly') => db.transaction(store, mode, mode === 'readwrite' ? { durability: 'relaxed' } : undefined).objectStore(store);
  return {
    db,
    getMeta: key => req(tx('meta').get(key)),
    setMeta: (key, value) => req(tx('meta', 'readwrite').put(value, key)),
    delMeta: key => req(tx('meta', 'readwrite').delete(key)),
    listLists: () => req(tx('lists').getAll()),
    getList: id => req(tx('lists').get(id)),
    putList: list => req(tx('lists', 'readwrite').put(list)),
    deleteList: id => req(tx('lists', 'readwrite').delete(id)),
    clearAll: async () => { await req(tx('lists', 'readwrite').clear()); await req(tx('meta', 'readwrite').clear()); },
    close: () => db.close(),
  };
}

/** Nuova lista locale. 'secret' = b64url dei 32 byte; kind 'key' | 'passphrase' (con salt b64url). */
export function newListRecord({ id, secret, kind = 'key', salt = null, title = '' }) {
  return { id, secret, kind, salt, title, state: {}, cursor: 0, dirty: {}, blobsSeen: 0, created: Date.now() };
}
