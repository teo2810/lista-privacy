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
await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight)); await page.waitForTimeout(400);
await shot('premi-fondo.png');          // fine pagina: la sfumatura crema sotto la barra copre il contenuto che scorre
await page.evaluate(() => scrollTo(0, 0));
await page.click('#nav-calendario');
await page.waitForTimeout(600);
const navCal = await page.getAttribute('#nav', 'data-color');
await shot('calendario.png');
await page.click('#nav-spese'); await page.waitForTimeout(600); await shot('spese.png');
await page.click('#nav-altro'); await page.click('#goRoutine'); await page.waitForTimeout(600); await shot('routine.png');
await page.click('#nav-oggi'); await page.waitForTimeout(500);
// contrasto WCAG misurato nel DOM (colore del testo vs primo sfondo opaco risalendo gli antenati)
async function contrast(sel) {
  return page.$$eval(sel, els => els.filter(e => e.offsetParent).map(el => {
    const rgb = s => (s.match(/[\d.]+/g) || []).slice(0, 4).map(Number);
    const lum = c => { const v = c.map(x => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
    let bg = [255, 255, 255]; for (let n = el; n; n = n.parentElement) { const c = rgb(getComputedStyle(n).backgroundColor); if (c.length === 3 || (c.length === 4 && c[3] === 1)) { bg = c.slice(0, 3); break; } }
    const fg = rgb(getComputedStyle(el).color).slice(0, 3); const a = lum(fg), b = lum(bg);
    return Math.round(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)) * 100) / 100;
  })).then(v => v.length ? Math.min(...v) : null);
}
const contrastOut = {};
for (const [k, s] of Object.entries({ timer: '.timer .ts', dataEvento: '.ev .tm', eventoWho: '.ev .wh', hint: '.hint', small: '.small' })) contrastOut['oggi ' + k] = await contrast(s);
await page.click('#nav-calendario'); await page.waitForTimeout(400);
for (const [k, s] of Object.entries({ lettereGiorni: '.wk div', giorniFuoriMese: '#calDays button.o > span:first-child', giorniMese: '#calDays button:not(.o) > span:first-child:not(:has(*))', traNGiorni: '.agi .tag', agendaOra: '.agi .h', agendaDettaglio: '.agi .s' })) contrastOut['calendario ' + k] = await contrast(s);
const calSizes = await page.evaluate(() => ({ day: Math.round(document.querySelector('#calDays button').getBoundingClientRect().height), chip: Math.round(document.querySelector('.chips .chip').getBoundingClientRect().height) }));
const plus = await page.evaluate(() => { document.querySelector('#nav-liste').click(); return null; });
await page.waitForTimeout(400);
const plusBox = await page.evaluate(() => { const r = document.querySelector('#tab-new').getBoundingClientRect(); return { x: Math.round(r.x), right: Math.round(r.right), w: Math.round(r.width), h: Math.round(r.height) }; });
const badges = {};
for (const n of ['oggi', 'liste', 'calendario', 'spese', 'altro']) { await page.click('#nav-' + n); badges[n] = await page.$eval('#status', e => e.dataset.state + ': ' + e.textContent.trim()); }
await page.click('#nav-oggi'); await page.waitForTimeout(400);
// larghezze strette: riepilogo Premi nella card Liste
for (const w of [360, 320]) {
  await page.setViewportSize({ width: w, height: 844 }); await page.waitForTimeout(500);
  await page.evaluate(() => scrollTo(0, 0));
  await shot('oggi-' + w + '.png');
  contrastOut['troncati ' + w] = await page.$$eval('.li .c', els => els.filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.textContent));
  contrastOut['scrollOrizzontale ' + w] = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
}
await page.setViewportSize({ width: 390, height: 844 }); await page.waitForTimeout(300);
// tap target minimi
const small = await page.evaluate(() => [...document.querySelectorAll('button, input[type=checkbox]')].filter(b => b.offsetParent).map(b => { const r = (b.closest('label.chk') || b).getBoundingClientRect(); return { id: b.id || b.className || b.textContent.slice(0, 20), w: Math.round(r.width), h: Math.round(r.height) }; }).filter(r => r.h < 40 || r.w < 40));
console.log(JSON.stringify({ contrastOut, calSizes, plusBox, badges, sw, manifest, stats, navSpesa, navPremi, navCal, notFound, errors, small }, null, 1));
await browser.close(); srv.close();
