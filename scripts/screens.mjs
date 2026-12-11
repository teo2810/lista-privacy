// v6: verifica sotto /lista-privacy/ + screenshot con dati demo (390x844, 360x640, 1024x768) + misure di layout.
// Uso: npm run build && node scripts/screens.mjs [cartella-output]
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { join, extname, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const OUT = process.argv[2] || join(root, '..', 'test-output', 'screens');
const BASE = '/lista-privacy/';
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff': 'font/woff' };
const notFound = [];
const srv = createServer(async (req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (!p.startsWith(BASE)) { notFound.push(p); res.writeHead(404).end('not found'); return; }
  p = normalize(p.slice(BASE.length - 1));
  if (p.endsWith('/')) p += 'index.html';
  try { const body = await readFile(join(root, p)); res.writeHead(200, { 'content-type': types[extname(p)] || 'application/octet-stream', 'cache-control': 'no-cache' }).end(body); }
  catch { notFound.push(p); res.writeHead(404).end('not found'); }
});
await new Promise(r => srv.listen(0, '127.0.0.1', r));
const URL0 = 'http://localhost:' + srv.address().port + BASE;
await mkdir(OUT, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
const errors = [];
const external = [];
async function device(w, hh, mobile = true) {
  const ctx = await browser.newContext({ viewport: { width: w, height: hh }, deviceScaleFactor: 2, isMobile: mobile, hasTouch: mobile });
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') errors.push(m.type() + ': ' + m.text()); });
  page.on('response', r => { if (r.status() >= 400) errors.push(r.status() + ' ' + r.url()); });
  page.on('request', r => { if (!r.url().startsWith('http://localhost:')) external.push(r.url()); });
  await page.clock.setFixedTime(new Date(2026, 11, 10, 9, 41));
  await page.goto(URL0);
  await page.waitForSelector('html[data-ready="1"]');
  await page.click('#setBtn'); await page.click('#demoBtn');
  await page.waitForSelector('#statItems');
  await page.waitForFunction(() => document.documentElement.dataset.saving === '0');
  return { ctx, page };
}
const settle = p => p.waitForTimeout(900);
const fit = p => p.evaluate(() => { const m = document.querySelector('#app'); return { vscroll: m.scrollHeight > m.clientHeight + 1, hscroll: document.documentElement.scrollWidth > innerWidth || m.scrollWidth > m.clientWidth + 1 }; });
const out = {};
const A = await device(390, 844);
const sw = await A.page.evaluate(async () => { const r = await navigator.serviceWorker.ready; return { scope: r.scope, state: r.active && r.active.state }; });
for (const s of ['oggi', 'liste', 'calendario', 'routine', 'spese']) { await A.page.click('#nav-' + s); await settle(A.page); out[s + ' 390'] = await fit(A.page); await A.page.screenshot({ path: join(OUT, s + '.png') }); }
await A.page.click('#setBtn'); await settle(A.page); out['impostazioni 390'] = await fit(A.page); await A.page.screenshot({ path: join(OUT, 'impostazioni.png') });
// v6: giorno del calendario selezionato (+2: compleanno) con «Nuovo evento · …», storico della routine Sciroppo
await A.page.click('#nav-calendario'); await settle(A.page);
const d2 = await A.page.evaluate(() => { const d = new Date(); d.setDate(d.getDate() + 2); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); });
await A.page.click('#calDays button[data-date="' + d2 + '"]'); await A.page.waitForTimeout(300); out['calendario-giorno 390'] = await fit(A.page);
await A.page.screenshot({ path: join(OUT, 'calendario-giorno.png') });
await A.page.click('#nav-routine'); await settle(A.page);
await A.page.click('#routines li.ri:has(.nm:text-is("Sciroppo")) .rmain'); await A.page.waitForTimeout(600); out['routine-storico 390'] = await fit(A.page);
await A.page.screenshot({ path: join(OUT, 'routine-storico.png') });
await A.page.click('#nav-liste'); await settle(A.page);
await A.page.click('#addTop'); await A.page.waitForTimeout(330); await A.page.screenshot({ path: join(OUT, 'aggiungi-goccia.png') });
await A.page.waitForFunction(() => document.querySelector('#sheet').dataset.anim === 'open');
await A.page.fill('#addName', 'Latte'); await A.page.fill('#addQty', '1 confezione'); await A.page.click('.pp[data-who="Mamma"]');
await A.page.waitForTimeout(200); await A.page.screenshot({ path: join(OUT, 'aggiungi.png') });
await A.page.click('#mode-newlist'); await A.page.waitForTimeout(150); await A.page.screenshot({ path: join(OUT, 'aggiungi-nuova-lista.png') });
await A.page.click('#addClose'); await A.page.waitForFunction(() => document.querySelector('#sheet').hidden);
await A.ctx.close();
const B = await device(360, 640);
for (const s of ['oggi', 'liste', 'routine']) { await B.page.click('#nav-' + s); await settle(B.page); out[s + ' 360x640'] = await fit(B.page); if (s === 'oggi') await B.page.screenshot({ path: join(OUT, 'oggi-360x640.png') }); }
await B.ctx.close();
const C = await device(1024, 768, false);
for (const s of ['oggi', 'liste', 'calendario', 'routine', 'spese']) { await C.page.click('#nav-' + s); await settle(C.page); out[s + ' 1024'] = await fit(C.page); if (s === 'oggi' || s === 'liste') await C.page.screenshot({ path: join(OUT, s + '-1024x768.png') }); }
await C.page.click('#setBtn'); await settle(C.page); out['impostazioni 1024'] = await fit(C.page); await C.page.screenshot({ path: join(OUT, 'impostazioni-1024x768.png') });
await C.ctx.close();
console.log(JSON.stringify({ out, sw, notFound, external, errors }, null, 1));
await browser.close(); srv.close();
