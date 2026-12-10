// E2E locale: Worker reale (wrangler dev + workerd, Durable Object SQLite) + server statico + Chrome headless.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { serve } from '../../scripts/serve.mjs';
import { deriveKeys, decryptJson, parseKeyToken, extractKeyToken, b64uDecode, generateSecret } from '../../src/crypto.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const WEB = 8080 + Math.floor(Math.random() * 500);
const RELAY_PORT = 8800 + Math.floor(Math.random() * 500);
const WEB_URL = 'http://localhost:' + WEB;
const RELAY = 'http://127.0.0.1:' + RELAY_PORT;
const CHROME = process.env.CHROME_PATH || [process.env.CHROME_BIN, '/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].find(Boolean);

let passed = 0;
const results = [];
async function step(name, fn) {
  try { await fn(); passed++; results.push('OK   ' + name); console.log('ok   - ' + name); }
  catch (e) { results.push('FAIL ' + name); console.log('FAIL - ' + name + '\n' + (e.stack || e)); process.exitCode = 1; throw e; }
}

const persist = mkdtempSync(join(tmpdir(), 'lista-e2e-'));
const build = spawn('node', ['scripts/build.mjs'], { cwd: root, stdio: 'inherit' });
await new Promise((res, rej) => build.on('exit', c => (c === 0 ? res() : rej(new Error('build fallita')))));
const web = await serve(WEB);
const wr = spawn('npx', ['wrangler', 'dev', '-c', 'worker/wrangler.toml', '--port', String(RELAY_PORT), '--ip', '127.0.0.1', '--local', '--persist-to', persist],
  { cwd: root, env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
let wrlog = '';
wr.stdout.on('data', d => { wrlog += d; });
wr.stderr.on('data', d => { wrlog += d; });
async function waitRelay() {
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(RELAY + '/health')).ok) return; } catch {}
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error('relay non partito\n' + wrlog);
}

let browser;
async function cleanup() {
  try { await browser?.close(); } catch {}
  web.close();
  wr.kill('SIGTERM');
  await new Promise(r => setTimeout(r, 500));
  rmSync(persist, { recursive: true, force: true });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, what, ms = 15000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timeout: ' + what);
    await sleep(150);
  }
}

try {
  await waitRelay();

  // ---------------------------------------------------------------- Worker (API)
  const room = (id = '0123456789abcdef0123456789abcdef') => RELAY + '/r/' + id;
  const blob = (n = 40) => { const b = new Uint8Array(n); for (let i = 0; i < n; i += 32768) crypto.getRandomValues(b.subarray(i, Math.min(n, i + 32768))); b[0] = 1; return b; };
  await step('worker: health, CORS, route e room id non validi', async () => {
    assert.equal((await fetch(RELAY + '/health')).status, 200);
    const o = await fetch(room(), { method: 'OPTIONS' });
    assert.equal(o.status, 204);
    assert.equal(o.headers.get('access-control-allow-origin'), '*');
    assert.equal((await fetch(RELAY + '/r/zzz')).status, 404);
    assert.equal((await fetch(RELAY + '/r/' + 'A'.repeat(32))).status, 404);
    assert.equal((await fetch(RELAY + '/altro')).status, 404);
    assert.equal((await fetch(room(), { method: 'DELETE' })).status, 405);
  });
  await step('worker: append/pull incrementale, blob opachi invariati', async () => {
    const id = 'a'.repeat(32);
    const b1 = blob(50), b2 = blob(60);
    assert.deepEqual(await (await fetch(room(id), { method: 'POST', body: b1 })).json(), { seq: 1 });
    assert.deepEqual(await (await fetch(room(id), { method: 'POST', body: b2 })).json(), { seq: 2 });
    const all = await (await fetch(room(id) + '?since=0')).json();
    assert.equal(all.last, 2);
    assert.deepEqual(all.blobs.map(b => b.seq), [1, 2]);
    assert.deepEqual(new Uint8Array(Buffer.from(all.blobs[0].data, 'base64')), b1);
    const delta = await (await fetch(room(id) + '?since=1')).json();
    assert.deepEqual(delta.blobs.map(b => b.seq), [2]);
    assert.deepEqual((await (await fetch(room(id) + '?since=2')).json()).blobs, []);
  });
  await step('worker: limiti (troppo grande 413, troppo corto/versione errata 400)', async () => {
    const id = 'b'.repeat(32);
    assert.equal((await fetch(room(id), { method: 'POST', body: blob(64 * 1024 + 1) })).status, 413);
    assert.equal((await fetch(room(id), { method: 'POST', body: blob(64 * 1024) })).status, 200);
    assert.equal((await fetch(room(id), { method: 'POST', body: blob(10) })).status, 400);
    const bad = blob(40); bad[0] = 2;
    assert.equal((await fetch(room(id), { method: 'POST', body: bad })).status, 400);
  });
  await step('worker: compattazione sostituisce i blob <=N con lo snapshot', async () => {
    const id = 'c'.repeat(32);
    for (let i = 0; i < 5; i++) await fetch(room(id), { method: 'POST', body: blob() });
    assert.equal((await fetch(room(id) + '?compact=99', { method: 'POST', body: blob() })).status, 400);
    const snap = blob(70);
    assert.deepEqual(await (await fetch(room(id) + '?compact=4', { method: 'POST', body: snap })).json(), { seq: 6 });
    const all = await (await fetch(room(id) + '?since=0')).json();
    assert.deepEqual(all.blobs.map(b => b.seq), [5, 6]);
    assert.equal(all.last, 6);
  });
  await step('worker: room pieno => 413 (2000 blob), la compattazione libera spazio', async () => {
    const id = 'd'.repeat(32);
    const tiny = blob(40);
    for (let i = 0; i < 2000; i += 100) {
      await Promise.all(Array.from({ length: 100 }, () => fetch(room(id), { method: 'POST', body: tiny }).then(r => r.arrayBuffer())));
    }
    assert.equal((await fetch(room(id), { method: 'POST', body: tiny })).status, 413);
    assert.equal((await fetch(room(id) + '?compact=2000', { method: 'POST', body: tiny })).status, 200);
    assert.equal((await fetch(room(id), { method: 'POST', body: tiny })).status, 200);
  });

  // ---------------------------------------------------------------- Browser
  browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  const wire = [];                       // tutto quello che esce dal browser
  const errors = [];
  async function newDevice(name) {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 800 } });
    const page = await ctx.newPage();
    page.on('request', r => wire.push({ device: name, url: r.url(), method: r.method(), body: r.postData() || '', headers: JSON.stringify(r.headers()) }));
    page.on('pageerror', e => errors.push(name + ': ' + e.message));
    page.on('console', m => { if (m.type() === 'error') errors.push(name + ' console: ' + m.text()); });
    return { ctx, page, name };
  }
  const items = async p => p.$$eval('#items li.item', lis => lis.map(li => ({ text: li.querySelector('span').textContent, done: li.querySelector('input').checked })));
  async function open(dev, url = WEB_URL + '/') {
    await dev.page.goto(url);
    await dev.page.waitForSelector('html[data-ready="1"]');
  }
  const saved = dev => dev.page.waitForFunction(() => document.documentElement.dataset.saving === '0');
  async function reload(dev) { await saved(dev); await dev.page.reload(); await dev.page.waitForSelector('html[data-ready="1"]'); }
  async function setRelay(dev) {
    await dev.page.click('#settingsBtn');
    await dev.page.fill('#relayInput', RELAY);
    await dev.page.click('#settingsSave');
  }
  async function addItem(dev, text) {
    await dev.page.fill('#addInput', text);
    await dev.page.click('#addBtn');
    await waitFor(async () => (await items(dev.page)).some(i => i.text === text), 'item ' + text);
  }
  async function relayBlobs(roomId) { return (await (await fetch(RELAY + '/r/' + roomId + '?since=0')).json()).blobs; }

  const A = await newDevice('A');
  const B = await newDevice('B');
  let link, token, roomId, keys;

  await step('A: crea lista, aggiunge/spunta/elimina voci, persiste dopo reload (IndexedDB)', async () => {
    await open(A);
    await setRelay(A);
    await A.page.fill('#newTitle', 'Spesa');
    await A.page.click('#newList');
    await A.page.waitForSelector('#listTitle');
    await addItem(A, 'Latte');
    await addItem(A, 'Pane');
    await addItem(A, '<img src=x onerror="window.__xss=1">');
    await A.page.click('#items li.item:nth-child(1) input[type=checkbox]');
    await A.page.click('#items li.item:nth-child(2) button.del');
    await waitFor(async () => (await items(A.page)).length === 2, 'Pane eliminato');
    await reload(A);
    await A.page.click('.listbtn');
    const it = await items(A.page);
    assert.deepEqual(it.map(i => i.text), ['Latte', '<img src=x onerror="window.__xss=1">']);
    assert.equal(it[0].done, true);
    assert.equal(await A.page.evaluate(() => window.__xss), undefined);
  });

  await step('A: condivisione => link con #key=k1.… (frammento), pannello e chiave', async () => {
    await A.page.click('#shareBtn');
    link = await A.page.textContent('#shareLink');
    assert.match(link, /^http:\/\/localhost:\d+\/#key=k1\.[A-Za-z0-9_-]{43}$/);
    token = extractKeyToken(link);
    assert.equal(await A.page.textContent('#shareKey'), token);
    keys = await deriveKeys(parseKeyToken(token).secret);
    roomId = keys.roomId;
  });

  await step('relay: i blob salvati sono ciphertext (decifrabili solo con la chiave), nessun testo in chiaro', async () => {
    const blobs = await waitFor(async () => { const b = await relayBlobs(roomId); return b.length ? b : null; }, 'blob sul relay');
    for (const b of blobs) {
      const raw = Buffer.from(b.data, 'base64');
      assert.equal(raw[0], 1);
      const text = raw.toString('latin1') + b.data;
      for (const word of ['Latte', 'Pane', 'Spesa', 'onerror', 'records', '"text"']) assert.ok(!text.includes(word), 'in chiaro: ' + word);
    }
    // si decifrano con la chiave giusta...
    let seen = '';
    for (const b of blobs) seen += JSON.stringify(await decryptJson(keys.key, roomId, new Uint8Array(Buffer.from(b.data, 'base64'))));
    assert.ok(seen.includes('Latte') && seen.includes('Spesa'));
    // ...e non con una chiave diversa
    const other = await deriveKeys(generateSecret());
    await assert.rejects(decryptJson(other.key, roomId, new Uint8Array(Buffer.from(blobs[0].data, 'base64'))));
  });

  await step('B: apre il link, entra nella lista, vede dati sincronizzati, la chiave sparisce dall\'URL', async () => {
    await open(B);
    await setRelay(B);
    await B.page.goto(link);                                   // solo cambio di hash => hashchange
    await B.page.waitForSelector('#items');
    await waitFor(async () => (await items(B.page)).length === 2, 'sync su B');
    assert.deepEqual((await items(B.page)).map(i => i.text).sort(), ['<img src=x onerror="window.__xss=1">', 'Latte']);
    assert.equal(await B.page.textContent('#listTitle'), 'Spesa');
    assert.equal(await B.page.evaluate(() => location.hash), '');
    assert.equal(await B.page.evaluate(() => window.__xss), undefined);
    // stesso room id => stessa lista
    assert.equal(await B.page.getAttribute('#items li.item', 'data-id') !== null, true);
  });

  await step('B e A: modifiche remote arrivano (B spunta/aggiunge, A le riceve)', async () => {
    await addItem(B, 'Uova');
    await B.page.click('#items li.item:nth-child(1) input[type=checkbox]');   // toglie la spunta a Latte
    await A.page.evaluate(() => window.dispatchEvent(new Event('online')));
    await waitFor(async () => (await items(A.page)).some(i => i.text === 'Uova'), 'Uova su A');
    await waitFor(async () => (await items(A.page))[0].done === false, 'Latte non spuntato su A');
  });

  await step('offline: SW serve la shell, B modifica offline, al ritorno online sync verso A', async () => {
    await B.page.evaluate(async () => { await navigator.serviceWorker.ready; });
    await B.page.reload();
    await waitFor(() => B.page.evaluate(() => !!navigator.serviceWorker.controller), 'SW controller');
    await B.ctx.setOffline(true);
    await B.page.reload();                                      // niente rete: deve arrivare dalla cache del SW
    await B.page.waitForSelector('html[data-ready="1"]');
    await B.page.click('.listbtn');
    assert.ok((await items(B.page)).length >= 3);
    await addItem(B, 'Burro offline');
    await waitFor(async () => (await B.page.getAttribute('#status', 'data-state')) === 'offline', 'stato offline');
    assert.ok(!(await items(A.page)).some(i => i.text === 'Burro offline'));
    await B.ctx.setOffline(false);
    await waitFor(async () => (await B.page.getAttribute('#status', 'data-state')) === 'ok', 'B online/ok', 20000);
    await A.page.evaluate(() => window.dispatchEvent(new Event('online')));
    await waitFor(async () => (await items(A.page)).some(i => i.text === 'Burro offline'), 'Burro offline su A');
  });

  await step('offline completo: nessun relay raggiungibile, l\'app resta usabile e conserva i dati', async () => {
    const C = await newDevice('C');
    await open(C);
    await C.page.evaluate(async () => { await navigator.serviceWorker.ready; });
    await C.page.reload();
    await waitFor(() => C.page.evaluate(() => !!navigator.serviceWorker.controller), 'SW C');
    await C.ctx.setOffline(true);
    await C.page.reload();
    await C.page.waitForSelector('html[data-ready="1"]');
    await C.page.fill('#newTitle', 'Solo offline');
    await C.page.click('#newList');
    await addItem(C, 'Mela');
    await reload(C);
    await C.page.click('.listbtn');
    assert.deepEqual((await items(C.page)).map(i => i.text), ['Mela']);
    await C.ctx.close();
  });

  await step('lista con passphrase: link col solo salt, join con passphrase corretta; errata => lista vuota con avviso', async () => {
    await A.page.click('#backBtn');
    await A.page.fill('#newTitle', 'Segreta');
    await A.page.fill('#newPass', 'frase molto segreta 123');
    await A.page.click('#newList');
    await A.page.waitForSelector('#listTitle');
    await addItem(A, 'Documento-X');
    await A.page.click('#shareBtn');
    const plink = await A.page.textContent('#shareLink');
    assert.match(plink, /#key=p1\./);
    assert.ok(!plink.includes('frase'));
    // join errato
    const D = await newDevice('D');
    await open(D); await setRelay(D);
    await D.page.goto(plink);
    await D.page.waitForSelector('#joinPass');
    await D.page.fill('#joinPass', 'passphrase sbagliata');
    await D.page.click('#joinBtn');
    await D.page.waitForSelector('#emptyHint');
    await sleep(1500);
    assert.deepEqual(await items(D.page), []);
    // join corretto
    await D.page.click('#backBtn');
    await D.page.goto(plink);
    await D.page.waitForSelector('#joinPass');
    await D.page.fill('#joinPass', 'frase molto segreta 123');
    await D.page.click('#joinBtn');
    await waitFor(async () => (await items(D.page)).some(i => i.text === 'Documento-X'), 'Documento-X su D');
    await D.ctx.close();
  });

  await step('chiave malformata (k1.short): errore in italiano «Chiave non valida»', async () => {
    const E = await newDevice('E');
    await open(E);
    for (const bad of ['k1.short', 'p1.short', 'https://x/#key=k1.short', 'k1.AAAA']) {
      await E.page.fill('#joinInput', bad);
      await E.page.click('#joinBtn');
      await E.page.waitForSelector('#notice');
      assert.equal(await E.page.textContent('#notice'), 'Chiave non valida', bad);
      await E.page.fill('#joinInput', '');
    }
    await E.ctx.close();
  });

  await step('chiave k1. valida ma sbagliata: lista vuota con avviso; chiave giusta e lista creata: nessun avviso', async () => {
    const F = await newDevice('F');
    await open(F); await setRelay(F);
    const wrong = 'k1.' + Buffer.from(generateSecret()).toString('base64url');
    await F.page.fill('#joinInput', wrong);
    await F.page.click('#joinBtn');
    await F.page.waitForSelector('#emptyHint');
    assert.match(await F.page.textContent('#emptyHint'), /Controlla di aver incollato la chiave/);
    assert.deepEqual(await items(F.page), []);
    await F.page.click('#backBtn');
    // la chiave giusta della lista di A mostra i dati, senza avviso
    await F.page.goto(link);
    await F.page.waitForSelector('#items');
    await waitFor(async () => (await items(F.page)).length >= 2, 'dati su F');
    await sleep(800);
    assert.equal(await F.page.$('#emptyHint'), null);
    // lista creata da zero e ancora vuota: nessun avviso
    await F.page.click('#backBtn');
    await F.page.fill('#newTitle', 'Vuota mia');
    await F.page.click('#newList');
    await F.page.waitForSelector('#listTitle');
    await sleep(1500);
    assert.equal(await F.page.$('#emptyHint'), null);
    await F.ctx.close();
  });

  await step('privacy sul filo: chiave/passphrase mai inviate (URL, header, body); relay riceve solo blob binari', async () => {
    const secrets = [token, parseKeyToken(token).secret && Buffer.from(parseKeyToken(token).secret).toString('base64').replace(/=+$/, ''), 'frase molto segreta', 'Latte', 'Pane', 'Uova', 'Spesa', 'Documento-X'];
    const relayReqs = wire.filter(w => w.url.startsWith(RELAY));
    assert.ok(relayReqs.length > 5);
    for (const w of wire) {
      for (const s of secrets) {
        assert.ok(!w.url.includes(s) && !w.headers.includes(s) && !w.body.includes(s), 'trapelato in ' + w.method + ' ' + w.url + ': ' + s);
      }
      assert.ok(!w.url.includes('#'), 'frammento nell\'URL');
    }
    for (const w of relayReqs) {
      assert.match(w.url, /^http:\/\/127\.0\.0\.1:\d+\/r\/[0-9a-f]{32}(\?(since=\d+|compact=\d+))?$/);
      assert.ok(!/cookie|authorization/i.test(w.headers), 'header sensibili verso il relay');
    }
  });

  await step('nessun errore JS/console durante i flussi', async () => {
    const real = errors.filter(e => !/Failed to load resource.*(offline|ERR_INTERNET_DISCONNECTED)|net::ERR_INTERNET_DISCONNECTED|Failed to fetch/i.test(e));
    assert.deepEqual(real, []);
  });

  console.log('\nE2E: ' + passed + ' passed, ' + (results.length - passed) + ' failed');
} catch (e) {
  process.exitCode = 1;
  console.log('\nE2E interrotto: ' + (e.message || e).split('\n')[0]);
} finally {
  await cleanup();
  process.exit(process.exitCode || 0);
}
