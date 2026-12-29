/* SoundBridge offline-first Service Worker.
 * Caches app shell, DSP code, ONNX model, mobile_config.json, and local ort assets.
 */
const CACHE_NAME = "soundbridge-v60";
const OFFLINE_AUDIO_CACHE = "soundbridge-offline-audio-v1";
const PRECACHE_URLS = [
  "./",
  "./index.html",
  "./styles.css",
  "./manifest.json",
  "./icon.svg",
  "./fft.js",
  "./dsp.js",
  "./grader.js",
  "./stem_bridge.js",
  "./app.js",
  "./run.css",
  "./run_scheduler.js",
  "./run_map.js",
  "./ondevice_analyzer.js",
  "./gapless_engine.js",
  "./ondevice_ai.js",
  "./mobile_dj_engine.js",
  "./corpus_matcher.js",
  "./run_app.js",
  "./spotify_companion.js",
  "./updater.js",
  "./models/mobile_config.json"
];

const OPTIONAL_URLS = [
  "./run.html",
  "./bridge.html",
  "./data/corpus_8k_feats.bin",
  "./data/corpus_8k_meta.json",
  "./offline_pack.json",
  "./offline_bridges.json",
  "./models/model.onnx",
  "./models/policy.onnx",
  "./models/policy_config.json",
  "./models/policy_weights.json",
  "./models/mobile_dj_net.json",
  "./models/director.onnx",
  "./models/director_config.json",
  "./models/director_weights.json",
  "./vendor/ort.min.js",
  "./vendor/ort-wasm-simd-threaded.wasm",
  "./vendor/ort-wasm-simd-threaded.mjs"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await cache.addAll(PRECACHE_URLS);
      await Promise.allSettled(
        OPTIONAL_URLS.map(async (url) => {
          const resp = await fetch(url);
          if (resp.ok) {
            await cache.put(url, resp);
          }
        })
      );
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== CACHE_NAME && k !== OFFLINE_AUDIO_CACHE && !k.startsWith("soundbridge-osm-tiles"))
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Never cache local GPU backend API calls or dynamic live WAV outputs.
  if (url.pathname.startsWith("/api/")) return;

  // Cache-first for pre-baked offline songs, bridges & manifests so Airplane Mode works instantly!
  const isOfflineAsset =
    url.pathname.includes("/offline_audio/") ||
    url.pathname.includes("/offline_bridges/") ||
    url.pathname.endsWith("/offline_pack.json") ||
    url.pathname.endsWith("/offline_bridges.json");
  if (isOfflineAsset) {
    event.respondWith(
      caches.open(OFFLINE_AUDIO_CACHE).then((cache) =>
        cache.match(req).then((hit) => {
          if (hit) return hit;
          return fetch(req).then((resp) => {
            if (resp && resp.ok) cache.put(req, resp.clone());
            return resp;
          });
        })
      )
    );
    return;
  }
  if (url.pathname.endsWith(".wav")) return;

  // Network-first so updates show immediately; falls back to cache when offline!
  event.respondWith(
    fetch(req)
      .then((resp) => {
        if (resp && resp.ok && resp.type === "basic") {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
        }
        return resp;
      })
      .catch(() => caches.match(req))
  );
});
