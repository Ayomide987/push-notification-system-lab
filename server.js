'use strict';
/**
 * Push Notification System Lab — local demo server (Node built-ins only).
 * Delivery goes through a SYNTHETIC mock push transport (see src/core.js);
 * nothing is sent to FCM/Apple/Mozilla. VAPID keys are generated per boot
 * and never persisted. State is in-memory.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { generateVapidKeys, createVapidJwt, vapidAuthorizationHeader } = require('./src/vapid');
const core = require('./src/core');

const PORT = process.env.PORT || 4183;
const PUBLIC = path.join(__dirname, 'public');
const vapid = generateVapidKeys();
const registry = new core.SubscriptionRegistry();
const campaigns = [];
const events = [];

// Synthetic demo subscribers (labelled mock:// endpoints, three timezones).
for (const demo of [
  { endpoint: 'mock://demo/lagos-1', topics: ['news', 'offers'], timeZone: 'Africa/Lagos' },
  { endpoint: 'mock://demo/london-1', topics: ['news'], timeZone: 'Europe/London' },
  { endpoint: 'mock://demo/newyork-1', topics: ['offers'], timeZone: 'America/New_York' },
  { endpoint: 'mock://demo/gone-device', topics: ['news', 'offers'], timeZone: 'Africa/Lagos' },
]) registry.subscribe({ ...demo, consent: true, quietHours: { start: 22, end: 8 } });

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) reject(new Error('body too large')); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('invalid JSON')); } });
  });
}
const publicSub = (s) => ({ id: s.id, endpoint: s.endpoint, topics: s.topics, timeZone: s.timeZone, quietHours: s.quietHours, sentLast24h: core.capStatus(s, Date.now(), 999).sentLast24h });

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  try {
    if (url.pathname === '/api/health') return sendJson(res, 200, { ok: true, synthetic: true, transport: 'mock', subscriptions: registry.list().length });
    if (url.pathname === '/api/vapid-public-key') return sendJson(res, 200, { applicationServerKey: vapid.applicationServerKey });
    if (url.pathname === '/api/vapid-demo-jwt') {
      // Show the exact header a real sender would attach to a push-service POST.
      const jwt = createVapidJwt({ audience: 'https://fcm.googleapis.com', subject: 'mailto:push-lab@example.com', privateKeyPem: vapid.privateKeyPem });
      return sendJson(res, 200, { authorization: vapidAuthorizationHeader(jwt, vapid.applicationServerKey), note: 'Demo only — no request is sent to any push service.' });
    }
    if (url.pathname === '/api/subscriptions' && req.method === 'GET') return sendJson(res, 200, { subscriptions: registry.list().map(publicSub) });
    if (url.pathname === '/api/subscribe' && req.method === 'POST') {
      const sub = registry.subscribe(await readBody(req));
      return sendJson(res, 201, { subscription: publicSub(sub) });
    }
    if (url.pathname === '/api/unsubscribe' && req.method === 'POST') {
      const { subscriptionId, endpoint } = await readBody(req);
      const removed = registry.unsubscribe(subscriptionId || endpoint);
      if (removed) core.recordBeacon(events, { type: 'unsubscribe', subscriptionId: subscriptionId || null });
      return sendJson(res, removed ? 200 : 404, { removed });
    }
    if (url.pathname === '/api/send' && req.method === 'POST') {
      const campaign = core.composeCampaign(await readBody(req));
      campaigns.push(campaign);
      const summaries = core.processDueCampaigns({ campaigns, registry, events });
      return sendJson(res, 201, { campaign, summaries, stats: core.aggregateStats(events) });
    }
    if (url.pathname === '/api/process-due' && req.method === 'POST') {
      const summaries = core.processDueCampaigns({ campaigns, registry, events });
      return sendJson(res, 200, { summaries, stats: core.aggregateStats(events) });
    }
    if (url.pathname === '/api/track' && req.method === 'POST') {
      // Service-worker beacon: delivered / click / dismiss.
      const event = core.recordBeacon(events, await readBody(req));
      return sendJson(res, 202, { recorded: event.type });
    }
    if (url.pathname === '/api/stats') return sendJson(res, 200, { stats: core.aggregateStats(events), campaigns: campaigns.map((c) => ({ id: c.id, title: c.title, status: c.status, scheduledAt: c.scheduledAt })) });

    // Static PWA shell, traversal-safe.
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = path.normalize(path.join(PUBLIC, rel));
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404); return res.end('not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    return res.end(fs.readFileSync(file));
  } catch (err) {
    return sendJson(res, 400, { error: err.message, errors: err.errors || undefined });
  }
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`Push lab (mock transport, synthetic data) at http://localhost:${PORT}`));
}
module.exports = { server };
