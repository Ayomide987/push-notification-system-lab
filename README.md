# Push Notification System Lab

**Lab project** by **Ayomide Titus Alonge** (Ibadan, Nigeria) — mobile/full-stack track of my
[portfolio](https://ayomide987.github.io/). Zero dependencies: Node.js built-ins + a vanilla PWA.

> Honesty label: this is a **lab**, not a production push service. VAPID key generation and
> JWT signing are real and tested. Delivery runs through a **labelled mock push transport**
> with synthetic subscribers — no notification is sent to FCM, Apple or Mozilla, and no
> real user data exists here.

## The problem

Push is the highest-leverage and highest-risk channel in a mobile product: done well it
brings users back; done badly (3 a.m. promos, five-a-day spam, no unsubscribe) it gets the
app deleted and the permission revoked forever. A serious push system is therefore mostly
*guardrails*: consent, segments, quiet hours per timezone, frequency caps, scheduling,
dead-subscription cleanup, and honest delivery/click measurement. This lab builds those
guardrails around the real Web Push protocol pieces.

## Architecture

```
Browser PWA (public/)                Node server (server.js)
┌────────────────────────┐           ┌──────────────────────────────────┐
│ app.js                 │  subscribe│ SubscriptionRegistry (src/core)  │
│  PushManager.subscribe ├──────────►│  consent · topics · timezone     │
│  applicationServerKey  │           │  quiet hours · send log (caps)   │
│ sw.js                  │  compose  │ Campaigns: segment → quiet-hours │
│  push → showNotification├─────────►│  filter → cap filter → deliver   │
│  click/dismiss beacon  │  /api/track│ Events → funnel stats (CTR)     │
└────────────────────────┘           │ VAPID (src/vapid): EC P-256 keys │
                                     │  ES256 JWT, aud/exp/sub claims   │
                                     │ Mock transport (synthetic)       │
                                     └──────────────────────────────────┘
```

### What is real

- **VAPID (RFC 8292)** — EC P-256 keypair via `node:crypto`, `applicationServerKey`
  encoding (65-byte uncompressed point, base64url), ES256 JWT signing with raw `r||s`
  (ieee-p1363) signatures, `aud`/`exp`/`sub` claims, 24-hour expiry cap, and verification.
  `GET /api/vapid-demo-jwt` shows the exact `Authorization: vapid t=…, k=…` header a real
  sender would attach.
- **Subscription lifecycle** — explicit consent required, real-shaped subscription
  validation (`keys.p256dh` 65-byte point, `keys.auth` 16 bytes), endpoint refresh without
  duplication, unsubscribe by id/endpoint, and automatic removal on a 410 "gone" response.
- **Segments/topics** — send to a topic, a timezone, both, or everyone.
- **Quiet hours per timezone** — IANA timezones via `Intl`, midnight-wrapping windows
  (22:00–08:00), tested at the same instant across Lagos, London and New York. A campaign
  whose whole audience is asleep is **deferred an hour**, not sent.
- **Frequency caps** — rolling-24h per-subscriber cap, checked before every send.
- **Scheduling** — future campaigns wait; `processDueCampaigns` is the worker tick.
- **Tracking** — service worker beacons `delivered` / `click` / `dismiss` to `/api/track`;
  stats aggregate the funnel with delivery rate and CTR. Unknown beacon types are rejected.
- **Browser demo** — service worker registration, Notification permission, real
  `PushManager.subscribe` with the lab VAPID key where the browser permits it, a real local
  notification button, and an honestly-labelled mock-subscription fallback.

### What is mock, and the payload-encryption note

Real Web Push delivery is a POST to the subscription endpoint (FCM/Mozilla/Apple) with the
VAPID Authorization header and an **aes128gcm-encrypted payload (RFC 8291)**: ECDH with the
subscription's `p256dh` key + the `auth` secret, HKDF, then AES-128-GCM — so the push
service can route the message without reading it. That encryption is **not implemented
here and is not faked**: instead, `mockDeliver` in `src/core.js` simulates push-service
outcomes locally (201 accepted / 410 gone / 500 transient, deterministic by endpoint marker)
so the full guardrail loop is demonstrable with no credentials and no plaintext ever
leaving the machine.

## Privacy & consent

- No subscription without explicit consent; unsubscribe deletes server-side immediately.
- `userVisibleOnly: true` — every push must show a notification; no silent tracking pushes.
- Quiet hours and caps are defaults, not options buried in settings.
- Tracking is aggregate funnel counts keyed by campaign/notification ids, not user profiles.
- VAPID private key is generated per boot in this lab and never persisted or logged
  (`.gitignore` also excludes key files and `.env`).

## How to run

```bash
npm test     # 30 checks: VAPID JWT, lifecycle, quiet hours, caps, scheduling, tracking
npm start    # http://localhost:4183 — PWA demo + API (mock transport)
```

Try it: open the page, subscribe (real PushManager where permitted, mock otherwise),
send to the `news` segment, watch the gone-device get cleaned up, then refresh stats.
API: `GET /api/health`, `GET /api/vapid-public-key`, `GET /api/vapid-demo-jwt`,
`GET /api/subscriptions`, `POST /api/subscribe`, `POST /api/unsubscribe`,
`POST /api/send`, `POST /api/process-due`, `POST /api/track`, `GET /api/stats`.

## Tests

`npm test` — **30 passed, 0 failed**: VAPID key encoding, JWT structure/signature
verification (PEM + JWK), tamper and expiry rejection, RFC 8292 expiry cap, consent and
key-shape validation, endpoint refresh, unsubscribe, segment filtering, quiet-hours logic
across three timezones at one instant, rolling-window caps, scheduling/deferral,
410-cleanup vs 500-retry, beacon validation, and funnel aggregation (CTR/delivery rate).

## Limitations

- Mock transport only — no real push-service delivery, no aes128gcm payload encryption yet.
- In-memory state; subscriptions/campaigns/events reset on restart. No auth on the API.
- Quiet-hours deferral is campaign-level; production needs a per-subscriber queue so one
  timezone's night doesn't delay another's morning.
- No TTL/urgency headers, topic-collapse keys, or retry backoff queue for transient errors.
- Browser push needs HTTPS (or localhost) and a supported browser; iOS requires an
  installed PWA (16.4+).

## Production next steps

1. Implement RFC 8291 aes128gcm payload encryption; POST to real endpoints with VAPID auth,
   `TTL` and `Urgency` headers; handle 404/410 cleanup and 429/5xx backoff.
2. Persist subscriptions/campaigns/events (Postgres), per-subscriber send queue with
   timezone-aware scheduling, and idempotency keys per campaign+subscriber.
3. Authenticated admin API, consent audit log, preference centre (topics, quiet hours, caps).
4. Delivery receipts reconciliation, A/B copy tests with holdout groups, unsubscribe-rate
   alerting as a guardrail metric.

## Interview talking points

- Why VAPID exists (sender identification without per-service API keys) and why the JWT
  `aud` is the push-service origin with a ≤24h `exp`.
- Why payload encryption matters: the push service is a router, not a reader.
- Quiet hours as a timezone problem, not a server-clock problem — one instant, three answers.
- 410 vs 500: delete vs retry, and why confusing them either spams dead devices or drops users.
- Caps and quiet hours as retention features: the metric that matters is permission kept,
  not notifications sent.
