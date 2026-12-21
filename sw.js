// Service Worker
// - 本站檔案：網路優先（no-cache 重新驗證），確保 iPhone App 與網頁版永遠載入同一個最新版本；離線時才用快取。
// - MediaPipe WASM 與模型（網址含固定版本號）：快取優先，第二次開啟起不必重新下載。
const VERSION = '1.2.0';
const SHELL_CACHE = `formcoach-shell-${VERSION}`;
const CDN_CACHE = 'formcoach-cdn-v1';
const SHELL = [
  './', 'index.html', 'manifest.webmanifest', 'css/style.css',
  'js/app.js', 'js/analyzer.js', 'js/classifier.js', 'js/coach.js', 'js/exercises.js', 'js/features.js',
  'js/geometry.js', 'js/person.js', 'js/plan.js', 'js/pose.js', 'js/render.js', 'js/speech.js', 'js/version.js',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png', 'icons/favicon-32.png',
];
const CDN_HOSTS = ['cdn.jsdelivr.net', 'storage.googleapis.com'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((c) => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('formcoach-shell-') && key !== SHELL_CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

const cacheable = (res) => res && (res.status === 200 || res.type === 'opaque');

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin) {
    event.respondWith((async () => {
      try {
        const res = await fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' });
        if (cacheable(res)) {
          const c = await caches.open(SHELL_CACHE);
          c.put(req.url, res.clone());
        }
        return res;
      } catch (err) {
        const hit = await caches.match(req.url, { ignoreSearch: true });
        if (hit) return hit;
        if (req.mode === 'navigate') {
          const index = await caches.match('index.html');
          if (index) return index;
        }
        throw err;
      }
    })());
    return;
  }

  if (CDN_HOSTS.includes(url.hostname)) {
    event.respondWith((async () => {
      const c = await caches.open(CDN_CACHE);
      const hit = await c.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (cacheable(res)) c.put(req, res.clone());
      return res;
    })());
  }
});
