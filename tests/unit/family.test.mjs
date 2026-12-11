import test from 'node:test';
import assert from 'node:assert/strict';
import { Clock, opSet, opMeta, applyRecords, sanitizeRecord, visibleItems, getField } from '../../src/merge.js';
import { demoData, familyView, checkAmount, MAX_EXPENSE_CENTS, mentions, whoShown, uniqueParts, premiView, monthExpenses, monthGrid, formatEuro, parseEuro, nextEvent, SCREEN_COLORS, personColor, relDays } from '../../src/family.js';
import { edgesAt, liquidPath, mix, DURATION } from '../../src/liquid.js';

const T = '000001700000000-0000-0000000a';

test('sanitize: nuovi campi famiglia tipizzati e limitati, campi sconosciuti scartati', () => {
  const r = sanitizeRecord({ id: 'x_1', f: {
    text: { v: 'Gelato', t: T }, amount: { v: 1250.4, t: T }, stars: { v: 5000, t: T }, color: { v: 'rosso', t: T },
    who: { v: 'x'.repeat(100), t: T }, date: { v: '2026-12-10', t: T }, evil: { v: '<script>', t: T }, done: { v: 'si', t: T } } });
  assert.equal(r.f.amount.v, 1250);
  assert.equal(r.f.stars.v, 999);
  assert.equal(r.f.color.v, 0);
  assert.equal(r.f.who.v.length, 40);
  assert.equal(r.f.done.v, false);
  assert.equal(r.f.evil, undefined);
});

test('record speciali (con _) non sono voci di lista; voci senza campi extra hanno la forma storica', () => {
  const c = new Clock('0000000a');
  let s = opSet({}, c, 'a1', { text: 'Latte', done: false }).state;
  s = opSet(s, c, 'kid_1', { text: 'Lia', stars: 3 }).state;
  s = opSet(s, c, 'e_1', { text: 'Piscina', date: '2026-12-10' }).state;
  s = opMeta(s, c, { title: 'Premi', kind: 'premi', goal: 'Serata film', target: 10 }).state;
  assert.deepEqual(visibleItems(s), [{ id: 'a1', text: 'Latte', done: false }]);
  assert.equal(getField(s, 'kind'), 'premi');
  assert.equal(getField(s, 'target'), 10);
});

function seed(today) {
  const c = new Clock('0000000b');
  const d = demoData(today);
  let n = 0; const id = p => p + String(++n).padStart(9, '0');
  const lists = d.lists.map(L => {
    let s = {};
    for (const it of L.items) s = opSet(s, c, String(++n).padStart(9, '0') + 'aa', { text: it.text, note: it.note || '', who: it.who || '', stars: it.stars || 0, done: !!it.done }).state;
    for (const k of L.kids || []) s = opSet(s, c, id('kid_'), { text: k.name, stars: k.stars }).state;
    if (L.goal) s = opMeta(s, c, { goal: L.goal, target: L.target }).state;
    return { kind: L.kind, state: s };
  });
  let f = {};
  for (const m of d.members) f = opSet(f, c, id('m_'), { text: m.name, color: m.color, kind: m.kind }).state;
  for (const e of d.events) f = opSet(f, c, id('e_'), e).state;
  for (const e of d.expenses) f = opSet(f, c, id('x_'), e).state;
  for (const r of d.routines) f = opSet(f, c, id('r_'), r).state;
  return { lists, f };
}

test('demo: numeri della Home (v5: 15 voci aperte in 5 liste, 2 eventi oggi, Lia 8 · Nico 5, € 418,20)', () => {
  const today = new Date(2026, 11, 10, 9, 41);
  const { lists, f } = seed(today);
  const open = lists.filter(l => l.kind !== 'premi').reduce((s, l) => s + visibleItems(l.state).filter(i => !i.done).length, 0);
  assert.equal(open, 15);   // v5: + Regali Lia (3) e Gita al mare (5)
  const fam = familyView([f]);
  assert.deepEqual(fam.members.map(m => m.name), ['Mamma', 'Papà', 'Lia', 'Nico']);
  assert.equal(fam.events.filter(e => e.date === '2026-12-10').length, 2);
  assert.equal(nextEvent(fam.events, today).text, 'Piscina');
  const pv = premiView(lists.find(l => l.kind === 'premi').state);
  assert.deepEqual(pv.kids.map(k => [k.name, k.stars, k.open]), [['Lia', 8, 3], ['Nico', 5, 2]]);
  assert.equal(pv.goal, 'Serata film');
  const mx = monthExpenses(fam.expenses, today);
  assert.equal(formatEuro(mx.total), '€ 418,20');
  assert.deepEqual(mx.cats.map(c => [c.id, c.pct]), [['Alimentari', 56], ['Casa', 30], ['Bambini', 14]]);
});

test('date e importi', () => {
  const g = monthGrid(2026, 11);
  assert.equal(g.length, 35);
  assert.deepEqual(g[0], { date: '2026-11-30', day: 30, out: true });
  assert.equal(g.find(x => x.date === '2026-12-10').out, false);
  assert.equal(parseEuro('12,50'), 1250);
  assert.equal(parseEuro('€ 1.234,56'), 123456);
  assert.equal(parseEuro('12.5'), 1250);
  assert.equal(parseEuro('abc'), null);
  assert.equal(formatEuro(123456), '€ 1.234,56');
  assert.equal(relDays(2), 'tra 2 giorni');
  assert.equal(personColor('', []).dot, '#1E9A6E');
});

test('colori dominanti delle schermate (v5: uno per scheda)', () => {
  assert.equal(SCREEN_COLORS.oggi, '#FFD3C2');
  assert.equal(SCREEN_COLORS.liste, '#C9EFE0');
  assert.equal(SCREEN_COLORS.routine, '#F8D4E4');
  assert.equal(SCREEN_COLORS.calendario, '#E4DDF8');
  assert.equal(SCREEN_COLORS.spese, '#E3EFC4');
});

test('indicatore liquido: la testa parte prima, la coda resta indietro, poi si contrae sulla nuova voce', () => {
  const from = [8, 73], to = [138, 203];
  const mid = edgesAt(0.3, from, to);
  assert.ok(mid.head - mid.tail > (from[1] - from[0]) * 1.4, 'allungata a meta');
  assert.ok(mid.head > 150 && mid.tail < 80, 'testa avanti, coda indietro');
  const end = edgesAt(1, from, to);
  assert.deepEqual([end.tail, end.head], [138, 203]);
  const back = edgesAt(0.3, to, from);
  assert.equal(back.dir, -1);
  assert.ok(back.head < back.tail);
  for (let p = 0; p <= 1; p += 0.05) { const e = edgesAt(p, from, to); assert.ok(e.head - e.tail >= 65 * 0.82 - 0.01); }
  assert.ok(liquidPath(mid.tail, mid.head, 36, 28, 65).includes('C'), 'goccia con curve (strozzatura)');
  assert.ok(liquidPath(8, 73, 36, 28, 65).startsWith('M'));
  assert.equal(mix('#FFD3C2', '#C9EFE0', 0), '#FFD3C2');
  assert.equal(mix('#FFD3C2', '#C9EFE0', 1), '#C9EFE0');
  assert.equal(DURATION, 750);                       // v4: più lento
});

test('checkAmount: rifiuta 0, negativi, non numeri e oltre il limite (messaggi in italiano)', () => {
  assert.equal(checkAmount(1250), '');
  assert.equal(checkAmount(1), '');
  assert.equal(checkAmount(MAX_EXPENSE_CENTS), '');
  assert.match(checkAmount(0), /maggiore di zero/);
  assert.match(checkAmount(parseEuro('0,00')), /maggiore di zero/);
  assert.match(checkAmount(parseEuro('-5')), /negativo/);
  assert.match(checkAmount(parseEuro('-0,01')), /negativo/);
  assert.match(checkAmount(MAX_EXPENSE_CENTS + 1), /troppo alto.*€ 1\.000\.000,00/);
  assert.match(checkAmount(parseEuro('999999999999')), /troppo alto/);
  assert.match(checkAmount(parseEuro('abc')), /Inserisci descrizione e importo/);
  assert.match(checkAmount(null), /Inserisci/);
  assert.ok(MAX_EXPENSE_CENTS < 1e10, 'il limite UI sta sotto il clamp dei dati (nessun taglio silenzioso)');
});

test('importi con il punto delle migliaia: «1.000» = 1000, «1.000.000» = 1000000; virgola decimale invariata', () => {
  assert.equal(parseEuro('1.000'), 100000);
  assert.equal(parseEuro('1.000.000'), 100000000);
  assert.equal(parseEuro('€ 2.500'), 250000);
  assert.equal(parseEuro('12.345.678'), 1234567800);
  assert.equal(parseEuro('1.000,50'), 100050);
  assert.equal(parseEuro('1.000.000,00'), 100000000);
  assert.equal(parseEuro('1.234,56'), 123456);
  assert.equal(parseEuro('12,5'), 1250);
  // punto con 1-2 cifre dopo = decimale (come prima)
  assert.equal(parseEuro('1.5'), 150);
  assert.equal(parseEuro('1.50'), 150);
  assert.equal(parseEuro('0.5'), 50);
  // gruppi non validi
  assert.equal(parseEuro('1.00.000'), null);
  assert.equal(parseEuro('1.2345'), null);
  assert.equal(parseEuro('1,234,5'), null);
  assert.equal(parseEuro('1.000,'), null);
  // limite e 0/negativi restano come prima
  assert.equal(checkAmount(parseEuro('1.000.000')), '');
  assert.match(checkAmount(parseEuro('1.000.000,01')), /troppo alto/);
  assert.equal(parseEuro('1.000.001'), 100000100);
  assert.match(checkAmount(parseEuro('1.000.001')), /troppo alto/);
  assert.match(checkAmount(parseEuro('0.000')), /maggiore di zero/);
  assert.equal(parseEuro('-1.000'), -100000);
  assert.match(checkAmount(parseEuro('-1.000')), /negativo/);
});

test('persona mostrata una sola volta: titolo che la contiene, nota uguale al ripiego, maiuscole', () => {
  assert.equal(mentions('Compleanno di Lia', 'Lia'), true);
  assert.equal(mentions('Compleanno di Lia', 'lia'), true);
  assert.equal(mentions('Alias', 'Lia'), false);
  assert.equal(mentions('Piscina', 'Nico'), false);
  assert.equal(mentions('Cena (Papà)', 'Papà'), true);
  assert.equal(mentions('x', ''), false);
  assert.equal(whoShown({ text: 'Compleanno di Lia', who: 'Lia' }), '');
  assert.equal(whoShown({ text: 'Piscina', who: 'Nico' }), 'Nico');
  assert.equal(whoShown({ text: 'Natale', who: '' }), '');
  assert.deepEqual(uniqueParts(['Tutta la famiglia', 'Tutta la famiglia']), ['Tutta la famiglia']);
  assert.deepEqual(uniqueParts(['Tutta la famiglia', ' tutta la FAMIGLIA ', '', 'Cena']), ['Tutta la famiglia', 'Cena']);
  const nat = demoData(new Date(2026, 11, 10)).events.find(e => e.text === 'Natale');
  assert.deepEqual(uniqueParts([whoShown(nat) || (nat.who ? '' : 'Tutta la famiglia'), nat.note]), ['Tutta la famiglia']);
  const bd = demoData(new Date(2026, 11, 10)).events.find(e => e.text.startsWith('Compleanno'));
  assert.deepEqual(uniqueParts([whoShown(bd) || (bd.who ? '' : 'Tutta la famiglia'), bd.note]), ['Lista regali collegata']);
});
