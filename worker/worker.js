// Relay Cloudflare Worker + Durable Object (SQLite, disponibile nel piano free).
// Vede SOLO: room id casuale (derivato dal segreto, irreversibile) e blob opachi cifrati AES-GCM lato client.
// Non riceve mai la chiave ne' testo in chiaro. Nessun timestamp, IP o altro metadato viene salvato.
//
// API
//   GET  /health
//   GET  /r/<room>?since=N     -> { blobs:[{seq, data(base64)}], last }
//   POST /r/<room>             body = blob binario -> { seq }
//   POST /r/<room>?compact=N   body = blob snapshot; elimina i blob con seq<=N e inserisce lo snapshot -> { seq }

const MAX_BLOB = 64 * 1024;
const MAX_ROWS = 2000;
const MIN_BLOB = 1 + 12 + 16; // versione + IV + tag GCM
const ROOM_RE = /^[0-9a-f]{32}$/;

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '86400',
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...CORS },
  });
}

function b64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const url = new URL(request.url);
    if (url.pathname === '/health') return json({ ok: true });
    const m = /^\/r\/([^/]+)\/?$/.exec(url.pathname);
    if (!m || !ROOM_RE.test(m[1])) return json({ error: 'not_found' }, 404);
    if (request.method !== 'GET' && request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    const stub = env.ROOM.get(env.ROOM.idFromName(m[1]));
    const res = await stub.fetch(request);
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
    return new Response(res.body, { status: res.status, headers });
  },
};

export class Room {
  constructor(ctx) {
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS blobs (seq INTEGER PRIMARY KEY AUTOINCREMENT, data BLOB NOT NULL)');
  }

  last() {
    const r = this.sql.exec('SELECT seq FROM blobs ORDER BY seq DESC LIMIT 1').toArray();
    if (r.length) return r[0].seq;
    const s = this.sql.exec("SELECT seq FROM sqlite_sequence WHERE name='blobs'").toArray();
    return s.length ? s[0].seq : 0;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'GET') {
      const since = Math.max(0, parseInt(url.searchParams.get('since') || '0', 10) || 0);
      const rows = this.sql.exec('SELECT seq, data FROM blobs WHERE seq > ? ORDER BY seq LIMIT 200', since).toArray();
      return json({ blobs: rows.map(r => ({ seq: r.seq, data: b64(r.data) })), last: this.last() });
    }
    const body = await request.arrayBuffer();
    if (body.byteLength > MAX_BLOB) return json({ error: 'too_large' }, 413);
    if (body.byteLength < MIN_BLOB || new Uint8Array(body)[0] !== 1) return json({ error: 'bad_blob' }, 400);
    const compact = url.searchParams.get('compact');
    if (compact !== null) {
      const upTo = parseInt(compact, 10);
      if (!Number.isInteger(upTo) || upTo < 0 || upTo > this.last()) return json({ error: 'bad_compact' }, 400);
      this.sql.exec('DELETE FROM blobs WHERE seq <= ?', upTo);
    } else {
      const n = this.sql.exec('SELECT COUNT(*) AS n FROM blobs').one().n;
      if (n >= MAX_ROWS) return json({ error: 'room_full' }, 413);
    }
    this.sql.exec('INSERT INTO blobs (data) VALUES (?)', body);
    return json({ seq: this.last() });
  }
}
