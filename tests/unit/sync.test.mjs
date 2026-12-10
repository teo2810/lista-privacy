import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { generateSecret, deriveKeys, b64uEncode } from '../../src/crypto.js';
import { Clock, opAdd, opDone, opDelete, visibleItems } from '../../src/merge.js';
import { syncOnce, recordVersion, COMPACT_AFTER } from '../../src/sync.js';
import { openStore, newListRecord } from '../../src/store.js';

// Relay finto in memoria, stessa API del Worker.
function fakeRelay() {
  const rooms = new Map();
  const seen = [];
  const fetchFn = async (url, init = {}) => {
    const u = new URL(url);
    seen.push({ url: String(url), method: init.method, body: init.body });
    const room = rooms.get(u.pathname) || { rows: [], seq: 0 };
    rooms.set(u.pathname, room);
    if (init.method === 'POST') {
      const compact = u.searchParams.get('compact');
      if (compact !== null) room.rows = room.rows.filter(r => r.seq > Number(compact));
      room.rows.push({ seq: ++room.seq, data: Buffer.from(init.body) });
      return new Response(JSON.stringify({ seq: room.seq }), { status: 200 });
    }
    const since = Number(u.searchParams.get('since') || 0);
    return new Response(JSON.stringify({
      blobs: room.rows.filter(r => r.seq > since).map(r => ({ seq: r.seq, data: r.data.toString('base64') })), last: room.seq }));
  };
  return { fetchFn, rooms, seen };
}

async function device(name, secret, relay) {
  const { key, roomId } = await deriveKeys(secret);
  let list = newListRecord({ id: roomId, secret: b64uEncode(secret) });
  const clock = new Clock(name);
  const api = {
    clock, key, roomId,
    get list() { return list; },
    mutate(fn) { const r = fn(list.state, clock); list = { ...list, state: r.state, dirty: { ...list.dirty, [r.record.id]: recordVersion(r.record) } }; },
    sync: () => syncOnce({ relay: 'https://relay.test', roomId, key, fetchFn: relay.fetchFn, getList: () => list, commit: fn => { list = fn(list); }, observe: t => clock.observe(t) }),
    items: () => visibleItems(list.state),
  };
  return api;
}

test('due device convergono via relay (add/check/delete) e il relay vede solo ciphertext', async () => {
  const relay = fakeRelay();
  const secret = generateSecret();
  const A = await device('aaaaaaaa', secret, relay), B = await device('bbbbbbbb', secret, relay);
  A.mutate((s, c) => opAdd(s, c, 'i1', 'Latte-SEGRETO'));
  A.mutate((s, c) => opAdd(s, c, 'i2', 'Pane-SEGRETO'));
  await A.sync();
  await B.sync();
  assert.deepEqual(B.items().map(i => i.text), ['Latte-SEGRETO', 'Pane-SEGRETO']);
  B.mutate((s, c) => opDone(s, c, 'i1', true));
  B.mutate((s, c) => opDelete(s, c, 'i2'));
  await B.sync();
  await A.sync();
  assert.deepEqual(A.items(), [{ id: 'i1', text: 'Latte-SEGRETO', done: true }]);
  assert.deepEqual(A.items(), B.items());
  assert.deepEqual(Object.keys(A.list.dirty), []);
  // il relay non vede il testo ne' la chiave
  const everything = JSON.stringify(relay.seen.map(s => [s.url, s.body ? Buffer.from(s.body).toString('latin1') : '']));
  for (const bad of ['SEGRETO', b64uEncode(secret), 'k1.']) assert.ok(!everything.includes(bad), bad);
  for (const row of relay.rooms.values().next().value.rows) assert.ok(!row.data.includes('SEGRETO'));
});

test('modifiche offline concorrenti: convergenza dopo il sync, ordine indifferente', async () => {
  const relay = fakeRelay();
  const secret = generateSecret();
  const A = await device('aaaaaaaa', secret, relay), B = await device('bbbbbbbb', secret, relay);
  A.mutate((s, c) => opAdd(s, c, 'i1', 'uno'));
  await A.sync(); await B.sync();
  A.mutate((s, c) => opAdd(s, c, 'i2', 'solo A'));
  B.mutate((s, c) => opAdd(s, c, 'i3', 'solo B'));
  B.mutate((s, c) => opDone(s, c, 'i1', true));
  await B.sync(); await A.sync(); await B.sync();
  assert.deepEqual(A.items(), B.items());
  assert.equal(A.items().length, 3);
  assert.equal(A.items().find(i => i.id === 'i1').done, true);
});

test('blob di altre chiavi/corrotti nel room vengono ignorati senza rompere il sync', async () => {
  const relay = fakeRelay();
  const secret = generateSecret();
  const A = await device('aaaaaaaa', secret, relay);
  const intruder = await device('cccccccc', generateSecret(), relay);
  A.mutate((s, c) => opAdd(s, c, 'i1', 'ok'));
  await A.sync();
  const room = relay.rooms.values().next().value;
  room.rows.push({ seq: ++room.seq, data: Buffer.alloc(40, 7) });
  intruder.mutate((s, c) => opAdd(s, c, 'x', 'intruso'));
  await syncOnce({ relay: 'https://relay.test', roomId: A.roomId, key: intruder.key, fetchFn: relay.fetchFn, getList: () => intruder.list, commit: fn => { intruder.list; }, observe() {} }).catch(() => {});
  const B = await device('bbbbbbbb', secret, relay);
  await B.sync();
  assert.deepEqual(B.items().map(i => i.text), ['ok']);
});

test('errore di rete: i record restano dirty e vengono inviati al prossimo sync', async () => {
  const relay = fakeRelay();
  const secret = generateSecret();
  const A = await device('aaaaaaaa', secret, relay);
  A.mutate((s, c) => opAdd(s, c, 'i1', 'offline'));
  const real = relay.fetchFn;
  relay.fetchFn = async () => { throw new TypeError('network'); };
  await assert.rejects(A.sync());
  assert.deepEqual(Object.keys(A.list.dirty), ['i1']);
  relay.fetchFn = real;
  await A.sync();
  assert.deepEqual(Object.keys(A.list.dirty), []);
});

test('compattazione: dopo molti delta il relay tiene un solo snapshot e un nuovo device ricostruisce lo stato', async () => {
  const relay = fakeRelay();
  const secret = generateSecret();
  const A = await device('aaaaaaaa', secret, relay);
  for (let i = 0; i < COMPACT_AFTER + 5; i++) { A.mutate((s, c) => opAdd(s, c, 'i' + String(i).padStart(3, '0'), 'v' + i)); await A.sync(); }
  await A.sync();
  const room = relay.rooms.values().next().value;
  assert.ok(room.rows.length < 10, 'righe sul relay: ' + room.rows.length);
  const B = await device('bbbbbbbb', secret, relay);
  await B.sync();
  assert.equal(B.items().length, COMPACT_AFTER + 5);
});

test('IndexedDB: persistenza di liste e meta', async () => {
  const s = await openStore();
  await s.setMeta('device', 'abcd1234');
  const l = newListRecord({ id: 'r'.repeat(32), secret: 'xx', title: 'Spesa' });
  await s.putList({ ...l, state: { a: { id: 'a', f: {} } } });
  s.close();
  const s2 = await openStore();
  assert.equal(await s2.getMeta('device'), 'abcd1234');
  const lists = await s2.listLists();
  assert.equal(lists.length, 1);
  assert.equal(lists[0].title, 'Spesa');
  await s2.deleteList(lists[0].id);
  assert.equal((await s2.listLists()).length, 0);
});
