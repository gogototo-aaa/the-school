/* オフライン用。通信できるときは常に最新を取り、通信できない/遅いときは保存済みを使う。 */
const CACHE = 'the-school-shell';
const PHOTOS = 'the-school-photos';   // 一度見た写真は、通信できなくても表示する
const SHELL = ['./', 'index.html', 'style.css', 'content.json', 'logic.js', 'storage.js', 'ui.js', 'manifest.webmanifest',
  'icon-192.png', 'icon-512.png', 'apple-touch-icon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(SHELL.map(u => c.add(u).catch(() => {})))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('the-school-') && k !== CACHE && k !== PHOTOS).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.hostname === 'upload.wikimedia.org') {
    e.respondWith(caches.open(PHOTOS).then(async c => (await c.match(req)) || fetch(req).then(res => { if (res.ok) c.put(req, res.clone()).catch(() => {}); return res; })));
    return;
  }
  if (url.origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const fromNet = fetch(req, { cache: 'no-cache' }).then(res => { if (res && res.ok) cache.put(req, res.clone()).catch(() => {}); return res; });
    try {
      return await Promise.race([fromNet, new Promise((_, rej) => setTimeout(() => rej(new Error('slow')), 3000))]);
    } catch (err) {
      const hit = await cache.match(req, { ignoreSearch: true }) || (req.mode === 'navigate' ? await cache.match('index.html') : null);
      if (hit) return hit;
      return fromNet;
    }
  })());
});
