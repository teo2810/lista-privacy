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
  async function gotoNew(dev) {                // UI v3: creazione/unione liste nella scheda «Nuova» di Liste
    await dev.page.click('#nav-liste');
    await dev.page.click('#tab-new');                // UI v4: «Nuova lista» apre la finestra «Aggiungi» (modo nuova lista)
    await dev.page.waitForFunction(() => document.querySelector('#sheet').dataset.anim === 'open' && !!document.querySelector('#newTitle'));
  }
  async function setRelay(dev) {
    await dev.page.click('#nav-altro');          // UI v3: impostazioni del relay in «Altro»
    await dev.page.click('#settingsBtn');
    await dev.page.fill('#relayInput', RELAY);
    await dev.page.click('#settingsSave');
  }
  async function addItem(dev, text) {
    await dev.page.fill('#addInput', text);
    await dev.page.click('#addBtn');
    await waitFor(async () => (await items(dev.page)).some(i => i.text === text), 'item ' + text);
  }
  async function openFirst(dev) {             // UI v4: Liste = griglia di schede, un tocco apre la lista
    await dev.page.click('#nav-liste');
    await dev.page.click('.ltile[data-id]');
    await dev.page.waitForSelector('#items');
  }
  const sheetOpen = p => p.waitForFunction(() => document.querySelector('#sheet').dataset.anim === 'open' && !!document.querySelector('#addSheet input'));
  const sheetClosed = p => p.waitForFunction(() => document.querySelector('#sheet').hidden);
  async function openSheet(p, sel) { await p.click(sel); await sheetOpen(p); }
  async function relayBlobs(roomId) { return (await (await fetch(RELAY + '/r/' + roomId + '?since=0')).json()).blobs; }

  const A = await newDevice('A');
  const B = await newDevice('B');
  let link, token, roomId, keys;

  await step('A: crea lista, aggiunge/spunta/elimina voci, persiste dopo reload (IndexedDB)', async () => {
    await open(A);
    await setRelay(A);
    await gotoNew(A);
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
    await openFirst(A);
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
    await openFirst(B);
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
    await gotoNew(C);
    await C.page.fill('#newTitle', 'Solo offline');
    await C.page.click('#newList');
    await addItem(C, 'Mela');
    await reload(C);
    await openFirst(C);
    assert.deepEqual((await items(C.page)).map(i => i.text), ['Mela']);
    await C.ctx.close();
  });

  await step('lista con passphrase: link col solo salt, join con passphrase corretta; errata => lista vuota con avviso', async () => {
    await A.page.click('#backBtn');
    await gotoNew(A);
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
    await gotoNew(E);
    await E.page.click('#mode-join');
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
    await gotoNew(F);
    await F.page.click('#mode-join');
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
    await gotoNew(F);
    await F.page.fill('#newTitle', 'Vuota mia');
    await F.page.click('#newList');
    await F.page.waitForSelector('#listTitle');
    await sleep(1500);
    assert.equal(await F.page.$('#emptyHint'), null);
    await F.ctx.close();
  });


  // ---------------------------------------------------------------- UI v3 famiglia
  const navColor = p => p.getAttribute('#nav', 'data-color');
  const idle = p => p.waitForFunction(() => document.querySelector('#nav').dataset.liquid === 'idle');
  let famLink, link2, plink2;
  const G = await newDevice('G');
  await step('v3: nav a 5 voci di uguale larghezza, colore dominante per schermata (Oggi pesca, Spesa menta, Premi giallo, Calendario lilla)', async () => {
    await open(G);
    await setRelay(G);
    const widths = await G.page.$$eval('#nav .nv', b => b.map(x => Math.round(x.getBoundingClientRect().width)));
    assert.deepEqual(await G.page.$$eval('#nav .nv', b => b.map(x => x.textContent.trim())), ['Oggi', 'Liste', 'Calendario', 'Spese', 'Altro']);
    assert.ok(Math.max(...widths) - Math.min(...widths) <= 1, 'larghezze ' + widths);
    await G.page.click('#demoBtn');
    await G.page.waitForSelector('#statItems');
    assert.equal(await navColor(G.page), '#FFD3C2');
    assert.equal(await G.page.textContent('#statItems'), '7');
    assert.equal(await G.page.textContent('#statEvents'), '2');
    await G.page.click('#nav-liste'); await idle(G.page);
    assert.equal(await navColor(G.page), '#C9EFE0');
    assert.deepEqual(await G.page.$$eval('.ltile .tn', t => t.map(x => x.textContent.trim())), ['Spesa', 'Compiti', 'Premi', 'To-do', 'Nuova lista']);
    assert.equal(await G.page.getAttribute('#tab-new', 'aria-label'), 'Nuova lista');
    await G.page.click('.ltile[data-kind=spesa]'); await idle(G.page);
    assert.equal(await G.page.textContent('#listTitle'), 'Spesa');
    assert.equal(await navColor(G.page), '#C9EFE0');
    await G.page.click('#backBtn');
    await G.page.click('.ltile[data-kind=premi]'); await idle(G.page);
    assert.equal(await navColor(G.page), '#FFE7A8');
    await G.page.click('#nav-calendario'); await idle(G.page);
    assert.equal(await navColor(G.page), '#E4DDF8');
    await G.page.click('#nav-spese'); await idle(G.page);
    assert.equal(await navColor(G.page), '#DDEFC9');
    await G.page.click('#nav-altro'); await idle(G.page);
    assert.equal(await navColor(G.page), '#ECE6DD');
    assert.ok(await G.page.$('#nav-altro[aria-current=page]'));
    assert.ok(!/meteo/i.test(await G.page.textContent('body')), 'niente meteo');
  });

  await step('v3: indicatore liquido si allunga (goccia) e si richiude sulla nuova voce; reduced motion => salto senza stretch', async () => {
    await G.page.click('#nav-oggi'); await idle(G.page);
    const itemW = await G.page.$eval('#nav-oggi', b => b.getBoundingClientRect().width);
    const r = await G.page.evaluate(() => new Promise(res => {
      const p = document.querySelector('#nav .liquid path'); let max = 0, moving = false;
      document.querySelector('#nav-calendario').click();
      const t0 = performance.now();
      const f = () => { max = Math.max(max, p.getBBox().width); moving ||= document.querySelector('#nav').dataset.liquid === 'moving';
        if (performance.now() - t0 < 800) requestAnimationFrame(f); else res({ max, moving }); };
      requestAnimationFrame(f);
    }));
    assert.ok(r.moving, 'stato moving');
    assert.ok(r.max > itemW * 1.4, 'stretch ' + r.max + ' vs ' + itemW);
    await idle(G.page);
    const endW = await G.page.evaluate(() => document.querySelector('#nav .liquid path').getBBox().width);
    assert.ok(Math.abs(endW - itemW) < 2, 'contratta ' + endW);
    const R = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
    const rp = await R.newPage();
    await rp.goto(WEB_URL + '/'); await rp.waitForSelector('html[data-ready="1"]');
    await rp.click('#nav-calendario');
    assert.equal(await rp.getAttribute('#nav', 'data-liquid'), 'idle');
    assert.equal(await navColor(rp), '#E4DDF8');
    await R.close();
  });

  await step('v3: Premi (spunta missione => stelline), Calendario (nuovo evento) e Spese (nuova spesa) persistono dopo reload', async () => {
    await G.page.click('#nav-liste');
    await G.page.click('.ltile[data-kind=premi]');
    assert.equal(await G.page.textContent('#goalCount'), '8 / 10');
    await G.page.click('#items li.kit:nth-child(2) .kcb');
    await waitFor(async () => (await G.page.textContent('#goalCount')) === '9 / 10', 'stelline 9');
    await G.page.click('#nav-calendario');
    await openSheet(G.page, '#calAdd');
    assert.equal(await G.page.getAttribute('.ty.on', 'data-type'), 'evento');
    await G.page.fill('#addName', 'Recita di Natale');
    await G.page.fill('#addTime', '17:15');
    await G.page.click('#addSave'); await sheetClosed(G.page);
    await waitFor(async () => (await G.page.textContent('#agenda')).includes('Recita di Natale'), 'evento in agenda');
    await G.page.click('#nav-spese');
    const before = await G.page.textContent('#speseTotal');
    await openSheet(G.page, '#expenseOpen');
    assert.equal(await G.page.getAttribute('.ty.on', 'data-type'), 'spesa');
    await G.page.fill('#addName', 'Gelato');
    await G.page.fill('#addAmount', '12,50');
    await G.page.click('#addSave'); await sheetClosed(G.page);
    await waitFor(async () => (await G.page.textContent('#speseTotal')) !== before, 'totale aggiornato');
    const cents = s => Number(s.replace(/[^0-9]/g, ''));
    assert.equal(cents(await G.page.textContent('#speseTotal')) - cents(before), 1250);
    await reload(G);
    await G.page.click('#nav-calendario');
    assert.ok((await G.page.textContent('#agenda')).includes('Recita di Natale'));
    await G.page.click('#nav-spese');
    assert.ok((await G.page.textContent('#expenses')).includes('Gelato'));
  });

  await step('v3: Spese rifiuta 0, negativi e importi oltre il limite con messaggio italiano (niente salvataggio né clamp silenzioso)', async () => {
    await G.page.click('#nav-spese');
    const before = await G.page.textContent('#speseTotal');
    const n0 = (await G.page.$$('#expenses li.exp')).length;
    const attempt = async amt => {
      if (await G.page.$eval('#sheet', e => e.hidden)) await openSheet(G.page, '#expenseOpen');
      await G.page.fill('#addName', 'Prova importo'); await G.page.fill('#addAmount', amt); await G.page.click('#addSave');
      await G.page.waitForSelector('#formError');
      return G.page.textContent('#formError');
    };
    assert.match(await attempt('0'), /maggiore di zero/);
    assert.match(await attempt('0,00'), /maggiore di zero/);
    assert.match(await attempt('-5'), /non può essere negativo/);
    assert.match(await attempt('-0,50'), /non può essere negativo/);
    assert.match(await attempt('999999999999'), /troppo alto.*€ 1\.000\.000,00.*non è stato salvato/i);
    assert.match(await attempt('1000000,01'), /troppo alto/i);
    assert.match(await attempt('abc'), /Inserisci descrizione e importo/);
    assert.equal(await G.page.textContent('#speseTotal'), before, 'totale invariato');
    assert.equal((await G.page.$$('#expenses li.exp')).length, n0, 'nessuna spesa aggiunta');
    await G.page.click('#addClose'); await sheetClosed(G.page);
  });

  await step('v3: persona e note mostrate una sola volta (Calendario, agenda, Oggi)', async () => {
    const dup = /(.{3,}?) · \1(?![\p{L}\p{N}])/u;
    await G.page.click('#nav-calendario');
    for (const [title, who, note] of [['Gita al lago', '', 'Tutta la famiglia'], ['Compleanno di Nico', 'Nico', '']]) {
      await openSheet(G.page, '#calAdd');
      await G.page.fill('#addName', title);
      if (who) await G.page.click('.pp[data-who="' + who + '"]');
      await G.page.click('#addSave'); await sheetClosed(G.page);
      await waitFor(async () => (await G.page.textContent('#agenda')).includes(title), 'evento ' + title);
    }
    const sub = async t => G.page.$eval('#agenda .agi:has(.n:text-is("' + t + '")) .agt', e => e.textContent);
    assert.equal(await sub('Gita al lago'), 'Gita al lagoTutta la famiglia');
    assert.equal(await sub('Compleanno di Nico'), 'Compleanno di Nico');
    assert.ok(!dup.test(await G.page.textContent('#agenda')), 'ripetizione in agenda');
    await G.page.click('#nav-oggi');
    assert.ok(!dup.test(await G.page.textContent('#app')), 'ripetizione in Oggi');
  });

  await step('v3: badge di stato identico in tutte le schermate (stesso stato => stesso testo)', async () => {
    const seen = new Map();
    for (const nav of ['#nav-oggi', '#nav-liste', '#nav-calendario', '#nav-spese', '#nav-altro']) {
      await G.page.click(nav);
      const st = await G.page.$eval('#status', e => [e.dataset.state, e.textContent.trim(), e.className]);
      assert.equal(seen.get(st[0]) ?? st[1], st[1], 'testo diverso per ' + st[0] + ' in ' + nav);
      seen.set(st[0], st[1]);
    }
    await G.page.click('#goRoutine');
    const st = await G.page.$eval('#status', e => [e.dataset.state, e.textContent.trim()]);
    assert.equal(seen.get(st[0]) ?? st[1], st[1], 'testo diverso in Routine');
    assert.ok(!(await G.page.textContent('body')).includes('Cifrato'), 'niente badge «Cifrato» statico');
  });

  await step('v3: layout 390 px: «+» sempre visibile (>=48), sfumatura sotto la barra senza bloccare i tap, giorni/chip >=44, titoli card Oggi allineati', async () => {
    await G.page.setViewportSize({ width: 390, height: 844 });
    await G.page.click('#nav-liste');
    for (const sel of ['#addTop']) {
      const b = await G.page.$eval(sel, e => { const r = e.getBoundingClientRect(); return { x: r.x, r: r.right, w: r.width, h: r.height }; });
      assert.ok(b.x >= 0 && b.r <= 390 && b.w >= 48 && b.h >= 48, JSON.stringify(b));
    }
    await G.page.click('#tab-new');
    await sheetOpen(G.page);
    assert.ok(await G.page.isVisible('#newTitle'), 'finestra Nuova lista');
    await G.page.click('#addClose'); await sheetClosed(G.page);
    await G.page.click('#backBtn');
    const fade = await G.page.$eval('.navfade', e => { const s = getComputedStyle(e); const r = e.getBoundingClientRect(); return { pe: s.pointerEvents, bg: s.backgroundImage, pos: s.position, top: r.top, bottom: r.bottom, vh: innerHeight }; });
    assert.equal(fade.pe, 'none'); assert.match(fade.bg, /gradient/); assert.equal(fade.pos, 'fixed'); assert.equal(Math.round(fade.bottom), fade.vh);
    await G.page.click('#nav-oggi');
    const titles = await G.page.$$eval('.grid > .card > .ct', els => els.slice(0, 2).map(e => Math.round(e.getBoundingClientRect().top)));   // Liste e Calendario (stessa riga)
    assert.equal(titles.length, 2);
    assert.ok(Math.abs(titles[0] - titles[1]) <= 1, 'titoli card non allineati ' + titles);
    await G.page.click('#nav-calendario');
    const cells = await G.page.$$eval('#calDays button, .chips .chip', els => els.map(e => Math.round(e.getBoundingClientRect().height)));
    assert.ok(Math.min(...cells) >= 44, 'minimo ' + Math.min(...cells));
    for (const w of [360, 320]) {                                   // riepilogo Premi non troncato nella card Liste
      await G.page.setViewportSize({ width: w, height: 700 });
      await G.page.click('#nav-oggi');
      const cut = await G.page.$$eval('.li .c', els => els.filter(e => e.scrollWidth > e.clientWidth + 1 || e.getBoundingClientRect().right > innerWidth).map(e => e.textContent));
      assert.deepEqual(cut, [], 'troncato a ' + w);
      assert.equal(await G.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'scroll orizzontale a ' + w);
    }
    await G.page.setViewportSize({ width: 420, height: 800 });
  });

  await step('v3: contrasto testo >= 4,5:1 (giorni calendario, orari, badge «tra N giorni», timer)', async () => {
    const lum = ([r, g, b]) => { const c = [r, g, b].map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
    const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const measure = sel => G.page.$$eval(sel, els => els.map(el => {
      const rgb = s => (s.match(/[\d.]+/g) || []).slice(0, 4).map(Number);
      let bg = [255, 255, 255]; for (let n = el; n; n = n.parentElement) { const c = rgb(getComputedStyle(n).backgroundColor); if (c.length === 3 || (c.length === 4 && c[3] === 1)) { bg = c.slice(0, 3); break; } }
      return { fg: rgb(getComputedStyle(el).color).slice(0, 3), bg, t: el.textContent.slice(0, 20) };
    }));
    const checks = [];
    await G.page.click('#nav-calendario');
    for (const sel of ['.wk div', '#calDays button.o > span:first-child', '.agi .tag', '.agi .s', '.agi .h']) checks.push(...await measure(sel));
    await G.page.click('#nav-oggi');
    for (const sel of ['.ev .tm', '.ev .wh', '.timer .ts', '.hint', '.small']) checks.push(...await measure(sel));
    assert.ok(checks.length > 20, 'campioni ' + checks.length);
    const low = checks.filter(c => ratio(c.fg, c.bg) < 4.5).map(c => c.t + ' ' + ratio(c.fg, c.bg).toFixed(2));
    assert.deepEqual(low, []);
  });

  await step('v3: spazio famiglia condiviso via link #key=: un altro device riceve calendario e spese (cifrati sul relay)', async () => {
    await G.page.click('#nav-altro');
    await G.page.click('#famshareBtn');
    famLink = await G.page.textContent('#famshareLink');
    assert.match(famLink, /\/#key=k1\./);
    const fk = await deriveKeys(parseKeyToken(extractKeyToken(famLink)).secret);
    const blobs = await waitFor(async () => { const b = await relayBlobs(fk.roomId); return b.length ? b : null; }, 'blob famiglia');
    for (const b of blobs) { const text = Buffer.from(b.data, 'base64').toString('latin1') + b.data; for (const w of ['Piscina', 'Gelato', 'Riunione', 'Mamma']) assert.ok(!text.includes(w), 'in chiaro: ' + w); }
    const H = await newDevice('H');
    await open(H); await setRelay(H);
    await H.page.goto(famLink);
    await waitFor(async () => { await H.page.click('#nav-calendario'); return (await H.page.textContent('#agenda')).includes('Recita di Natale'); }, 'calendario su H', 20000);
    await H.page.click('#nav-spese');
    assert.ok((await H.page.textContent('#expenses')).includes('Gelato'));
    await H.ctx.close();
  });

  await step('privacy sul filo: chiave/passphrase mai inviate (URL, header, body); relay riceve solo blob binari', async () => {
    const secrets = [token, parseKeyToken(token).secret && Buffer.from(parseKeyToken(token).secret).toString('base64').replace(/=+$/, ''), 'frase molto segreta', 'Latte', 'Pane', 'Uova', 'Spesa', 'Documento-X', 'Piscina', 'Serata film', 'Bolletta luce', 'Recita di Natale', 'Gelato'];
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

  await step('v4: Liste a griglia 2 colonne (icona, nome 22 px, conteggio, avatar con anello), «Nuova lista» tratteggiata per ultima, a 320/360/390/414 anche con 6 liste', async () => {
    await G.page.click('#nav-liste');
    for (const name of ['Gita', 'Festa']) {
      await G.page.click('#tab-new');
      await G.page.fill('#newTitle', name); await G.page.click('#newList');
      await G.page.waitForSelector('#listTitle');
      await G.page.click('#backBtn');
      await waitFor(async () => (await G.page.$$eval('.ltile .tn', t => t.map(x => x.textContent))).includes(name), 'lista ' + name);
    }
    assert.equal((await G.page.$$('.ltile[data-id]')).length, 6);
    for (const w of [320, 360, 390, 414]) {
      await G.page.setViewportSize({ width: w, height: 844 }); await G.page.waitForTimeout(250);
      const r = await G.page.evaluate(() => {
        const tiles = [...document.querySelectorAll('.ltile')].map(t => { const b = t.getBoundingClientRect(); return { t: t.querySelector('.tn').textContent, l: b.left, r: b.right, top: Math.round(b.top), w: b.width, h: b.height, fs: parseFloat(getComputedStyle(t.querySelector('.tn')).fontSize), icon: t.querySelector('.ti')?.textContent || 'svg', dashed: getComputedStyle(t).borderStyle, cnt: t.querySelector('.tc')?.textContent || '', rings: [...t.querySelectorAll('.avs .a')].map(a => getComputedStyle(a).boxShadow) }; });
        return { tiles, cols: new Set(tiles.map(t => Math.round(t.l))).size, hscroll: document.documentElement.scrollWidth > innerWidth };
      });
      assert.equal(r.cols, 2, 'due colonne a ' + w);
      assert.equal(r.tiles.length, 7);
      assert.equal(r.tiles.at(-1).t, 'Nuova lista'); assert.equal(r.tiles.at(-1).dashed, 'dashed');
      for (const t of r.tiles) assert.ok(t.l >= 0 && t.r <= w + 0.5 && t.h >= 140 && t.w >= 120, 'scheda ' + JSON.stringify(t));
      for (const t of r.tiles.slice(0, 4)) { assert.ok(t.fs >= (w < 375 ? 19 : 22), 'nome ' + t.fs); assert.ok(t.cnt.length > 0); }
      assert.equal(r.tiles[0].icon, '🛒');
      assert.ok(r.tiles[0].rings.length >= 1 && r.tiles[0].rings.every(x => /inset/.test(x)), 'anello avatar');
      assert.equal(r.hscroll, false);
    }
    await G.page.setViewportSize({ width: 360, height: 844 });
    await G.page.click('.ltile[data-kind=todo]');
    await waitFor(async () => (await G.page.textContent('#listTitle')) === 'To-do', 'To-do aperto');
    await G.page.setViewportSize({ width: 420, height: 800 });
    // rimuove le 2 liste di prova (la griglia torna a 4 + Nuova)
    for (const name of ['Gita', 'Festa']) {
      await G.page.click('#nav-liste');
      await G.page.click('.ltile:has(.tn:text-is("' + name + '"))');
      G.page.once('dialog', d => d.accept());
      await G.page.click('#deleteListBtn');
      await waitFor(async () => !(await G.page.$('.ltile:has(.tn:text-is("' + name + '"))')), 'rimossa ' + name);
    }
  });

  await step('v3 giro 2: sottotitolo «N liste · condivise con la famiglia» su una riga a 320/360/390/414; intestazioni senza sovrapposizioni', async () => {
    for (const w of [320, 360, 390, 414]) {
      await G.page.setViewportSize({ width: w, height: 844 });
      for (const nav of ['#nav-liste', '#nav-calendario', '#nav-spese', '#nav-altro']) {
        await G.page.click(nav); await G.page.waitForTimeout(200);
        const r = await G.page.evaluate(() => {
          const sub = document.querySelector('.top .sub'); const h1 = document.querySelector('.top .h1');
          const lh = parseFloat(getComputedStyle(sub).fontSize) * 1.6;
          const boxes = [...document.querySelectorAll('.top > *')].map(e => { const b = e.getBoundingClientRect(); return { c: e.className, l: b.left, r: b.right, t: b.top, b: b.bottom }; });
          let overlap = false;
          for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) { const a = boxes[i], b = boxes[j]; if (!(a.r <= b.l + 0.5 || a.l >= b.r - 0.5 || a.b <= b.t + 0.5 || a.t >= b.b - 0.5)) overlap = true; }
          return { sub: sub.textContent, subOneLine: sub.getBoundingClientRect().height < lh && sub.scrollWidth <= sub.clientWidth + 1, h1Lines: Math.round(h1.getBoundingClientRect().height / (parseFloat(getComputedStyle(h1).fontSize) * 1.3)), overlap, h1h: h1.getBoundingClientRect().height, h1w: h1.getBoundingClientRect().width, subh: sub.getBoundingClientRect().height, boxes };
        });
        assert.ok(r.subOneLine, 'sottotitolo su più righe a ' + w + ' in ' + nav + ': ' + r.sub);
        assert.equal(r.h1Lines, 1, 'titolo su più righe a ' + w + ' in ' + nav);
        assert.equal(r.overlap, false, 'sovrapposizione intestazione a ' + w + ' in ' + nav);
      }
    }
    await G.page.setViewportSize({ width: 420, height: 800 });
  });

  await step('v3 giro 2: Spese accetta «1.000» e «1.000.000» (punto delle migliaia) e salva 1000 / 1000000', async () => {
    await G.page.click('#nav-spese');
    for (const [amt, shown] of [['1.000', '€ 1.000,00'], ['1.000.000', '€ 1.000.000,00'], ['2.500,50', '€ 2.500,50']]) {
      await openSheet(G.page, '#expenseOpen');
      const n0 = (await G.page.$$('#expenses li.exp')).length;
      await G.page.fill('#addName', 'Migliaia ' + amt); await G.page.fill('#addAmount', amt); await G.page.click('#addSave'); await sheetClosed(G.page);
      await waitFor(async () => (await G.page.$$('#expenses li.exp')).length === n0 + 1, 'spesa ' + amt);
      const row = await G.page.$$eval('#expenses li.exp', (els, a) => els.find(x => x.querySelector('.nm')?.textContent === 'Migliaia ' + a)?.querySelector('.amt')?.textContent, amt);
      assert.equal(row, shown, 'importo salvato per ' + amt);
    }
  });

  await step('v3 giro 2: chip persona del Calendario tutti interi dentro lo schermo a 360/390/414 (>= 44 px)', async () => {
    await G.page.click('#nav-calendario');
    for (const w of [320, 360, 390, 414]) {
      await G.page.setViewportSize({ width: w, height: 844 }); await G.page.waitForTimeout(250);
      const chips = await G.page.$$eval('.chips .chip', els => els.map(e => { const b = e.getBoundingClientRect(); return { t: e.textContent.trim(), l: Math.round(b.left), r: Math.round(b.right), w: Math.round(b.width), h: Math.round(b.height) }; }));
      assert.equal(chips.length, 5);
      const out = chips.filter(c => c.l < 0 || c.r > w || c.h < 44 || c.w < 44);
      if (w >= 360) assert.deepEqual(out, [], 'chip fuori/piccoli a ' + w);
      else assert.deepEqual(chips.filter(c => c.r > w || c.l < 0), [], 'chip fuori a 320 (vanno a capo, ma interi)');
      assert.equal(await G.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    }
    await G.page.click('.chips .chip[data-who="Nico"]');
    assert.equal(await G.page.getAttribute('.chips .chip[data-who="Nico"]', 'aria-pressed'), 'true');
    await G.page.click('.chips .chip:first-child');
    await G.page.setViewportSize({ width: 420, height: 800 });
  });

  await step('v4: senza scroll a 390x844 (e 360/320) su Oggi, Liste e Calendario; card Spese e Routine intere sopra la barra', async () => {
    // device nuovo con i soli dati demo (gli altri passi aggiungono eventi/spese di prova: elenchi lunghi => scroll ammesso)
    const V = await newDevice('V');
    await open(V); await V.page.click('#nav-altro'); await V.page.click('#demoBtn'); await V.page.waitForSelector('#statItems');
    for (const w of [390, 360, 320]) {
      await V.page.setViewportSize({ width: w, height: 844 });
      for (const sc of ['oggi', 'liste', 'calendario']) {
        await V.page.click('#nav-' + sc); await V.page.waitForTimeout(500);
        const r = await V.page.evaluate(() => {
          const nav = document.querySelector('#nav').getBoundingClientRect().top;
          const bottom = Math.max(...[...document.querySelectorAll('#app .screen > *')].map(e => e.getBoundingClientRect().bottom));
          const cards = ['#cardSpese', '.grid > section.card:last-child'].map(s => document.querySelector(s)?.getBoundingClientRect().bottom ?? 0);
          return { scroll: document.documentElement.scrollHeight > innerHeight, bottom, nav, cards };
        });
        assert.equal(r.scroll, false, 'scroll in ' + sc + ' a ' + w + ' ' + JSON.stringify(r));
        assert.ok(r.bottom <= r.nav, 'contenuto sotto la barra in ' + sc + ' a ' + w);
        if (sc === 'oggi') for (const c of r.cards) assert.ok(c > 0 && c <= r.nav, 'card Spese/Routine tagliata a ' + w);
      }
    }
    await V.ctx.close();
  });

  await step('v4: ogni «+» apre la stessa finestra «Aggiungi» col tipo della schermata preselezionato (6 tessere, Nome, 2 campi, Per chi?, Salva)', async () => {
    const cases = [['#nav-liste', '#addTop', 'voce', ['addQty', 'addList']], ['#nav-calendario', '#calAdd', 'evento', ['addDate', 'addTime']], ['#nav-spese', '#expenseOpen', 'spesa', ['addAmount', 'addCat']],
      ['#nav-oggi', '#addMemberHome', 'persona', ['addRole']], ['#nav-altro', '#memberOpen', 'persona', ['addRole']]];
    for (const [nav, plus, type, fields] of cases) {
      await G.page.click(nav);
      await openSheet(G.page, plus);
      const r = await G.page.evaluate(() => ({ tiles: [...document.querySelectorAll('#addSheet .ty')].map(t => t.dataset.type), on: document.querySelector('.ty.on').dataset.type, ids: [...document.querySelectorAll('#addSheet input[id], #addSheet select[id]')].map(e => e.id), people: document.querySelectorAll('#addSheet .pp').length, save: document.querySelector('#addSave').getBoundingClientRect().height, modal: document.querySelector('#addSheet').getAttribute('aria-modal'), inert: document.querySelector('#app').inert }));
      assert.deepEqual(r.tiles, ['voce', 'evento', 'spesa', 'missione', 'promemoria', 'persona']);
      assert.equal(r.on, type, plus);
      for (const f of ['addName', ...fields]) assert.ok(r.ids.includes(f), f + ' in ' + type);
      assert.equal(r.people, type === 'persona' ? 0 : 4);
      assert.ok(r.save >= 56); assert.equal(r.modal, 'true'); assert.equal(r.inert, true);
      await G.page.keyboard.press('Escape'); await sheetClosed(G.page);
    }
    // Routine -> Promemoria (e Timer); Premi -> Missione (bambino preselezionato)
    await G.page.click('#nav-altro'); await G.page.click('#goRoutine');
    await openSheet(G.page, '#routineOpen'); assert.equal(await G.page.getAttribute('.ty.on', 'data-type'), 'promemoria'); await G.page.click('#addClose'); await sheetClosed(G.page);
    await openSheet(G.page, '#timerOpen'); assert.equal(await G.page.getAttribute('.ty.on', 'data-type'), 'promemoria'); await G.page.click('#addClose'); await sheetClosed(G.page);
    await G.page.click('#nav-liste'); await G.page.click('.ltile[data-kind=premi]');
    await openSheet(G.page, '#addTop'); assert.equal(await G.page.getAttribute('.ty.on', 'data-type'), 'missione');
    assert.equal(await G.page.getAttribute('.pp.on', 'data-who'), await G.page.getAttribute('.jar.on', 'data-kid'));
    await G.page.click('#addClose'); await sheetClosed(G.page);
  });

  await step('v4 giro 2: «Nuova lista», «Nuovo timer», «Nuovo promemoria» e «Crea una lista» aprono la finestra «Aggiungi» (animazione liquida) col tipo giusto; nessun id duplicato', async () => {
    const p = G.page;
    const goo = async sel => { await p.click(sel); const r = await p.evaluate(() => ({ anim: document.querySelector('#sheet').dataset.anim, goo: !!document.querySelector('#sheet .goo'), d: document.getAnimations().map(a => a.effect.getTiming().duration) })); assert.equal(r.anim, 'opening', sel); assert.ok(r.goo && r.d.includes(700), sel + ' ' + JSON.stringify(r)); await sheetOpen(p); };
    const dups = () => p.evaluate(() => { const ids = [...document.querySelectorAll('[id]')].map(e => e.id); return ids.filter((x, i) => ids.indexOf(x) !== i); });
    const screenBefore = () => p.evaluate(() => document.documentElement.dataset.screen);
    await p.click('#nav-liste'); await p.click('#backBtn').catch(() => {});
    await p.click('#nav-liste');
    await goo('#tab-new');
    assert.equal(await screenBefore(), 'liste');
    assert.equal((await p.$$('.ty.on')).length, 0);   // giro 3: modo nuova lista, nessuna tessera selezionata
    assert.ok(await p.isVisible('#newTitle') && await p.isVisible('#newKind') && await p.isVisible('#newPass') && await p.isVisible('#mode-join') && await p.isVisible('#newList'));
    assert.deepEqual(await dups(), []);
    await p.click('#mode-join'); assert.ok(await p.isVisible('#joinInput') && await p.isVisible('#joinBtn'));
    await p.click('#mode-item'); assert.ok(await p.isVisible('#addName') && await p.isVisible('#addSave'));
    assert.deepEqual(await dups(), []);
    await p.click('#addClose'); await sheetClosed(p);
    await p.click('#nav-altro'); await p.click('#goRoutine');
    assert.deepEqual(await dups(), []);
    assert.deepEqual(await p.$$eval('#app .screen button.addopen', b => b.map(x => x.id)), ['routineOpen', 'timerOpen']);
    await goo('#routineOpen');
    assert.equal(await p.getAttribute('.ty.on', 'data-type'), 'promemoria'); assert.equal(await p.getAttribute('#addTimer', 'aria-checked'), 'false'); assert.ok(await p.isVisible('#addDate'));
    await p.click('#addClose'); await sheetClosed(p);
    await goo('#timerOpen');
    assert.equal(await p.getAttribute('.ty.on', 'data-type'), 'promemoria'); assert.equal(await p.getAttribute('#addTimer', 'aria-checked'), 'true'); assert.ok(await p.isVisible('#addMins')); assert.equal(await p.inputValue('#addMins'), '30');
    assert.deepEqual(await dups(), []);
    await p.click('#addClose'); await sheetClosed(p);
    for (const [nav, sel] of [['#nav-oggi', null], ['#nav-liste', null], ['#nav-calendario', null], ['#nav-spese', null], ['#nav-altro', null]]) { await p.click(nav); assert.deepEqual(await dups(), [], nav); }
    // aggiunta rapida in lista aperta: nessun «+» che non apra la finestra (il pulsante è un invio, icona di spunta)
    await p.click('#nav-liste'); await p.click('.ltile[data-kind=spesa]');
    assert.equal(await p.$eval('#addBtn', b => b.querySelectorAll('path')[0].getAttribute('d')), 'M5 12.5l4.5 4.5L19 7.5');
  });

  await step('v4 giro 2: dalla finestra si crea una lista (anche con passphrase) e ci si unisce con link/chiave, come prima', async () => {
    const p = G.page;
    await p.click('#nav-liste'); await p.click('#backBtn').catch(() => {}); await p.click('#nav-liste');
    await p.click('#tab-new'); await sheetOpen(p);
    await p.fill('#newTitle', 'Lista dalla finestra'); await p.selectOption('#newKind', 'compiti'); await p.click('#newList');
    await p.waitForSelector('#listTitle'); assert.equal(await p.textContent('#listTitle'), 'Lista dalla finestra');
    assert.equal(await p.$eval('#sheet', e => e.hidden), true);
    await p.click('#shareBtn'); link2 = await p.textContent('#shareLink'); assert.match(link2, /#key=k1\./);
    // con passphrase: il link ha solo il salt
    await p.click('#backBtn'); await p.click('#tab-new'); await sheetOpen(p);
    await p.fill('#newTitle', 'Lista con frase'); await p.fill('#newPass', 'frase finestra v4'); await p.click('#newList');
    await p.waitForSelector('#listTitle'); await p.click('#shareBtn');
    plink2 = await p.textContent('#shareLink'); assert.match(plink2, /#key=p1\./); assert.ok(!plink2.includes('frase'));
    // unisciti dalla finestra con la chiave di un'altra lista (il device I parte da zero)
    const I = await newDevice('I');
    await open(I);
    await I.page.click('#nav-liste'); await I.page.click('#tab-new'); await sheetOpen(I.page);
    await I.page.click('#mode-join'); await I.page.fill('#joinInput', 'k1.short'); await I.page.click('#joinBtn');
    assert.equal(await I.page.textContent('#notice'), 'Chiave non valida');
    await I.page.fill('#joinInput', link2); await I.page.click('#joinBtn');
    await I.page.waitForSelector('#listTitle');
    assert.equal(await I.page.$eval('#sheet', e => e.hidden), true);
    // link con passphrase: la finestra chiede la passphrase
    await I.page.click('#backBtn'); await I.page.click('#tab-new'); await sheetOpen(I.page);
    await I.page.click('#mode-join'); await I.page.fill('#joinInput', plink2); await I.page.click('#joinBtn');
    await I.page.waitForSelector('#joinPass'); await I.page.fill('#joinPass', 'frase finestra v4'); await I.page.click('#joinBtn');
    await I.page.waitForSelector('#listTitle');
    await I.ctx.close();
    await p.click('#backBtn');
  });

  await step('v4 giro 2: il timer si crea dalla finestra (minuti + persona), compare in Routine e si avvia; minuti non validi rifiutati', async () => {
    const p = G.page;
    await p.click('#nav-altro'); await p.click('#goRoutine');
    await openSheet(p, '#timerOpen');
    await p.fill('#addName', 'Timer compiti v4'); await p.fill('#addMins', '0'); await p.click('#addSave');
    assert.match(await p.textContent('#formError'), /minuti/i);
    await p.fill('#addMins', '45'); await p.fill('#addTime', '17:00'); await p.click('.pp[data-who="Nico"]');
    await p.click('#addSave'); await sheetClosed(p);
    const row = await waitFor(async () => p.$$eval('#routines li.kit', els => els.find(x => x.textContent.includes('Timer compiti v4'))?.textContent), 'timer in routine');
    assert.ok(row.includes('timer 45 min') && row.includes('Nico'), row);
    const btn = await p.$('#routines li.kit:has(.nm:text-is("Timer compiti v4")) .kcb.play'); assert.ok(btn, 'pulsante avvio timer');
    await btn.click();
    await waitFor(async () => (await p.textContent('#routines li.kit:has(.nm:text-is("Timer compiti v4")) [data-timer]')).startsWith('44:'), 'timer in corso');
    await reload(G);
    await p.click('#nav-altro'); await p.click('#goRoutine'); assert.ok((await p.textContent('#routines')).includes('Timer compiti v4'));
  });

  await step('v4: ogni tipo salva davvero (voce, evento, spesa con punto delle migliaia, missione, promemoria, persona) e persiste; validazioni v3', async () => {
    const p = G.page;
    const save = async () => { await p.click('#addSave'); await sheetClosed(p); };
    // voce lista
    await p.click('#nav-liste'); await openSheet(p, '#addTop');
    await p.fill('#addName', 'Biscotti v4'); await p.fill('#addQty', '2 pacchi'); await p.click('.pp[data-who="Lia"]'); await save();
    await p.click('.ltile[data-kind=spesa]');
    assert.ok((await items(p)).some(i => i.text === 'Biscotti v4'));
    assert.ok((await p.textContent('#items')).includes('2 pacchi'));
    // evento
    await p.click('#nav-calendario'); await openSheet(p, '#calAdd');
    await p.click('.ty[data-type=evento]'); await p.fill('#addName', 'Saggio di danza'); await p.fill('#addTime', '19:00'); await p.click('.pp[data-who="Lia"]'); await save();
    assert.ok((await p.textContent('#agenda')).includes('Saggio di danza'));
    assert.equal(await p.$eval('#agenda .agi:has(.n:text-is("Saggio di danza"))', e => e.dataset.who), 'Lia');
    // spesa: punto delle migliaia + rifiuti
    await p.click('#nav-spese'); await openSheet(p, '#expenseOpen');
    await p.fill('#addName', 'Divano v4'); await p.fill('#addAmount', '0'); await p.click('#addSave');
    assert.match(await p.textContent('#formError'), /maggiore di zero/);
    await p.fill('#addAmount', '-3'); await p.click('#addSave'); assert.match(await p.textContent('#formError'), /negativo/);
    await p.fill('#addAmount', '1.000.001'); await p.click('#addSave'); assert.match(await p.textContent('#formError'), /troppo alto/i);
    await p.fill('#addAmount', '1.200'); await p.selectOption('#addCat', 'Casa'); await save();
    assert.equal(await p.$$eval('#expenses li.exp', els => els.find(x => x.querySelector('.nm').textContent === 'Divano v4')?.querySelector('.amt').textContent), '€ 1.200,00');
    // missione (per un bambino della lista Premi)
    await p.click('#nav-liste'); await p.click('.ltile[data-kind=premi]');
    await openSheet(p, '#missionOpen');
    assert.equal(await p.getAttribute('.ty.on', 'data-type'), 'missione');
    await p.fill('#addName', 'Dare da mangiare al gatto'); await p.selectOption('#addStars', '3'); await p.click('.pp[data-who="Nico"]'); await save();
    await waitFor(async () => (await p.textContent('#items')).includes('Dare da mangiare al gatto'), 'missione');
    assert.equal(await p.$$eval('#items li.kit', els => els.find(x => x.textContent.includes('gatto'))?.querySelectorAll('.stars svg').length), 3);
    // missione senza persona -> errore
    await openSheet(p, '#addTop'); await p.click('.pp.on'); await p.fill('#addName', 'Senza bimbo'); await p.click('#addSave');
    assert.match(await p.textContent('#formError'), /per chi/i); await p.click('#addClose'); await sheetClosed(p);
    // promemoria
    await p.click('#nav-altro'); await p.click('#goRoutine'); await openSheet(p, '#routineOpen');
    await p.fill('#addName', 'Merenda v4'); await p.fill('#addTime', '16:00'); await p.click('.pp[data-who="Nico"]'); await save();
    assert.ok((await p.textContent('#routines')).includes('Merenda v4'));
    // persona
    await p.click('#nav-oggi'); await openSheet(p, '#addMemberHome');
    await p.fill('#addName', 'Nonna'); await p.click('.sw[data-color="4"]'); await save();
    assert.ok(await p.$('.hf[data-who="Nonna"]'));
    await reload(G);
    await p.click('#nav-altro'); assert.ok((await p.textContent('#members')).includes('Nonna'));
    await p.click('#goRoutine'); assert.ok((await p.textContent('#routines')).includes('Merenda v4'));
    await p.click('#nav-spese'); assert.ok((await p.textContent('#expenses')).includes('Divano v4'));
    await p.click('#nav-calendario'); assert.ok((await p.textContent('#agenda')).includes('Saggio di danza'));
  });

  await step('v4: durate animazioni (liquido 750, finestra 700/550, schermata 450, barra 550, spunta 400) e reduced-motion', async () => {
    const p = G.page;
    const css = await p.evaluate(() => { const r = getComputedStyle(document.documentElement); return ['--t-liquid', '--t-sheet-open', '--t-sheet-close', '--t-screen', '--t-progress', '--t-check'].map(v => r.getPropertyValue(v).trim()); });
    assert.deepEqual(css, ['750ms', '700ms', '550ms', '450ms', '550ms', '400ms']);
    const { MOTION, DURATION } = await import('../../src/liquid.js');
    assert.equal(DURATION, 750); assert.deepEqual({ ...MOTION }, { liquid: 750, sheetOpen: 700, sheetClose: 550, screen: 450, progress: 550, check: 400 });
    await p.click('#nav-oggi'); await p.click('#nav-calendario');
    assert.equal(await p.$eval('#app .screen', e => getComputedStyle(e).animationDuration), '0.45s');
    await p.click('#nav-liste'); await p.click('.ltile[data-kind=spesa]');
    assert.equal(await p.$eval('.prog i', e => getComputedStyle(e).transitionDuration), '0.55s');
    await p.click('#nav-liste');
    await p.click('#addTop');
    const open = await p.evaluate(() => ({ anim: document.querySelector('#sheet').dataset.anim, d: document.getAnimations().map(a => a.effect.getTiming().duration) }));
    assert.equal(open.anim, 'opening'); assert.ok(open.d.includes(700), 'apertura ' + open.d);
    assert.ok(await p.$('#sheet .goo'), 'goccia');
    await sheetOpen(p);
    await p.click('#addClose');
    const close = await p.evaluate(() => ({ anim: document.querySelector('#sheet').dataset.anim, d: document.getAnimations().map(a => a.effect.getTiming().duration) }));
    assert.equal(close.anim, 'closing'); assert.ok(close.d.includes(550), 'chiusura ' + close.d);
    await sheetClosed(p);
    await p.click('.ltile[data-kind=premi]');
    await p.click('#items li.kit:nth-child(1) .kcb');
    assert.equal(await p.$eval('#items li.kit:nth-child(1) .kcb', e => [e.classList.contains('pop'), getComputedStyle(e).animationDuration].join()), 'true,0.4s');
    await p.click('#items li.kit:nth-child(1) .kcb');
    // reduced motion: niente animazioni CSS, finestra subito aperta/chiusa, liquido senza stretch
    const R = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
    const rp = await R.newPage();
    rp.on('pageerror', e => errors.push('R: ' + e.message));
    await rp.goto(WEB_URL + '/'); await rp.waitForSelector('html[data-ready="1"]');
    await rp.click('#nav-liste');
    assert.equal(await rp.$eval('#app .screen', e => getComputedStyle(e).animationName), 'none');
    await rp.click('#addTop');
    assert.equal(await rp.$eval('#sheet', e => e.dataset.anim), 'open');
    assert.equal(await rp.evaluate(() => document.getAnimations().length), 0);
    await rp.click('#addClose');
    assert.equal(await rp.$eval('#sheet', e => e.hidden), true);
    await R.close();
  });

  await step('v4 giro 3: nessuna tessera selezionata in modo nuova lista/unisciti; pendingJoin azzerato alla chiusura; banner timer con i minuti reali', async () => {
    const p = G.page;
    await p.click('#nav-liste'); await p.click('#backBtn').catch(() => {}); await p.click('#nav-liste');
    const tiles = () => p.evaluate(() => [...document.querySelectorAll('#addSheet .ty')].map(t => [t.dataset.type, t.getAttribute('aria-checked'), t.classList.contains('on')]));
    const none = [['voce', 'false', false], ['evento', 'false', false], ['spesa', 'false', false], ['missione', 'false', false], ['promemoria', 'false', false], ['persona', 'false', false]];
    await p.click('#tab-new'); await sheetOpen(p);
    assert.deepEqual(await tiles(), none, 'nuova lista');
    await p.click('#mode-join');
    assert.deepEqual(await tiles(), none, 'unisciti');
    await p.click('.ty[data-type=voce]');
    assert.ok(await p.isVisible('#addName')); assert.equal(await p.getAttribute('.ty[data-type=voce]', 'aria-checked'), 'true');
    await p.click('#mode-newlist'); assert.deepEqual(await tiles(), none);
    await p.click('.ty[data-type=evento]'); assert.equal(await p.getAttribute('.ty.on', 'data-type'), 'evento');
    await p.click('#addClose'); await sheetClosed(p);

    // link con passphrase abbandonato: dopo la chiusura l'input «Link o chiave» torna modificabile
    const J = await newDevice('J');
    await open(J);
    await J.page.goto(plink2);
    await J.page.waitForSelector('#joinPass');
    assert.equal(await J.page.getAttribute('#joinInput', 'readonly'), '');
    await J.page.click('#addClose'); await sheetClosed(J.page);
    await J.page.click('#nav-liste'); await J.page.click('#tab-new'); await sheetOpen(J.page);
    await J.page.click('#mode-join');
    assert.equal(await J.page.inputValue('#joinInput'), '');
    assert.equal(await J.page.getAttribute('#joinInput', 'readonly'), null);
    assert.equal(await J.page.$('#joinPass'), null);
    await J.page.fill('#joinInput', link2); assert.equal(await J.page.inputValue('#joinInput'), link2);
    await J.page.click('#joinBtn'); await J.page.waitForSelector('#listTitle');
    await J.ctx.close();

    // banner timer
    await p.click('#nav-altro'); await p.click('#goRoutine');
    await openSheet(p, '#timerOpen');
    assert.equal(await p.textContent('#addTimerTxt'), 'Timer attivo: dura 30 minuti');
    await p.fill('#addMins', '45'); assert.equal(await p.textContent('#addTimerTxt'), 'Timer attivo: dura 45 minuti');
    await p.fill('#addMins', ''); assert.equal(await p.textContent('#addTimerTxt'), 'Timer attivo: scegli da 1 a 240 minuti');
    await p.fill('#addMins', '300'); assert.equal(await p.textContent('#addTimerTxt'), 'Timer attivo: scegli da 1 a 240 minuti');
    assert.ok(!/\bN minuti\b/.test(await p.textContent('#addSheet')));
    await p.click('#addClose'); await sheetClosed(p);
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
