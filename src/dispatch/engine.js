/**
 * All assignment state changes live here.
 * Lock order is always: order -> offer -> rider. Keeping one order prevents deadlocks.
 */
import { tx, one, query } from '../db.js';
import { nearby, distanceKm } from '../geo.js';
import { publish } from '../redis.js';
import { config } from '../config.js';
import { fail } from '../errors.js';
import { enqueueDispatch, enqueueExpiry } from './queue.js';

export const announce = (orderId, extra) => publish(`order:${orderId}`, extra);

/** Riders already carrying an order that can share a route with this one. */
async function batchable(order, riderIds) {
  if (!riderIds.length) return new Set();
  const { rows } = await query(
    `SELECT rider_id, drop_lat, drop_lng FROM orders
      WHERE rider_id = ANY($1::uuid[]) AND restaurant_id = $2 AND status IN ('ACCEPTED','READY')`,
    [riderIds, order.restaurant_id],
  );
  const drop = { lat: order.drop_lat, lng: order.drop_lng };
  return new Set(
    rows.filter((r) => distanceKm(drop, { lat: r.drop_lat, lng: r.drop_lng }) <= 2).map((r) => r.rider_id),
  );
}

export async function surge(lat, lng) {
  const { n } = await one(`SELECT count(*)::int AS n FROM orders WHERE status = 'READY' AND rider_id IS NULL`);
  const riders = await nearby(lat, lng, config.radiusKm);
  const free = riders.length
    ? (await one('SELECT count(*)::int AS n FROM users WHERE id = ANY($1::uuid[]) AND load < capacity', [riders.map((r) => r.id)])).n
    : 0;
  return { waiting_orders: n, free_riders: free, surging: n > free };
}

/** Batch partners first, then idle riders by distance, then other part-loaded riders. */
async function candidates(order) {
  const r = await one('SELECT lat, lng FROM users WHERE id = $1', [order.restaurant_id]);
  const radius = (await surge(r.lat, r.lng)).surging ? config.radiusKm * 1.6 : config.radiusKm;
  const near = await nearby(r.lat, r.lng, radius);
  if (!near.length) return [];
  const ids = near.map((n) => n.id);
  const { rows } = await query(
    `SELECT u.id, u.load FROM users u
      WHERE u.id = ANY($1::uuid[]) AND u.role = 'rider' AND u.load < u.capacity
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = $2 AND f.rider_id = u.id
                        AND f.created_at > now() - make_interval(secs => $3))`,
    [ids, order.id, config.reofferCooldownSec],
  );
  const load = new Map(rows.map((x) => [x.id, x.load]));
  const batch = await batchable(order, rows.filter((x) => x.load > 0).map((x) => x.id));
  const tier = (id) => (batch.has(id) ? 0 : load.get(id) === 0 ? 1 : 2);
  return ids.filter((id) => load.has(id)).sort((a, b) => tier(a) - tier(b)); // stable: keeps distance order
}

/** Offer a READY order to the best rider. Safe to call any number of times, concurrently. */
export async function dispatch(orderId) {
  const order = await one(`SELECT * FROM orders WHERE id = $1 AND status = 'READY' AND rider_id IS NULL`, [orderId]);
  if (!order) return null;

  for (const riderId of await candidates(order)) {
    const result = await tx(async (c) => {
      const o = await one('SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE', [orderId], c);
      if (o.status !== 'READY' || o.rider_id) return { done: true };
      if (await one(`SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId], c)) return { done: true };
      // Atomic capacity reservation. A concurrent dispatcher re-checks the row after our commit.
      const reserved = await c.query('UPDATE users SET load = load + 1 WHERE id = $1 AND load < capacity', [riderId]);
      if (!reserved.rowCount) return null;
      const offer = await one(
        `INSERT INTO offers (order_id, rider_id, expires_at)
         VALUES ($1, $2, clock_timestamp() + make_interval(secs => $3)) RETURNING id`,
        [orderId, riderId, config.offerTtlMs / 1000], c,
      );
      return { offer };
    });
    if (result?.done) return null;
    if (result) {
      await enqueueExpiry(result.offer.id);
      return result.offer.id;
    }
  }
  return null; // nobody free: the sweeper retries
}

const release = (c, riderId) => c.query('UPDATE users SET load = load - 1 WHERE id = $1', [riderId]);

async function lockOffer(c, offerId) {
  const ref = await one('SELECT order_id FROM offers WHERE id = $1', [offerId], c);
  if (!ref) return {};
  const order = await one('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [ref.order_id], c);
  // clock_timestamp(), not now(): now() is frozen at BEGIN, before any lock wait.
  const offer = await one(
    'SELECT *, expires_at <= clock_timestamp() AS overdue FROM offers WHERE id = $1 FOR UPDATE', [offerId], c,
  );
  return { order, offer };
}

async function markExpired(c, offer) {
  await c.query(`UPDATE offers SET status = 'EXPIRED' WHERE id = $1`, [offer.id]);
  await release(c, offer.rider_id);
}

export async function expireOffer(offerId) {
  const orderId = await tx(async (c) => {
    const { offer } = await lockOffer(c, offerId);
    if (!offer || offer.status !== 'PENDING' || !offer.overdue) return null;
    await markExpired(c, offer);
    return offer.order_id;
  });
  if (orderId) await enqueueDispatch(orderId);
}

export async function acceptOffer(offerId, riderId) {
  const out = await tx(async (c) => {
    const { order, offer } = await lockOffer(c, offerId);
    if (!offer || offer.rider_id !== riderId) throw fail(404, 'OFFER_NOT_FOUND', 'Offer not found');
    if (offer.status === 'ACCEPTED') return { order }; // client retry
    if (offer.status !== 'PENDING') throw fail(409, 'OFFER_EXPIRED', 'Offer is no longer open');
    if (offer.overdue) {
      await markExpired(c, offer);
      return { late: offer.order_id }; // return, don't throw, so the expiry commits
    }
    await c.query(`UPDATE offers SET status = 'ACCEPTED' WHERE id = $1`, [offerId]);
    const updated = await one(
      'UPDATE orders SET rider_id = $1, assigned_at = now() WHERE id = $2 AND rider_id IS NULL RETURNING *',
      [riderId, order.id], c,
    );
    if (!updated) throw fail(409, 'ALREADY_ASSIGNED', 'Order already has a rider');
    return { order: updated, fresh: true };
  });
  if (out.late) {
    await enqueueDispatch(out.late);
    throw fail(409, 'OFFER_EXPIRED', 'Accept arrived after the timeout');
  }
  if (out.fresh) await announce(out.order.id, { type: 'status', status: out.order.status, rider_id: riderId });
  return out.order;
}
