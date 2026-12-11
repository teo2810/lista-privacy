// v4: finestra «Aggiungi» comune (logica pura): tipo preselezionato, validazioni e cosa viene salvato.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ADD_TYPES, defaultAddType, buildAdd, PALETTE } from '../../src/family.js';
import { MOTION, DURATION } from '../../src/liquid.js';

const ctx = {
  today: '2026-12-10',
  members: [{ name: 'Mamma', color: 0 }, { name: 'Papà', color: 1 }, { name: 'Lia', color: 2 }, { name: 'Nico', color: 3 }],
  lists: [{ id: 'L1', kind: 'spesa', title: 'Spesa' }, { id: 'P1', kind: 'premi', title: 'Premi' }],
  premiKids: { P1: ['Lia'] },
};

test('6 tipi nell\'ordine del mockup', () => {
  assert.deepEqual(ADD_TYPES.map(t => t.label), ['Voce lista', 'Evento', 'Spesa', 'Missione', 'Promemoria', 'Persona']);
});

test('tipo preselezionato in base alla schermata', () => {
  assert.equal(defaultAddType('liste', 'spesa'), 'voce');
  assert.equal(defaultAddType('liste', 'premi'), 'missione');
  assert.equal(defaultAddType('calendario'), 'evento');
  assert.equal(defaultAddType('spese'), 'spesa');
  assert.equal(defaultAddType('routine'), 'promemoria');
  assert.equal(defaultAddType('impostazioni'), 'persona');
  assert.equal(defaultAddType('oggi'), 'voce');
});

test('voce lista: nella lista scelta, quantità in nota, per chi', () => {
  const r = buildAdd('voce', { name: ' Latte ', qty: '1 confezione', list: 'L1', who: 'Mamma' }, ctx);
  assert.deepEqual(r.writes, [{ room: 'L1', prefix: '', fields: { text: 'Latte', note: '1 confezione', who: 'Mamma', done: false, del: false } }]);
  assert.match(buildAdd('voce', { name: 'X', list: 'P1' }, ctx).error, /Scegli una lista/);
  assert.match(buildAdd('voce', { name: '', list: 'L1' }, ctx).error, /nome/);
});

test('evento e promemoria: giorno + ora validati', () => {
  assert.deepEqual(buildAdd('evento', { name: 'Piscina', date: '2026-12-11', time: '16:30', who: 'Nico' }, ctx).writes[0],
    { room: 'family', prefix: 'e_', fields: { text: 'Piscina', date: '2026-12-11', time: '16:30', who: 'Nico', note: '' } });
  assert.match(buildAdd('evento', { name: 'X', date: '11/12' }, ctx).error, /giorno/);
  assert.match(buildAdd('evento', { name: 'X', date: '2026-12-11', time: '25:00' }, ctx).error, /Ora/);
  const p = buildAdd('promemoria', { name: 'Sciroppo', date: '', time: '20:00', who: 'Lia' }, ctx).writes[0];
  assert.equal(p.prefix, 'r_'); assert.equal(p.fields.kind, 'promemoria'); assert.equal(p.fields.day, '2026-12-10'); assert.equal(p.fields.date, '');
});

test('timer (promemoria con minuti): salvato come timer, minuti 1-240, persona', () => {
  const t = buildAdd('promemoria', { name: 'Timer schermo', timer: true, mins: '45', time: '18:00', who: 'Nico', date: '2026-12-11' }, ctx).writes[0];
  assert.deepEqual(t, { room: 'family', prefix: 'r_', fields: { text: 'Timer schermo', time: '18:00', day: '', who: 'Nico', kind: 'timer', mins: 45, icon: 'timer', note: '', date: '' } });
  for (const bad of ['0', '241', '', 'abc', '1.5']) assert.match(buildAdd('promemoria', { name: 'T', timer: true, mins: bad }, ctx).error, /minuti/);
  assert.equal(buildAdd('promemoria', { name: 'T', timer: false, mins: '45' }, ctx).writes[0].fields.kind, 'promemoria');
});

test('spesa: parsing importi v3 (virgola, punto delle migliaia) e rifiuti (0, negativi, oltre il limite)', () => {
  const amt = a => buildAdd('spesa', { name: 'S', amount: a, cat: 'Casa' }, ctx);
  assert.equal(amt('12,50').writes[0].fields.amount, 1250);
  assert.equal(amt('1.000').writes[0].fields.amount, 100000);
  assert.equal(amt('1.000.000').writes[0].fields.amount, 100000000);
  assert.equal(amt('2.500,50').writes[0].fields.amount, 250050);
  assert.equal(amt('12,50').writes[0].fields.date, '2026-12-10');
  assert.match(amt('0').error, /maggiore di zero/);
  assert.match(amt('-5').error, /negativo/);
  assert.match(amt('1.000.001').error, /troppo alto/i);
  assert.match(amt('abc').error, /Inserisci/);
  assert.equal(buildAdd('spesa', { name: 'S', amount: '1', cat: 'Boh' }, ctx).writes[0].fields.cat, 'Altro');
});

test('missione: nella lista Premi, stelline 1-5, bambino nuovo aggiunto alla lista', () => {
  const r = buildAdd('missione', { name: 'Letto', stars: '3', premi: 'P1', who: 'Lia' }, ctx);
  assert.equal(r.writes.length, 1); assert.equal(r.writes[0].fields.stars, 3); assert.equal(r.writes[0].fields.who, 'Lia');
  const n = buildAdd('missione', { name: 'Gatto', stars: '9', premi: 'P1', who: 'Nico' }, ctx);
  assert.deepEqual(n.writes[0], { room: 'P1', prefix: 'kid_', fields: { text: 'Nico', stars: 0 } });
  assert.equal(n.writes[1].fields.stars, 5);
  assert.match(buildAdd('missione', { name: 'X', premi: 'P1' }, ctx).error, /per chi/i);
  assert.match(buildAdd('missione', { name: 'X', premi: 'L1', who: 'Lia' }, ctx).error, /Premi/);
});

test('persona: colore scelto o primo libero, ruolo, niente doppioni', () => {
  assert.deepEqual(buildAdd('persona', { name: 'Nonna', color: 5, role: 'adulto' }, ctx).writes[0].fields, { text: 'Nonna', color: 5, kind: 'adulto' });
  assert.equal(buildAdd('persona', { name: 'Zio' }, ctx).writes[0].fields.color, 4);
  assert.equal(buildAdd('persona', { name: 'Bimbo', role: 'bambino', color: 99 }, ctx).writes[0].fields.kind, 'bambino');
  assert.match(buildAdd('persona', { name: 'lia' }, ctx).error, /già/);
});

test('colori persona v4 (note-v4) e durate animazioni', () => {
  assert.deepEqual(PALETTE.slice(0, 4).map(c => c.ring), ['#E89A78', '#7FA9DC', '#E0B53A', '#7FC496']);
  for (const c of PALETTE) for (const k of ['ring', 'bg', 'fg', 'tint', 'bd']) assert.match(c[k], /^#[0-9A-F]{6}$/);
  assert.equal(DURATION, 750);
  assert.deepEqual({ ...MOTION }, { liquid: 750, sheetOpen: 700, sheetClose: 550, screen: 450, progress: 550, check: 400 });
});
