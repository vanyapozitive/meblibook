// HTML and this file: from the network when online (no stale shell after an update); a weak signal (no answer in 4 s) → the saved copy.
// Versioned assets (?v=N): cache first. Offline: everything from cache.
const CACHE = 'mb-2.0.0-mxyvws33';
const SHELL = ['./', 'index.html', 'manifest.webmanifest', 'icons/icon.svg', 'app.js?v=2.0.0-mxyvws33'];
const WAIT = 4000;

self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
const keep = (req, res) => { if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); } return res; };
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  const isShell = e.request.mode === 'navigate' || url.pathname.endsWith('.html') || url.pathname.endsWith('/');
  if (isShell || !url.search) {
    const saved = () => caches.match(e.request).then(r => r || (isShell ? caches.match('index.html') : undefined));
    const net = fetch(e.request, { cache: 'no-store' }).then(r => keep(e.request, r));
    e.waitUntil(net.catch(() => {}));
    if (!isShell) { e.respondWith(net.catch(() => saved().then(r => r || Response.error()))); return; }
    e.respondWith(new Promise((ok) => {
      const t = setTimeout(() => saved().then(r => r && ok(r)), WAIT);
      net.then(r => { clearTimeout(t); ok(r); }, () => { clearTimeout(t); saved().then(r => ok(r || Response.error())); });
    }));
  } else {
    e.respondWith(caches.match(e.request).then(r => r || fetch(e.request).then(res => keep(e.request, res))));
  }
});
