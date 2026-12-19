// The page and its files are kept in the browser's cache, so an installed icon opens without
// the server running. The library is never kept here: it is still the server's to answer, and a
// library from yesterday is worse than an honest "not answering".
//
// Everything else is asked of the server first and kept only as it answers, so an update is
// never held back by yesterday's cache; the cache is used when the server cannot be reached.

const CACHE = 'youtubecurator-shell-v1';
const SHELL = [
  '/',
  '/index.html',
  '/app.css',
  '/app.js',
  '/player.js',
  '/roll.js',
  '/library-copy.js',
  '/snapshot-name.js',
  '/manifest.webmanifest',
  '/icon-32.png',
  '/icon-64.png',
  '/icon-180.png',
  '/icon-192.png',
  '/icon-512.png',
  '/fonts/satoshi-400.woff2',
  '/fonts/satoshi-500.woff2',
  '/fonts/satoshi-700.woff2',
  '/fonts/dm-sans-500.woff2',
  '/fonts/dm-sans-700.woff2',
  '/fonts/InterVariable.woff2'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE)
      .then(cache => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

// One version of the shell is kept: the one this worker was built with.
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(names => Promise.all(names.filter(name => name !== CACHE).map(name => caches.delete(name))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== location.origin) return;
  // The library, the check and the pictures' names inside the library come from the server.
  if (url.pathname.startsWith('/api/')) return;

  event.respondWith(
    fetch(request)
      .then(response => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE)
            .then(cache => cache.put(request, copy))
            .catch(() => { /* a cache that is full still answers from the server */ });
        }
        return response;
      })
      .catch(async () => {
        const kept = await caches.match(request);
        if (kept) return kept;
        // A reload of the app is answered by the page itself, whatever address it was opened at.
        if (request.mode === 'navigate') {
          const page = await caches.match('/index.html');
          if (page) return page;
        }
        return Response.error();
      })
  );
});
