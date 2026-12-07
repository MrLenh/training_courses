'use strict';
/**
 * A/B testing collector + dashboard. Zero dependencies (Node >= 22.13, node:sqlite).
 *
 *   POST /collect        public, receives events from the storefront + checkout pixel
 *   GET  /api/results    token-protected, per-experiment stats
 *   GET  /               dashboard
 *
 * Env: PORT, DB_PATH, DASHBOARD_TOKEN (required), ALLOWED_ORIGINS (comma list, default *)
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const stats = require('./stats');

const PORT = Number(process.env.PORT || 8787);
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'ab.sqlite');
const TOKEN = process.env.DASHBOARD_TOKEN || '';
const ORIGINS = (process.env.ALLOWED_ORIGINS || '*').split(',').map((s) => s.trim()).filter(Boolean);

if (!TOKEN && require.main === module) {
  console.error('DASHBOARD_TOKEN is required (long random string).');
  process.exit(1);
}

const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    ts INTEGER NOT NULL,
    visitor_id TEXT NOT NULL,
    experiment_id TEXT NOT NULL,
    variant_id TEXT NOT NULL,
    type TEXT NOT NULL,
    name TEXT,
    value REAL,
    currency TEXT,
    order_id TEXT,
    url TEXT
  );
  CREATE INDEX IF NOT EXISTS ix_events_exp ON events (experiment_id, variant_id, type);
  CREATE INDEX IF NOT EXISTS ix_events_visitor ON events (visitor_id, experiment_id);
  -- one exposure per visitor+experiment, one purchase per order+experiment
  CREATE UNIQUE INDEX IF NOT EXISTS ux_exposure ON events (visitor_id, experiment_id) WHERE type = 'exposure';
  CREATE UNIQUE INDEX IF NOT EXISTS ux_purchase ON events (experiment_id, order_id) WHERE type = 'purchase' AND order_id IS NOT NULL;
`);
const insert = db.prepare(`
  INSERT OR IGNORE INTO events (ts, visitor_id, experiment_id, variant_id, type, name, value, currency, order_id, url)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

const TYPES = new Set(['exposure', 'add_to_cart', 'checkout_started', 'purchase', 'goal']);
const ID_RE = /^[\w.:-]{1,64}$/;

function cleanEvent(e) {
  if (!e || typeof e !== 'object') return null;
  if (!ID_RE.test(e.visitor_id || '') || !ID_RE.test(e.experiment_id || '') || !ID_RE.test(e.variant_id || '')) return null;
  if (!TYPES.has(e.type)) return null;
  const value = e.value == null ? null : Number(e.value);
  return [
    Date.now(), e.visitor_id, e.experiment_id, e.variant_id, e.type,
    e.type === 'goal' ? String(e.name || '').slice(0, 64) || null : null,
    Number.isFinite(value) ? value : null,
    e.currency ? String(e.currency).slice(0, 8) : null,
    e.order_id ? String(e.order_id).slice(0, 64) : null,
    e.url ? String(e.url).slice(0, 200) : null,
  ];
}

// ---------- results ----------
function runQuery(sql, ...args) { return db.prepare(sql).all(...args); }

function getResults({ from = 0, to = Date.now() } = {}) {
  const rows = runQuery(`
    WITH first_exp AS (
      SELECT experiment_id, variant_id, visitor_id, MIN(ts) AS ts
      FROM events WHERE type = 'exposure' AND ts BETWEEN ? AND ?
      GROUP BY 1, 2, 3
    )
    SELECT f.experiment_id, f.variant_id,
      COUNT(DISTINCT f.visitor_id) AS visitors,
      COUNT(DISTINCT CASE WHEN e.type = 'add_to_cart' THEN f.visitor_id END) AS add_to_cart,
      COUNT(DISTINCT CASE WHEN e.type = 'checkout_started' THEN f.visitor_id END) AS checkout_started,
      COUNT(DISTINCT CASE WHEN e.type = 'purchase' THEN f.visitor_id END) AS purchasers,
      COUNT(DISTINCT CASE WHEN e.type = 'purchase' THEN e.order_id END) AS orders,
      COALESCE(SUM(CASE WHEN e.type = 'purchase' THEN e.value END), 0) AS revenue,
      MAX(CASE WHEN e.type = 'purchase' THEN e.currency END) AS currency,
      MIN(f.ts) AS first_ts, MAX(f.ts) AS last_ts
    FROM first_exp f
    LEFT JOIN events e
      ON e.visitor_id = f.visitor_id AND e.experiment_id = f.experiment_id
     AND e.variant_id = f.variant_id AND e.type != 'exposure' AND e.ts >= f.ts
    GROUP BY 1, 2
  `, from, to);

  const goalRows = runQuery(`
    WITH first_exp AS (
      SELECT experiment_id, variant_id, visitor_id, MIN(ts) AS ts
      FROM events WHERE type = 'exposure' AND ts BETWEEN ? AND ? GROUP BY 1, 2, 3
    )
    SELECT f.experiment_id, f.variant_id, e.name, COUNT(DISTINCT f.visitor_id) AS visitors
    FROM first_exp f JOIN events e
      ON e.visitor_id = f.visitor_id AND e.experiment_id = f.experiment_id
     AND e.variant_id = f.variant_id AND e.type = 'goal' AND e.ts >= f.ts
    GROUP BY 1, 2, 3
  `, from, to);

  const byExp = new Map();
  for (const r of rows) {
    if (!byExp.has(r.experiment_id)) byExp.set(r.experiment_id, []);
    byExp.get(r.experiment_id).push(r);
  }

  const experiments = [];
  for (const [id, vs] of byExp) {
    vs.sort((a, b) => (a.variant_id === 'control' ? -1 : b.variant_id === 'control' ? 1 : a.variant_id.localeCompare(b.variant_id)));
    const control = vs[0];
    const variants = vs.map((v, i) => {
      const goals = {};
      goalRows.filter((g) => g.experiment_id === id && g.variant_id === v.variant_id).forEach((g) => { goals[g.name] = g.visitors; });
      const out = {
        id: v.variant_id, isControl: i === 0,
        visitors: v.visitors, addToCart: v.add_to_cart, checkoutStarted: v.checkout_started,
        purchasers: v.purchasers, orders: v.orders, revenue: v.revenue, currency: v.currency,
        revenuePerVisitor: v.visitors ? v.revenue / v.visitors : 0,
        goals,
        conversion: stats.compareProportions({ n: control.visitors, x: control.purchasers }, { n: v.visitors, x: v.purchasers }),
        addToCartTest: stats.compareProportions({ n: control.visitors, x: control.add_to_cart }, { n: v.visitors, x: v.add_to_cart }),
      };
      return out;
    });
    const baseline = control.visitors ? control.purchasers / control.visitors : 0;
    experiments.push({
      id,
      firstSeen: Math.min(...vs.map((v) => v.first_ts)),
      lastSeen: Math.max(...vs.map((v) => v.last_ts)),
      totalVisitors: vs.reduce((a, v) => a + v.visitors, 0),
      srm: stats.sampleRatioMismatch(vs.map((v) => v.visitors), vs.map(() => 1)),
      requiredPerVariant: stats.sampleSizePerVariant(baseline, 0.1),
      variants,
    });
  }
  experiments.sort((a, b) => b.lastSeen - a.lastSeen);
  return { generatedAt: Date.now(), experiments };
}

// ---------- http ----------
const buckets = new Map(); // ip -> { n, reset }
function rateLimited(ip) {
  const now = Date.now();
  let b = buckets.get(ip);
  if (!b || now > b.reset) { b = { n: 0, reset: now + 60000 }; buckets.set(ip, b); }
  b.n++;
  if (buckets.size > 10000) buckets.clear();
  return b.n > 240;
}
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function cors(req, res) {
  const origin = req.headers.origin;
  if (ORIGINS.includes('*')) res.setHeader('Access-Control-Allow-Origin', '*');
  else if (origin && ORIGINS.includes(origin)) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}
function readBody(req, limit = 32768) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/collect') {
      cors(req, res);
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
      if (req.method !== 'POST') return json(res, 405, { error: 'method' });
      if (rateLimited(req.socket.remoteAddress || '')) return json(res, 429, { error: 'rate' });
      const body = JSON.parse((await readBody(req)) || '{}');
      const list = Array.isArray(body.events) ? body.events.slice(0, 50) : [];
      let stored = 0;
      for (const e of list) {
        const row = cleanEvent(e);
        if (row && insert.run(...row).changes) stored++;
      }
      return json(res, 202, { stored });
    }

    if (url.pathname === '/api/results') {
      const auth = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!TOKEN || !safeEqual(auth, TOKEN)) return json(res, 401, { error: 'unauthorized' });
      const from = Number(url.searchParams.get('from')) || 0;
      const to = Number(url.searchParams.get('to')) || Date.now();
      return json(res, 200, getResults({ from, to }));
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(path.join(__dirname, 'public', 'dashboard.html')));
    }
    if (url.pathname === '/healthz') return json(res, 200, { ok: true });
    json(res, 404, { error: 'not found' });
  } catch (e) {
    json(res, 400, { error: 'bad request' });
  }
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`A/B collector listening on :${PORT} (db: ${DB_PATH})`));
}

module.exports = { server, getResults, cleanEvent, db };
