'use strict';
const $ = (id) => document.getElementById(id);
let mySubscriptionId = null;

function urlBase64ToUint8Array(base64url) {
  const padding = '='.repeat((4 - (base64url.length % 4)) % 4);
  const raw = atob((base64url + padding).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function refresh() {
  const [{ stats }, { subscriptions }] = await Promise.all([
    fetch('/api/stats').then((r) => r.json()),
    fetch('/api/subscriptions').then((r) => r.json()),
  ]);
  $('stats').textContent = JSON.stringify(stats, null, 2);
  $('subs').textContent = subscriptions
    .map((s) => `${s.endpoint} · ${s.timeZone} · topics: ${s.topics.join(',') || '-'} · sent24h: ${s.sentLast24h}`)
    .join('\n');
}

$('subscribe').addEventListener('click', async () => {
  const topics = $('topics').value.split(',').map((t) => t.trim()).filter(Boolean);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let payload = null;
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) throw new Error('PushManager unavailable');
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') throw new Error(`notification permission: ${permission}`);
    const registration = await navigator.serviceWorker.register('sw.js');
    const { applicationServerKey } = await fetch('/api/vapid-public-key').then((r) => r.json());
    const sub = await registration.pushManager.subscribe({
      userVisibleOnly: true, // required by browsers: every push must show a notification
      applicationServerKey: urlBase64ToUint8Array(applicationServerKey),
    });
    const json = sub.toJSON();
    payload = { endpoint: json.endpoint, keys: json.keys, topics, timeZone, consent: true };
    $('sub-status').textContent = 'Real PushSubscription created with the lab VAPID key (delivery still mock in this lab).';
  } catch (err) {
    // Honest fallback: labelled mock subscription so segments/caps/quiet-hours still demo.
    payload = { endpoint: `mock://browser/${Date.now()}`, topics, timeZone, consent: true };
    $('sub-status').textContent = `Real push unavailable (${err.message}) — registered a labelled mock subscription instead.`;
  }
  const { subscription } = await fetch('/api/subscribe', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  }).then((r) => r.json());
  mySubscriptionId = subscription.id;
  $('unsubscribe').disabled = false;
  refresh();
});

$('unsubscribe').addEventListener('click', async () => {
  await fetch('/api/unsubscribe', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ subscriptionId: mySubscriptionId }),
  });
  mySubscriptionId = null;
  $('unsubscribe').disabled = true;
  $('sub-status').textContent = 'Unsubscribed. Consent withdrawn, subscription deleted server-side.';
  refresh();
});

$('send').addEventListener('click', async () => {
  const result = await fetch('/api/send', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: $('title').value, body: $('body').value,
      topic: $('topic').value || null,
      capPerDay: Number($('cap').value),
      respectQuietHours: $('quiet').checked,
    }),
  }).then((r) => r.json());
  $('send-result').textContent = JSON.stringify(result.summaries, null, 2);
  refresh();
});

$('local-notify').addEventListener('click', async () => {
  // A real Notification API demo (local, no push service involved).
  if ((await Notification.requestPermission()) !== 'granted') {
    $('send-result').textContent = 'Notification permission not granted.';
    return;
  }
  const registration = await navigator.serviceWorker.register('sw.js');
  await registration.showNotification($('title').value, { body: $('body').value, icon: 'icon.svg' });
});

$('refresh-stats').addEventListener('click', refresh);
refresh();
