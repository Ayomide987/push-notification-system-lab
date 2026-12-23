'use strict';
/* Service worker: receives real push events (in production), shows the
 * notification, and beacons delivered/click/dismiss back for tracking. */

function beacon(type, data) {
  // sendBeacon survives page close; fetch keepalive is the fallback.
  const body = JSON.stringify({ type, ...data });
  if (navigator.sendBeacon) {
    navigator.sendBeacon('/api/track', new Blob([body], { type: 'application/json' }));
  } else {
    fetch('/api/track', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true });
  }
}

self.addEventListener('push', (event) => {
  let payload = { title: 'Notification', body: '', url: '/' };
  try { payload = { ...payload, ...event.data.json() }; } catch { /* non-JSON payload */ }
  event.waitUntil((async () => {
    await self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: 'icon.svg',
      data: { url: payload.url, campaignId: payload.campaignId, notificationId: payload.notificationId },
    });
    beacon('delivered', { campaignId: payload.campaignId, notificationId: payload.notificationId });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const { url = '/', campaignId, notificationId } = event.notification.data || {};
  beacon('click', { campaignId, notificationId });
  event.waitUntil(clients.openWindow(url));
});

self.addEventListener('notificationclose', (event) => {
  const { campaignId, notificationId } = event.notification.data || {};
  beacon('dismiss', { campaignId, notificationId });
});
