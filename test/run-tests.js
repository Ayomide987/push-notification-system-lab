'use strict';
const assert = require('node:assert');
const { generateVapidKeys, createVapidJwt, verifyVapidJwt, vapidAuthorizationHeader } = require('../src/vapid');
const core = require('../src/core');

let passed = 0, failed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log(`ok - ${name}`); }
  catch (err) { failed++; console.log(`FAIL - ${name}: ${err.message}`); }
}
const mockSub = (over = {}) => ({
  endpoint: 'mock://device/1', topics: ['news'], timeZone: 'Africa/Lagos',
  quietHours: { start: 22, end: 8 }, consent: true, ...over,
});

/* ------------------------------- VAPID ------------------------------- */
const keys = generateVapidKeys();
check('VAPID applicationServerKey is a 65-byte uncompressed point, base64url', () => {
  const raw = Buffer.from(keys.applicationServerKey, 'base64url');
  assert.strictEqual(raw.length, 65);
  assert.strictEqual(raw[0], 0x04);
});
check('VAPID JWT has ES256 header and aud/exp/sub claims, signature verifies', () => {
  const jwt = createVapidJwt({ audience: 'https://fcm.googleapis.com', subject: 'mailto:push@example.com', privateKeyPem: keys.privateKeyPem });
  const result = verifyVapidJwt(jwt, keys.publicKeyPem);
  assert.strictEqual(result.valid, true, result.error);
  assert.strictEqual(result.header.alg, 'ES256');
  assert.strictEqual(result.claims.aud, 'https://fcm.googleapis.com');
  assert.strictEqual(result.claims.sub, 'mailto:push@example.com');
  assert.ok(result.claims.exp > Math.floor(Date.now() / 1000));
});
check('VAPID JWT verifies against JWK public key too', () => {
  const jwt = createVapidJwt({ audience: 'https://updates.push.services.mozilla.com', subject: 'https://example.com/contact', privateKeyPem: keys.privateKeyPem });
  assert.strictEqual(verifyVapidJwt(jwt, keys.publicJwk).valid, true);
});
check('tampered VAPID JWT fails verification', () => {
  const jwt = createVapidJwt({ audience: 'https://fcm.googleapis.com', subject: 'mailto:push@example.com', privateKeyPem: keys.privateKeyPem });
  const [h, , s] = jwt.split('.');
  const forgedClaims = Buffer.from(JSON.stringify({ aud: 'https://evil.example', exp: 9999999999, sub: 'mailto:x@y.z' })).toString('base64url');
  assert.strictEqual(verifyVapidJwt(`${h}.${forgedClaims}.${s}`, keys.publicKeyPem).valid, false);
});
check('expired VAPID JWT fails verification', () => {
  const jwt = createVapidJwt({ audience: 'https://fcm.googleapis.com', subject: 'mailto:push@example.com', privateKeyPem: keys.privateKeyPem, expiresInSeconds: 60, now: Date.now() - 3600 * 1000 });
  const result = verifyVapidJwt(jwt, keys.publicKeyPem);
  assert.strictEqual(result.valid, false);
  assert.match(result.error, /expired/);
});
check('VAPID expiry beyond 24h is rejected (RFC 8292)', () => {
  assert.throws(() => createVapidJwt({ audience: 'https://fcm.googleapis.com', subject: 'mailto:push@example.com', privateKeyPem: keys.privateKeyPem, expiresInSeconds: 25 * 3600 }), /24 hours/);
});
check('VAPID audience/subject validation', () => {
  assert.throws(() => createVapidJwt({ audience: 'http://insecure.example', subject: 'mailto:push@example.com', privateKeyPem: keys.privateKeyPem }), /https origin/);
  assert.throws(() => createVapidJwt({ audience: 'https://fcm.googleapis.com', subject: 'not-a-uri', privateKeyPem: keys.privateKeyPem }), /mailto/);
});
check('authorization header format is vapid t=<jwt>, k=<key>', () => {
  assert.strictEqual(vapidAuthorizationHeader('AAA.BBB.CCC', 'KEY'), 'vapid t=AAA.BBB.CCC, k=KEY');
});

/* --------------------------- subscriptions --------------------------- */
check('subscribe requires explicit consent', () => {
  const reg = new core.SubscriptionRegistry();
  assert.throws(() => reg.subscribe(mockSub({ consent: false })), /consent/);
  assert.strictEqual(reg.list().length, 0);
});
check('real subscription without keys is rejected; malformed keys rejected', () => {
  const reg = new core.SubscriptionRegistry();
  assert.throws(() => reg.subscribe({ endpoint: 'https://push.example/abc', consent: true }), /p256dh/);
  assert.throws(() => reg.subscribe({ endpoint: 'https://push.example/abc', consent: true, keys: { p256dh: 'AAAA', auth: 'AAAA' } }), /65-byte/);
});
check('valid real-shaped subscription is accepted', () => {
  const reg = new core.SubscriptionRegistry();
  const p256dh = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 7)]).toString('base64url');
  const auth = Buffer.alloc(16, 3).toString('base64url');
  const sub = reg.subscribe({ endpoint: 'https://push.example/abc', keys: { p256dh, auth }, consent: true, timeZone: 'Europe/London' });
  assert.ok(sub.id.startsWith('sub_'));
});
check('re-subscribing same endpoint refreshes, does not duplicate', () => {
  const reg = new core.SubscriptionRegistry();
  const a = reg.subscribe(mockSub());
  const b = reg.subscribe(mockSub({ topics: ['offers'] }));
  assert.strictEqual(a.id, b.id);
  assert.strictEqual(reg.list().length, 1);
  assert.deepStrictEqual(b.topics, ['offers']);
});
check('unsubscribe by id and by endpoint; unknown returns false', () => {
  const reg = new core.SubscriptionRegistry();
  const a = reg.subscribe(mockSub());
  reg.subscribe(mockSub({ endpoint: 'mock://device/2' }));
  assert.strictEqual(reg.unsubscribe(a.id), true);
  assert.strictEqual(reg.unsubscribe('mock://device/2'), true);
  assert.strictEqual(reg.unsubscribe('nope'), false);
  assert.strictEqual(reg.list().length, 0);
});
check('invalid timezone and quiet hours are rejected', () => {
  const reg = new core.SubscriptionRegistry();
  assert.throws(() => reg.subscribe(mockSub({ timeZone: 'Mars/Olympus' })), /timezone/);
  assert.throws(() => reg.subscribe(mockSub({ quietHours: { start: 25, end: 8 } })), /0-23/);
});
check('segment filters by topic and timezone', () => {
  const reg = new core.SubscriptionRegistry();
  reg.subscribe(mockSub({ endpoint: 'mock://a', topics: ['news'], timeZone: 'Africa/Lagos' }));
  reg.subscribe(mockSub({ endpoint: 'mock://b', topics: ['offers'], timeZone: 'Africa/Lagos' }));
  reg.subscribe(mockSub({ endpoint: 'mock://c', topics: ['news'], timeZone: 'Europe/London' }));
  assert.strictEqual(reg.segment({ topic: 'news' }).length, 2);
  assert.strictEqual(reg.segment({ topic: 'news', timeZone: 'Europe/London' }).length, 1);
  assert.strictEqual(reg.segment({}).length, 3);
});

/* ---------------------------- quiet hours ---------------------------- */
// 2026-01-15T23:30:00Z = 00:30 Lagos (UTC+1), 23:30 London, 18:30 New York (UTC-5).
const nightUtc = new Date('2026-01-15T23:30:00Z');
check('quiet hours 22-08 wrap midnight (Lagos 00:30 is quiet)', () => {
  assert.strictEqual(core.isQuietHours(nightUtc, 'Africa/Lagos', { start: 22, end: 8 }), true);
});
check('same instant is not quiet in New York (18:30)', () => {
  assert.strictEqual(core.isQuietHours(nightUtc, 'America/New_York', { start: 22, end: 8 }), false);
});
check('same instant is quiet in London (23:30)', () => {
  assert.strictEqual(core.isQuietHours(nightUtc, 'Europe/London', { start: 22, end: 8 }), true);
});
check('midday is not quiet; start===end disables quiet hours', () => {
  const noon = new Date('2026-01-15T11:00:00Z'); // 12:00 Lagos
  assert.strictEqual(core.isQuietHours(noon, 'Africa/Lagos', { start: 22, end: 8 }), false);
  assert.strictEqual(core.isQuietHours(nightUtc, 'Africa/Lagos', { start: 0, end: 0 }), false);
});
check('non-wrapping quiet window works (13-15)', () => {
  const t = new Date('2026-01-15T13:30:00Z'); // 14:30 Lagos
  assert.strictEqual(core.isQuietHours(t, 'Africa/Lagos', { start: 13, end: 15 }), true);
  assert.strictEqual(core.isQuietHours(t, 'Europe/London', { start: 13, end: 15 }), true); // 13:30 London
});

/* ------------------------- caps and scheduling ------------------------ */
check('frequency cap blocks after capPerDay sends in rolling 24h', () => {
  const now = Date.now();
  const sub = { sendLog: [now - 1000, now - 2000, now - 3000] };
  assert.strictEqual(core.capStatus(sub, now, 3).allowed, false);
  assert.strictEqual(core.capStatus(sub, now, 4).allowed, true);
  const old = { sendLog: [now - 25 * 3600 * 1000] };
  assert.strictEqual(core.capStatus(old, now, 1).allowed, true);
});
check('compose validates title/body length and schedule date', () => {
  assert.throws(() => core.composeCampaign({ title: '' }), /title is required/);
  assert.throws(() => core.composeCampaign({ title: 'x'.repeat(81) }), /80 chars/);
  assert.throws(() => core.composeCampaign({ title: 'ok', scheduledAt: 'not-a-date' }), /valid date/);
  const future = core.composeCampaign({ title: 'Later', scheduledAt: new Date(Date.now() + 3600e3).toISOString() });
  assert.strictEqual(future.status, 'scheduled');
});
check('future campaign is not processed early', () => {
  const reg = new core.SubscriptionRegistry();
  reg.subscribe(mockSub());
  const campaigns = [core.composeCampaign({ title: 'Later', scheduledAt: new Date(Date.now() + 3600e3).toISOString() })];
  const summaries = core.processDueCampaigns({ campaigns, registry: reg, events: [] });
  assert.strictEqual(summaries.length, 0);
  assert.strictEqual(campaigns[0].status, 'scheduled');
});
check('due campaign sends to segment, records sent events, marks sent', () => {
  const reg = new core.SubscriptionRegistry();
  reg.subscribe(mockSub({ endpoint: 'mock://a', topics: ['news'] }));
  reg.subscribe(mockSub({ endpoint: 'mock://b', topics: ['offers'] }));
  const noon = new Date('2026-01-15T11:00:00Z');
  const campaigns = [core.composeCampaign({ title: 'Hi', topic: 'news' }, noon)];
  const events = [];
  const [summary] = core.processDueCampaigns({ campaigns, registry: reg, events, now: noon });
  assert.strictEqual(summary.audience, 1);
  assert.strictEqual(summary.sent, 1);
  assert.strictEqual(campaigns[0].status, 'sent');
  assert.strictEqual(events.filter((e) => e.type === 'sent').length, 1);
});
check('quiet-hours audience defers campaign by one hour instead of sending', () => {
  const reg = new core.SubscriptionRegistry();
  reg.subscribe(mockSub({ endpoint: 'mock://a' })); // Lagos, quiet 22-08
  const campaigns = [core.composeCampaign({ title: 'Night owl' }, nightUtc)];
  const events = [];
  const [summary] = core.processDueCampaigns({ campaigns, registry: reg, events, now: nightUtc });
  assert.strictEqual(summary.sent, 0);
  assert.strictEqual(summary.quietSkipped, 1);
  assert.strictEqual(campaigns[0].status, 'scheduled');
  assert.strictEqual(campaigns[0].deferrals, 1);
});
check('cap-skipped subscribers are counted, not sent', () => {
  const reg = new core.SubscriptionRegistry();
  const sub = reg.subscribe(mockSub({ endpoint: 'mock://a' }));
  const noon = new Date('2026-01-15T11:00:00Z');
  sub.sendLog = [noon.getTime() - 1000, noon.getTime() - 2000];
  const campaigns = [core.composeCampaign({ title: 'Hi', capPerDay: 2 }, noon)];
  const [summary] = core.processDueCampaigns({ campaigns, registry: reg, events: [], now: noon });
  assert.strictEqual(summary.sent, 0);
  assert.strictEqual(summary.capSkipped, 1);
});
check('410 gone subscription is removed; flaky 500 is kept', () => {
  const reg = new core.SubscriptionRegistry();
  reg.subscribe(mockSub({ endpoint: 'mock://gone-device' }));
  reg.subscribe(mockSub({ endpoint: 'mock://flaky-device' }));
  reg.subscribe(mockSub({ endpoint: 'mock://good-device' }));
  const noon = new Date('2026-01-15T11:00:00Z');
  const campaigns = [core.composeCampaign({ title: 'Hi' }, noon)];
  const [summary] = core.processDueCampaigns({ campaigns, registry: reg, events: [], now: noon });
  assert.strictEqual(summary.goneRemoved, 1);
  assert.strictEqual(summary.transientErrors, 1);
  assert.strictEqual(summary.sent, 1);
  assert.strictEqual(reg.list().length, 2);
});

/* ------------------------------- tracking ----------------------------- */
check('beacon rejects unknown event types', () => {
  assert.throws(() => core.recordBeacon([], { type: 'hover' }), /one of/);
});
check('stats aggregate funnel with CTR and delivery rate', () => {
  const events = [];
  for (let i = 0; i < 10; i++) events.push({ type: 'sent' });
  for (let i = 0; i < 8; i++) core.recordBeacon(events, { type: 'delivered' });
  for (let i = 0; i < 2; i++) core.recordBeacon(events, { type: 'click' });
  core.recordBeacon(events, { type: 'dismiss' });
  core.recordBeacon(events, { type: 'unsubscribe' });
  const stats = core.aggregateStats(events);
  assert.strictEqual(stats.sent, 10);
  assert.strictEqual(stats.delivered, 8);
  assert.strictEqual(stats.clickThroughRate, 0.25);
  assert.strictEqual(stats.deliveryRate, 0.8);
  assert.strictEqual(stats.unsubscribes, 1);
});
check('empty stats are zero, not NaN', () => {
  const stats = core.aggregateStats([]);
  assert.strictEqual(stats.clickThroughRate, 0);
  assert.strictEqual(stats.deliveryRate, 0);
});

console.log(`\n${passed} passed, ${failed} failed, ${passed + failed} total`);
process.exit(failed ? 1 : 0);
