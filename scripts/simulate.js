// Load test against a running server with EVAL_MODE=true.
// node scripts/simulate.js   (BASE_URL, ORDERS, RIDERS, IGNORE_RATE, DURATION_SEC)
import { createHmac, randomUUID } from 'node:crypto';

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const ORDERS = Number(process.env.ORDERS || 300);
const RIDERS = Number(process.env.RIDERS || 100);
const IGNORE = Number(process.env.IGNORE_RATE || 0.1);
const DURATION = Number(process.env.DURATION_SEC || 120);
const SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const near = { lat: 28.6692, lng: 77.4538 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (a) => a[Math.floor(Math.random() * a.length)];
const jitter = () => ({ lat: near.lat + (Math.random() - 0.5) * 0.03, lng: near.lng + (Math.random() - 0.5) * 0.03 });

async function api(path, { token, body, headers = {}, raw } = {}) {
  const res = await fetch(BASE + path, {
    method: body || raw ? 'POST' : 'GET',
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...((body || raw) && { 'content-type': 'application/json' }), ...headers },
    body: raw ?? (body && JSON.stringify(body)),
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

const actors = (await api('/api/eval/actors', { body: { riders: RIDERS, restaurants: 10, customers: 50, near, rider_capacity: 2 } })).data;
const restaurants = new Map(actors.restaurants.map((r) => [r.id, r]));
const orders = new Map(); // id -> {restaurant, riders:Set, delivered}
const held = new Map(actors.riders.map((r) => [r.id, new Set()]));
let maxHeld = 0, errors = 0, done = false;

const ping = (r) => api(`/api/riders/${r.id}/location`, { token: r.token, body: jitter() });
await Promise.all(actors.riders.map(ping));

async function riderLoop(r) {
  let lastPing = 0;
  while (!done) {
    if (Date.now() - lastPing > 5000) { await ping(r); lastPing = Date.now(); }
    const { data } = await api(`/api/riders/${r.id}/offers`, { token: r.token });
    for (const offer of data.offers) {
      if (Math.random() < IGNORE) continue;
      const res = await api(`/api/riders/${r.id}/offers/${offer.offer_id}/accept`, { token: r.token, body: {} });
      if (res.status !== 200) continue;
      orders.get(offer.order_id).riders.add(r.id);
      held.get(r.id).add(offer.order_id);
      maxHeld = Math.max(maxHeld, held.get(r.id).size);
      deliver(r, offer.order_id).catch(() => errors++);
    }
    await sleep(1000);
  }
}

async function deliver(r, id) {
  for (const status of ['PICKED_UP', 'DELIVERED']) {
    await sleep(3000 + Math.random() * 5000);
    if (status === 'DELIVERED') held.get(r.id).delete(id); // before the call, so a new accept is not miscounted
    const res = await api(`/api/orders/${id}/status`, { token: r.token, body: { status } });
    if (res.status !== 200) errors++;
  }
  orders.get(id).delivered = true;
}

async function placeOrder() {
  const restaurant = rnd(actors.restaurants);
  const customer = rnd(actors.customers);
  const res = await api('/api/orders', { token: customer.token, headers: { 'idempotency-key': randomUUID() },
    body: { restaurant_id: restaurant.id, items: [{ name: 'Thali', qty: 1, price: 180 }], drop: jitter() } });
  if (res.status !== 201) return errors++;
  const { id, total } = res.data;
  orders.set(id, { restaurant: restaurants.get(restaurant.id), riders: new Set(), delivered: false });
  const t = Math.floor(Date.now() / 1000);
  const raw = JSON.stringify({ id: `evt_${id}`, type: 'payment.succeeded', data: { order_id: id, amount: total } });
  const sig = createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
  await api('/api/payments/webhook', { raw, headers: { 'x-signature': `t=${t},v1=${sig}` } });
  for (const status of ['ACCEPTED', 'READY']) {
    const s = await api(`/api/orders/${id}/status`, { token: restaurant.token, body: { status } });
    if (s.status !== 200) errors++;
  }
}

const loops = actors.riders.map((r) => riderLoop(r).catch(() => errors++));
const placing = [];
for (let i = 0; i < ORDERS; i++) { placing.push(placeOrder().catch(() => errors++)); await sleep((DURATION * 1000) / ORDERS); }
await Promise.all(placing);

const deadline = Date.now() + 180_000;
while (Date.now() < deadline && [...orders.values()].some((o) => !o.delivered)) await sleep(2000);
done = true;
await Promise.all(loops);

const all = [...orders.values()];
const report = {
  orders: all.length,
  delivered: all.filter((o) => o.delivered).length,
  double_assigned: all.filter((o) => o.riders.size > 1).length,
  max_orders_held_by_a_rider: maxHeld,
  errors,
};
console.log(report);
process.exit(report.double_assigned || maxHeld > 2 || errors || report.delivered !== ORDERS ? 1 : 0);
