import test from 'node:test';
import assert from 'node:assert/strict';
import {
  generateSecret, secretFromPassphrase, deriveKeys, encryptJson, decryptJson, randomBytes,
  encodeKeyToken, encodePassphraseToken, parseKeyToken, extractKeyToken, buildShareLink, b64uEncode, b64uDecode, IV_BYTES,
} from '../../src/crypto.js';

test('roundtrip cifra/decifra', async () => {
  const { key, roomId } = await deriveKeys(generateSecret());
  const msg = { v: 1, records: [{ id: 'a', f: { text: { v: 'Latte àèù 🥛', t: 'x' } } }] };
  const blob = await encryptJson(key, roomId, msg);
  assert.equal(blob[0], 1);
  assert.deepEqual(await decryptJson(key, roomId, blob), msg);
});

test('IV casuale per messaggio: stesso testo => blob diversi', async () => {
  const { key, roomId } = await deriveKeys(generateSecret());
  const ivs = new Set();
  for (let i = 0; i < 50; i++) {
    const b = await encryptJson(key, roomId, { a: 1 });
    ivs.add(b64uEncode(b.subarray(1, 1 + IV_BYTES)));
  }
  assert.equal(ivs.size, 50);
});

test('il ciphertext non contiene il testo in chiaro', async () => {
  const { key, roomId } = await deriveKeys(generateSecret());
  const blob = await encryptJson(key, roomId, { text: 'SEGRETISSIMO-LATTE' });
  assert.ok(!Buffer.from(blob).includes('SEGRETISSIMO'));
  assert.ok(!Buffer.from(b64uEncode(blob)).includes('SEGRETISSIMO'));
});

test('chiave sbagliata, blob manomesso o room id diverso => errore (GCM)', async () => {
  const a = await deriveKeys(generateSecret());
  const b = await deriveKeys(generateSecret());
  const blob = await encryptJson(a.key, a.roomId, { x: 1 });
  await assert.rejects(decryptJson(b.key, a.roomId, blob));
  await assert.rejects(decryptJson(a.key, b.roomId, blob));          // AAD = room id
  const t = blob.slice(); t[t.length - 1] ^= 1;
  await assert.rejects(decryptJson(a.key, a.roomId, t));
  const v = blob.slice(); v[0] = 9;
  await assert.rejects(decryptJson(a.key, a.roomId, v));
  await assert.rejects(decryptJson(a.key, a.roomId, new Uint8Array(5)));
});

test('derivazione HKDF deterministica, room id 128 bit, chiave non esportabile', async () => {
  const s = generateSecret();
  const d1 = await deriveKeys(s), d2 = await deriveKeys(s);
  assert.equal(d1.roomId, d2.roomId);
  assert.match(d1.roomId, /^[0-9a-f]{32}$/);
  assert.notEqual(d1.roomId, (await deriveKeys(generateSecret())).roomId);
  assert.equal(d1.key.extractable, false);
  await assert.rejects(crypto.subtle.exportKey('raw', d1.key));
  // il room id non coincide con alcun pezzo del segreto
  assert.ok(!b64uEncode(s).includes(d1.roomId));
  await assert.rejects(deriveKeys(new Uint8Array(16)));
});

test('PBKDF2: stessa passphrase+salt => stesso segreto; salt/passphrase diversi => diverso', async () => {
  const salt = randomBytes(16);
  const it = 5000; // veloce nei test; il default di produzione e' 600000
  const s1 = await secretFromPassphrase('correct horse', salt, it);
  const s2 = await secretFromPassphrase('correct horse', salt, it);
  assert.deepEqual(s1, s2);
  assert.equal(s1.length, 32);
  assert.notDeepEqual(s1, await secretFromPassphrase('correct horse!', salt, it));
  assert.notDeepEqual(s1, await secretFromPassphrase('correct horse', randomBytes(16), it));
  const a = await deriveKeys(s1), b = await deriveKeys(s2);
  assert.equal(a.roomId, b.roomId);
  const blob = await encryptJson(a.key, a.roomId, { ok: true });
  assert.deepEqual(await decryptJson(b.key, b.roomId, blob), { ok: true });
});

test('PBKDF2 default: 600000 iterazioni', async () => {
  const { PBKDF2_ITERATIONS } = await import('../../src/crypto.js');
  assert.equal(PBKDF2_ITERATIONS, 600000);
});

test('token chiave: encode/parse/extract/link', () => {
  const s = generateSecret();
  const t = encodeKeyToken(s);
  assert.deepEqual(parseKeyToken(t), { type: 'key', secret: s });
  const link = buildShareLink('https://liste.example/', t);
  assert.equal(link, 'https://liste.example/#key=' + t);
  assert.equal(extractKeyToken(link), t);
  assert.equal(extractKeyToken('key=' + t), t);
  assert.equal(extractKeyToken(' ' + t + ' '), t);
  const salt = randomBytes(16);
  const p = parseKeyToken(encodePassphraseToken(salt));
  assert.equal(p.type, 'passphrase');
  assert.deepEqual(p.salt, salt);
  for (const bad of ['', 'abc', 'k1.AAAA', 'x9.' + b64uEncode(s), 'p1.AA']) assert.throws(() => parseKeyToken(bad));
});

test('base64url roundtrip', () => {
  for (const n of [0, 1, 2, 3, 31, 32, 1000, 70000]) {
    const b = randomBytes(Math.min(n, 65536)).slice(0, n);
    assert.deepEqual(b64uDecode(b64uEncode(b)), b);
  }
});
