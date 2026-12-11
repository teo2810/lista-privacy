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
const RELAY_PORT = 9400 + Math.floor(Math.random() * 400);   // fuori dalle porte già in uso da altre sessioni di test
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
  async function newListSheet(p) {             // v5: «Nuova lista» = modo della finestra «Aggiungi» aperta dal ＋ in alto
    await p.click('#addTop');
    await p.waitForFunction(() => document.querySelector('#sheet').dataset.anim === 'open');
    await p.click('#mode-newlist');
    await p.waitForSelector('#newTitle');
  }
  async function gotoNew(dev) { await dev.page.click('#nav-liste'); await newListSheet(dev.page); }
  async function joinSheet(p) { await p.click('#addTop'); await p.waitForFunction(() => document.querySelector('#sheet').dataset.anim === 'open'); await p.click('#mode-join'); await p.waitForSelector('#joinInput'); }
  async function openSettings(p) { if ((await p.getAttribute('html', 'data-screen')) !== 'impostazioni') await p.click('#setBtn'); else if (await p.$('#setBack')) await p.click('#setBack'); await p.waitForSelector('#rowShare'); }
  async function setRelay(dev) {               // v5: relay in Impostazioni › Dispositivi
    await openSettings(dev.page);
    await dev.page.click('#rowDevices');
    await dev.page.click('#relayBtn');
    await dev.page.fill('#relayInput', RELAY);
    await dev.page.click('#settingsSave');
  }
  /** v5: link e chiave di una stanza da Impostazioni › Link e chiave di condivisione. */
  async function shareOf(p, title) {
    await openSettings(p); await p.click('#rowShare');
    const card = '.shcard[data-title="' + title + '"]';
    await p.waitForSelector(card);
    if (!(await p.$(card + ' .shlink'))) await p.click(card + ' .shshow');
    await p.waitForSelector(card + ' .shlink');
    return { link: await p.textContent(card + ' .shlink'), key: await p.textContent(card + ' .shkey') };
  }
  async function openListByTitle(p, title) { await p.click('#nav-liste'); await p.click('.ltile:has(.tn:text-is("' + title + '"))'); await p.waitForSelector('#listTitle'); }
  const syncState = p => p.getAttribute('html', 'data-sync');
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
    const sh = await shareOf(A.page, 'Spesa');
    link = sh.link;
    assert.match(link, /^http:\/\/localhost:\d+\/#key=k1\.[A-Za-z0-9_-]{43}$/);
    token = extractKeyToken(link);
    assert.equal(sh.key, token);
    await openListByTitle(A.page, 'Spesa');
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
    await waitFor(async () => (await syncState(B.page)) === 'offline', 'stato offline');
    assert.ok(!(await items(A.page)).some(i => i.text === 'Burro offline'));
    await B.ctx.setOffline(false);
    await waitFor(async () => (await syncState(B.page)) === 'ok', 'B online/ok', 20000);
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
    await gotoNew(A);
    await A.page.fill('#newTitle', 'Segreta');
    await A.page.fill('#newPass', 'frase molto segreta 123');
    await A.page.click('#newList');
    await A.page.waitForSelector('#listTitle');
    await addItem(A, 'Documento-X');
    const plink = (await shareOf(A.page, 'Segreta')).link;
    await openListByTitle(A.page, 'Segreta');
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
    await joinSheet(E.page);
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
    await joinSheet(F.page);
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


  // ---------------------------------------------------------------- UI v5 struttura
  const navColor = p => p.getAttribute('#navIn', 'data-color');
  const idle = p => p.waitForFunction(() => document.querySelector('#navIn').dataset.liquid === 'idle');
  const dups = p => p.evaluate(() => { const ids = [...document.querySelectorAll('[id]')].map(e => e.id); return ids.filter((x, i) => ids.indexOf(x) !== i); });
  const NAVS = ['oggi', 'liste', 'calendario', 'routine', 'spese'];
  const COLORS = { oggi: '#FFD3C2', liste: '#C9EFE0', calendario: '#E4DDF8', routine: '#F8D4E4', spese: '#E3EFC4' };
  let famLink, link2, plink2;
  const G = await newDevice('G');
  await step('v5: nav a 5 voci dirette (niente «Altro»), uguale larghezza, colore liquido per scheda; Impostazioni da ⚙ con nav neutra', async () => {
    await G.page.setViewportSize({ width: 390, height: 844 });
    await open(G);
    await setRelay(G);
    assert.deepEqual(await G.page.$$eval('#nav .nv', b => b.map(x => x.textContent.trim())), ['Oggi', 'Liste', 'Calendario', 'Routine', 'Spese']);
    assert.equal(await G.page.$('#nav-altro'), null);
    assert.ok(!/Altro/.test(await G.page.textContent('#nav')));
    const widths = await G.page.$$eval('#nav .nv', b => b.map(x => Math.round(x.getBoundingClientRect().width)));
    assert.ok(Math.max(...widths) - Math.min(...widths) <= 1, 'larghezze ' + widths);
    // v6: su telefono solo icone (24 px, centrate), nome in aria-label; nessun testo visibile
    const lab = await G.page.$$eval('#nav .nv', bs => bs.map(b => { const i = b.querySelector('svg').getBoundingClientRect(), r = b.getBoundingClientRect(); return { label: b.getAttribute('aria-label'), span: getComputedStyle(b.querySelector('span')).display, w: Math.round(i.width), dx: Math.abs((i.left + i.width / 2) - (r.left + r.width / 2)), dy: Math.abs((i.top + i.height / 2) - (r.top + r.height / 2)), icon: b.querySelector('svg').dataset.icon }; }));
    assert.deepEqual(lab.map(l => l.label), ['Oggi', 'Liste', 'Calendario', 'Routine', 'Spese']);
    assert.deepEqual(lab.map(l => l.icon), ['home', 'list', 'cal', 'heart', 'receipt']);
    for (const l of lab) { assert.equal(l.span, 'none'); assert.equal(l.w, 24); assert.ok(l.dx < 1 && l.dy < 1, 'icona centrata ' + JSON.stringify(l)); }
    assert.equal(await G.page.$$eval('#nav .nv', bs => bs.filter(b => b.innerText.trim()).length), 0);
    await openSettings(G.page); await G.page.click('#demoBtn');
    await G.page.waitForSelector('#statItems');
    assert.equal(await G.page.textContent('#statEvents'), '2');
    for (const s of NAVS) {
      await G.page.click('#nav-' + s); await idle(G.page);
      assert.equal(await navColor(G.page), COLORS[s], s);
      assert.equal(await G.page.textContent('#title'), s === 'calendario' ? 'Calendario' : s[0].toUpperCase() + s.slice(1));
      assert.ok(await G.page.$('#nav-' + s + '[aria-current=page]'));
      const pill = await G.page.evaluate(() => { const b = document.querySelector('#navIn .liquid path').getBoundingClientRect(), n = document.querySelector('.nv.on').getBoundingClientRect(), nav = document.querySelector('#navIn').getBoundingClientRect(); return { w: b.width, nw: nav.width, cx: b.left + b.width / 2, ncx: n.left + n.width / 2 }; });
      assert.ok(Math.abs(pill.w / pill.nw - 0.2) < 0.02, 'pillola 20%: ' + JSON.stringify(pill));
      assert.ok(Math.abs(pill.cx - pill.ncx) < 2, 'pillola centrata');
    }
    await G.page.click('#setBtn');
    assert.equal(await G.page.textContent('#title'), 'Impostazioni');
    assert.equal(await G.page.getAttribute('#setBtn', 'aria-pressed'), 'true');
    assert.equal(await G.page.$eval('#setBtn', e => getComputedStyle(e).backgroundColor), 'rgb(228, 221, 248)');
    assert.equal((await G.page.$$('#nav .nv.on, #nav [aria-current]')).length, 0);
    assert.equal(await G.page.$eval('#navIn .liquid', e => e.style.opacity), '0');
    await G.page.click('#setBtn');                       // ⚙ di nuovo: torna alla schermata precedente
    assert.equal(await G.page.getAttribute('html', 'data-screen'), 'spese');
    assert.equal(await G.page.getAttribute('#setBtn', 'aria-pressed'), 'false');
  });

  await step('v5/v6: intestazione identica (icona sezione 44x44 tinta, ＋, ⚙ stesse coordinate) su Oggi, Liste, lista aperta, Calendario, Routine, Spese, Impostazioni; nessuna freccia', async () => {
    for (const [w, hh] of [[390, 844], [360, 640], [1024, 768]]) {
      await G.page.setViewportSize({ width: w, height: hh });
      let ref = null;
      const views = [...NAVS.map(s => async () => G.page.click('#nav-' + s)), async () => { await G.page.click('#nav-liste'); await G.page.click('.ltile[data-kind=spesa]'); }, async () => openSettings(G.page), async () => { await G.page.click('#rowShare'); }];
      for (const v of views) {
        await v(); await G.page.waitForTimeout(80);
        const r = await G.page.evaluate(() => Object.fromEntries(['#logo', '#title', '#addTop', '#setBtn', '#hd'].map(s => { const b = document.querySelector(s).getBoundingClientRect(); return [s, s === '#title' ? [Math.round(b.x), Math.round(b.y)] : [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)]]; })));
        const sec = await G.page.evaluate(() => { const l = document.querySelector('#logo'); return { s: document.documentElement.dataset.screen, bg: l.style.backgroundColor, icon: l.querySelector('svg')?.dataset.icon, n: l.querySelectorAll('svg').length, sw: l.querySelector('svg')?.getAttribute('stroke-width') }; });
        const EXP = { oggi: ['home', 'rgb(255, 211, 194)'], liste: ['list', 'rgb(201, 239, 224)'], calendario: ['cal', 'rgb(228, 221, 248)'], routine: ['heart', 'rgb(248, 212, 228)'], spese: ['receipt', 'rgb(227, 239, 196)'], impostazioni: ['gear', 'rgb(228, 221, 248)'] };
        assert.deepEqual([sec.icon, sec.bg, sec.n, sec.sw], [...EXP[sec.s], 1, '1.9'], 'icona sezione ' + JSON.stringify(sec));
        const back = await G.page.$$('#hd .back, #hd [aria-label="Indietro"]');
        assert.equal(back.length, 0);
        if (!ref) ref = r; else assert.deepEqual(r, ref, 'intestazione diversa a ' + w);
      }
      assert.equal(ref['#logo'][2], 44); assert.equal(ref['#addTop'][2], 48); assert.equal(ref['#setBtn'][2], 48);
      if (w === 390) { assert.equal(ref['#hd'][3], 64); assert.equal(ref['#logo'][0], 16); assert.equal(ref['#setBtn'][0] + 48, 390 - 16); }
    }
    await G.page.setViewportSize({ width: 390, height: 844 });
  });

  await step('v5: un solo ＋ (in alto) in tutte le schermate, nessun badge «Solo locale» né card tecniche nelle schermate quotidiane; zero id duplicati', async () => {
    for (const v of [...NAVS.map(s => async () => G.page.click('#nav-' + s)), async () => { await G.page.click('#nav-liste'); await G.page.click('.ltile[data-kind=premi]'); }, async () => { await G.page.click('#nav-liste'); await G.page.click('.ltile[data-kind=spesa]'); }]) {
      await v(); await G.page.waitForTimeout(60);
      const r = await G.page.evaluate(() => {
        const plusD = 'M12 5v14M5 12h14';
        const plus = [...document.querySelectorAll('button')].filter(b => b.offsetParent && ([...b.querySelectorAll('path')].some(p => p.getAttribute('d') === plusD) || /^\s*[+＋]\s*$/.test(b.textContent)));
        const txt = document.querySelector('#app').textContent;
        return { plus: plus.map(b => b.id), tech: ['#status', '#exportBtn', '#importBtn', '#wipeBtn', '.shcard', '#tab-new', '#routineOpen', '#timerOpen', '#calAdd', '#expenseOpen', '#missionOpen', '#addMemberHome', '.addopen', '.newtile'].filter(s => document.querySelector('#app ' + s)),
          words: ['Solo locale', 'Condividi', 'Esporta', 'Nuova lista', 'Nuovo timer', 'Nuovo promemoria'].filter(w => txt.includes(w)) };
      });
      assert.deepEqual(r.plus, ['addTop']); assert.deepEqual(r.tech, []); assert.deepEqual(r.words, []);
      assert.deepEqual(await dups(G.page), []);
    }
    // aggiunta rapida nella lista aperta: icona spunta, non «+»
    assert.equal(await G.page.$eval('#addBtn', b => b.querySelectorAll('path')[0].getAttribute('d')), 'M5 12.5l4.5 4.5L19 7.5');
    await openSettings(G.page); assert.deepEqual(await dups(G.page), []);
  });

  await step('v5: ＋ apre la finestra «Aggiungi» (goccia 700 ms dal ＋) col tipo della schermata: Oggi voce, griglia Liste «Nuova lista» (v7), Calendario evento, Routine promemoria, Spese spesa, Premi missione', async () => {
    const cases = [['oggi', 'voce', ['addQty', 'addList']], ['liste', 'newlist', ['newTitle', 'newKind']], ['calendario', 'evento', ['addDate', 'addTime']], ['routine', 'promemoria', ['addDate', 'addTime']], ['spese', 'spesa', ['addAmount', 'addCat']]];
    for (const [s, type, fields] of cases) {
      await G.page.click('#nav-' + s);
      await G.page.click('#addTop');
      const anim = await G.page.evaluate(() => { const g = document.querySelector('#sheet .goo'); const o = document.querySelector('#addTop').getBoundingClientRect(); const k = g?.getAnimations()[0]?.effect.getKeyframes()[0]; return { anim: document.querySelector('#sheet').dataset.anim, d: document.getAnimations().map(a => a.effect.getTiming().duration), from: k ? [parseFloat(k.left), parseFloat(k.top)] : null, o: [o.left, o.top] }; });
      assert.equal(anim.anim, 'opening'); assert.ok(anim.d.includes(700));
      assert.ok(anim.from && Math.abs(anim.from[0] - anim.o[0]) < 1 && Math.abs(anim.from[1] - anim.o[1]) < 1, 'goccia dal ＋ ' + JSON.stringify(anim));
      await sheetOpen(G.page);
      const r = await G.page.evaluate(() => ({ tiles: [...document.querySelectorAll('#addSheet .ty')].map(t => t.dataset.type), on: document.querySelector('.ty.on')?.dataset.type, ids: [...document.querySelectorAll('#addSheet input[id], #addSheet select[id]')].map(e => e.id), inert: document.querySelector('#app').inert && document.querySelector('#hd').inert }));
      assert.deepEqual(r.tiles, ['voce', 'newlist', 'evento', 'spesa', 'missione', 'promemoria', 'persona', 'join']);
      assert.equal(r.on, type, s);
      for (const f of [...(type === 'newlist' ? [] : ['addName']), ...fields]) assert.ok(r.ids.includes(f), f + ' in ' + type);
      assert.equal(r.inert, true);
      await G.page.click('#addClose');
      assert.ok((await G.page.evaluate(() => document.getAnimations().map(a => a.effect.getTiming().duration))).includes(550));
      await sheetClosed(G.page);
    }
    await G.page.click('#nav-liste'); await G.page.click('.ltile[data-kind=premi]');
    await openSheet(G.page, '#addTop'); assert.equal(await G.page.getAttribute('.ty.on', 'data-type'), 'missione');
    assert.equal(await G.page.getAttribute('.pp.on', 'data-who'), await G.page.getAttribute('.jar.on', 'data-kid'));
    await G.page.click('#addClose'); await sheetClosed(G.page);
    await openSettings(G.page); await openSheet(G.page, '#addTop'); assert.equal(await G.page.getAttribute('.ty.on', 'data-type'), 'persona');
    await G.page.click('#addClose'); await sheetClosed(G.page);
  });

  await step('v5: indicatore liquido orizzontale (<700) e verticale (>=700): si allunga a goccia e si richiude; reduced motion => salto', async () => {
    const stretch = async (axis) => {
      await G.page.click('#nav-oggi'); await idle(G.page);
      const item = await G.page.$eval('#nav-oggi', (b, ax) => { const r = b.getBoundingClientRect(); return ax === 'x' ? r.width : r.height; }, axis);
      const r = await G.page.evaluate(ax => new Promise(res => {
        const p = document.querySelector('#navIn .liquid path'); let max = 0, moving = false;
        document.querySelector('#nav-routine').click();
        const t0 = performance.now();
        const f = () => { const b = p.getBBox(); max = Math.max(max, ax === 'x' ? b.width : b.height); moving ||= document.querySelector('#navIn').dataset.liquid === 'moving';
          if (performance.now() - t0 < 820) requestAnimationFrame(f); else res({ max, moving, axis: document.querySelector('#navIn').dataset.axis }); };
        requestAnimationFrame(f);
      }), axis);
      assert.ok(r.moving, 'moving'); assert.equal(r.axis, axis);
      assert.ok(r.max > item * 1.4, axis + ' stretch ' + r.max + ' vs ' + item);
      await idle(G.page);
      const end = await G.page.evaluate(ax => { const b = document.querySelector('#navIn .liquid path').getBBox(); return ax === 'x' ? b.width : b.height; }, axis);
      assert.ok(Math.abs(end - (item - 4)) < 2, 'contratta ' + end + ' vs ' + item);
    };
    await G.page.setViewportSize({ width: 390, height: 844 }); await stretch('x');
    await G.page.setViewportSize({ width: 1024, height: 768 }); await G.page.waitForTimeout(100);
    const side = await G.page.$eval('#nav', e => { const r = e.getBoundingClientRect(); return { x: Math.round(r.x), w: Math.round(r.width) }; });
    assert.ok(side.w >= 205 && side.w <= 215 && side.x === 20, 'barra laterale ' + JSON.stringify(side));
    await stretch('y');
    await G.page.setViewportSize({ width: 390, height: 844 });
    const R = await browser.newContext({ viewport: { width: 1024, height: 768 }, reducedMotion: 'reduce' });
    const rp = await R.newPage();
    rp.on('pageerror', e => errors.push('R: ' + e.message));
    await rp.goto(WEB_URL + '/'); await rp.waitForSelector('html[data-ready="1"]');
    await rp.click('#nav-calendario');
    assert.equal(await rp.getAttribute('#navIn', 'data-liquid'), 'idle');
    assert.equal(await rp.getAttribute('#navIn', 'data-axis'), 'y');
    assert.equal(await rp.getAttribute('#navIn', 'data-color'), '#E4DDF8');
    await rp.click('#addTop');
    assert.equal(await rp.$eval('#sheet', e => e.dataset.anim), 'open');
    assert.equal(await rp.evaluate(() => document.getAnimations().length), 0);
    await rp.click('#addClose'); assert.equal(await rp.$eval('#sheet', e => e.hidden), true);
    await R.close();
  });

  await step('v6: nessun rettangolo blu al tocco (-webkit-tap-highlight-color: transparent), anello di focus solo con :focus-visible', async () => {
    const p = G.page;
    await p.setViewportSize({ width: 390, height: 844 });
    for (const s of ['oggi', 'routine', 'calendario']) {
      await p.click('#nav-' + s); await idle(p);
      const bad = await p.evaluate(() => [document.documentElement, document.body, ...document.querySelectorAll('button, input, select, a, label')].map(e => [e.id || e.className || e.tagName, getComputedStyle(e).webkitTapHighlightColor]).filter(([, c]) => c !== 'rgba(0, 0, 0, 0)'));
      assert.deepEqual(bad, [], s);
    }
    await p.click('#nav-liste'); await idle(p);
    const tap = await p.evaluate(() => ({ id: document.activeElement.id, o: getComputedStyle(document.activeElement).outlineStyle }));
    assert.deepEqual(tap, { id: 'nav-liste', o: 'none' });
    await p.keyboard.press('Shift+Tab');
    const kb = await p.evaluate(() => ({ id: document.activeElement.id, o: getComputedStyle(document.activeElement).outlineStyle, fv: document.activeElement.matches(':focus-visible') }));
    assert.deepEqual(kb, { id: 'nav-oggi', o: 'solid', fv: true });
  });

  await step('v6: liquido mai tagliato: path campionato a ogni frame Oggi -> Spese -> Oggi dentro viewBox e contenitore (barra in basso e laterale)', async () => {
    const p = G.page;
    const sample = target => p.evaluate(t => new Promise(res => {
      const nav = document.querySelector('#navIn'), svg = nav.querySelector('.liquid'), path = svg.querySelector('path');
      const out = []; let frames = 0, maxLen = 0;
      document.querySelector('#nav-' + t).click();
      const t0 = performance.now();
      const f = () => {
        const vb = svg.viewBox.baseVal, b = path.getBBox(), pr = path.getBoundingClientRect(), nr = nav.getBoundingClientRect(), sr = svg.getBoundingClientRect();
        frames++; maxLen = Math.max(maxLen, nav.dataset.axis === 'x' ? b.width : b.height);
        const e = 0.5;
        if (b.x < vb.x - e || b.y < vb.y - e || b.x + b.width > vb.x + vb.width + e || b.y + b.height > vb.y + vb.height + e) out.push('viewBox ' + JSON.stringify([b.x, b.y, b.width, b.height, vb.width, vb.height]));
        if (pr.left < nr.left - e || pr.top < nr.top - e || pr.right > nr.right + e || pr.bottom > nr.bottom + e) out.push('contenitore ' + JSON.stringify([pr.left, pr.right, nr.left, nr.right]));
        if (Math.abs(sr.width - nr.width) > 0.5 || Math.abs(sr.height - nr.height) > 0.5) out.push('svg != contenitore');
        if (performance.now() - t0 < 900) requestAnimationFrame(f); else res({ out, frames, maxLen, axis: nav.dataset.axis, ov: getComputedStyle(svg).overflow });
      };
      requestAnimationFrame(f);
    }), target);
    for (const [w, hh, axis] of [[390, 844, 'x'], [360, 640, 'x'], [1024, 768, 'y']]) {
      await p.setViewportSize({ width: w, height: hh }); await p.waitForTimeout(100);
      await p.click('#nav-oggi'); await idle(p);
      for (const t of ['spese', 'oggi', 'spese', 'liste', 'spese', 'oggi']) {
        const r = await sample(t);
        assert.equal(r.axis, axis); assert.ok(r.frames > 20, 'frames ' + r.frames);
        assert.deepEqual(r.out.slice(0, 3), [], w + ' -> ' + t);
        if (t !== 'liste') assert.ok(r.maxLen > 100, 'si allunga ' + r.maxLen);
        await idle(p);
      }
    }
    // barra laterale: icona + etichetta
    const side = await p.$$eval('#nav .nv', bs => bs.map(b => [getComputedStyle(b.querySelector('span')).display, b.innerText.trim(), Math.round(b.querySelector('svg').getBoundingClientRect().width)]));
    assert.deepEqual(side, [['block', 'Oggi', 24], ['block', 'Liste', 24], ['block', 'Calendario', 24], ['block', 'Routine', 24], ['block', 'Spese', 24]]);   // span nel flex = block (visibile)
    await p.setViewportSize({ width: 390, height: 844 });
  });

  await step('v6: zero emoji nell\'interfaccia (testi, opzioni, aria-label) e tutte le icone monoline da src/icons.js', async () => {
    const p = G.page;
    const scan = async where => {
      const r = await p.evaluate(() => {
        const re = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\uFE0F]/u;
        const texts = [document.body.innerText, ...[...document.querySelectorAll('option')].map(o => o.textContent), ...[...document.querySelectorAll('[aria-label],[title],[placeholder]')].flatMap(e => [e.getAttribute('aria-label'), e.getAttribute('title'), e.getAttribute('placeholder')]).filter(Boolean)];
        const svgs = [...document.querySelectorAll('#shell svg, #sheet svg')].filter(s => !s.classList.contains('liquid'));
        return { emoji: texts.filter(t => re.test(t)).map(t => t.slice(0, 40)), bad: svgs.filter(s => !s.dataset.icon || s.getAttribute('stroke-width') !== '1.9' || s.getAttribute('fill') !== 'none' || s.getAttribute('viewBox') !== '0 0 24 24' || s.getAttribute('stroke-linecap') !== 'round' || s.getAttribute('stroke-linejoin') !== 'round' || [...s.querySelectorAll('*')].some(x => x.getAttribute('fill') && x.getAttribute('fill') !== 'none')).map(s => s.outerHTML.slice(0, 80)), n: svgs.length };
      });
      assert.deepEqual(r.emoji, [], 'emoji in ' + where); assert.deepEqual(r.bad, [], 'icone non monoline in ' + where); assert.ok(r.n > 5, where);
    };
    for (const s of NAVS) { await p.click('#nav-' + s); await scan(s); }
    await p.click('#nav-liste');
    for (const k of ['spesa', 'compiti', 'premi', 'todo', 'regali', 'gita']) { await p.click('#nav-liste'); await p.click('.ltile[data-kind=' + k + ']'); await scan('lista ' + k); }
    await p.click('#nav-routine'); await p.click('#routines li.ri .rmain'); await p.waitForSelector('#histList'); await scan('storico');
    await openSettings(p); await scan('impostazioni');
    for (const v of ['#rowShare', '#rowPeople', '#rowDevices']) { await p.click(v); await scan(v); await p.click('#setBack'); }
    await p.click('#nav-liste'); await openSheet(p, '#addTop');
    for (const t of ['voce', 'evento', 'spesa', 'missione', 'promemoria', 'persona']) { await p.click('.ty[data-type=' + t + ']'); await scan('aggiungi ' + t); }
    await p.click('.ty[data-type=promemoria]'); await p.click('#addTimer'); await scan('aggiungi timer');
    await p.click('.ty[data-type=voce]'); await p.click('#mode-newlist'); await scan('nuova lista'); await p.click('#mode-join'); await scan('unisciti');
    await p.click('#addClose'); await sheetClosed(p);
  });

  await step('v6: storico Routine (spunta registra, togliere la spunta non cancella, pannello dal più recente, cancella voce) + intervallo «Prossima dalle»', async () => {
    const p = G.page;
    await p.setViewportSize({ width: 390, height: 844 });
    await p.click('#nav-routine');
    const card = n => '#routines li.ri:has(.nm:text-is("' + n + '"))';
    // demo: Sciroppo ogni 6 h con ultima dose ~2 h fa
    assert.match(await p.textContent(card('Sciroppo') + ' .lh'), /^Ultima: oggi \d\d:\d\d · 2 h fa$/);
    assert.match(await p.textContent(card('Sciroppo') + ' .nx'), /^Prossima dalle \d\d:\d\d$/);
    assert.match(await p.textContent(card('Preparare lo zaino') + ' .lh'), /^Ultima: oggi \d\d:\d\d/);
    // spunta -> voce nello storico
    assert.equal(await p.$(card('Apparecchiare la tavola') + ' .lh'), null);
    await p.click(card('Apparecchiare la tavola') + ' .kcb');
    await waitFor(async () => /^Ultima: oggi \d\d:\d\d · adesso$/.test((await p.textContent(card('Apparecchiare la tavola') + ' .lh').catch(() => '')) || ''), 'ultima adesso');
    await p.click(card('Apparecchiare la tavola') + ' .kcb');           // togli la spunta: lo storico resta
    await waitFor(async () => (await p.getAttribute(card('Apparecchiare la tavola') + ' .kcb', 'aria-pressed')) === 'false', 'spunta tolta');
    assert.match(await p.textContent(card('Apparecchiare la tavola') + ' .lh'), /adesso/);
    // pannello storico di Sciroppo: 2 voci dal più recente, cancella la più recente
    await p.click(card('Sciroppo') + ' .rmain');
    await p.waitForSelector('#histList');
    assert.equal(await p.textContent('#histTitle'), 'Sciroppo');
    assert.equal(await p.textContent('#title'), 'Routine');
    const ts = await p.$$eval('#histList .hrow', l => l.map(x => Number(x.dataset.ts)));
    assert.equal(ts.length, 2); assert.ok(ts[0] > ts[1], 'ordine inverso');
    assert.match(await p.textContent('#histList .hrow:first-child'), /^Oggi \d\d:\d\d.*Lia/);
    const nextBefore = await p.textContent('#histNext');
    await p.click('#histList .hrow:first-child .del');
    await waitFor(async () => (await p.$$('#histList .hrow')).length === 1, 'voce cancellata');
    assert.notEqual(await p.textContent('#histNext'), nextBefore);
    assert.match(await p.textContent('#histLast'), /^Ultima: (ieri|oggi) \d\d:\d\d · \d+ h fa$/);
    await p.click('#histBack'); await p.waitForSelector('#routines');
    assert.notEqual(await p.textContent(card('Sciroppo') + ' .nx'), nextBefore);
    // nuovo promemoria con intervallo minimo 8 h dal ＋ -> spunta -> «Prossima dalle» = adesso + 8 h
    await openSheet(p, '#addTop');
    assert.equal(await p.getAttribute('.ty.on', 'data-type'), 'promemoria');
    assert.ok(await p.$('#addGap'));
    await p.fill('#addName', 'Antibiotico demo'); await p.fill('#addGap', '99'); await p.click('#addSave'); assert.match(await p.textContent('#formError'), /intervallo/i);
    await p.click('#addTimer'); assert.equal(await p.$('#addGap'), null); await p.click('#addTimer');
    await p.fill('#addGap', '8'); await p.click('.pp[data-who="Lia"]'); await p.click('#addSave'); await sheetClosed(p);
    await waitFor(() => p.$(card('Antibiotico demo')), 'promemoria creato');
    await p.click(card('Antibiotico demo') + ' .kcb');
    const want = await p.evaluate(() => { const d = new Date(Date.now() + 8 * 3600000); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); });
    await waitFor(async () => ((await p.textContent(card('Antibiotico demo') + ' .nx').catch(() => '')) || '').includes(want), 'prossima +8 h');
    await reload(G); await p.click('#nav-routine');
    assert.match(await p.textContent(card('Antibiotico demo') + ' .lh'), /^Ultima: oggi/);
    // timer arrivato a zero = esecuzione nello storico (orologio finto)
    const TT = await newDevice('TT');
    await TT.page.clock.install();
    await open(TT); await openSettings(TT.page); await TT.page.click('#demoBtn'); await TT.page.waitForSelector('#statItems');
    await TT.page.click('#nav-routine');
    assert.equal(await TT.page.$(card('Timer schermo · 30 min') + ' .lh'), null);
    await TT.page.click(card('Timer schermo · 30 min') + ' .kcb.play');
    await TT.page.clock.runFor(30 * 60000 + 2000);
    await waitFor(async () => /^Ultima: oggi/.test((await TT.page.textContent(card('Timer schermo · 30 min') + ' .lh').catch(() => '')) || ''), 'timer finito nello storico');
    await TT.ctx.close();
  });

  await step('v6: Calendario: tocco su un giorno -> eventi del giorno + «Nuovo evento · g mmm» -> «Aggiungi» liquida su Evento col giorno precompilato', async () => {
    const p = G.page;
    await p.click('#nav-calendario');
    const day = await p.evaluate(() => { const d = new Date(); d.setDate(d.getDate() + (d.getDate() > 25 ? -3 : 3)); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); });
    const M3 = ['gen', 'feb', 'mar', 'apr', 'mag', 'giu', 'lug', 'ago', 'set', 'ott', 'nov', 'dic'];
    const label = 'Nuovo evento · ' + Number(day.slice(8)) + ' ' + M3[Number(day.slice(5, 7)) - 1];
    await p.click('#calDays button[data-date="' + day + '"]');
    assert.equal(await p.getAttribute('#calDays .sel', 'data-date'), day);
    assert.equal((await p.textContent('#calNewEv')).trim(), label);
    assert.equal(await p.getAttribute('#calNewEv', 'data-date'), day);
    assert.ok((await p.textContent('#agenda')).includes('Nessun evento in questo giorno.') || (await p.$$('#agenda .agi')).length > 0);
    assert.equal(await p.$$eval('#calNewEv path', ps => ps.filter(x => x.getAttribute('d') === 'M12 5v14M5 12h14').length), 0);
    const anim = await p.evaluate(() => { document.querySelector('#calNewEv').click(); return { anim: document.querySelector('#sheet').dataset.anim, goo: !!document.querySelector('#sheet .goo') }; });
    assert.deepEqual(anim, { anim: 'opening', goo: true });
    await sheetOpen(p);
    assert.equal(await p.getAttribute('.ty.on', 'data-type'), 'evento');
    assert.equal(await p.inputValue('#addDate'), day);
    await p.fill('#addName', 'Gita al parco v6'); await p.fill('#addTime', '10:00'); await p.click('#addSave'); await sheetClosed(p);
    await waitFor(async () => (await p.textContent('#agenda')).includes('Gita al parco v6'), 'evento nel giorno');
    assert.equal(await p.getAttribute('#calDays .sel', 'data-date'), day);
    await openSheet(p, '#addTop');
    assert.equal(await p.getAttribute('.ty.on', 'data-type'), 'evento'); assert.equal(await p.inputValue('#addDate'), day);
    await p.click('#addClose'); await sheetClosed(p);
    await p.click('#calDays button.td');                     // torna a oggi per i passi successivi
  });

  await step('v5: layout adattivo 360x640 / 390x844 / 1024x768 (tessere compatte, dettagli, barra laterale, Liste 3 colonne), zero overflow orizzontale', async () => {
    const V = await newDevice('V');
    await open(V); await openSettings(V.page); await V.page.click('#demoBtn'); await V.page.waitForSelector('#statItems');
    const m = () => V.page.evaluate(() => { const a = document.querySelector('#app'); return { v: a.scrollHeight > a.clientHeight + 1, h: document.documentElement.scrollWidth > innerWidth || a.scrollWidth > a.clientWidth + 1 }; });
    // 360x640: tessere riassuntive
    await V.page.setViewportSize({ width: 360, height: 640 }); await V.page.click('#nav-oggi'); await V.page.waitForTimeout(300);
    const c = await V.page.evaluate(() => ({ det: [...document.querySelectorAll('.cards .det')].map(e => getComputedStyle(e).display), sm: [...document.querySelectorAll('.cards .sm')].map(e => e.textContent), next: getComputedStyle(document.querySelector('.next')).display, nav: Math.round(document.querySelector('#navIn').getBoundingClientRect().height) }));
    assert.deepEqual(c.det, ['none', 'none', 'none', 'none']);
    assert.deepEqual(c.sm, ['15voci nelle liste', '2eventi oggi', '€ 418spesi a dicembre', '4cose da fare']);
    assert.equal(c.next, 'none'); assert.equal(c.nav, 56);
    assert.deepEqual(await m(), { v: false, h: false });
    for (const w of [320, 360]) { await V.page.setViewportSize({ width: w, height: 640 }); for (const s of NAVS) { await V.page.click('#nav-' + s); await V.page.waitForTimeout(80); assert.equal((await m()).h, false, s + ' ' + w); } }
    // 390x844: dettagli completi, nessuno scroll su Oggi/Liste/Calendario/Routine/Spese/Impostazioni
    await V.page.setViewportSize({ width: 390, height: 844 });
    for (const s of NAVS) { await V.page.click('#nav-' + s); await V.page.waitForTimeout(500); assert.deepEqual(await m(), { v: false, h: false }, s + ' 390'); }
    await V.page.click('#nav-oggi');
    const d = await V.page.evaluate(() => ({ lists: document.querySelectorAll('#lists .li').length, ev: document.querySelectorAll('#cardCal .ev:not(.x3)').length, bar: !!document.querySelector('#cardSpese .bar i'), play: !!document.querySelector('#cardRoutine .pbtn'), sm: getComputedStyle(document.querySelector('.cards .sm')).display }));
    assert.deepEqual(d, { lists: 4, ev: 2, bar: true, play: true, sm: 'none' });
    await V.page.click('#nav-liste');
    const g = await V.page.$$eval('.ltile', t => ({ n: t.length, cols: new Set(t.map(x => Math.round(x.getBoundingClientRect().left))).size }));
    assert.deepEqual(g, { n: 6, cols: 2 });
    await V.page.click('#nav-routine');
    const rt = await V.page.evaluate(() => ({ count: document.querySelector('#routineCount').textContent, rows: [...document.querySelectorAll('.ri')].map(r => [getComputedStyle(r).borderLeftColor, Math.round(r.querySelector('.kcb').getBoundingClientRect().width)]) }));
    assert.equal(rt.count, '1 di 5 fatte');
    assert.ok(rt.rows.every(([, w]) => w === 48)); assert.ok(new Set(rt.rows.map(r => r[0])).size >= 3, 'righe tinte per persona');
    await openSettings(V.page); assert.deepEqual(await m(), { v: false, h: false }, 'impostazioni 390');
    // 1024x768
    await V.page.setViewportSize({ width: 1024, height: 768 });
    for (const s of NAVS) { await V.page.click('#nav-' + s); await V.page.waitForTimeout(500); assert.deepEqual(await m(), { v: false, h: false }, s + ' 1024'); }
    await openSettings(V.page); assert.equal((await m()).h, false);
    await V.page.click('#nav-oggi');
    const t = await V.page.evaluate(() => { const h = document.querySelector('.hero').getBoundingClientRect(), c = document.querySelector('.cards').getBoundingClientRect(); return { hw: Math.round(h.width), side: h.right <= c.left, cols: new Set([...document.querySelectorAll('.cards .card')].map(x => Math.round(x.getBoundingClientRect().left))).size, x3: getComputedStyle(document.querySelector('.ev.x3')).display }; });
    assert.deepEqual(t, { hw: 260, side: true, cols: 2, x3: 'flex' });
    await V.page.click('#nav-liste');
    const g3 = await V.page.$$eval('.ltile', t => ({ cols: new Set(t.map(x => Math.round(x.getBoundingClientRect().left))).size, rows: new Set(t.map(x => Math.round(x.getBoundingClientRect().top))).size }));
    assert.deepEqual(g3, { cols: 3, rows: 2 });
    await V.ctx.close();
  });

  await step('v5: Impostazioni = zona tecnica (privacy, link/chiave, persone, dispositivi, esporta/importa, rimozione dati; v6 senza Meteo)', async () => {
    const p = G.page;
    await openSettings(p);
    const txt = await p.textContent('#app');
    for (const w of ['PRIVACY E CONDIVISIONE', 'Link e chiave di condivisione', 'La chiave non lascia mai il dispositivo', 'FAMIGLIA E DISPOSITIVI', 'Persone', 'Dispositivi', 'DATI', 'Esporta', 'Importa', 'Rimuovi i dati da questo telefono']) assert.ok(txt.includes(w), w);
    for (const w of ['Meteo', 'OPZIONALE', 'meteo']) assert.ok(!txt.includes(w), 'v6 senza ' + w);
    assert.equal(await p.$('#meteoToggle, #rowMeteo'), null);
    assert.equal(await p.textContent('#status'), 'Sincronizzato');
    const M = await newDevice('M');
    await open(M); await openSettings(M.page);
    assert.equal(await M.page.textContent('#rowLocal .tx'), 'Solo locale'); assert.equal(await M.page.textContent('#status'), 'Attivo');
    assert.equal(await M.page.$('#meteoToggle'), null);
    // esporta da G -> importa su M (stesse stanze), poi rimozione dati su M
    const [dl] = await Promise.all([p.waitForEvent('download'), p.click('#exportBtn')]);
    const file = join(persist, 'export.json'); await dl.saveAs(file);
    const data = JSON.parse(await (await import('node:fs/promises')).readFile(file, 'utf8'));
    assert.equal(data.format, 'liste-privacy-export'); assert.ok(data.lists.length >= 7);
    await M.page.setInputFiles('#importFile', file);
    await M.page.waitForSelector('#dataMsg'); assert.match(await M.page.textContent('#dataMsg'), /Importate \d+ stanze/);
    await M.page.click('#nav-liste'); assert.ok((await M.page.$$('.ltile')).length >= 6);
    await M.page.click('#nav-calendario'); assert.ok((await M.page.textContent('#agenda')).includes('Piscina') || (await M.page.textContent('#agenda')).length > 0);
    await openSettings(M.page);
    await M.page.click('#wipeBtn'); await M.page.waitForSelector('#askDlg');   // v7: conferma in-app
    await M.page.click('#askYes');
    await M.page.waitForSelector('#demoBtnHome');
    await reload(M); await M.page.click('#nav-liste'); assert.equal((await M.page.$$('.ltile')).length, 0);
    await M.ctx.close();
    // persone e dispositivi
    await openSettings(p); await p.click('#rowPeople');
    assert.deepEqual(await p.$$eval('#members li[data-who]', l => l.map(x => x.dataset.who)).then(x => x.slice(0, 4)), ['Mamma', 'Papà', 'Lia', 'Nico']);
    await p.click('#setBack'); await p.click('#rowDevices'); assert.ok((await p.textContent('#rowRelay')).includes(RELAY));
    await p.click('#setBack');
  });

  await step('v5 QA1: testo privacy onesto, Premi senza form «Aggiungi un bambino», import (demo disattivata, stanze scartate; v6: export senza Meteo, con storico routine), Premi non troncato a 390/375', async () => {
    const fs = await import('node:fs/promises');
    const p = G.page;
    await p.setViewportSize({ width: 390, height: 844 });
    // 1 testo privacy
    const M2 = await newDevice('M2'); await open(M2); await openSettings(M2.page);
    assert.equal(await M2.page.textContent('#rowLocal .sb'), 'Dati solo su questo dispositivo');
    assert.ok(!(await M2.page.textContent('#app')).includes('Dati cifrati su questo dispositivo'));
    // 2 Premi: nessun form inline per aggiungere un bambino; con lista vuota il richiamo apre «Aggiungi»
    await p.click('#nav-liste'); await p.click('.ltile[data-kind=premi]');
    await p.click('#premiEdit');
    assert.equal(await p.$('#kidForm'), null); assert.equal(await p.$('#kidInput'), null);
    assert.ok(await p.$('#goalForm'), 'premio da raggiungere resta');
    assert.ok(!(await p.textContent('#app')).includes('Aggiungi un bambino'));
    await p.click('#premiEdit');
    await gotoNew(M2); await M2.page.fill('#newTitle', 'Premi vuoti'); await M2.page.selectOption('#newKind', 'premi'); await M2.page.click('#newList'); await M2.page.waitForSelector('#premiStart');
    assert.equal(await M2.page.$('#kidForm'), null);
    assert.equal(await M2.page.$$eval('#app button', bs => bs.filter(x => /Aggiungi un bambino/.test(x.textContent)).length), 0);
    await M2.page.click('#premiEdit'); assert.equal(await M2.page.$('#kidForm'), null); await M2.page.click('#premiEdit');
    const goo = await M2.page.evaluate(() => { document.querySelector('#premiStart').click(); return { anim: document.querySelector('#sheet').dataset.anim, goo: !!document.querySelector('#sheet .goo') }; });
    assert.deepEqual(goo, { anim: 'opening', goo: true });
    await sheetOpen(M2.page);
    assert.equal(await M2.page.getAttribute('.ty.on', 'data-type'), 'persona');
    await M2.page.fill('#addName', 'Bimba'); await M2.page.selectOption('#addRole', 'bambino'); await M2.page.click('#addSave'); await sheetClosed(M2.page);
    await M2.page.waitForSelector('.jar[data-kid="Bimba"]');                 // il bambino è subito disponibile in Premi
    await M2.page.click('#addTop'); await sheetOpen(M2.page);
    assert.equal(await M2.page.getAttribute('.ty.on', 'data-type'), 'missione'); assert.equal(await M2.page.getAttribute('.pp.on', 'data-who'), 'Bimba');
    await M2.page.click('#addClose'); await sheetClosed(M2.page);
    // 3-4 export -> file con una stanza manomessa e una voce non valida -> import su dispositivo pulito
    await openSettings(p);
    const [dl] = await Promise.all([p.waitForEvent('download'), p.click('#exportBtn')]);
    const file = join(persist, 'export-qa1.json'); await dl.saveAs(file);
    const data = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.equal('meteo' in data.meta, false);
    const famRoom = data.lists.find(l => l.listKind === 'famiglia');
    assert.ok(Object.keys(famRoom.state).some(k => k.startsWith('h_')), 'storico nell\'export');
    assert.ok(Object.values(famRoom.state).some(r => r.f.gap && r.f.gap.v === 6), 'intervallo nell\'export');
    const total = data.lists.length;
    const bad = JSON.parse(JSON.stringify(data)); bad.lists[0].secret = 'A'.repeat(43); bad.lists.push({ id: 'zz' });
    const badFile = join(persist, 'export-qa1-bad.json'); await fs.writeFile(badFile, JSON.stringify(bad));
    const goodFile = file;
    const N = await newDevice('N2'); await open(N); await openSettings(N.page);
    assert.equal(await N.page.isDisabled('#demoBtn'), false);
    await N.page.setInputFiles('#importFile', badFile); await N.page.waitForSelector('#dataMsg');
    assert.equal(await N.page.textContent('#dataMsg'), 'Importate ' + (total - 1) + ' stanze, 2 scartate.');
    assert.equal(await N.page.isDisabled('#demoBtn'), true); assert.equal(await N.page.textContent('#demoBtn'), 'Dati demo già caricati');
    await N.page.click('#nav-routine'); await N.page.waitForSelector('#routines li.ri:has(.nm:text-is("Sciroppo")) .nx');
    await reload(N); await openSettings(N.page);
    assert.equal(await N.page.isDisabled('#demoBtn'), true);
    await N.page.setInputFiles('#importFile', goodFile); await waitFor(async () => /^Importate \d+ stanze\.$/.test(await N.page.textContent('#dataMsg')), 'import completo');
    await N.ctx.close(); await M2.ctx.close();
    // 5 Oggi: «Lia 8 · Nico 5» per intero a 390x844 (e 375), senza scroll né overflow
    const V2 = await newDevice('V2'); await open(V2); await openSettings(V2.page); await V2.page.click('#demoBtn'); await V2.page.waitForSelector('#statItems');
    for (const w of [390, 375]) {
      await V2.page.setViewportSize({ width: w, height: 844 }); await V2.page.click('#nav-oggi'); await V2.page.waitForTimeout(500);
      const r = await V2.page.evaluate(() => {
        const row = [...document.querySelectorAll('#lists .li')].find(x => x.textContent.includes('Premi')), c = row.querySelector('.c'), card = document.querySelector('#cardListe').getBoundingClientRect(), a = document.querySelector('#app');
        const b = c.getBoundingClientRect();
        return { text: c.textContent.trim(), clipped: c.scrollWidth > c.clientWidth + 1, inside: b.left >= card.left && b.right <= card.right, ell: getComputedStyle(c).textOverflow, rowH: row.getBoundingClientRect().height, vscroll: a.scrollHeight > a.clientHeight + 1, hscroll: document.documentElement.scrollWidth > innerWidth };
      });
      assert.ok(r.text.endsWith('Lia 8 · Nico 5'), r.text); assert.equal(r.clipped, false, w + ' ' + JSON.stringify(r)); assert.equal(r.inside, true, w + ' ' + JSON.stringify(r));
      assert.equal(r.vscroll, false, w + ' ' + JSON.stringify(r)); assert.equal(r.hscroll, false);
      if (w === 390) assert.ok(r.rowH < 34, 'riga su una sola linea ' + r.rowH);
    }
    await V2.ctx.close();
    // 6 build riproducibile: stesso id di sw.js costruendo da un'altra cartella
    const { cpSync, mkdtempSync, readFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const copy = mkdtempSync(join(tmpdir(), 'lista-build-'));
    for (const d of ['public', 'src', 'scripts']) cpSync(join(root, d), join(copy, d), { recursive: true });
    await new Promise((res, rej) => spawn('node', ['scripts/build.mjs'], { cwd: copy, stdio: 'ignore' }).on('exit', c => (c === 0 ? res() : rej(new Error('build copia')))));
    const idOf = f => /liste-([0-9a-f]{12})/.exec(readFileSync(f, 'utf8'))[1];
    assert.equal(idOf(join(copy, 'dist', 'sw.js')), idOf(join(root, 'dist', 'sw.js')));
    rmSync(copy, { recursive: true, force: true });
  });

  await step('v5: Premi (spunta => stelline), evento, spesa, promemoria, timer, persona dal ＋ e persistono dopo reload', async () => {
    const p = G.page;
    const save = async () => { await p.click('#addSave'); await sheetClosed(p); };
    await p.click('#nav-liste'); await p.click('.ltile[data-kind=premi]');
    assert.equal(await p.textContent('#goalCount'), '8 / 10');
    await p.click('#items li.kit:nth-child(2) .kcb');
    await waitFor(async () => (await p.textContent('#goalCount')) === '9 / 10', 'stelline 9');
    await p.click('#items li.kit:nth-child(1) .kcb');
    assert.equal(await p.$eval('#items li.kit:nth-child(1) .kcb', e => [e.classList.contains('pop'), getComputedStyle(e).animationDuration].join()), 'true,0.4s');
    await p.click('#items li.kit:nth-child(1) .kcb');
    await openSheet(p, '#addTop'); await p.fill('#addName', 'Dare da mangiare al gatto'); await p.selectOption('#addStars', '3'); await p.click('.pp[data-who="Nico"]'); await save();
    await waitFor(async () => (await p.textContent('#items')).includes('Dare da mangiare al gatto'), 'missione');
    await p.click('#nav-calendario'); await openSheet(p, '#addTop');
    await p.fill('#addName', 'Recita di Natale'); await p.fill('#addTime', '17:15'); await p.click('.pp[data-who="Lia"]'); await save();
    await waitFor(async () => (await p.textContent('#agenda')).includes('Recita di Natale'), 'evento');
    await p.click('#nav-spese');
    const before = await p.textContent('#speseTotal');
    await openSheet(p, '#addTop'); await p.fill('#addName', 'Gelato'); await p.fill('#addAmount', '12,50'); await save();
    const cents = s => Number(s.replace(/[^0-9]/g, ''));
    await waitFor(async () => cents(await p.textContent('#speseTotal')) - cents(before) === 1250, 'totale');
    await p.click('#nav-routine'); await openSheet(p, '#addTop');
    await p.fill('#addName', 'Merenda v5'); await p.fill('#addTime', '16:00'); await p.click('.pp[data-who="Nico"]'); await save();
    await openSheet(p, '#addTop'); await p.click('#addTimer');
    assert.equal(await p.textContent('#addTimerTxt'), 'Timer attivo: dura 30 minuti');
    await p.fill('#addName', 'Timer compiti v5'); await p.fill('#addMins', '0'); await p.click('#addSave'); assert.match(await p.textContent('#formError'), /minuti/i);
    await p.fill('#addMins', '45'); assert.equal(await p.textContent('#addTimerTxt'), 'Timer attivo: dura 45 minuti');
    await p.click('.pp[data-who="Nico"]'); await save();
    const row = await waitFor(async () => p.$$eval('#routines li.ri', els => els.find(x => x.textContent.includes('Timer compiti v5'))?.textContent), 'timer');
    assert.ok(row.includes('45 min') && row.includes('Nico'), row);
    await p.click('#routines li.ri:has(.nm:text-is("Timer compiti v5 · 45 min")) .kcb.play');
    await waitFor(async () => (await p.textContent('#routines li.ri:has(.nm:text-is("Timer compiti v5 · 45 min")) [data-timer]')).startsWith('44:'), 'timer in corso');
    await openSettings(p); await p.click('#rowPeople'); await openSheet(p, '#addTop');
    await p.fill('#addName', 'Nonna'); await p.click('.sw[data-color="4"]'); await save();
    await waitFor(async () => (await p.textContent('#members')).includes('Nonna'), 'Nonna');
    await reload(G);
    await p.click('#nav-routine'); assert.ok((await p.textContent('#routines')).includes('Merenda v5'));
    await p.click('#nav-spese'); assert.ok((await p.textContent('#expenses')).includes('Gelato'));
    await p.click('#nav-calendario'); assert.ok((await p.textContent('#agenda')).includes('Recita di Natale'));
    await p.click('#nav-oggi'); assert.ok(await p.$('.hf[data-who="Nonna"]'));
  });

  await step('v3/v4: Spese rifiuta 0, negativi, oltre il limite; accetta il punto delle migliaia', async () => {
    const p = G.page;
    await p.click('#nav-spese');
    const before = await p.textContent('#speseTotal');
    const attempt = async amt => {
      if (await p.$eval('#sheet', e => e.hidden)) await openSheet(p, '#addTop');
      await p.fill('#addName', 'Prova importo'); await p.fill('#addAmount', amt); await p.click('#addSave');
      await p.waitForSelector('#formError'); return p.textContent('#formError');
    };
    assert.match(await attempt('0'), /maggiore di zero/);
    assert.match(await attempt('-5'), /non può essere negativo/);
    assert.match(await attempt('999999999999'), /troppo alto.*€ 1\.000\.000,00.*non è stato salvato/i);
    assert.match(await attempt('abc'), /Inserisci descrizione e importo/);
    assert.equal(await p.textContent('#speseTotal'), before);
    await p.click('#addClose'); await sheetClosed(p);
    for (const [amt, shown] of [['1.000', '€ 1.000,00'], ['2.500,50', '€ 2.500,50']]) {
      await openSheet(p, '#addTop'); await p.fill('#addName', 'Migliaia ' + amt); await p.fill('#addAmount', amt); await p.click('#addSave'); await sheetClosed(p);
      const r = await waitFor(() => p.$$eval('#expenses li.exp', (els, a) => els.find(x => x.querySelector('.nm')?.textContent === 'Migliaia ' + a)?.querySelector('.amt')?.textContent, amt), 'spesa ' + amt);
      assert.equal(r, shown);
    }
  });

  await step('v4 giro 2/3 in v5: nuova lista (con passphrase) e unisciti dalla finestra; nessuna tessera selezionata in nuova lista/unisciti; pendingJoin azzerato alla chiusura', async () => {
    const p = G.page;
    // v7: 8 tessere (2x4); in «Nuova lista»/«Unisciti» è selezionata la tessera corrispondente, nessun tipo di contenuto
    const sel8 = on => [['voce', 'false'], ['newlist', 'false'], ['evento', 'false'], ['spesa', 'false'], ['missione', 'false'], ['promemoria', 'false'], ['persona', 'false'], ['join', 'false']].map(([t, c]) => [t, t === on ? 'true' : c, t === on]);
    const none = sel8('newlist');
    const tiles = () => p.evaluate(() => [...document.querySelectorAll('#addSheet .ty')].map(t => [t.dataset.type, t.getAttribute('aria-checked'), t.classList.contains('on')]));
    await p.click('#nav-liste'); await newListSheet(p);
    assert.deepEqual(await tiles(), none);
    await p.click('#mode-join'); assert.deepEqual(await tiles(), sel8('join'));
    await p.click('#mode-newlist');
    await p.fill('#newTitle', 'Lista dalla finestra'); await p.selectOption('#newKind', 'compiti'); await p.click('#newList');
    await p.waitForSelector('#listTitle'); assert.equal(await p.textContent('#listTitle'), 'Lista dalla finestra');
    link2 = (await shareOf(p, 'Lista dalla finestra')).link; assert.match(link2, /#key=k1\./);
    await p.click('#nav-liste'); await newListSheet(p);
    await p.fill('#newTitle', 'Lista con frase'); await p.fill('#newPass', 'frase finestra v4'); await p.click('#newList'); await p.waitForSelector('#listTitle');
    plink2 = (await shareOf(p, 'Lista con frase')).link; assert.match(plink2, /#key=p1\./); assert.ok(!plink2.includes('frase'));
    // unisciti da Impostazioni › Link e chiave (apre la finestra in modo unisciti)
    const I = await newDevice('I');
    await open(I);
    await openSettings(I.page); await I.page.click('#rowShare'); await I.page.click('#joinOpen'); await sheetOpen(I.page);
    assert.deepEqual(await I.page.evaluate(() => [...document.querySelectorAll('#addSheet .ty.on')].map(t => t.dataset.type)), ['join']);
    await I.page.fill('#joinInput', 'k1.short'); await I.page.click('#joinBtn');
    assert.equal(await I.page.textContent('#notice'), 'Chiave non valida');
    await I.page.fill('#joinInput', link2); await I.page.click('#joinBtn');
    await I.page.waitForSelector('#listTitle'); assert.equal(await I.page.$eval('#sheet', e => e.hidden), true);
    await joinSheet(I.page); await I.page.fill('#joinInput', plink2); await I.page.click('#joinBtn');
    await I.page.waitForSelector('#joinPass'); await I.page.fill('#joinPass', 'frase finestra v4'); await I.page.click('#joinBtn');
    await I.page.waitForSelector('#listTitle');
    await I.ctx.close();
    const J = await newDevice('J');
    await open(J);
    await J.page.goto(plink2); await J.page.waitForSelector('#joinPass');
    assert.equal(await J.page.getAttribute('#joinInput', 'readonly'), '');
    await J.page.click('#addClose'); await sheetClosed(J.page);
    await joinSheet(J.page);
    assert.equal(await J.page.inputValue('#joinInput'), ''); assert.equal(await J.page.getAttribute('#joinInput', 'readonly'), null); assert.equal(await J.page.$('#joinPass'), null);
    await J.ctx.close();
  });

  await step('v3: spazio famiglia condiviso via #key= da Impostazioni: un altro device riceve calendario e spese (cifrati sul relay)', async () => {
    famLink = (await shareOf(G.page, 'Famiglia')).link;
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

  await step('privacy sul filo: chiave/passphrase mai inviate; relay riceve solo blob binari; nessuna richiesta esterna', async () => {
    const secrets = [token, Buffer.from(parseKeyToken(token).secret).toString('base64').replace(/=+$/, ''), 'frase molto segreta', 'Latte', 'Pane', 'Uova', 'Spesa', 'Documento-X', 'Piscina', 'Serata film', 'Bolletta luce', 'Recita di Natale', 'Gelato'];
    const relayReqs = wire.filter(w => w.url.startsWith(RELAY));
    assert.ok(relayReqs.length > 5);
    for (const w of wire) {
      for (const s of secrets) assert.ok(!w.url.includes(s) && !w.headers.includes(s) && !w.body.includes(s), 'trapelato in ' + w.method + ' ' + w.url + ': ' + s);
      assert.ok(!w.url.includes('#'), 'frammento nell\'URL');
      assert.ok(w.url.startsWith(WEB_URL) || w.url.startsWith(RELAY) || w.url.startsWith('blob:'), 'richiesta esterna: ' + w.url);
    }
    for (const w of relayReqs) {
      assert.match(w.url, /^http:\/\/127\.0\.0\.1:\d+\/r\/[0-9a-f]{32}(\?(since=\d+|compact=\d+))?$/);
      assert.ok(!/cookie|authorization/i.test(w.headers));
    }
  });

  await step('v3/v4: contrasto testo >= 4,5:1 e tap target >= 44 px; durate animazioni (750/700/550/450/550/400)', async () => {
    const p = G.page;
    await p.setViewportSize({ width: 390, height: 844 });
    const lum = ([r, g, b]) => { const c = [r, g, b].map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
    const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const measure = sel => p.$$eval(sel, els => els.filter(e => e.offsetParent).map(el => {
      const rgb = s => (s.match(/[\d.]+/g) || []).slice(0, 4).map(Number);
      let bg = [255, 255, 255]; for (let n = el; n; n = n.parentElement) { const c = rgb(getComputedStyle(n).backgroundColor); if (c.length === 3 || (c.length === 4 && c[3] === 1)) { bg = c.slice(0, 3); break; } }
      return { fg: rgb(getComputedStyle(el).color).slice(0, 3), bg, t: el.textContent.slice(0, 20) };
    }));
    const checks = [];
    const small = [];
    const tap = () => p.evaluate(() => [...document.querySelectorAll('button')].filter(b => b.offsetParent && !b.closest('#sheet')).map(b => { const r = b.getBoundingClientRect(); return { id: b.id || b.className || b.textContent.slice(0, 16), w: r.width, h: r.height }; }).filter(r => r.h < 44 || r.w < 44));
    await p.click('#nav-calendario'); for (const s of ['.wk div', '.agi .s', '.agi .h', '.chip .cn', '.evbtn']) checks.push(...await measure(s)); small.push(...await tap());
    await p.click('#nav-oggi'); for (const s of ['.ev .tm', '.ev .wh', '.timer .ts', '.small', '.st .l', '.hf .hn', '.li .c', '.med span']) checks.push(...await measure(s)); small.push(...await tap());
    await p.click('#nav-routine'); for (const s of ['.ri .q', '.ri .nm', '.who .wn', '.sum .ac', '.ri .lh', '.ri .nx']) checks.push(...await measure(s)); small.push(...await tap());
    await p.click('#nav-liste'); for (const s of ['.ltile .tc', '.ltile .tn']) checks.push(...await measure(s)); small.push(...await tap());
    for (const s of NAVS) { await p.click('#nav-' + s); }
    checks.push(...await measure('.nv span'));
    await openSettings(p); for (const s of ['.sr .sb', '.sl', '#status']) checks.push(...await measure(s)); small.push(...await tap());
    assert.ok(checks.length > 40, 'campioni ' + checks.length);
    assert.deepEqual(checks.filter(c => ratio(c.fg, c.bg) < 4.5).map(c => c.t + ' ' + ratio(c.fg, c.bg).toFixed(2)), []);
    assert.deepEqual(small, []);
    const css = await p.evaluate(() => { const r = getComputedStyle(document.documentElement); return ['--t-liquid', '--t-sheet-open', '--t-sheet-close', '--t-screen', '--t-progress', '--t-check'].map(v => r.getPropertyValue(v).trim()); });
    assert.deepEqual(css, ['750ms', '700ms', '550ms', '450ms', '550ms', '400ms']);
    await p.click('#nav-oggi'); await p.click('#nav-calendario');
    assert.equal(await p.$eval('#app .screen', e => getComputedStyle(e).animationDuration), '0.45s');
    await p.click('#nav-routine');
    assert.equal(await p.$eval('.prog i', e => getComputedStyle(e).transitionDuration), '0.55s');
  });

  await step('sottopercorso /lista-privacy/: percorsi relativi, SW con scope del sottopercorso, offline', async () => {
    const S = await newDevice('S');
    const base = WEB_URL + '/lista-privacy/';
    const statusOf = [];
    await S.ctx.route(base + '**', async route => { const u = new URL(route.request().url()); const rel = u.pathname.slice('/lista-privacy'.length) || '/'; const r = await fetch(WEB_URL + rel); statusOf.push(r.status); await route.fulfill({ status: r.status, headers: Object.fromEntries(r.headers), body: Buffer.from(await r.arrayBuffer()) }); });
    await S.page.goto(base); await S.page.waitForSelector('html[data-ready="1"]');
    const sw = await S.page.evaluate(async () => (await navigator.serviceWorker.ready).scope);
    assert.equal(sw, base);
    assert.ok(statusOf.length > 5 && statusOf.every(s => s === 200), 'stati ' + statusOf);
    assert.ok(!wire.some(w => w.device === 'S' && w.url.startsWith(WEB_URL) && !w.url.startsWith(base)), 'richiesta fuori dal sottopercorso');
    await S.ctx.close();
  });

  await step('v7: «Aggiungi» 2x4 con tessere Nuova lista/Unisciti (niente link in fondo), preselezione griglia Liste vs dentro lista, Salva/Crea raggiungibile a 390x844 e 360x640', async () => {
    const V = await newDevice('V7a');
    const p = V.page;
    await p.setViewportSize({ width: 390, height: 844 });
    await open(V);
    await p.click('#demoBtnHome'); await p.waitForSelector('#cards');
    const tiles = () => p.evaluate(() => [...document.querySelectorAll('#addSheet .ty')].map(t => t.textContent.trim()));
    const on = () => p.evaluate(() => [...document.querySelectorAll('#addSheet .ty.on')].map(t => t.dataset.type));
    const order = ['Voce lista', 'Nuova lista', 'Evento', 'Spesa', 'Missione', 'Promemoria', 'Persona', 'Unisciti'];
    const saveVisible = async label => {
      await p.$eval('#addSheet', e => { e.scrollTop = e.scrollHeight; });
      const r = await p.evaluate(() => { const b = document.querySelector('#addForm2 .save').getBoundingClientRect(), w = document.querySelector('#addSheet').getBoundingClientRect(); return { bt: b.top, bb: b.bottom, wt: w.top, wb: w.bottom, vh: innerHeight, cols: getComputedStyle(document.querySelector('#addSheet .types')).gridTemplateColumns.split(' ').length }; });
      assert.ok(r.bt >= r.wt - 1 && r.bb <= r.wb + 1 && r.bb <= r.vh && r.bt >= 0, label + ' tasto tagliato ' + JSON.stringify(r));
      assert.equal(r.cols, 2, label);
    };
    for (const [w, hh] of [[390, 844], [360, 640]]) {
      await p.setViewportSize({ width: w, height: hh });
      await p.click('#nav-liste');
      if (await p.$('#listTitle')) { await p.goBack(); await p.waitForFunction(() => !document.querySelector('#listTitle')); }
      await openSheet(p, '#addTop');
      assert.deepEqual(await tiles(), order);
      assert.equal(await p.$('#addSheet .modes, #addSheet .linkbtn'), null, 'link piccoli ancora presenti');
      assert.equal(await p.$$eval('#addSheet .ty svg[data-icon]', s => s.length), 8);
      assert.deepEqual(await on(), ['newlist']);
      await p.waitForSelector('#newTitle');
      assert.equal((await p.textContent('#newList')).trim(), 'Crea lista');
      await p.$eval('#addSheet', e => { e.scrollTop = 0; });
      const r0 = await p.evaluate(() => { const b = document.querySelector('#newList').getBoundingClientRect(); return b.bottom <= innerHeight && b.top >= 0; });
      assert.ok(r0, w + 'x' + hh + ': Crea lista non visibile senza scorrere');
      for (const t of ['voce', 'evento', 'spesa', 'missione', 'promemoria', 'persona', 'join', 'newlist']) { await p.click('#addSheet .ty[data-type=' + t + ']'); assert.deepEqual(await on(), [t]); await saveVisible(w + 'x' + hh + ' ' + t); }
      await p.fill('#newTitle', 'Lista v7 ' + w);
      await p.click('#newList'); await sheetClosed(p);
      await p.waitForSelector('#listTitle'); assert.equal(await p.textContent('#listTitle'), 'Lista v7 ' + w);
      // dentro una lista aperta: Voce lista preselezionata, con quella lista nel form
      await openSheet(p, '#addTop');
      assert.deepEqual(await on(), ['voce']);
      assert.equal(await p.$eval('#addList', s => s.options[s.selectedIndex].textContent), 'Lista v7 ' + w);
      await saveVisible(w + 'x' + hh + ' dentro lista');
      await p.fill('#addName', 'Voce v7'); await p.click('#addSave'); await sheetClosed(p);
      await waitFor(async () => (await p.textContent('#items')).includes('Voce v7'), 'voce aggiunta');
      // altre preselezioni invariate
      await p.click('#nav-calendario'); await openSheet(p, '#addTop'); assert.deepEqual(await on(), ['evento']); await p.click('#addClose'); await sheetClosed(p);
      await p.click('#nav-spese'); await openSheet(p, '#addTop'); assert.deepEqual(await on(), ['spesa']); await p.click('#addClose'); await sheetClosed(p);
      await p.click('#nav-routine'); await openSheet(p, '#addTop'); assert.deepEqual(await on(), ['promemoria']); await p.click('#addClose'); await sheetClosed(p);
    }
    await V.ctx.close();
  });

  await step('v7: tasto Indietro (popstate): modale -> sotto-vista -> scheda precedente -> Oggi -> dialogo uscita; Resta; doppio Indietro esce; #key= intatto', async () => {
    const V = await newDevice('V7b');
    const p = V.page;
    await p.setViewportSize({ width: 390, height: 844 });
    const base = WEB_URL + '/lista-privacy/';
    const fuori = ctx => ctx.route(WEB_URL + '/fuori', r => r.fulfill({ status: 200, contentType: 'text/html', body: '<p>fuori</p>' }));
    const route = ctx => ctx.route(base + '**', async route => { const u = new URL(route.request().url()); const rel = u.pathname.slice('/lista-privacy'.length) || '/'; const r = await fetch(WEB_URL + rel); await route.fulfill({ status: r.status, headers: Object.fromEntries(r.headers), body: Buffer.from(await r.arrayBuffer()) }); });
    await route(V.ctx);
    await fuori(V.ctx);
    await p.goto(WEB_URL + '/fuori'); await p.goto(base); await p.waitForSelector('html[data-ready="1"]');
    assert.equal(new URL(p.url()).pathname, '/lista-privacy/');
    await p.click('#demoBtnHome'); await p.waitForSelector('#cards');
    const scr = () => p.getAttribute('html', 'data-screen');
    const back = async () => { await p.goBack(); await p.waitForTimeout(250); };
    const exitOpen = () => p.$eval('#exitRoot', e => !e.hidden);
    const len0 = await p.evaluate(() => history.length);
    // Oggi -> Liste -> lista aperta -> Aggiungi
    await p.click('#nav-liste'); await p.click('.ltile[data-id] >> nth=0'); await p.waitForSelector('#listTitle');
    await openSheet(p, '#addTop');
    await back(); await sheetClosed(p); assert.ok(await p.$('#listTitle'), 'lista ancora aperta dopo chiusura modale'); assert.equal(p.url(), base);
    await back(); assert.equal(await p.$('#listTitle'), null); assert.equal(await scr(), 'liste'); assert.ok(await p.$('.ltile'));
    // storico routine
    await p.click('#nav-routine'); await p.click('#routines li.ri .rmain'); await p.waitForSelector('#histList');
    await back(); assert.equal(await p.$('#histList'), null); assert.equal(await scr(), 'routine');
    // sotto-pannello Impostazioni + conferma in-app
    await p.click('#setBtn'); await p.click('#rowShare'); await p.waitForSelector('#setBack');
    await back(); assert.equal(await p.$('#setBack'), null); assert.equal(await scr(), 'impostazioni');
    await p.click('#rowPeople'); await p.click('#members li[data-who] .del >> nth=0'); await p.waitForSelector('#askDlg');
    const people = (await p.$$('#members li[data-who]')).length;
    await back(); assert.equal(await p.$('#askDlg'), null); assert.equal((await p.$$('#members li[data-who]')).length, people);
    await back(); assert.equal(await p.$('#setBack'), null); assert.ok(await p.$('#rowShare'));
    // schede precedenti
    await back(); assert.equal(await scr(), 'routine');
    await back(); assert.equal(await scr(), 'liste');
    await back(); assert.equal(await scr(), 'oggi');
    assert.equal(await exitOpen(), false);
    assert.equal(await p.evaluate(() => history.length), len0, 'la navigazione interna non deve aggiungere voci');
    // radice: dialogo di uscita
    await back(); assert.equal(await exitOpen(), true); assert.equal(await scr(), 'oggi');
    assert.equal(await p.textContent('#exitMsg'), 'Vuoi uscire da Liste Privacy?');
    assert.equal((await p.textContent('#exitStay')).trim(), 'Resta'); assert.equal((await p.textContent('#exitLeave')).trim(), 'Esci');
    await p.click('#exitStay'); assert.equal(await exitOpen(), false); assert.equal(await scr(), 'oggi'); assert.equal(p.url(), base);
    await back(); assert.equal(await exitOpen(), true);
    await back(); await p.waitForURL(WEB_URL + '/fuori');           // secondo Indietro con dialogo aperto: esce
    // Esci con il pulsante
    await p.goForward(); await p.waitForSelector('html[data-ready="1"]'); await p.waitForTimeout(300);
    assert.equal(new URL(p.url()).pathname, '/lista-privacy/');
    assert.equal(await scr(), 'oggi');
    await back();
    if (!(await exitOpen())) await back();
    await p.waitForSelector('#exitDlg');
    await p.click('#exitLeave'); await p.waitForURL(WEB_URL + '/fuori');
    await V.ctx.close();

    // #key= sotto /lista-privacy/: unione dal link, frammento rimosso, percorso conservato, Indietro gestito
    const K = await newDevice('V7k');
    const kp = K.page;
    await route(K.ctx);
    await fuori(K.ctx);
    const src = link.replace(/^http:\/\/localhost:\d+\//, base);
    assert.match(src, /\/lista-privacy\/#key=k1\./);
    await kp.goto(WEB_URL + '/fuori'); await kp.goto(src); await kp.waitForSelector('html[data-ready="1"]');
    await kp.waitForSelector('#listTitle');   // titolo arriva col sync: qui conta che il link #key= abbia unito la lista
    assert.equal(kp.url(), base);
    await kp.goBack(); await kp.waitForTimeout(250);
    assert.equal(kp.url(), base, 'Indietro dentro la lista unita non esce'); assert.equal(await kp.$('#listTitle'), null);
    assert.equal(await kp.getAttribute('html', 'data-screen'), 'liste');
    await K.ctx.close();
    // link con passphrase: la finestra Unisciti resta aperta e l'Indietro la chiude senza uscire
    const K2 = await newDevice('V7p');
    await open(K2);
    await K2.page.goto(plink2); await K2.page.waitForSelector('#joinPass');
    assert.equal(new URL(K2.page.url()).hash, '');
    const before = K2.page.url();
    await K2.page.goBack(); await K2.page.waitForTimeout(250);
    await sheetClosed(K2.page);
    assert.equal(K2.page.url(), before);
    await K2.ctx.close();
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
