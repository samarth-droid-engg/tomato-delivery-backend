// Walks one order through the whole system.
// Usage: node scripts/demo.js [baseUrl]     (server needs EVAL_MODE=true)
import { createHmac, randomUUID } from 'node:crypto';

const BASE = (process.argv[2] || process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const near = { lat: 28.6692, lng: 77.4538 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;

async function api(method, path, actor, body, headers = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(actor && { authorization: `Bearer ${actor.token}` }), ...(body && { 'content-type': 'application/json' }), ...headers },
    body: typeof body === 'string' ? body : body && JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data };
}

function check(label, res, expected) {
  const ok = res.status === expected;
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${res.status}  ${label}`);
  if (!ok) console.log('      ', JSON.stringify(res.data));
  return res.data;
}

check('health', await api('GET', '/health'), 200);
const actors = check('create test actors', await api('POST', '/api/eval/actors', null,
  { riders: 1, restaurants: 1, customers: 1, near, rider_capacity: 2 }), 200);
if (!actors?.riders) {
  console.log('Is EVAL_MODE=true set on the server?');
  process.exit(1);
}
const [rider] = actors.riders, [restaurant] = actors.restaurants, [customer] = actors.customers;
const ping = () => api('POST', `/api/riders/${rider.id}/location`, rider, near);
check('rider sends location', await ping(), 204);

const key = { 'idempotency-key': randomUUID() };
const body = { restaurant_id: restaurant.id, items: [{ name: 'Thali', qty: 2, price: 150 }], drop: { lat: 28.675, lng: 77.46 } };
const order = check('customer places order', await api('POST', '/api/orders', customer, body, key), 201);
check('same Idempotency-Key returns the same order', await api('POST', '/api/orders', customer, body, key), 200);
const status = (actor, value) => api('POST', `/api/orders/${order.id}/status`, actor, { status: value });
check('accept before payment is refused', await status(restaurant, 'ACCEPTED'), 409);

const raw = JSON.stringify({ id: `evt_${order.id}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
const pay = (secret) => {
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return api('POST', '/api/payments/webhook', null, raw, { 'x-signature': `t=${t},v1=${v1}` });
};
check('forged webhook is refused', await pay('wrong-secret'), 401);
check('signed webhook is accepted', await pay(SECRET), 200);
check('replayed webhook is refused', await pay(SECRET), 409);
check('restaurant accepts', await status(restaurant, 'ACCEPTED'), 200);
check('restaurant marks ready', await status(restaurant, 'READY'), 200);

let offer;
for (let i = 0; i < 20 && !offer; i++) {
  await sleep(500);
  offer = (await api('GET', `/api/riders/${rider.id}/offers`, rider)).data.offers?.[0];
  // Other online riders (from a simulator run) could win the offer; run this on a quiet server.
}
if (!offer) {
  console.log('FAIL  no offer reached the rider in 10 s. Is the worker running, and is no simulator running?');
  process.exit(1);
}
console.log('PASS       worker offered the order to the rider');
await ping();
check('rider accepts offer', await api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider), 200);

const ask = check('AI support answers', await api('POST', '/api/support/ask', customer,
  { question: 'Where is my order?', order_id: order.id }), 200);
console.log(`       source=${ask?.source}  "${ask?.answer}"`);

check('rider picks up', await status(rider, 'PICKED_UP'), 200);
check('rider delivers', await status(rider, 'DELIVERED'), 200);
check('illegal transition is refused', await status(rider, 'PICKED_UP'), 409);

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
