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
    await dev.page.click('#tab-new');
    await dev.page.waitForSelector('#newTitle');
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
    await gotoNew(C);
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
  let famLink;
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
    assert.equal(await G.page.textContent('#listTitle'), 'Spesa');
    assert.deepEqual(await G.page.$$eval('.tabs .tab', t => t.map(x => x.textContent.replace(/[0-9⭐]/g, '').trim())), ['Spesa', 'Compiti', 'Premi', 'To-do']);
    assert.equal(await G.page.getAttribute('#tab-new', 'aria-label'), 'Nuova lista');
    await G.page.click('.tab[data-kind=premi]'); await idle(G.page);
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
        if (performance.now() - t0 < 700) requestAnimationFrame(f); else res({ max, moving }); };
      requestAnimationFrame(f);
    }));
    assert.ok(r.moving, 'stato moving');
    assert.ok(r.max > itemW * 1.4, 'stretch ' + r.max + ' vs ' + itemW);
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
    await G.page.click('.tab[data-kind=premi]');
    assert.equal(await G.page.textContent('#goalCount'), '8 / 10');
    await G.page.click('#items li.kit:nth-child(2) .kcb');
    await waitFor(async () => (await G.page.textContent('#goalCount')) === '9 / 10', 'stelline 9');
    await G.page.click('#nav-calendario');
    await G.page.click('#eventOpen');
    await G.page.fill('#evTitle', 'Recita di Natale');
    await G.page.fill('#evTime', '17:15');
    await G.page.click('#evSave');
    await waitFor(async () => (await G.page.textContent('#agenda')).includes('Recita di Natale'), 'evento in agenda');
    await G.page.click('#nav-spese');
    const before = await G.page.textContent('#speseTotal');
    await G.page.click('#expenseOpen');
    await G.page.fill('#exText', 'Gelato');
    await G.page.fill('#exAmount', '12,50');
    await G.page.click('#exSave');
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
      if (!(await G.page.$('#expenseForm'))) await G.page.click('#expenseOpen');
      await G.page.fill('#exText', 'Prova importo'); await G.page.fill('#exAmount', amt); await G.page.click('#exSave');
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
    await G.page.click('#expenseOpen');
  });

  await step('v3: persona e note mostrate una sola volta (Calendario, agenda, Oggi)', async () => {
    const dup = /(.{3,}?) · \1(?![\p{L}\p{N}])/u;
    await G.page.click('#nav-calendario');
    for (const [title, who, note] of [['Gita al lago', '', 'Tutta la famiglia'], ['Compleanno di Nico', 'Nico', '']]) {
      await G.page.click('#eventOpen');
      await G.page.fill('#evTitle', title); await G.page.selectOption('#evWho', who); await G.page.fill('#evNote', note);
      await G.page.click('#evSave');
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
    const b = await G.page.$eval('#tab-new', e => { const r = e.getBoundingClientRect(); return { x: r.x, r: r.right, w: r.width, h: r.height }; });
    assert.ok(b.x >= 0 && b.r <= 390 && b.w >= 48 && b.h >= 48, JSON.stringify(b));
    await G.page.click('.tabs .tab:last-child');                    // fascia scorsa fino in fondo: il «+» resta dov'è
    assert.deepEqual(await G.page.$eval('#tab-new', e => Math.round(e.getBoundingClientRect().right)), Math.round(b.r));
    await G.page.click('#tab-new');
    assert.ok(await G.page.isVisible('#newForm'), 'form Nuova lista');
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

  await step('v3 giro 2: schede Liste (To-do compreso) tutte intere e non coperte dal «+» a 320/360/390/414, anche con 6 liste; «+» >= 48 sempre visibile', async () => {
    await G.page.click('#nav-liste');
    const created = [];
    for (const name of ['Gita', 'Festa']) {
      await G.page.click('#tab-new');
      await G.page.fill('#newTitle', name); await G.page.click('#newList');
      await waitFor(async () => (await G.page.$$eval('.tabs .tab', t => t.map(x => x.textContent))).some(x => x.startsWith(name)), 'lista ' + name);
      created.push(name);
    }
    assert.equal((await G.page.$$('.tabs .tab')).length, 6);
    for (const w of [320, 360, 390, 414]) {
      await G.page.setViewportSize({ width: w, height: 844 }); await G.page.waitForTimeout(250);
      const r = await G.page.evaluate(() => {
        const plus = document.querySelector('#tab-new').getBoundingClientRect();
        const hit = document.elementFromPoint(plus.x + plus.width / 2, plus.y + plus.height / 2);
        const tabs = [...document.querySelectorAll('.tabs .tab')].map(t => {
          const b = t.getBoundingClientRect(); const tl = t.querySelector('.tl');
          const overlap = !(b.right <= plus.left + 0.5 || b.left >= plus.right - 0.5 || b.bottom <= plus.top + 0.5 || b.top >= plus.bottom - 0.5);
          const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
          const top = document.elementFromPoint(cx, cy);
          return { t: t.textContent.trim(), inside: b.left >= 0 && b.right <= innerWidth + 0.5, overlap, hittable: !!top && (top === t || t.contains(top)), ell: tl.scrollWidth > tl.clientWidth + 1 };
        });
        const tabsBox = document.querySelector('.tabs');
        return { tabs, plus: { inside: plus.left >= 0 && plus.right <= innerWidth + 0.5, w: plus.width, h: plus.height, hit: !!hit && (hit === document.querySelector('#tab-new') || document.querySelector('#tab-new').contains(hit)) },
          tabsScroll: tabsBox.scrollWidth > tabsBox.clientWidth + 1, hscroll: document.documentElement.scrollWidth > innerWidth };
      });
      assert.equal(r.tabs.length, 6);
      assert.ok(r.tabs.some(t => t.t.startsWith('To-do')), 'To-do presente');
      const bad = r.tabs.filter(t => !t.inside || t.overlap || !t.hittable || t.ell);
      assert.deepEqual(bad, [], 'schede non intere/coperte a ' + w + ': ' + JSON.stringify(bad));
      assert.ok(r.plus.inside && r.plus.w >= 48 && r.plus.h >= 48 && r.plus.hit, '«+» a ' + w + ': ' + JSON.stringify(r.plus));
      assert.equal(r.tabsScroll, false, 'scorrimento orizzontale delle schede a ' + w);
      assert.equal(r.hscroll, false, 'scorrimento orizzontale pagina a ' + w);
    }
    // To-do si apre con un tap diretto (senza scorrere) a 360
    await G.page.setViewportSize({ width: 360, height: 844 });
    await G.page.click('.tabs .tab[data-kind=todo]');
    await waitFor(async () => (await G.page.textContent('#listTitle')) === 'To-do', 'To-do aperto');
    // il «+» apre ancora il form Nuova lista
    await G.page.click('#tab-new');
    assert.ok(await G.page.isVisible('#newForm'));
    await G.page.setViewportSize({ width: 420, height: 800 });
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
      if (!(await G.page.$('#expenseForm'))) await G.page.click('#expenseOpen');
      const n0 = (await G.page.$$('#expenses li.exp')).length;
      await G.page.fill('#exText', 'Migliaia ' + amt); await G.page.fill('#exAmount', amt); await G.page.click('#exSave');
      await waitFor(async () => (await G.page.$$('#expenses li.exp')).length === n0 + 1, 'spesa ' + amt);
      const row = await G.page.$$eval('#expenses li.exp', (els, a) => els.find(x => x.querySelector('.nm')?.textContent === 'Migliaia ' + a)?.querySelector('.amt')?.textContent, amt);
      assert.equal(row, shown, 'importo salvato per ' + amt);
    }
    if (await G.page.$('#expenseForm')) await G.page.click('#expenseOpen');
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
