'use strict';
// Agent Hub service worker: makes the app installable and keeps its shell available when Agent Hub is unreachable.
// It never touches the API, terminal sockets or dev-server previews: those always go to the network.
//   pages + app code   network first (updates show up right away), cached copy when offline
//   /vendor/ (xterm)   cached copy right away, refreshed in the background
//   no network at all  /offline.html, which retries until Agent Hub answers again
const CACHE = 'agent-hub-v1';
const PRECACHE = ['/offline.html', '/manifest.webmanifest', '/icons/icon.svg', '/icons/icon-192.png'];
const NAV_TIMEOUT_MS = 6000;

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== CACHE) await caches.delete(key);
    await self.clients.claim();
  })());
});

const bypass = (url) => url.origin !== self.location.origin
  || url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws/') || url.pathname.startsWith('/preview/')
  || url.pathname === '/healthz' || url.pathname === '/sw.js';

async function put(request, response) {
  if (!response || !response.ok || response.type !== 'basic') return;
  const cache = await caches.open(CACHE);
  await cache.put(request, response.clone());
}

// A flaky phone connection can hang instead of failing; give up on the network after a few seconds for pages.
function fetchWithTimeout(request, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    fetch(request).then((r) => { clearTimeout(timer); resolve(r); }, (e) => { clearTimeout(timer); reject(e); });
  });
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (bypass(url)) return;

  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        return await fetchWithTimeout(request, NAV_TIMEOUT_MS);
      } catch {
        // Without the server the app can't do anything, so explain and retry rather than show a dead shell.
        return (await caches.match('/offline.html')) || Response.error();
      }
    })());
    return;
  }

  if (url.pathname.startsWith('/vendor/')) {
    event.respondWith((async () => {
      const cached = await caches.match(request);
      const fresh = fetch(request).then((r) => { put(request, r.clone()); return r; }).catch(() => null);
      return cached || (await fresh) || Response.error();
    })());
    return;
  }

  event.respondWith((async () => {
    try {
      const res = await fetch(request);
      put(request, res.clone());
      return res;
    } catch {
      return (await caches.match(request)) || Response.error();
    }
  })());
});
