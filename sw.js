const CACHE_NAME = 'testphile-miniapp-v5';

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

  // Network-first with fast 3.5s fallback to cache so slow Indian mobile DNS/CDN never hangs first open
  event.respondWith(
    (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      try {
        const res = await fetch(event.request, { signal: controller.signal });
        clearTimeout(timer);
        if (res && res.ok && !url.pathname.endsWith('catalog.json')) {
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
