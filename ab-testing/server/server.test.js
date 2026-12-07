'use strict';
process.env.DB_PATH = ':memory:';
process.env.DASHBOARD_TOKEN = 'test-token';

const test = require('node:test');
const assert = require('node:assert/strict');
const { server } = require('./server');

let base;
test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const post = (events) =>
  fetch(`${base}/collect`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ events }) });
const results = (token = 'test-token') =>
  fetch(`${base}/api/results`, { headers: { Authorization: `Bearer ${token}` } });

const ev = (visitor, variant, type, extra = {}) => ({
  visitor_id: visitor, experiment_id: 'pdp_headline', variant_id: variant, type, url: '/products/x', ...extra,
});

test('rejects bad events, accepts good ones, dedupes exposure and order', async () => {
  const batch = [
    ev('v1', 'control', 'exposure'),
    ev('v1', 'control', 'exposure'),              // duplicate exposure
    ev('v1', 'control', 'purchase', { value: 100, currency: 'VND', order_id: 'o1' }),
    ev('v1', 'control', 'purchase', { value: 100, currency: 'VND', order_id: 'o1' }), // duplicate order
    { visitor_id: 'bad id!', experiment_id: 'e', variant_id: 'a', type: 'exposure' },  // invalid id
    ev('v2', 'b', 'bogus'),                       // invalid type
  ];
  const res = await post(batch);
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { stored: 2 });
});

test('CORS preflight is answered', async () => {
  const res = await fetch(`${base}/collect`, { method: 'OPTIONS' });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
});

test('results require the token', async () => {
  assert.equal((await results('nope')).status, 401);
  assert.equal((await fetch(`${base}/api/results`)).status, 401);
});

test('attribution + stats end to end', async () => {
  const events = [];
  // control: 200 visitors, 20 buy; variant b: 200 visitors, 40 buy
  for (let i = 0; i < 200; i++) {
    events.push(ev(`c${i}`, 'control', 'exposure'));
    events.push(ev(`b${i}`, 'b', 'exposure'));
    if (i < 20) events.push(ev(`c${i}`, 'control', 'purchase', { value: 50, currency: 'VND', order_id: `oc${i}` }));
    if (i < 40) events.push(ev(`b${i}`, 'b', 'purchase', { value: 50, currency: 'VND', order_id: `ob${i}` }));
  }
  // purchase from a visitor who was never exposed must not count
  events.push(ev('ghost', 'b', 'purchase', { value: 999, order_id: 'og' }));
  // goal
  events.push(ev('b0', 'b', 'goal', { name: 'cta_click' }));
  for (let i = 0; i < events.length; i += 50) await post(events.slice(i, i + 50));

  const data = await (await results()).json();
  const exp = data.experiments.find((e) => e.id === 'pdp_headline');
  const control = exp.variants.find((v) => v.id === 'control');
  const b = exp.variants.find((v) => v.id === 'b');

  assert.equal(control.isControl, true);
  assert.equal(control.visitors, 201);           // 200 + v1 from first test
  assert.equal(b.visitors, 200);
  assert.equal(b.purchasers, 40);                // ghost excluded
  assert.equal(b.revenue, 2000);
  assert.equal(b.goals.cta_click, 1);
  assert.ok(b.conversion.uplift > 0.5);          // ~ +95%
  assert.ok(b.conversion.pValue < 0.05);
  assert.ok(exp.requiredPerVariant > 0);
  assert.equal(exp.srm.mismatch, false);
});

test('dashboard HTML is served', async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /A\/B Testing Dashboard/);
});
