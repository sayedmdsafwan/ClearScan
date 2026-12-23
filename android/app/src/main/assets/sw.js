const CACHE_NAME = 'clearscan-v1.2.6';
const OCR_CACHE_NAME = 'clearscan-ocr-v1';
const CORE_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './manifest.json',
  './js/cv-engine.js',
  './js/detect-worker.js',
  './js/process-worker.js',
  './js/pdf-engine.js',
  './js/storage.js',
  './js/ocr-engine.js',
  './js/app.js',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== CACHE_NAME && k !== OCR_CACHE_NAME)
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

// Network-First for HTML/JS/CSS/manifest so every GitHub push auto-updates seamlessly on iPhone PWA;
// Cache-First for static icons and lazy-downloaded offline OCR models (/vendor/ocr/).
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  const isStaticIcon = url.pathname.includes('/icons/');
  const isOcrAsset = url.pathname.includes('/vendor/ocr/');

  if (isStaticIcon || isOcrAsset) {
    const targetCache = isOcrAsset ? OCR_CACHE_NAME : CACHE_NAME;
    event.respondWith(
      caches.open(targetCache).then((cache) =>
        cache.match(event.request).then((cached) => {
          if (cached) return cached;
          return fetch(event.request).then((resp) => {
            if (resp && resp.status === 200) {
              cache.put(event.request, resp.clone());
            }
            return resp;
          });
        })
      )
    );
    return;
  }

  event.respondWith(
    fetch(event.request, { cache: 'no-cache' })
      .then((resp) => {
        if (resp && resp.status === 200) {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then((c) => c.put(event.request, clone));
        }
        return resp;
      })
      .catch(() => caches.match(event.request))
  );
});
