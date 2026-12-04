// Offline support. Bump VERSION when shipping changes so every file updates together.
const VERSION = 'beeper-7';
const FILES = [
  './', 'index.html', 'styles.css', 'manifest.webmanifest', 'data.js',
  'js/app.js', 'js/engine.js', 'js/store.js', 'js/ui.js', 'js/sound.js', 'js/notify.js',
  'js/screens/play.js', 'js/screens/result.js', 'js/screens/menus.js',
  'js/screens/tools.js', 'js/screens/lyrics.js', 'js/screens/idle.js',
  'img/logo.png', 'img/icon-180.png', 'img/icon-192.png', 'img/icon-512.png',
  'fonts/departure-mono.woff2', 'fonts/geist-variable.woff2',
];

self.addEventListener('install', (e) => {
  // cache: 'reload' skips the browser's HTTP cache: Tailscale's file server sends no
  // cache headers, so Safari could otherwise fill a new version with old copies.
  e.waitUntil(caches.open(VERSION)
    .then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// Cache first (works with no connection), refreshed in the background.
self.addEventListener('fetch', (e) => {
  const req = e.request;
  // Only the app's own files: never cache the notifier's answers (../beeper-api/).
  if (req.method !== 'GET' || !req.url.startsWith(self.registration.scope)) return;
  e.respondWith(caches.open(VERSION).then(async (cache) => {
    const hit = await cache.match(req, { ignoreSearch: true });
    const fresh = fetch(req, { cache: 'no-cache' }).then((res) => { // always revalidate with the GPD
      if (res.ok) cache.put(req, res.clone());
      return res;
    });
    if (hit) {
      e.waitUntil(fresh.catch(() => {}));
      return hit;
    }
    return fresh;
  }));
});

// TIMED notifications from the GPD's notifier. One tag, so a new notice replaces the
// last instead of stacking up; renotify still makes it buzz.
self.addEventListener('push', (e) => {
  let msg = {};
  try { msg = e.data.json(); } catch { msg = { body: e.data?.text() || '' }; }
  e.waitUntil(Promise.all([
    self.registration.showNotification(msg.title || 'Beeper', {
      body: msg.body, tag: msg.tag || 'beeper', renotify: true,
      icon: 'img/icon-192.png', badge: 'img/icon-192.png', data: { url: msg.url || './' },
    }),
    self.navigator.setAppBadge?.(1).catch(() => {}),
  ]));
});

// Tapping a notification opens Beeper (or brings it forward) on the screen it names.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || './', self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
    const win = wins.find((w) => w.url.startsWith(self.registration.scope));
    if (!win) return self.clients.openWindow(url);
    return win.focus().then((w) => w?.navigate?.(url)).catch(() => {});
  }));
});
