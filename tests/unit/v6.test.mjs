// v6: icone monoline centralizzate, zero emoji, niente Meteo, storico routine con intervallo, liquido mai tagliato.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ICONS, SECTION_ICONS, STROKE, EMOJI_RE, iconName } from '../../src/icons.js';
import { KINDS, ADD_TYPES, demoData, buildAdd, buildExport, familyView, routineHistory, routineLast, whenLabel, agoLabel, SCREEN_COLORS } from '../../src/family.js';
import { edgesAt, liquidPath, liquidPathV } from '../../src/liquid.js';
import { opSet, Clock } from '../../src/merge.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const T = new Date(2026, 11, 10, 9, 41);
const EMOJI_G = new RegExp(EMOJI_RE.source, 'gu');
const stripComments = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/<!--[\s\S]*?-->/g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');

test('icons.js: set unico monoline (solo tratto), tutte le icone usate esistono', () => {
  assert.equal(STROKE, 1.9);
  for (const [n, els] of Object.entries(ICONS)) {
    assert.ok(els.length > 0, n);
    for (const [tag, a] of els) { assert.ok(['path', 'circle', 'rect'].includes(tag), n); assert.ok(!('fill' in a) && !('stroke-width' in a), n + ': attributi propri vietati'); }
  }
  for (const k of Object.values(KINDS)) assert.ok(ICONS[k.icon], k.icon);
  for (const t of ADD_TYPES) assert.ok(ICONS[t.icon], t.icon);
  for (const [s, v] of Object.entries(SECTION_ICONS)) { assert.ok(ICONS[v.icon], s); if (SCREEN_COLORS[s]) assert.equal(v.bg, SCREEN_COLORS[s]); }
  assert.equal(SECTION_ICONS.impostazioni.bg, '#E4DDF8');
  const d = demoData(T);
  for (const l of d.lists) for (const it of l.items) if (it.icon) assert.ok(ICONS[it.icon], it.icon);
  for (const r of d.routines) assert.ok(ICONS[r.icon], r.icon);
  assert.equal(iconName('\u{1F48A}\uFE0F', 'bell'), 'pill'); assert.equal(iconName('', 'bell'), 'bell'); assert.equal(iconName('zzz', 'note'), 'note');
});

test('zero emoji: dati, testi e sorgenti UI (commenti esclusi)', () => {
  assert.equal(EMOJI_RE.test('Spesa · Premi ＋'), false); assert.equal(EMOJI_RE.test('\u2B50'), true);
  const d = demoData(T);
  assert.deepEqual(JSON.stringify([KINDS, ADD_TYPES, d]).match(EMOJI_G), null);
  const ctx = { members: [{ name: 'Lia', color: 2 }], lists: [{ id: 'P', kind: 'premi', title: 'Premi' }], premiKids: {}, today: '2026-12-10' };
  for (const [ty, v] of [['promemoria', { name: 'A', timer: true, mins: '5' }], ['promemoria', { name: 'B' }], ['missione', { name: 'C', premi: 'P', who: 'Lia' }]])
    assert.deepEqual(JSON.stringify(buildAdd(ty, v, ctx)).match(EMOJI_G), null);
  for (const f of ['src/app.js', 'src/family.js', 'src/icons.js', 'src/dom.js', 'src/liquid.js', 'public/index.html', 'public/style.css'])
    assert.deepEqual(stripComments(readFileSync(join(root, f), 'utf8')).match(EMOJI_G), null, f);
});

test('Meteo rimosso: niente nei sorgenti UI, nell\'export né nel README', () => {
  assert.equal('meteo' in buildExport([], { familyId: 'x', meteo: true }).meta, false);
  for (const f of ['src/family.js', 'public/index.html', 'public/style.css', 'README.md']) assert.ok(!/meteo/i.test(readFileSync(join(root, f), 'utf8').split('## Storico')[0]), f);
  const app = readFileSync(join(root, 'src/app.js'), 'utf8');
  assert.deepEqual(app.split('\n').filter(l => /meteo/i.test(l)).map(l => l.trim()), ["if ((await store.getMeta('meteo')) !== undefined) await store.delMeta('meteo');   // v6: Meteo rimosso (pulizia della preferenza v5)"]);
});

test('storico: etichette ultima/trascorso/prossima, intervallo facoltativo', () => {
  const at = (d, h, m) => new Date(2026, 11, d, h, m).getTime();
  assert.equal(whenLabel(at(10, 7, 41), T), 'oggi 07:41');
  assert.equal(whenLabel(at(9, 20, 5), T), 'ieri 20:05');
  assert.equal(whenLabel(at(3, 8, 0), T), '3 dic 08:00');
  assert.equal(agoLabel(T.getTime() - 20000, T), 'adesso');
  assert.equal(agoLabel(T.getTime() - 12 * 60000, T), '12 min fa');
  assert.equal(agoLabel(T.getTime() - 2 * 3600000, T), '2 h fa');
  const e = [{ id: 'h1', rid: 'r', ts: at(10, 7, 41), by: 'Lia' }];
  assert.deepEqual(routineLast(e, 6, T), { ts: at(10, 7, 41), last: 'Ultima: oggi 07:41 · 2 h fa', next: 'Prossima dalle 13:41', ready: false });
  assert.equal(routineLast(e, 0, T).next, '');
  assert.equal(routineLast(e, 2, T).next, 'Pronta ora (dalle 09:41)');
  assert.equal(routineLast(e, 1, T).ready, true);
  assert.equal(routineLast([{ ts: at(10, 9, 0) }], 20, T).next, 'Prossima domani dalle 05:00');
  assert.equal(routineLast([], 6, T), null);
  assert.deepEqual(routineHistory([{ rid: 'a', ts: 1 }, { rid: 'b', ts: 5 }, { rid: 'a', ts: 3 }], 'a').map(x => x.ts), [3, 1]);
});

test('storico: record h_ sul filo (rid, ts, by), cancellazione con del, intervallo gap su r_', () => {
  const c = new Clock('abcd1234');
  let s = {};
  s = opSet(s, c, 'r_1', { text: 'Sciroppo', kind: 'promemoria', gap: 6 }).state;
  s = opSet(s, c, 'h_1', { rid: 'r_1', ts: 1765352460000, by: 'Lia', del: false }).state;
  s = opSet(s, c, 'h_2', { rid: 'r_1', ts: 1765360000000, by: 'Lia', del: false }).state;
  let v = familyView([s]);
  assert.equal(v.routines[0].gap, 6);
  assert.deepEqual(v.history.map(x => [x.id, x.rid, x.ts, x.by]), [['h_2', 'r_1', 1765360000000, 'Lia'], ['h_1', 'r_1', 1765352460000, 'Lia']]);
  s = opSet(s, c, 'h_2', { del: true }).state;
  v = familyView([s]);
  assert.deepEqual(v.history.map(x => x.id), ['h_1']);
});

test('demo v6: Sciroppo ogni 6 h con 2 dosi (ultima ~2 h fa), zaino fatto oggi', () => {
  const d = demoData(T);
  const sc = d.routines.find(r => r.text === 'Sciroppo');
  assert.equal(sc.gap, 6); assert.equal(sc.history.length, 2);
  assert.equal(routineLast([...sc.history].sort((a, b) => b.ts - a.ts), sc.gap, T).last, 'Ultima: oggi 07:41 · 2 h fa');
  const z = d.routines.find(r => r.text === 'Preparare lo zaino');
  assert.equal(whenLabel(z.history[0].ts, T), 'oggi 07:25');
});

test('Aggiungi › Promemoria: intervallo minimo facoltativo 1-72 h', () => {
  const ctx = { members: [], lists: [], today: '2026-12-10' };
  assert.equal(buildAdd('promemoria', { name: 'S', gap: '' }, ctx).writes[0].fields.gap, 0);
  assert.equal(buildAdd('promemoria', { name: 'S', gap: '6' }, ctx).writes[0].fields.gap, 6);
  for (const bad of ['0', '73', '1.5', 'abc']) assert.match(buildAdd('promemoria', { name: 'S', gap: bad }, ctx).error, /intervallo/i);
  assert.equal('gap' in buildAdd('promemoria', { name: 'T', timer: true, mins: '5', gap: '99' }, ctx).writes[0].fields, false);
});

test('liquido: il rimbalzo non supera mai i limiti del contenitore (Oggi <-> Spese, anche in verticale)', () => {
  const W = 346, P = 2, item = W / 5;
  const r = i => [i * item + P, (i + 1) * item - P];
  const box = d => { const xs = [...d.matchAll(/(-?[\d.]+),(-?[\d.]+)/g)].map(m => Number(m[1])); return [Math.min(...xs), Math.max(...xs)]; };
  let overNoBound = false;
  for (const [a, b] of [[0, 4], [4, 0], [1, 4], [3, 0]]) {
    for (let p = 0; p <= 1.0001; p += 0.01) {
      const raw = edgesAt(p, r(a), r(b)); if (Math.max(raw.head, raw.tail) > W - P + 0.01 || Math.min(raw.head, raw.tail) < P - 0.01) overNoBound = true;
      const { tail, head } = edgesAt(p, r(a), r(b), P, W - P);
      assert.ok(Math.min(tail, head) >= P - 1e-9 && Math.max(tail, head) <= W - P + 1e-9, a + '->' + b + ' p=' + p);
      const [x0, x1] = box(liquidPath(tail, head, 32, 30, item - 2 * P));
      assert.ok(x0 >= P - 0.02 && x1 <= W - P + 0.02, 'path ' + x0 + ' ' + x1);
      const [y0, y1] = (() => { const ys = [...liquidPathV(tail, head, 2, 208, 26, item).matchAll(/(-?[\d.]+),(-?[\d.]+)/g)].map(m => Number(m[2])); return [Math.min(...ys), Math.max(...ys)]; })();
      assert.ok(y0 >= P - 0.02 && y1 <= W - P + 0.02, 'pathV ' + y0 + ' ' + y1);
    }
  }
  assert.ok(overNoBound, 'senza limiti il rimbalzo uscirebbe (il bug v5 di Android)');
});
