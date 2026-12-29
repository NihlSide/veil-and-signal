const CACHE_NAME = "veil-and-signal-v1";
const ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./manifest.webmanifest",
  "./icons/icon.svg",
  "./living-lexicon-standalone.html",
  "./data/lexicon.json",
  "./js/app.js",
  "./js/lunar.js",
  "./js/sessions.js",
  "./js/crypto-log.js",
  "./js/attention.js",
  "./js/anomaly.js",
  "./js/lexicon-data.js",
  "./js/lexicon-engine.js",
  "./js/mirror-gate.js",
  "./js/signal-carrier.js",
  "./js/living-lexicon.js",
  "./js/session-ui.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  event.respondWith(
    caches.match(event.request).then((cached) => cached || fetch(event.request))
  );
});
