import { createHash } from 'node:crypto';
import { tx, one } from './db.js';
import { fail } from './errors.js';
import { announce } from './dispatch/engine.js';
import { enqueueDispatch } from './dispatch/queue.js';

// next status -> { from: allowed current statuses, roles: who may do it }
export const TRANSITIONS = {
  ACCEPTED: { from: ['PLACED'], roles: ['restaurant', 'admin'] },
  READY: { from: ['ACCEPTED'], roles: ['restaurant', 'admin'] },
  PICKED_UP: { from: ['READY'], roles: ['rider', 'admin'] },
  DELIVERED: { from: ['PICKED_UP'], roles: ['rider', 'admin'] },
  CANCELLED: { from: ['PLACED', 'ACCEPTED', 'READY'], roles: ['customer', 'restaurant', 'admin'] },
};
const CANCEL_FROM = { customer: ['PLACED'], restaurant: ['PLACED', 'ACCEPTED'], admin: ['PLACED', 'ACCEPTED', 'READY'] };
const STAMP = { ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at' };

export const view = (o) => ({
  id: o.id, status: o.status, total: Number(o.total), paid: o.paid,
  customer_id: o.customer_id, restaurant_id: o.restaurant_id, rider_id: o.rider_id,
  items: o.items, drop: { lat: o.drop_lat, lng: o.drop_lng }, created_at: o.created_at,
});

export function assertCanSee(order, user) {
  const owns = user.role === 'admin' || [order.customer_id, order.restaurant_id, order.rider_id].includes(user.id);
  // 404, not 403: do not reveal that someone else's order exists.
  if (!order || !owns) throw fail(404, 'ORDER_NOT_FOUND', 'Order not found');
}

export async function getOrder(id, user) {
  const order = await one('SELECT * FROM orders WHERE id = $1', [id]);
  if (!order) throw fail(404, 'ORDER_NOT_FOUND', 'Order not found');
  assertCanSee(order, user);
  return order;
}

export async function createOrder(user, key, body) {
  const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const restaurant = await one(`SELECT id, lat, lng FROM users WHERE id = $1 AND role = 'restaurant'`, [body.restaurant_id]);
  if (!restaurant) throw fail(422, 'UNKNOWN_RESTAURANT', 'No such restaurant');

  const items = body.items ?? [];
  const total = items.length
    ? items.reduce((sum, i) => sum + Math.round(i.price * 100) * i.qty, 0) / 100
    : body.total;
  if (total === undefined) throw fail(400, 'VALIDATION_ERROR', 'Provide items or total');
  const drop = body.drop ?? { lat: restaurant.lat + 0.01, lng: restaurant.lng + 0.01 };

  // The unique constraint settles concurrent duplicates; no check-then-insert race.
  const created = await one(
    `INSERT INTO orders (customer_id, restaurant_id, items, total, drop_lat, drop_lng, idempotency_key, request_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING *`,
    [user.id, restaurant.id, JSON.stringify(items), total, drop.lat, drop.lng, key, hash],
  );
  if (created) return { order: created, replayed: false };

  const existing = await one('SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2', [user.id, key]);
  if (existing.request_hash !== hash) {
    throw fail(422, 'IDEMPOTENCY_KEY_REUSED', 'This key was used with a different request body');
  }
  return { order: existing, replayed: true };
}

export async function changeStatus(orderId, user, next) {
  const rule = TRANSITIONS[next];
  const order = await tx(async (c) => {
    const o = await one('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId], c);
    if (!o) throw fail(404, 'ORDER_NOT_FOUND', 'Order not found');
    assertCanSee(o, user);
    if (!rule.roles.includes(user.role)) throw fail(403, 'FORBIDDEN', `A ${user.role} cannot set ${next}`);
    const allowed = next === 'CANCELLED' ? CANCEL_FROM[user.role] : rule.from;
    if (!allowed.includes(o.status)) {
      throw fail(409, 'ILLEGAL_TRANSITION', `Cannot move ${o.status} to ${next}`, { from: o.status, to: next });
    }
    if (next === 'ACCEPTED' && !o.paid) throw fail(409, 'PAYMENT_REQUIRED', 'Payment has not succeeded yet');
    if (next === 'PICKED_UP' && !o.rider_id) throw fail(409, 'NO_RIDER', 'No rider assigned yet');

    if (next === 'DELIVERED') {
      await c.query('UPDATE users SET load = load - 1 WHERE id = $1', [o.rider_id]);
    }
    if (next === 'CANCELLED') {
      // Free whichever slot this order holds: a pending offer or an accepted one.
      const held = await c.query(
        `UPDATE offers SET status = 'CANCELLED' WHERE order_id = $1 AND status IN ('PENDING','ACCEPTED') RETURNING rider_id`,
        [o.id],
      );
      for (const h of held.rows) await c.query('UPDATE users SET load = load - 1 WHERE id = $1', [h.rider_id]);
    }
    const stamp = STAMP[next] ? `, ${STAMP[next]} = now()` : '';
    return one(`UPDATE orders SET status = $2${stamp} WHERE id = $1 RETURNING *`, [o.id, next], c);
  });

  // Side effects only after commit.
  if (next === 'READY') await enqueueDispatch(order.id);
  await announce(order.id, { type: 'status', status: order.status, rider_id: order.rider_id });
  return order;
}
