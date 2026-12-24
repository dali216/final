/* Iftar Saem 15 — offline app shell + local vendor libraries.
 * Bump CACHE_NAME whenever app files change. Supabase/API calls are never cached.
 */
const CACHE_NAME = "iftar-saem-offline-v15";
const CACHE_PREFIX = "iftar-saem-offline-";
const SCOPE = self.registration.scope;
const SHELL = [
  "",
  "index.html",
  "styles.css",
  "app.js",
  "manifest.webmanifest",
  "icons/icon.svg",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "vendor/supabase.js",
  "vendor/html5-qrcode.min.js",
  "vendor/qrcode.min.js",
  "vendor/fonts/cairo-arabic-400-normal.woff2",
  "vendor/fonts/cairo-arabic-600-normal.woff2",
  "vendor/fonts/cairo-arabic-800-normal.woff2"
].map((path) => new URL(path, SCOPE).href);

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !url.href.startsWith(SCOPE)) return;

  // App pages: try the network first so updates appear immediately, then fall back offline.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(new URL("index.html", SCOPE).href, copy));
          }
          return response;
        })
        .catch(async () => (await caches.match(request)) || (await caches.match(new URL("index.html", SCOPE).href)) || (await caches.match(SCOPE)) || Response.error())
    );
    return;
  }

  // Static assets: serve from cache instantly, refresh quietly in the background.
  event.respondWith(
    caches.match(request).then((cached) => {
      const network = fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => cached || Response.error());
      return cached || network;
    })
  );
});
