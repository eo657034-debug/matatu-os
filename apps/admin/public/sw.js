// Matatu OS app-shell service worker.
// Caches only the built shell and hashed release assets. Authenticated API
// traffic always goes to the network, so a stale page can never show another
// user's data. Vite's development module graph is never cached either: a stale
// graph serves two copies of React and blanks the dashboard.
const CACHE = "matatu-shell-v4";
const CORE = ["/", "/offline.html", "/manifest.webmanifest"];

const isReleaseAsset = (pathname) =>
  pathname.startsWith("/assets/") ||
  pathname.startsWith("/icons/") ||
  pathname === "/manifest.webmanifest" ||
  pathname === "/offline.html";

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await Promise.all(CORE.map(path => cache.add(path).catch(() => undefined)));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;

  if (request.mode === "navigate") {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      try {
        const response = await fetch(request);
        if (response.ok) cache.put("/", response.clone()).catch(() => undefined);
        return response;
      } catch {
        return (await cache.match("/offline.html"))
          || (await cache.match("/"))
          || Response.error();
      }
    })());
    return;
  }

  if (!isReleaseAsset(url.pathname)) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(request);
    if (cached) return cached;
    try {
      const response = await fetch(request);
      if (response.ok) cache.put(request, response.clone()).catch(() => undefined);
      return response;
    } catch {
      return Response.error();
    }
  })());
});
