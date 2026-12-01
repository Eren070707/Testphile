const CACHE_NAME = 'testphile-miniapp-v8';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes('/api/')) return;

  // Always fetch index.html & catalog.json fresh (never cache app code, bypass HTTP cache)
  // so users always get the latest version — no stale admin/branding content
  const pathname = url.pathname;
  if (pathname === '/' || pathname.endsWith('/index.html') || pathname.endsWith('catalog.json')) {
    return fetch(event.request, { cache: 'no-store' }).catch(() => caches.match(event.request));
  }

  // Network-first with fast 3.5s fallback to cache so slow Indian mobile DNS/CDN never hangs first open
  event.respondWith(
    (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      try {
        const res = await fetch(event.request, { signal: controller.signal });
        clearTimeout(timer);
        if (res && res.ok) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone)).catch(() => {});
        }
        return res;
      } catch (err) {
        clearTimeout(timer);
        const cached = await caches.match(event.request);
        if (cached) return cached;
        return fetch(event.request);
      }
    })()
  );
});
