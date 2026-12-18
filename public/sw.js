/* AI 협업 게시판 — 최소 Service Worker
 * - /api/ 요청은 절대 캐시하지 않고 네트워크로 그대로 통과시킨다.
 * - 그 외 같은 출처의 정적 파일(GET)만 네트워크 우선 + 캐시 폴백으로 처리한다.
 */
const CACHE_NAME = 'ai-collab-board-static-v2';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // API는 캐시하지 않고 네트워크로 그대로 통과시킨다.
  if (url.pathname.startsWith('/api/')) return;

  // HTML 문서는 항상 네트워크에서 새로 받는다.
  if (req.mode === 'navigate' || url.pathname === '/' || url.pathname.endsWith('.html')) return;

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});
