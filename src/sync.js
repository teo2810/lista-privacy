// Sync a delta cifrati col relay. Il relay vede solo blob opachi.
// push: record "sporchi" -> un blob cifrato; pull: blob con seq > cursore -> decifra -> merge deterministico.

import { encryptJson, decryptJson, b64uEncode } from './crypto.js';
import { applyRecords, allRecords, sanitizeRecord } from './merge.js';

export const PUSH_CHUNK = 100;
export const COMPACT_AFTER = 100;       // blob noti prima di compattare
export const SNAPSHOT_MAX_BYTES = 48 * 1024;

export function recordVersion(rec) {
  return Object.values(rec.f).reduce((m, c) => (c.t > m ? c.t : m), '');
}

function fromB64(s) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function http(fetchFn, url, init, timeoutMs = 15000) {
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, { ...init, signal: ctl.signal, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (!res.ok) { const e = new Error('Relay HTTP ' + res.status); e.status = res.status; throw e; }
    return res;
  } finally { clearTimeout(to); }
}

/**
 * @param ctx { relay, roomId, key, fetchFn, getList(), commit(fn), observe(t) }
 * commit(fn): fn(list) -> list modificata (applicata e salvata dal chiamante).
 * Ritorna { pushed, pulled }.
 */
export async function syncOnce(ctx) {
  const { relay, roomId, key, fetchFn = fetch, getList, commit, observe = () => {} } = ctx;
  const root = relay.replace(/\/+$/, '') + '/r/' + roomId;
  let pushed = 0;
  let pulled = 0;

  // 1) PUSH dei record sporchi
  const start = getList();
  const dirtyIds = Object.keys(start.dirty);
  for (let i = 0; i < dirtyIds.length; i += PUSH_CHUNK) {
    const ids = dirtyIds.slice(i, i + PUSH_CHUNK);
    const recs = ids.map(id => start.state[id]).filter(Boolean);
    const versions = Object.fromEntries(recs.map(r => [r.id, recordVersion(r)]));
    if (recs.length) {
      const blob = await encryptJson(key, roomId, { v: 1, records: recs });
      await http(fetchFn, root, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: blob });
      pushed += recs.length;
    }
    commit(l => {
      const dirty = { ...l.dirty };
      for (const id of ids) if (!(id in versions) || dirty[id] === versions[id]) delete dirty[id];
      return { ...l, dirty, blobsSeen: (l.blobsSeen || 0) + (recs.length ? 1 : 0) };
    });
  }

  // 2) PULL (a pagine) + merge
  for (;;) {
    const cursor = getList().cursor || 0;
    const res = await http(fetchFn, root + '?since=' + cursor, { method: 'GET' });
    const data = await res.json();
    if (!data.blobs.length) break;
    const records = [];
    for (const b of data.blobs) {
      try {
        const msg = await decryptJson(key, roomId, fromB64(b.data));
        if (msg && Array.isArray(msg.records)) for (const r of msg.records) { const s = sanitizeRecord(r); if (s) records.push(s); }
      } catch { /* blob non nostro / corrotto: ignorato */ }
    }
    for (const r of records) for (const c of Object.values(r.f)) observe(c.t);
    const lastSeq = data.blobs[data.blobs.length - 1].seq;
    commit(l => ({ ...l, state: applyRecords(l.state, records), cursor: lastSeq, blobsSeen: (l.blobsSeen || 0) + data.blobs.length }));
    pulled += records.length;
    if (data.blobs.length < 200) break;
  }

  // 3) Compattazione opzionale (solo se tutto sincronizzato)
  const l = getList();
  if ((l.blobsSeen || 0) > COMPACT_AFTER && Object.keys(l.dirty).length === 0 && l.cursor > 0) {
    const snap = { v: 1, records: allRecords(l.state) };
    if (JSON.stringify(snap).length < SNAPSHOT_MAX_BYTES) {
      const blob = await encryptJson(key, roomId, snap);
      await http(fetchFn, root + '?compact=' + l.cursor, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: blob });
      commit(x => ({ ...x, blobsSeen: 1 }));
    }
  }
  return { pushed, pulled };
}

export { b64uEncode };
