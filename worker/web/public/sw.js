// Service worker for desktop and Android notifications. It doesn't cache or intercept requests.
// Clicking a notification focuses an open board tab and sends it to the post, or opens a new tab.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const hash = e.notification.data?.hash ?? "#/inbox";
  e.waitUntil(
    (async () => {
      const tabs = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const tab = tabs.find((c) => new URL(c.url).origin === self.location.origin);
      if (tab) {
        await tab.focus();
        tab.postMessage({ type: "open", hash });
      } else {
        await self.clients.openWindow(`/${hash}`);
      }
    })(),
  );
});
