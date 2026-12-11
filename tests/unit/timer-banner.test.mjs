
import test from 'node:test';
import assert from 'node:assert/strict';
import { timerBanner } from '../../src/family.js';

test('v4 giro 3: banner timer con i minuti reali, mai «N» letterale', () => {
  assert.equal(timerBanner('30'), 'Timer attivo: dura 30 minuti');
  assert.equal(timerBanner(45), 'Timer attivo: dura 45 minuti');
  assert.equal(timerBanner('1'), 'Timer attivo: dura 1 minuto');
  for (const bad of ['', '  ', '0', '241', 'abc', '1.5', null]) { const t = timerBanner(bad); assert.equal(t, 'Timer attivo: scegli da 1 a 240 minuti'); }
  assert.ok(!/dura N /.test(timerBanner('30')));
});
