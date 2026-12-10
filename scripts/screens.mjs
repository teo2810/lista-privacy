// Verifica sotto sottopercorso (/lista-privacy/, come GitHub Pages) + screenshot telefono 390x844 @2x con dati demo.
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
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', e => errors.push(e.message));
page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') errors.push(m.type() + ': ' + m.text()); });
page.on('response', r => { if (r.status() >= 400) errors.push(r.status() + ' ' + r.url()); });
await page.clock.setFixedTime(new Date(2026, 11, 10, 9, 41));
await page.goto(URL0);
await page.waitForSelector('html[data-ready="1"]');
const sw = await page.evaluate(async () => { const r = await navigator.serviceWorker.ready; return { scope: r.scope, state: r.active && r.active.state }; });
const manifest = await page.evaluate(async () => { const href = document.querySelector('link[rel=manifest]').href; const m = await (await fetch(href)).json(); return { href, start: new URL(m.start_url, href).href, scope: new URL(m.scope, href).href, icons: await Promise.all(m.icons.map(async i => (await fetch(new URL(i.src, href))).status)) }; });
await page.click('#nav-altro');
await page.click('#demoBtn');
await page.waitForSelector('#statItems');
await page.waitForFunction(() => document.documentElement.dataset.saving === '0');
await page.evaluate(() => scrollTo(0, 0));
await page.waitForTimeout(700);
const shot = n => page.screenshot({ path: join(OUT, n) });
await shot('oggi.png');
const stats = await page.evaluate(() => ({ items: statItems.textContent, events: statEvents.textContent, rem: statReminders.textContent, next: nextEvent.textContent }));
// Fotogrammi a metà movimento: tempo dell'animazione controllato dallo script (solo qui, non nell'app).
await page.locator('#nav').screenshot({ path: join(OUT, 'nav-a-oggi.png') });
await page.evaluate(() => {
  window.__t = performance.now(); const real = performance.now.bind(performance);
  performance.now = () => window.__t;
  window.requestAnimationFrame = cb => setTimeout(() => cb(window.__t), 16);
  window.cancelAnimationFrame = id => clearTimeout(id);
  window.__real = real;
});
async function frameAt(sel, ms, file) {
  await page.click(sel);
  await page.evaluate(ms => { window.__t += ms; }, ms);
  await page.waitForTimeout(80);
  await page.locator('#nav').screenshot({ path: join(OUT, file) });
  await page.evaluate(() => { window.__t += 1000; });
  await page.waitForTimeout(80);
}
await frameAt('#nav-liste', 110, 'nav-stretch.png');           // Oggi -> Liste
await page.locator('#nav').screenshot({ path: join(OUT, 'nav-c-liste.png') });
await page.click('#nav-oggi'); await page.evaluate(() => { window.__t += 1000; }); await page.waitForTimeout(80);
await frameAt('#nav-calendario', 95, 'nav-stretch-2.png');    // Oggi -> Calendario (piu lungo)
await page.click('#nav-liste'); await page.evaluate(() => { window.__t += 1000; }); await page.waitForTimeout(80);
await page.evaluate(() => { performance.now = window.__real; window.requestAnimationFrame = cb => setTimeout(() => cb(performance.now()), 16); });
const navSpesa = await page.getAttribute('#nav', 'data-color');
await shot('spesa.png');
await page.click('.tab[data-kind=premi]');
await page.waitForTimeout(600);
const navPremi = await page.getAttribute('#nav', 'data-color');
await shot('premi.png');
await page.click('#nav-calendario');
await page.waitForTimeout(600);
const navCal = await page.getAttribute('#nav', 'data-color');
await shot('calendario.png');
await page.click('#nav-spese'); await page.waitForTimeout(600); await shot('spese.png');
await page.click('#nav-altro'); await page.click('#goRoutine'); await page.waitForTimeout(600); await shot('routine.png');
await page.click('#nav-oggi'); await page.waitForTimeout(500);
// tap target minimi
const small = await page.evaluate(() => [...document.querySelectorAll('button, input[type=checkbox]')].filter(b => b.offsetParent).map(b => { const r = (b.closest('label.chk') || b).getBoundingClientRect(); return { id: b.id || b.className || b.textContent.slice(0, 20), w: Math.round(r.width), h: Math.round(r.height) }; }).filter(r => r.h < 40 || r.w < 40));
console.log(JSON.stringify({ sw, manifest, stats, navSpesa, navPremi, navCal, notFound, errors, small }, null, 1));
await browser.close(); srv.close();
