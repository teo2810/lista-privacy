// Service worker: app shell offline. c1e2a4bc551a viene sostituito da scripts/build.mjs (hash dei file).
const CACHE = 'liste-c1e2a4bc551a';
const ASSETS = ['./', './index.html', './style.css', './config.js', './manifest.json', './icon.svg', './icon-192.png', './icon-512.png',
  './fonts/nunito-latin.woff',
  './src/app.js', './src/crypto.js', './src/merge.js', './src/store.js', './src/sync.js', './src/dom.js', './src/liquid.js', './src/family.js', './src/icons.js'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim()));
});

// Solo GET same-origin (il relay e' cross-origin e non passa dalla cache: mai blob in cache).
self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: true });
    const net = fetch(req).then(res => { if (res.ok) cache.put(req, res.clone()); return res; }).catch(() => null);
    if (hit) { e.waitUntil(net); return hit; }
    const res = await net;
    if (res) return res;
    if (req.mode === 'navigate') return (await cache.match('./index.html')) || Response.error();
    return Response.error();
  })());
});
