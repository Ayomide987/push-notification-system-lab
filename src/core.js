'use strict';
/**
 * Push notification domain logic: subscription registry, segments/topics,
 * scheduling, per-timezone quiet hours, frequency caps, mock delivery,
 * unsubscribe handling and delivery/click tracking aggregation.
 * Pure/in-memory so every rule is unit-testable. No network, no dependencies.
 */
const crypto = require('node:crypto');

const id = (prefix) => `${prefix}_${crypto.randomBytes(8).toString('hex')}`;

/* ------------------------------ timezones ------------------------------ */

/** Local hour (0-23) of `date` in an IANA timezone, via Intl (no tz database to ship). */
function localHour(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone })
    .formatToParts(date);
  return Number(parts.find((p) => p.type === 'hour').value) % 24;
}

function isValidTimeZone(tz) {
  try { Intl.DateTimeFormat('en-GB', { timeZone: tz }); return true; } catch { return false; }
}

/**
 * Quiet hours check. {start:22, end:8} means 22:00-07:59 local is quiet (wraps midnight).
 * start === end disables quiet hours.
 */
function isQuietHours(date, timeZone, quiet) {
  if (!quiet || quiet.start === quiet.end) return false;
  const h = localHour(date, timeZone);
  if (quiet.start < quiet.end) return h >= quiet.start && h < quiet.end;
  return h >= quiet.start || h < quiet.end;
}

/* --------------------------- subscriptions ----------------------------- */

function validateSubscription(input) {
  const errors = [];
  if (!input || typeof input !== 'object') return ['subscription must be an object'];
  const endpoint = input.endpoint || '';
  if (!/^https:\/\//.test(endpoint) && !/^mock:\/\//.test(endpoint)) {
    errors.push('endpoint must be an https:// push endpoint (or mock:// in this lab)');
  }
  if (input.keys) {
    // Real PushSubscription keys: p256dh = 65-byte point, auth = 16-byte secret, base64url.
    const p256dh = Buffer.from(input.keys.p256dh || '', 'base64url');
    const auth = Buffer.from(input.keys.auth || '', 'base64url');
    if (p256dh.length !== 65 || p256dh[0] !== 0x04) errors.push('keys.p256dh must be a 65-byte uncompressed EC point, base64url');
    if (auth.length !== 16) errors.push('keys.auth must be 16 bytes, base64url');
  } else if (!/^mock:\/\//.test(endpoint)) {
    errors.push('real subscriptions must include keys.p256dh and keys.auth');
  }
  if (input.timeZone && !isValidTimeZone(input.timeZone)) errors.push(`unknown IANA timezone: ${input.timeZone}`);
  if (input.quietHours) {
    const { start, end } = input.quietHours;
    if (![start, end].every((n) => Number.isInteger(n) && n >= 0 && n <= 23)) {
      errors.push('quietHours.start/end must be integers 0-23');
    }
  }
  if (input.topics && !Array.isArray(input.topics)) errors.push('topics must be an array');
  return errors;
}

class SubscriptionRegistry {
  constructor() { this.byId = new Map(); this.byEndpoint = new Map(); }

  /** Subscribe (or refresh an existing endpoint — browsers rotate endpoints). Consent is mandatory. */
  subscribe(input, now = new Date()) {
    const errors = validateSubscription(input);
    if (input && input.consent !== true) errors.push('explicit consent is required to subscribe');
    if (errors.length) { const e = new Error(errors.join('; ')); e.errors = errors; throw e; }
    const existing = this.byEndpoint.get(input.endpoint);
    const sub = {
      id: existing ? existing.id : id('sub'),
      endpoint: input.endpoint,
      keys: input.keys || null,
      topics: [...new Set(input.topics || [])],
      timeZone: input.timeZone || 'UTC',
      quietHours: input.quietHours || { start: 22, end: 8 },
      consent: true,
      createdAt: existing ? existing.createdAt : now.toISOString(),
      updatedAt: now.toISOString(),
      sendLog: existing ? existing.sendLog : [], // timestamps (ms) of sends, for frequency caps
    };
    this.byId.set(sub.id, sub);
    this.byEndpoint.set(sub.endpoint, sub);
    return sub;
  }

  unsubscribe(subscriptionIdOrEndpoint) {
    const sub = this.byId.get(subscriptionIdOrEndpoint) || this.byEndpoint.get(subscriptionIdOrEndpoint);
    if (!sub) return false;
    this.byId.delete(sub.id);
    this.byEndpoint.delete(sub.endpoint);
    return true;
  }

  get(subscriptionId) { return this.byId.get(subscriptionId) || null; }
  list() { return [...this.byId.values()]; }

  /** Segment: topic subscribers (or everyone when topic is null), optionally one timezone. */
  segment({ topic = null, timeZone = null } = {}) {
    return this.list().filter((s) =>
      s.consent &&
      (!topic || s.topics.includes(topic)) &&
      (!timeZone || s.timeZone === timeZone));
  }
}

/* --------------------------- frequency caps ---------------------------- */

/** Rolling-window cap: at most `capPerDay` sends in the last 24h. */
function capStatus(sub, nowMs, capPerDay) {
  const windowStart = nowMs - 24 * 3600 * 1000;
  const recent = sub.sendLog.filter((t) => t > windowStart);
  return { sentLast24h: recent.length, capPerDay, allowed: recent.length < capPerDay };
}

/* ------------------------------ campaigns ------------------------------ */

function composeCampaign(input, now = new Date()) {
  const errors = [];
  if (!input || !input.title || !String(input.title).trim()) errors.push('title is required');
  if (input && String(input.title || '').length > 80) errors.push('title must be <= 80 chars (notification truncation)');
  if (input && String(input.body || '').length > 240) errors.push('body must be <= 240 chars');
  const scheduledAt = input && input.scheduledAt ? new Date(input.scheduledAt) : now;
  if (Number.isNaN(scheduledAt.getTime())) errors.push('scheduledAt must be a valid date');
  if (errors.length) { const e = new Error(errors.join('; ')); e.errors = errors; throw e; }
  return {
    id: id('cmp'),
    title: String(input.title).trim(),
    body: String(input.body || ''),
    url: input.url || '/',
    topic: input.topic || null,
    timeZone: input.timeZone || null,
    capPerDay: Number.isInteger(input.capPerDay) ? input.capPerDay : 3,
    respectQuietHours: input.respectQuietHours !== false,
    scheduledAt: scheduledAt.toISOString(),
    status: scheduledAt > now ? 'scheduled' : 'due',
    deferrals: 0,
    createdAt: now.toISOString(),
  };
}

/**
 * Mock push transport — SYNTHETIC, local only. Stands in for FCM/Mozilla/Apple
 * push services so the full loop is demonstrable without credentials.
 * Deterministic outcomes by endpoint marker so tests and demos are stable:
 *   endpoint contains "gone"  -> 410 (subscription dead: must be removed)
 *   endpoint contains "flaky" -> 500 (transient: retry later, keep subscription)
 *   otherwise                 -> 201 delivered to push service
 */
function mockDeliver(sub, payload) {
  if (sub.endpoint.includes('gone')) return { status: 410, outcome: 'gone' };
  if (sub.endpoint.includes('flaky')) return { status: 500, outcome: 'transient-error' };
  return { status: 201, outcome: 'accepted', notificationId: payload.notificationId };
}

/**
 * Process every due campaign against the registry.
 * Quiet-hours subscribers are deferred (campaign rescheduled +1h, max 12 deferrals
 * per subscriber pass is avoided by deferring the campaign only when nobody was sent to;
 * otherwise deferred subscribers are counted and skipped for this campaign — a real
 * system would queue per-subscriber, noted in README).
 */
function processDueCampaigns({ campaigns, registry, events, now = new Date(), deliver = mockDeliver }) {
  const summaries = [];
  for (const campaign of campaigns) {
    if (campaign.status !== 'scheduled' && campaign.status !== 'due') continue;
    if (new Date(campaign.scheduledAt) > now) continue;

    const audience = registry.segment({ topic: campaign.topic, timeZone: campaign.timeZone });
    const summary = { campaignId: campaign.id, audience: audience.length, sent: 0, quietSkipped: 0, capSkipped: 0, goneRemoved: 0, transientErrors: 0 };

    for (const sub of audience) {
      if (campaign.respectQuietHours && isQuietHours(now, sub.timeZone, sub.quietHours)) {
        summary.quietSkipped++;
        events.push({ type: 'quiet-skipped', campaignId: campaign.id, subscriptionId: sub.id, at: now.toISOString() });
        continue;
      }
      if (!capStatus(sub, now.getTime(), campaign.capPerDay).allowed) {
        summary.capSkipped++;
        events.push({ type: 'cap-skipped', campaignId: campaign.id, subscriptionId: sub.id, at: now.toISOString() });
        continue;
      }
      const notificationId = id('ntf');
      const result = deliver(sub, { notificationId, title: campaign.title, body: campaign.body, url: campaign.url });
      if (result.outcome === 'gone') {
        registry.unsubscribe(sub.id); // 404/410 from a push service = delete the subscription
        summary.goneRemoved++;
        events.push({ type: 'unsubscribed-gone', campaignId: campaign.id, subscriptionId: sub.id, at: now.toISOString() });
      } else if (result.outcome === 'transient-error') {
        summary.transientErrors++;
        events.push({ type: 'delivery-error', campaignId: campaign.id, subscriptionId: sub.id, at: now.toISOString() });
      } else {
        sub.sendLog.push(now.getTime());
        summary.sent++;
        events.push({ type: 'sent', campaignId: campaign.id, subscriptionId: sub.id, notificationId, at: now.toISOString() });
      }
    }

    if (summary.sent === 0 && summary.quietSkipped > 0 && campaign.deferrals < 24) {
      campaign.deferrals++;
      campaign.scheduledAt = new Date(now.getTime() + 3600 * 1000).toISOString();
      campaign.status = 'scheduled';
      summary.deferredTo = campaign.scheduledAt;
    } else {
      campaign.status = 'sent';
      campaign.sentAt = now.toISOString();
    }
    summaries.push(summary);
  }
  return summaries;
}

/* ------------------------------- tracking ------------------------------ */

const TRACKABLE = ['delivered', 'click', 'dismiss', 'unsubscribe'];

/** Record a service-worker beacon event. Unknown types/ids are rejected, never silently stored. */
function recordBeacon(events, { type, campaignId = null, subscriptionId = null, notificationId = null }, now = new Date()) {
  if (!TRACKABLE.includes(type)) throw new Error(`type must be one of ${TRACKABLE.join(', ')}`);
  const event = { type, campaignId, subscriptionId, notificationId, at: now.toISOString() };
  events.push(event);
  return event;
}

/** Aggregate funnel: sent -> delivered -> click/dismiss, plus guardrail skips. CTR = clicks/delivered. */
function aggregateStats(events) {
  const counts = {};
  for (const e of events) counts[e.type] = (counts[e.type] || 0) + 1;
  const delivered = counts.delivered || 0;
  const clicks = counts.click || 0;
  return {
    counts,
    sent: counts.sent || 0,
    delivered,
    clicks,
    dismissals: counts.dismiss || 0,
    unsubscribes: (counts.unsubscribe || 0) + (counts['unsubscribed-gone'] || 0),
    quietSkipped: counts['quiet-skipped'] || 0,
    capSkipped: counts['cap-skipped'] || 0,
    deliveryErrors: counts['delivery-error'] || 0,
    clickThroughRate: delivered ? Number((clicks / delivered).toFixed(4)) : 0,
    deliveryRate: counts.sent ? Number((delivered / counts.sent).toFixed(4)) : 0,
  };
}

module.exports = {
  localHour, isValidTimeZone, isQuietHours,
  validateSubscription, SubscriptionRegistry,
  capStatus, composeCampaign, mockDeliver, processDueCampaigns,
  recordBeacon, aggregateStats, TRACKABLE,
};
