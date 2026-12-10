import test from 'node:test';
import assert from 'node:assert/strict';
import { parseKeyToken, extractKeyToken, encodeKeyToken, generateSecret, encodePassphraseToken, randomBytes } from '../../src/crypto.js';

const bad = ['k1.short', 'p1.short', 'k1.AAAA', 'k1.ab', 'k2.abc', '!!!', 'k1.@@@@@@@@@@@@@@@@@', 'https://x/#key=k1.short', 'k1.' , 'p1.', '', 'k1.%%%%', 'k1.' + 'A'.repeat(44)];

test('ogni chiave malformata fallisce con un errore proprio (che l\'app mostra come «Chiave non valida»)', () => {
  for (const b of bad) {
    let err = null;
    try { parseKeyToken(extractKeyToken(b)); } catch (e) { err = e; }
    assert.ok(err, 'nessun errore per ' + b);
    assert.ok(!(err instanceof DOMException), 'DOMException (messaggio del browser in inglese) per ' + b);
    assert.equal(err.message, 'Chiave non valida', b + ': ' + err.message);
  }
});

test('le chiavi ben formate continuano a essere accettate', () => {
  const t = encodeKeyToken(generateSecret());
  assert.equal(parseKeyToken(t).type, 'key');
  assert.equal(parseKeyToken(encodePassphraseToken(randomBytes(16))).type, 'passphrase');
});
