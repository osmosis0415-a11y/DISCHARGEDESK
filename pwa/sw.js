// Caches the app shell (relative to wherever the app is hosted). Patient data and /api/* are never cached.
const SHELL = "dd-shell-v7";
const FILES = ["./", "./index.html", "./app.js", "./styles.css", "./manifest.webmanifest", "./icon.svg", "./fonts/inter.woff2", "./fonts/jbmono.woff2",
  "./js/engine.js", "./js/data.js", "./js/local.js", "./js/docxgen.js", "./js/charges.js", "./js/labpdf.js", "./js/ai.js", "./js/macros.js",
  "./vendor/docx.iife.js", "./vendor/pdf.min.mjs", "./vendor/pdf.worker.min.mjs"];
self.addEventListener("install", e => e.waitUntil(caches.open(SHELL).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener("activate", e => e.waitUntil(caches.keys().then(ks =>
  Promise.all(ks.filter(k => k !== SHELL).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (url.pathname.includes("/api/") || e.request.method !== "GET") return; // network only
  e.respondWith(fetch(e.request).then(r => { const copy = r.clone(); caches.open(SHELL).then(c => c.put(e.request, copy)); return r; })
    .catch(() => caches.match(e.request)));
});
