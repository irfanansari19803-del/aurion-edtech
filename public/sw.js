const CACHE = 'aurion-v2';
const SHELL = ['/', '/manifest.json', '/icon-192.png', '/icon-512.png'];
const OFFLINE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Aurion is offline</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b1020;color:#eef1fb;font-family:system-ui,sans-serif;text-align:center;padding:24px}h1{color:#f5b942;margin:12px 0 6px}p{color:#9aa6c8;max-width:320px;margin:0 auto 18px}button{background:#f5b942;border:0;border-radius:12px;padding:12px 22px;font-weight:700;font-size:16px}</style></head><body><div><div style="font-size:54px">📡</div><h1>No internet</h1><p>Aurion needs the internet for classes and tests. Please check your connection and try again.</p><button onclick="location.reload()">Try again</button></div></body></html>`;

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(SHELL.map(u => c.add(u).catch(() => {})))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/')) return; // never cache API or third-party
  if (r.mode === 'navigate') {
    e.respondWith(fetch(r).then(res => { const cp = res.clone(); caches.open(CACHE).then(c => c.put('/', cp)); return res; })
      .catch(() => caches.match('/').then(m => m || new Response(OFFLINE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }))));
    return;
  }
  e.respondWith(caches.match(r).then(hit => {
    const net = fetch(r).then(res => { if (res.ok) { const cp = res.clone(); caches.open(CACHE).then(c => c.put(r, cp)); } return res; }).catch(() => hit);
    return hit || net;
  }));
});
