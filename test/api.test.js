import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

// Tests wipe their data, so they get their own database and Redis DB. A running app
// (and its worker) cannot interfere, and DATABASE_URL / REDIS_URL are never touched.
const testDb = new URL(process.env.TEST_DATABASE_URL || 'postgres://tomato:tomato@localhost:5432/tomato_test');
process.env.DATABASE_URL = testDb.href;
process.env.REDIS_URL = process.env.TEST_REDIS_URL || 'redis://localhost:6379/15';
const admin = new pg.Client({ connectionString: Object.assign(new URL(testDb), { pathname: '/postgres' }).href });
await admin.connect();
await admin.query(`CREATE DATABASE "${testDb.pathname.slice(1)}"`).catch((err) => {
  if (err.code !== '42P04') throw err; // already exists
});
await admin.end();
process.env.EVAL_MODE = 'true';
process.env.OFFER_TTL_MS = '1500';
const { buildApp } = await import('../src/app.js');
const { migrate, pool, one, query } = await import('../src/db.js');
const { redis, closeRedis } = await import('../src/redis.js');
const { dispatch, acceptOffer, expireOffer } = await import('../src/dispatch/engine.js');
const { queue } = await import('../src/dispatch/queue.js');
const { sign } = await import('../src/payments.js');
const { isGrounded } = await import('../src/support.js');

let app;
const near = { lat: 28.6692, lng: 77.4538 };
const auth = (a) => ({ authorization: `Bearer ${a.token}` });
const call = async (method, url, actor, payload, headers = {}) => {
  const r = await app.inject({ method, url, payload, headers: { ...(actor && auth(actor)), ...headers } });
  return { status: r.statusCode, body: r.body ? r.json() : null };
};

// No worker is started: tests drive dispatch directly so races are deliberate.
before(async () => {
  await migrate();
  await query('TRUNCATE payment_events, offers, orders, users');
  await redis.flushdb();
  app = await buildApp({ logger: false });
});
after(async () => { await app.close(); await queue.close(); await pool.end(); await closeRedis(); });

async function world(riders = 3, capacity = 2) {
  await redis.del('riders:geo', 'riders:seen');
  const { body } = await call('POST', '/api/eval/actors', null,
    { riders, restaurants: 1, customers: 2, near, rider_capacity: capacity });
  for (const r of body.riders) assert.equal((await call('POST', `/api/riders/${r.id}/location`, r, near)).status, 204);
  return { riders: body.riders, restaurant: body.restaurants[0], customer: body.customers[0], other: body.customers[1] };
}
const place = (w, key = randomUUID(), total = 100) =>
  call('POST', '/api/orders', w.customer, { restaurant_id: w.restaurant.id, total }, { 'idempotency-key': key });
const pay = (orderId, { id = randomUUID(), amount = 100, t = Math.floor(Date.now() / 1000), secret } = {}) => {
  const raw = JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  return call('POST', '/api/payments/webhook', null, raw,
    { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${sign(t, raw, secret)}` });
};
const setStatus = (id, actor, status) => call('POST', `/api/orders/${id}/status`, actor, { status });
async function ready(w) {
  const { body } = await place(w);
  await pay(body.id);
  await setStatus(body.id, w.restaurant, 'ACCEPTED');
  assert.equal((await setStatus(body.id, w.restaurant, 'READY')).status, 200);
  return body.id;
}
const pending = async () => (await query(`SELECT * FROM offers WHERE status = 'PENDING'`)).rows;
const reset = () => query('TRUNCATE payment_events, offers, orders');

test('concurrent creates with one Idempotency-Key make one order', async () => {
  const w = await world(0);
  const results = await Promise.all(Array.from({ length: 10 }, () => place(w, 'same-key')));
  assert.equal(new Set(results.map((r) => r.body.id)).size, 1);
  assert.equal(results.filter((r) => r.status === 201).length, 1);
  assert.equal((await place(w, 'same-key', 999)).status, 422);
});

test('state machine, payment gate, roles and ownership', async () => {
  const w = await world(0);
  const { body: o } = await place(w);
  assert.equal((await setStatus(o.id, w.restaurant, 'ACCEPTED')).body.error.code, 'PAYMENT_REQUIRED');
  assert.equal((await setStatus(o.id, w.restaurant, 'READY')).status, 409);
  assert.equal((await setStatus(o.id, w.customer, 'ACCEPTED')).status, 403);
  assert.equal((await call('GET', `/api/orders/${o.id}`, w.other)).status, 404);
  assert.equal((await call('GET', `/api/orders/${o.id}`)).status, 401);
});

test('forged, stale, wrong-amount and replayed webhooks are rejected', async () => {
  const w = await world(0);
  const { body: o } = await place(w);
  assert.equal((await pay(o.id, { secret: 'wrong' })).status, 401);
  assert.equal((await pay(o.id, { t: 1000 })).status, 401);
  assert.equal((await pay(o.id, { amount: 1 })).status, 422);
  assert.equal((await pay(o.id, { id: 'evt_1' })).status, 200);
  assert.equal((await pay(o.id, { id: 'evt_1' })).status, 409);
});

test('40 parallel dispatches of one order make one offer', async () => {
  await reset();
  const w = await world(5);
  const id = await ready(w);
  await Promise.all(Array.from({ length: 40 }, () => dispatch(id)));
  assert.equal((await pending()).length, 1);
});

test('parallel dispatch never exceeds rider capacity', async () => {
  await reset();
  const w = await world(2, 2);
  const ids = [];
  for (let i = 0; i < 12; i++) ids.push(await ready(w));
  await Promise.all(ids.flatMap((id) => [dispatch(id), dispatch(id)]));
  const offers = await pending();
  assert.equal(offers.length, 4);
  for (const r of w.riders) assert.equal(offers.filter((f) => f.rider_id === r.id).length, 2);
});

test('late accept is refused and the order moves to the next rider', async () => {
  await reset();
  const w = await world(2, 1);
  const id = await ready(w);
  await dispatch(id);
  const [first] = await pending();
  await new Promise((r) => setTimeout(r, 1700));
  await assert.rejects(acceptOffer(first.id, first.rider_id), { code: 'OFFER_EXPIRED' });
  await dispatch(id);
  const [second] = await pending();
  assert.notEqual(second.rider_id, first.rider_id);
  assert.equal((await one('SELECT load FROM users WHERE id = $1', [first.rider_id])).load, 0);
});

test('accept racing expiry leaves a consistent state', async () => {
  await reset();
  const w = await world(1, 1);
  const id = await ready(w);
  await dispatch(id);
  const [offer] = await pending();
  await Promise.allSettled([acceptOffer(offer.id, offer.rider_id), acceptOffer(offer.id, offer.rider_id), expireOffer(offer.id)]);
  assert.equal((await one('SELECT rider_id FROM orders WHERE id = $1', [id])).rider_id, offer.rider_id);
  assert.equal((await one('SELECT load FROM users WHERE id = $1', [offer.rider_id])).load, 1);
});

test('cancelling a READY order frees the reserved slot', async () => {
  await reset();
  const w = await world(1, 1);
  const id = await ready(w);
  await dispatch(id);
  const [offer] = await pending();
  const admin = { token: (await import('../src/auth.js')).issueToken({ id: randomUUID(), role: 'admin' }) };
  assert.equal((await setStatus(id, admin, 'CANCELLED')).status, 200);
  assert.equal((await one('SELECT load FROM users WHERE id = $1', [offer.rider_id])).load, 0);
});

test('support reports the real status and blocks invented ones', async () => {
  const w = await world(0);
  const { body: o } = await place(w);
  const r = await call('POST', '/api/support/ask', w.customer, { question: 'where is my order?', order_id: o.id });
  assert.equal(r.body.status, 'PLACED');
  assert.match(r.body.answer, /PLACED/);
  assert.equal(isGrounded('It was delivered.', { status: 'PLACED' }), false);
  assert.equal((await call('POST', '/api/support/ask', w.other, { question: 'x', order_id: o.id })).status, 404);
});

test('batching: a second order on the same route goes to the same rider', async () => {
  await reset();
  const w = await world(3, 2);
  const first = await ready(w);
  await dispatch(first);
  const [offer] = await pending();
  await acceptOffer(offer.id, offer.rider_id);
  const second = await ready(w);
  await dispatch(second);
  const [next] = await pending();
  assert.equal(next.rider_id, offer.rider_id);
});

test('login is rate limited', async () => {
  const codes = [];
  for (let i = 0; i < 25; i++) {
    codes.push((await call('POST', '/api/auth/login', null, { email: 'no@x.com', password: 'wrongpass' })).status);
  }
  assert.ok(codes.includes(429));
});

test('LLM path does a tool call and rejects an invented status', async () => {
  const { config } = await import('../src/config.js');
  const w = await world(0);
  const { body: o } = await place(w);
  const realFetch = globalThis.fetch;
  let reply = 'Your order is PLACED.';
  globalThis.fetch = async (url, init) => {
    const forced = typeof JSON.parse(init.body).tool_choice === 'object';
    const message = forced
      ? { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_order', arguments: '{}' } }] }
      : { role: 'assistant', content: reply };
    return new Response(JSON.stringify({ choices: [{ message }] }));
  };
  Object.assign(config.llm, { baseUrl: 'http://llm.test', apiKey: 'k', model: 'm' });
  const ask = () => call('POST', '/api/support/ask', w.customer, { question: 'where is it?', order_id: o.id });
  try {
    assert.equal((await ask()).body.source, 'llm');
    reply = 'Good news, it was delivered!';
    assert.equal((await ask()).body.source, 'template');
  } finally {
    globalThis.fetch = realFetch;
    config.llm.apiKey = undefined;
  }
});

test('behind two proxies, the limit follows the client IP, not the edge IP', async () => {
  process.env.TRUST_PROXY = 'true';
  const proxied = await buildApp({ logger: false });
  const codes = [];
  for (let i = 0; i < 25; i++) {
    const res = await proxied.inject({ method: 'POST', url: '/api/auth/login',
      payload: { email: 'no@x.com', password: 'wrongpass' },
      remoteAddress: `10.0.0.${i}`, // the proxy connection changes every time
      headers: { 'x-forwarded-for': '203.0.113.7' } });
    codes.push(res.statusCode);
  }
  await proxied.close();
  delete process.env.TRUST_PROXY;
  assert.ok(codes.includes(429));
});
