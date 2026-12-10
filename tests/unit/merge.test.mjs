import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Clock, applyRecords, mergeStates, opAdd, opDone, opDelete, opText, opTitle, visibleItems, getTitle, newItemId, sanitizeRecord,
} from '../../src/merge.js';

const dev = (name, t0 = 1000) => { let now = t0; const c = new Clock(name, () => now); c.advance = d => { now += d; }; return c; };

test('LWW per campo: due device modificano campi diversi dello stesso item => entrambi vincono', () => {
  const A = dev('aaaaaaaa'), B = dev('bbbbbbbb');
  const base = opAdd({}, A, 'i1', 'latte');
  const sa = opDone(base.state, A, 'i1', true).state;
  const sb = opText(base.state, B, 'i1', 'latte intero').state;
  const m1 = mergeStates(sa, sb), m2 = mergeStates(sb, sa);
  assert.deepEqual(m1, m2);
  assert.deepEqual(visibleItems(m1), [{ id: 'i1', text: 'latte intero', done: true }]);
});

test('stesso campo concorrente: vince il timestamp piu alto, a parita di tempo il device id (deterministico)', () => {
  const A = dev('aaaaaaaa', 5000), B = dev('bbbbbbbb', 5000);
  const base = opAdd({}, A, 'i1', 'x').state;
  const sa = opText(base, A, 'i1', 'da A').state;
  const sb = opText(base, B, 'i1', 'da B').state;
  assert.equal(visibleItems(mergeStates(sa, sb))[0].text, visibleItems(mergeStates(sb, sa))[0].text);
  B.advance(10);
  const sb2 = opText(base, B, 'i1', 'da B dopo').state;
  assert.equal(visibleItems(mergeStates(sa, sb2))[0].text, 'da B dopo');
});

test('tombstone: la cancellazione vince su modifiche precedenti e non resuscita', () => {
  const A = dev('aaaaaaaa'), B = dev('bbbbbbbb');
  const base = opAdd({}, A, 'i1', 'pane').state;
  B.advance(5);
  const del = opDelete(base, B, 'i1');
  A.advance(1);
  const edit = opText(base, A, 'i1', 'pane integrale').state;     // piu' vecchia della delete
  const m = mergeStates(edit, del.state);
  assert.deepEqual(visibleItems(m), []);
  assert.deepEqual(visibleItems(applyRecords(m, [base.i1])), []); // rivedere il record vecchio non lo resuscita
});

test('delete arriva prima dell add (ordine invertito): item resta nascosto', () => {
  const A = dev('aaaaaaaa'), B = dev('bbbbbbbb');
  const add = opAdd({}, A, 'i1', 'uova');
  B.observe(add.record.f.del.t); // B ha visto l add prima di cancellare
  const del = opDelete(add.state, B, 'i1');
  let s = applyRecords({}, [del.record]);
  assert.deepEqual(visibleItems(s), []);
  s = applyRecords(s, [add.record]);
  assert.deepEqual(visibleItems(s), []);
});

test('proprieta: commutativa, associativa, idempotente su sequenze casuali', () => {
  let seed = 12345;
  const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const devs = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc'].map(d => dev(d, 1000));
  for (let round = 0; round < 40; round++) {
    const records = [];
    const states = devs.map(() => ({}));
    for (let i = 0; i < 30; i++) {
      const di = rnd(3), c = devs[di];
      c.advance(rnd(3));
      const id = 'i' + rnd(5);
      const op = rnd(4);
      const r = op === 0 ? opAdd(states[di], c, id, 't' + rnd(9)) : op === 1 ? opDone(states[di], c, id, !!rnd(2))
        : op === 2 ? opText(states[di], c, id, 't' + rnd(9)) : opDelete(states[di], c, id);
      states[di] = r.state;
      records.push(r.record);
    }
    const shuffled = [...records].sort(() => rnd(3) - 1);
    const s1 = applyRecords({}, records);
    const s2 = applyRecords({}, shuffled);
    const s3 = applyRecords(applyRecords({}, records), records);                 // idempotente
    const half = applyRecords(applyRecords({}, records.slice(0, 15)), records.slice(15));
    const merged = states.reduce((acc, s) => mergeStates(acc, s), {});
    assert.deepEqual(s1, s2);
    assert.deepEqual(s1, s3);
    assert.deepEqual(s1, half);
    assert.deepEqual(s1, merged);
  }
});

test('Clock: monotono, observe fa avanzare oltre il tempo remoto', () => {
  let now = 100;
  const c = new Clock('aaaaaaaa', () => now);
  const t1 = c.tick(), t2 = c.tick();
  assert.ok(t2 > t1);
  const remote = new Clock('bbbbbbbb', () => 9999).tick();
  c.observe(remote);
  assert.ok(c.tick() > remote);
  now = 0; // orologio che torna indietro
  const t3 = c.tick();
  assert.ok(t3 > t2);
});

test('titolo lista come record riservato; sanificazione di input ostili', () => {
  const A = dev('aaaaaaaa');
  const s = opTitle({}, A, 'Spesa').state;
  assert.equal(getTitle(s), 'Spesa');
  assert.deepEqual(visibleItems(s), []);
  assert.equal(sanitizeRecord(null), null);
  assert.equal(sanitizeRecord({ id: 'x', f: { text: { v: 'a', t: 'malformato' } } }), null);
  assert.equal(sanitizeRecord({ id: 'x', f: { evil: { v: 1, t: '000000000001000-0000-aaaaaaaa' } } }), null);
  const long = sanitizeRecord({ id: 'x', f: { text: { v: 'a'.repeat(9999), t: '000000000001000-0000-aaaaaaaa' } } });
  assert.equal(long.f.text.v.length, 500);
});

test('newItemId: ordinabile per tempo di creazione, unico', () => {
  const a = newItemId(1000), b = newItemId(2000);
  assert.ok(a < b);
  assert.notEqual(newItemId(1000), newItemId(1000));
});
