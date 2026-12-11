// v5 QA giro 1: messaggi di import, stanze scartate, build riproducibile.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parseExport, buildExport, importMessage, EXPORT_FORMAT } from '../../src/family.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('importMessage: singolare/plurale e stanze scartate', () => {
  assert.equal(importMessage(6, 0), 'Importate 6 stanze.');
  assert.equal(importMessage(1, 0), 'Importata 1 stanza.');
  assert.equal(importMessage(6, 1), 'Importate 6 stanze, 1 scartata.');
  assert.equal(importMessage(1, 2), 'Importata 1 stanza, 2 scartate.');
  assert.match(importMessage(0, 3), /^Nessuna stanza valida nel file/);
});

test('parseExport conta le stanze scartate; v6: nessuna preferenza Meteo nell\'export', () => {
  const ok = { id: 'a'.repeat(32), secret: 'A'.repeat(43), kind: 'key', salt: null, title: 'X', state: {}, created: 1 };
  const ex = buildExport([ok], { meteo: true }, new Date(0));
  assert.equal('meteo' in ex.meta, false);
  const p = parseExport({ ...ex, lists: [...ex.lists, { id: 'zz' }, null] });
  assert.equal(p.lists.length, 1); assert.equal(p.skipped, 2); assert.equal(p.meta.meteo, undefined);
  assert.equal(parseExport({ format: EXPORT_FORMAT, lists: [] }).error !== undefined, true);
});

test('privacy: il testo dello stato locale non promette cifratura a riposo', () => {
  const src = readFileSync(join(root, 'src', 'app.js'), 'utf8');
  assert.ok(src.includes("'Dati solo su questo dispositivo'"));
  assert.ok(!src.includes('Dati cifrati su questo dispositivo'));
});

test('build riproducibile: lo stesso id di sw.js da cartelle diverse', () => {
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const d = mkdtempSync(join(tmpdir(), 'lp-build-' + i + '-'));
    for (const x of ['public', 'src', 'scripts']) cpSync(join(root, x), join(d, x), { recursive: true });
    const r = spawnSync('node', ['scripts/build.mjs'], { cwd: d, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    ids.push(/liste-([0-9a-f]{12})/.exec(readFileSync(join(d, 'dist', 'sw.js'), 'utf8'))[1]);
    rmSync(d, { recursive: true, force: true });
  }
  assert.equal(ids[0], ids[1]);
});
