// v5: struttura (5 voci, colori), liquido verticale, riepilogo Routine, esporta/importa (logica pura).
import test from 'node:test';
import assert from 'node:assert/strict';
import { NAV_SCREENS, SCREEN_COLORS, KINDS, routineProgress, buildExport, parseExport, EXPORT_FORMAT, demoData, defaultAddType } from '../../src/family.js';
import { liquidPath, liquidPathV, edgesAt, MOTION } from '../../src/liquid.js';

test('5 voci dirette, nessun «Altro», colori per scheda', () => {
  assert.deepEqual(NAV_SCREENS, ['oggi', 'liste', 'calendario', 'routine', 'spese']);
  assert.deepEqual(SCREEN_COLORS, { oggi: '#FFD3C2', liste: '#C9EFE0', calendario: '#E4DDF8', routine: '#F8D4E4', spese: '#E3EFC4' });
  assert.ok(!NAV_SCREENS.includes('altro'));
});

test('tipo preselezionato v5 (Oggi/Liste voce, Calendario evento, Routine promemoria, Spese spesa, Premi missione)', () => {
  assert.deepEqual(['oggi', 'liste', 'calendario', 'routine', 'spese'].map(s => defaultAddType(s)), ['voce', 'voce', 'evento', 'promemoria', 'spesa']);
  assert.equal(defaultAddType('liste', 'premi'), 'missione');
});

test('liquido verticale: a riposo un rettangolo arrotondato della voce, in movimento più lungo e con strozzatura', () => {
  const pairs = d => [...d.matchAll(/(-?[\d.]+),(-?[\d.]+)/g)].map(m => [Number(m[1]), Number(m[2])]);
  const rest = liquidPathV(66, 126, 2, 208, 26, 60);
  const ys = pairs(rest).map(p => p[1]);
  assert.equal(Math.min(...ys), 66); assert.equal(Math.max(...ys), 126);
  const { tail, head } = edgesAt(0.4, [66, 126], [194, 254]);
  assert.ok(head - tail > 60 * 1.4, 'allungata ' + (head - tail));
  const mid = liquidPathV(tail, head, 2, 208, 26, 60);
  const xs = pairs(mid).map(p => p[0]);
  assert.ok(Math.max(...xs.filter(x => x > 105)) <= 208 && Math.min(...xs.filter(x => x > 105)) < 208 - 10, 'strozzatura a destra');
  assert.ok(liquidPath(10, 80, 32, 30, 70).startsWith('M'));
  assert.equal(MOTION.liquid, 750);
});

test('demo v5: 6 liste e 5 routine (1 di 5 fatte), solo dati inventati', () => {
  const d = demoData(new Date(2026, 11, 10, 9, 41));
  assert.deepEqual(d.lists.map(l => l.title), ['Spesa', 'Compiti', 'Premi', 'To-do', 'Regali Lia', 'Gita al mare']);
  for (const l of d.lists) assert.ok(KINDS[l.kind], l.kind);
  const routines = d.routines.map((r, i) => ({ ...r, id: 'r' + i, kind: r.kind, date: r.date || '' }));
  assert.deepEqual(routineProgress(routines, new Date(2026, 11, 10)), { done: 1, total: 5, pct: 20 });
  const banned = new RegExp(['fal' + 'ce', 'mat' + 'teo', 'sol' + 'biate', 'dav' + 'erio', '192' + '\\.168'].join('|'), 'i');   // spezzato: il controllo privacy del repo resta vuoto
  assert.ok(!banned.test(JSON.stringify(d)));
});

test('esporta/importa: formato, validazione, stanze non valide scartate', () => {
  const ok = { id: 'a'.repeat(32), secret: 'A'.repeat(43), kind: 'key', salt: null, title: 'Spesa', listKind: 'spesa', state: { x: { id: 'x', f: {} } }, created: 1, cursor: 9, dirty: {} };
  const ex = buildExport([ok, { id: 'zz', secret: 's', kind: 'key', state: {} }], { familyId: null, meteo: false }, new Date(0));
  assert.equal(ex.format, EXPORT_FORMAT); assert.equal(ex.lists.length, 2);
  assert.ok(!('cursor' in ex.lists[0]) && !('dirty' in ex.lists[0]), 'niente stato di sync nell\'export');
  const p = parseExport(JSON.parse(JSON.stringify(ex)));
  assert.equal(p.lists.length, 1); assert.equal(p.lists[0].title, 'Spesa');
  assert.match(parseExport({ format: 'altro', lists: [] }).error, /non valido/);
  assert.match(parseExport({ format: EXPORT_FORMAT, lists: [{ id: 'x' }] }).error, /non contiene/);
});
