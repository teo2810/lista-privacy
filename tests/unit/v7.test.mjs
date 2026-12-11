// v7: tessere 2x4 in «Aggiungi» (Nuova lista / Unisciti), preselezione dalla griglia Liste, stack del tasto Indietro.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ADD_TILES, ADD_TYPES, defaultAddMode, pushNav, NAV_STACK_MAX } from '../../src/family.js';
import { ICONS } from '../../src/icons.js';

test('v7: 8 tessere nell\'ordine richiesto, icone monoline esistenti', () => {
  assert.deepEqual(ADD_TILES.map(t => t.label), ['Voce lista', 'Nuova lista', 'Evento', 'Spesa', 'Missione', 'Promemoria', 'Persona', 'Unisciti']);
  assert.deepEqual(ADD_TILES.map(t => t.id), ['voce', 'newlist', 'evento', 'spesa', 'missione', 'promemoria', 'persona', 'join']);
  for (const t of ADD_TILES) assert.ok(ICONS[t.icon], t.icon);
  assert.ok(ICONS.doorOut);
  assert.equal(ADD_TYPES.length, 6);
});

test('v7: preselezione del modo: griglia Liste -> nuova lista, dentro una lista -> tipo della schermata', () => {
  assert.equal(defaultAddMode('liste', false), 'newlist');
  assert.equal(defaultAddMode('liste', true), 'item');
  for (const s of ['oggi', 'calendario', 'routine', 'spese', 'impostazioni']) assert.equal(defaultAddMode(s, false), 'item');
});

test('v7: stack schede: niente doppioni consecutivi, massimo 20', () => {
  const st = [];
  pushNav(st, 'oggi'); pushNav(st, 'oggi'); pushNav(st, 'liste'); pushNav(st, 'oggi');
  assert.deepEqual(st, ['oggi', 'liste', 'oggi']);
  const big = [];
  for (let i = 0; i < 30; i++) pushNav(big, 's' + i);
  assert.equal(big.length, NAV_STACK_MAX); assert.equal(big.at(-1), 's29'); assert.equal(big[0], 's10');
});

test('v7: niente link piccoli in fondo alla finestra, conferme native sostituite, cronologia senza perdere #/percorso', () => {
  const app = readFileSync(new URL('../../src/app.js', import.meta.url), 'utf8');
  assert.doesNotMatch(app, /class: 'modes'/);
  assert.doesNotMatch(app, /[^.\w]confirm\(/);
  assert.match(app, /history\.replaceState\(\{ lp: 'base' \}, '', here\(\)\)/);
  assert.match(app, /const here = \(\) => location\.pathname \+ location\.search \+ location\.hash;/);
  assert.match(app, /Vuoi uscire da Liste Privacy\?/);
  const css = readFileSync(new URL('../../public/style.css', import.meta.url), 'utf8');
  assert.match(css, /\.types \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
});
