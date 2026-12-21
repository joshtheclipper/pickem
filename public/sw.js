/* Pick'em service worker — just enough to receive Web Push notifications.
   No offline caching; this exists so "new slate posted" pushes can be
   shown while the app's tab is closed. */

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    data = { body: event.data && event.data.text() };
  }
  const title = data.title || "Pick'em";
  const options = {
    body: data.body || '',
    icon: '/icons/android-chrome-192x192.png',
    badge: '/icons/favicon-32x32.png',
    tag: data.tag || 'pickem-slate',
    renotify: true,
    data: { url: data.url || '/index.html' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

// Tapping a notification goes to its page. A weekly report's
// (/index.html?report=<id>) opens in the Picks page if one is already
// open, without reloading it; from any other open page, that tab moves to
// the report.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || '/index.html';
  const report = /[?&]report=(\d+)/.exec(target);
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clientList) => {
      if (report) {
        const picks = clientList.find((c) => new URL(c.url).pathname.replace(/^\/$/, '/index.html') === '/index.html' && 'focus' in c);
        if (picks) {
          picks.postMessage({ type: 'open-report', id: Number(report[1]) });
          return picks.focus();
        }
        const other = clientList.find((c) => 'navigate' in c && 'focus' in c);
        if (other) {
          try {
            const moved = await other.navigate(target);
            return (moved || other).focus();
          } catch (e) { /* not ours to move: open a window below */ }
        }
      }
      for (const client of clientList) {
        if (client.url.includes(target) && 'focus' in client) return client.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow(target);
      return undefined;
    })
  );
});
