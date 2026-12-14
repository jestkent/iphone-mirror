// Service worker: keeps the app shell available offline (capture card mode
// works with no network at all) and makes repeat visits instant. The API and
// signaling sockets are never cached.

const VERSION = 'mirror-1.0.3';
const SHELL = [
  '/',
  '/s',
  '/c',
  '/wired',
  '/css/app.css',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/fonts/atkinson-hyperlegible-next-latin-400-normal.woff2',
  '/fonts/atkinson-hyperlegible-next-latin-700-normal.woff2',
  '/js/viewer.js',
  '/js/sender.js',
  '/js/student.js',
  '/js/wired.js',
  '/js/e2ee-worker.js',
  '/js/lib/qrcode.mjs',
  '/js/core/api.js',
  '/js/core/b64.js',
  '/js/core/crop.js',
  '/js/core/device-key.js',
  '/js/core/e2e.js',
  '/js/core/fit.js',
  '/js/core/frame-e2ee.js',
  '/js/core/latency.js',
  '/js/core/qr.js',
  '/js/core/rtc.js',
  '/js/core/signal.js',
  '/js/core/util.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(VERSION)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws/')) return;

  // Network first for everything, so a page never mixes old and new
  // modules after an update; the cache is only the offline fallback.
  const isPage = req.mode === 'navigate';
  const cacheKey = isPage ? url.pathname : req;
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok && !res.redirected) {
          const copy = res.clone();
          caches.open(VERSION).then((c) => c.put(cacheKey, copy));
        }
        return res;
      })
      .catch(async () => (await caches.match(cacheKey))
        || (isPage ? await caches.match('/') : undefined)
        || Response.error()),
  );
});
