// Service worker for Account Scanner.
// 1. Adds the two headers (COOP/COEP) that let the reader use all CPU cores.
//    GitHub Pages cannot set headers itself, so we add them here.
// 2. Keeps the app and OCR models on the phone, so it opens offline after the
//    first visit and the ~25 MB of models download only once.
// Nothing is ever sent anywhere: photos never leave the phone.

// The OCR models and the runtime (vendor/, models/) only work as a matching set, so
// they are cached together under one version. Change VERSION whenever any file in
// web/models or web/vendor changes: returning phones then fetch the whole new set.
// (Updating drops the old set, so a phone needs to be online once to fetch the new one.)
const VERSION = "2026-12-19";
const PREFIX = "account-scanner-";          // other sites on this domain share Cache Storage: only touch ours
const CACHE = PREFIX + VERSION;
const SCOPE = new URL(self.registration.scope);
const APP = ["./", "./index.html", "./style.css", "./app.js", "./engine.js", "./verify.js", "./ocr.js", "./format.js", "./fusion.js", "./manifest.webmanifest", "./icon.svg"];

self.addEventListener("install", (e) => {
  // install fails (and the old worker stays) unless every app file was cached
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(APP)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith(PREFIX) && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

function isolate(res) {
  if (!res || res.status === 0 || res.type === "opaque") return res;
  const h = new Headers(res.headers);
  h.set("Cross-Origin-Opener-Policy", "same-origin");
  h.set("Cross-Origin-Embedder-Policy", "require-corp");
  h.set("Cross-Origin-Resource-Policy", "same-origin");
  // the body below is already decoded: drop headers that describe the compressed bytes
  if (h.has("Content-Encoding")) { h.delete("Content-Encoding"); h.delete("Content-Length"); }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

// Store a copy, but never let a full disk break the page itself.
function keep(e, req, res) {
  if (res.status !== 200) return;          // never cache partial (206) or error responses
  e.waitUntil(caches.open(CACHE).then((c) => c.put(req, res)).catch(() => {}));
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin || !url.pathname.startsWith(SCOPE.pathname)) return;
  if (req.headers.has("range")) return;
  const rel = url.pathname.slice(SCOPE.pathname.length);
  const pinned = rel.startsWith("models/") || rel.startsWith("vendor/");
  e.respondWith((async () => {
    if (pinned) {
      // models and runtime: cache first, as one versioned set (see VERSION)
      const hit = await caches.match(req, { cacheName: CACHE }).catch(() => null);
      if (hit) return isolate(hit);
      // ask the server (not the browser's own cache) so a new VERSION gets the new files
      const res = await fetch(req, { cache: "no-cache" });
      keep(e, req, res.clone());
      return isolate(res);
    }
    // app files: network first so updates arrive, cache when offline
    try {
      const res = await fetch(req);
      keep(e, req, res.clone());
      return isolate(res);
    } catch (err) {
      const hit = await caches.match(req, { cacheName: CACHE, ignoreSearch: true }).catch(() => null);
      if (hit) return isolate(hit);
      throw err;
    }
  })());
});
