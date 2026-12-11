// v4: verifica sotto /lista-privacy/ + screenshot 390x844 @2x con dati demo + misure di scroll a 390/360/320.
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
const manifest = await page.evaluate(async () => { const href = document.querySelector('link[rel=manifest]').href; const m = await (await fetch(href)).json(); return { start: new URL(m.start_url, href).href, scope: new URL(m.scope, href).href, icons: await Promise.all(m.icons.map(async i => (await fetch(new URL(i.src, href))).status)) }; });
await page.click('#nav-altro');
await page.click('#demoBtn');
await page.waitForSelector('#statItems');
await page.waitForFunction(() => document.documentElement.dataset.saving === '0');
const settle = () => page.waitForTimeout(900);
const shot = n => page.screenshot({ path: join(OUT, n) });
// scroll verticale + ultima card sopra la barra
const fit = () => page.evaluate(() => {
  const nav = document.querySelector('#nav').getBoundingClientRect();
  const els = [...document.querySelectorAll('#app .screen > *')];
  const bottom = Math.max(...els.map(e => e.getBoundingClientRect().bottom));
  return { scroll: document.documentElement.scrollHeight > innerHeight, sh: document.documentElement.scrollHeight, bottom: Math.round(bottom), navTop: Math.round(nav.top), hscroll: document.documentElement.scrollWidth > innerWidth };
});
const fitOut = {};
for (const w of [390, 360, 320]) {
  await page.setViewportSize({ width: w, height: 844 });
  for (const s of ['oggi', 'liste', 'calendario']) {
    await page.click('#nav-' + s); await settle(); await page.evaluate(() => scrollTo(0, 0));
    fitOut[s + ' ' + w] = await fit();
    if (w === 390) await shot(s + '.png');
    else if (s === 'liste') await shot('liste-' + w + '.png');
    else await shot(s + '-' + w + '.png');
  }
}
await page.setViewportSize({ width: 390, height: 844 });
await page.click('#nav-liste'); await settle();
// apertura liquida: fotogramma a metà (goccia) e finestra aperta
await page.click('#addTop');
await page.waitForTimeout(330);
await shot('aggiungi-goccia.png');
await page.waitForFunction(() => document.querySelector('#sheet').dataset.anim === 'open');
await page.fill('#addName', 'Latte'); await page.fill('#addQty', '1 confezione'); await page.click('.pp[data-who="Mamma"]');
await page.waitForTimeout(200);
await shot('aggiungi.png');
const sheetFit = await page.evaluate(() => { const w = document.querySelector('#addSheet'); return { scroll: w.scrollHeight > w.clientHeight, h: Math.round(w.getBoundingClientRect().height) }; });
await page.click('#addClose'); await page.waitForFunction(() => document.querySelector('#sheet').hidden);
// v4 giro 2: Routine e «Nuova lista» nella finestra «Aggiungi»
await page.click('#nav-altro'); await page.click('#goRoutine'); await settle();
await shot('routine.png');
await page.click('#timerOpen'); await page.waitForFunction(() => document.querySelector('#sheet').dataset.anim === 'open'); await page.waitForTimeout(150);
await shot('routine-timer-finestra.png');
await page.click('#addClose'); await page.waitForFunction(() => document.querySelector('#sheet').hidden);
await page.click('#nav-liste'); await settle();
await page.click('#tab-new'); await page.waitForTimeout(330); await shot('nuova-lista-goccia.png');
await page.waitForFunction(() => document.querySelector('#sheet').dataset.anim === 'open'); await page.waitForTimeout(150);
await shot('nuova-lista-finestra.png');
await page.click('#mode-join'); await page.waitForTimeout(150); await shot('unisciti-finestra.png');
await page.click('#addClose'); await page.waitForFunction(() => document.querySelector('#sheet').hidden);
// contrasto testo
async function contrast(sel) {
  return page.$$eval(sel, els => els.filter(e => e.offsetParent && e.textContent.trim()).map(el => {
    const rgb = s => (s.match(/[\d.]+/g) || []).slice(0, 4).map(Number);
    const lum = c => { const v = c.map(x => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
    let bg = [255, 255, 255]; for (let n = el; n; n = n.parentElement) { const c = rgb(getComputedStyle(n).backgroundColor); if (c.length === 3 || (c.length === 4 && c[3] === 1)) { bg = c.slice(0, 3); break; } }
    const fg = rgb(getComputedStyle(el).color).slice(0, 3); const a = lum(fg), b = lum(bg);
    return Math.round(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)) * 100) / 100;
  })).then(v => v.length ? Math.min(...v) : null);
}
const contrastOut = {};
await page.click('#nav-liste'); await settle();
for (const s of ['.ltile .tn', '.ltile .tc', '.ltile .avs .a']) contrastOut['liste ' + s] = await contrast(s);
await page.click('#nav-calendario'); await settle();
for (const s of ['.chip .cn', '.chip .ca', '.agi .n', '.agi .s', '.agi .h', '.who .wn', '.who .wa']) contrastOut['cal ' + s] = await contrast(s);
await page.click('#nav-oggi'); await settle();
for (const s of ['.ev .tm', '.ev .tx', '.ev .wh', '.hav', '.st .l', '.med span', '.timer .ts']) contrastOut['oggi ' + s] = await contrast(s);
await page.click('#addMemberHome'); await page.waitForFunction(() => document.querySelector('#sheet').dataset.anim === 'open');
for (const s of ['.ty', '.pp .pn', '.pp .pa', '.lab', '.save']) contrastOut['sheet ' + s] = await contrast(s);
const smallSheet = await page.evaluate(() => [...document.querySelectorAll('#sheet button, #sheet input, #sheet select')].map(b => { const r = b.getBoundingClientRect(); return { id: b.id || b.className, w: Math.round(r.width), h: Math.round(r.height) }; }).filter(r => r.h < 44 || r.w < 44));
await page.keyboard.press('Escape'); await page.waitForFunction(() => document.querySelector('#sheet').hidden);
const small = await page.evaluate(() => [...document.querySelectorAll('button, input[type=checkbox]')].filter(b => b.offsetParent).map(b => { const r = (b.closest('label.chk') || b).getBoundingClientRect(); return { id: b.id || b.className || b.textContent.slice(0, 20), w: Math.round(r.width), h: Math.round(r.height) }; }).filter(r => r.h < 44 || r.w < 44));
console.log(JSON.stringify({ fitOut, sheetFit, contrastOut, smallSheet, small, sw, manifest, notFound, errors }, null, 1));
await browser.close(); srv.close();
