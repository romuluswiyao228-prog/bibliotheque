/* Service worker — Bibliothèque
   Stratégie : réseau d'abord pour les pages (repli cache), cache d'abord pour le statique.
   Les données privées (Supabase auth/rest) ne sont JAMAIS mises en cache ici. */
const VERSION = "v1";
const STATIC_CACHE = `biblio-static-${VERSION}`;
const PAGES_CACHE = `biblio-pages-${VERSION}`;
const CACHES = [STATIC_CACHE, PAGES_CACHE];

const SHELL = [
  "/",
  "/index.html",
  "/style.css",
  "/script.js",
  "/supabase-config.js",
  "/offline.js",
  "/manifest.webmanifest",
  "/icon.svg"
];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(STATIC_CACHE)
      .then((c) => c.addAll(SHELL).catch(() => {})) // tolère les échecs unitaire
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => !CACHES.includes(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function isStaticAsset(url) {
  return /\.(css|js|svg|webmanifest|png|jpe?g|webp|woff2?|ttf|otf)(\?|$)/i.test(url.pathname)
    || url.hostname === "cdnjs.cloudflare.com"
    || url.hostname === "fonts.googleapis.com"
    || url.hostname === "fonts.gstatic.com";
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // Ne jamais intercepter : Supabase (données privées), autres origines hors CDN/pdf.js/polices
  if (url.hostname.includes("supabase")) return;
  const allowed = url.origin === self.location.origin
    || url.hostname === "cdnjs.cloudflare.com"
    || url.hostname === "fonts.googleapis.com"
    || url.hostname === "fonts.gstatic.com";
  if (!allowed) return;

  // Navigation : réseau d'abord, repli sur le cache (fonctionne hors ligne)
  if (req.mode === "navigate" || e.request.headers.get("accept")?.includes("text/html")) {
    e.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const clone = res.clone();
            caches.open(PAGES_CACHE).then((c) => c.put("/", clone)).catch(() => {});
          }
          return res;
        })
        .catch(() =>
          caches.match("/").then((r) => r || caches.match(req))
        )
    );
    return;
  }

  // Statique (même origine + pdf.js CDN) : cache d'abord, repli réseau + mise à jour du cache
  if (isStaticAsset(url)) {
    e.respondWith(
      caches.match(req).then((hit) => {
        const net = fetch(req).then((res) => {
          if (res.ok) {
            const clone = res.clone();
            caches.open(STATIC_CACHE).then((c) => c.put(req, clone)).catch(() => {});
          }
          return res;
        }).catch(() => hit);
        return hit || net;
      })
    );
  }
});
