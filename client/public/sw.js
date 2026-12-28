importScripts('/offline-assets.js');

const CACHE_PREFIX = 'skoolsys-shell-v2-';
const CACHE_NAME = CACHE_PREFIX + self.SKOOLOFFLINE.version;
const CORE = ['/', '/index.html', '/manifest.json', '/kcc-logo.png', '/icon-192.png', '/icon-512.png', '/favicon.ico', '/favicon.svg'];
const PRECACHE_PATHS = new Set([...CORE, ...self.SKOOLOFFLINE.assets]);

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll([...CORE, ...self.SKOOLOFFLINE.assets]);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key =>
      key === 'skoolsys-v2' || key.startsWith('skoolsys-shell-') && key !== CACHE_NAME
    ).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    if (request.mode === 'navigate') {
      // Serve the shell owned by this worker so its hashed assets match.
      return (await cache.match('/index.html', { ignoreVary: true })) || fetch(request);
    }
    // Public bundle URLs have one precached representation. A module request
    // may send Origin while installation did not, even on the same origin.
    if (!url.search && PRECACHE_PATHS.has(url.pathname)) {
      const response = await cache.match(request, { ignoreVary: true });
      if (response) return response;
    }
    return fetch(request);
  })());
});
