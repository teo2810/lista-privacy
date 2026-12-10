// Crypto E2EE: Web Crypto only, zero dipendenze.
// Segreto di lista (32 byte)  --HKDF-->  chiave AES-GCM 256 (non esportabile) + room id (128 bit).
// Il server vede SOLO il room id (derivato, non reversibile) e blob cifrati.

const enc = new TextEncoder();
const dec = new TextDecoder();

export const BLOB_VERSION = 1;
export const IV_BYTES = 12;
export const PBKDF2_ITERATIONS = 600000;

export function b64uEncode(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64uDecode(str) {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.replace(/=+$/, '').length % 4 === 1) throw new Error('Chiave non valida');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function toHex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

export function randomBytes(n) {
  return crypto.getRandomValues(new Uint8Array(n));
}

/** Nuovo segreto casuale a 256 bit. */
export function generateSecret() {
  return randomBytes(32);
}

/** Segreto da passphrase: PBKDF2-SHA256 con salt (16 byte casuali, non segreti). */
export async function secretFromPassphrase(passphrase, salt, iterations = PBKDF2_ITERATIONS) {
  const base = await crypto.subtle.importKey('raw', enc.encode(passphrase.normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, 256);
  return new Uint8Array(bits);
}

async function hkdf(secret, info, bits) {
  const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits', 'deriveKey']);
  return { base, params: { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode(info) }, bits };
}

/** Da segreto a { key (AES-GCM, non esportabile), roomId (32 hex) }. Domini separati via HKDF info. */
export async function deriveKeys(secret) {
  if (!(secret instanceof Uint8Array) || secret.length !== 32) throw new Error('Segreto non valido (servono 32 byte)');
  const a = await hkdf(secret, 'lista-privacy/v1/aes-gcm-key', 256);
  const key = await crypto.subtle.deriveKey(a.params, a.base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const r = await hkdf(secret, 'lista-privacy/v1/room-id', 128);
  const roomBits = await crypto.subtle.deriveBits(r.params, r.base, 128);
  return { key, roomId: toHex(new Uint8Array(roomBits)) };
}

/** Cifra un oggetto JSON. Formato blob: [versione(1)] [IV(12) casuale per messaggio] [ciphertext+tag]. AAD = room id. */
export async function encryptJson(key, roomId, obj) {
  const iv = randomBytes(IV_BYTES);
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(roomId) }, key, enc.encode(JSON.stringify(obj))));
  const out = new Uint8Array(1 + IV_BYTES + ct.length);
  out[0] = BLOB_VERSION;
  out.set(iv, 1);
  out.set(ct, 1 + IV_BYTES);
  return out;
}

export async function decryptJson(key, roomId, blob) {
  if (!(blob instanceof Uint8Array) || blob.length < 1 + IV_BYTES + 16 || blob[0] !== BLOB_VERSION) throw new Error('Blob non valido');
  const iv = blob.subarray(1, 1 + IV_BYTES);
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(roomId) }, key, blob.subarray(1 + IV_BYTES));
  return JSON.parse(dec.decode(pt));
}

// ---- Codifica del segreto per link / condivisione -------------------------
// k1.<b64url 32 byte>   chiave casuale (default)
// p1.<b64url salt>      passphrase: il link contiene solo il salt, la passphrase va comunicata a parte

export function encodeKeyToken(secret) {
  return 'k1.' + b64uEncode(secret);
}

export function encodePassphraseToken(salt) {
  return 'p1.' + b64uEncode(salt);
}

/** Restituisce { type:'key', secret } oppure { type:'passphrase', salt }. */
export function parseKeyToken(token) {
  const m = /^(k1|p1)\.([A-Za-z0-9_-]+)$/.exec(String(token || '').trim());
  if (!m) throw new Error('Chiave non valida');
  const bytes = b64uDecode(m[2]);
  if (m[1] === 'k1') {
    if (bytes.length !== 32) throw new Error('Chiave non valida');
    return { type: 'key', secret: bytes };
  }
  if (bytes.length < 16) throw new Error('Chiave non valida');
  return { type: 'passphrase', salt: bytes };
}

/** Estrae il token da un link con #key=..., da "key=..." o dal token nudo. */
export function extractKeyToken(input) {
  const s = String(input || '').trim();
  const m = /[#&?]?key=([A-Za-z0-9_.-]+)/.exec(s);
  return m ? m[1] : s;
}

export function buildShareLink(origin, token) {
  return origin.replace(/\/+$/, '') + '/#key=' + token;
}
