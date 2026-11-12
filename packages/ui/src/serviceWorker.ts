/**
 * The app-shell service worker is a release asset only. In development its
 * cache-first fetch handler would serve Vite's module graph from an earlier
 * run; mixed module versions hand React two copies of itself and blank the
 * dashboard with "Invalid hook call". A development page therefore removes any
 * worker left behind by an earlier visit and clears its caches, reloading once
 * so it is no longer served from the stale shell.
 */
export function registerAppShell(inProduction: boolean) {
  if (!("serviceWorker" in navigator)) return;

  if (inProduction) {
    window.addEventListener("load", () => {
      void navigator.serviceWorker.register("/sw.js").catch(() => undefined);
    });
    return;
  }

  const wasControlled = Boolean(navigator.serviceWorker.controller);
  void (async () => {
    const registrations = await navigator.serviceWorker.getRegistrations();
    await Promise.all(registrations.map((registration) => registration.unregister()));
    if ("caches" in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key)));
    }
    if (wasControlled) window.location.reload();
  })();
}
