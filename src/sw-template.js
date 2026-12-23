/* FogSight service worker. Generated at build time from src/sw-template.js.
 * Caches the app shell only. It never caches or uploads camera data. */
const VERSION = '__FOGSIGHT_VERSION__';
const CACHE = 'fogsight-' + VERSION;
const ASSETS = "__FOGSIGHT_ASSETS__";

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(ASSETS)));
  // No skipWaiting here: the page asks for it only while the car is parked.
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('fogsight-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.mode === 'navigate') {
    // Single page app shell: always answer navigations with the cached page.
    event.respondWith(
      caches.match('./', { ignoreSearch: true, ignoreVary: true }).then((hit) => hit || fetch(req)),
    );
    return;
  }
  event.respondWith(caches.match(req, { ignoreSearch: true, ignoreVary: true }).then((hit) => hit || fetch(req)));
});
