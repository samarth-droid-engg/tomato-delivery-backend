import { createHmac, timingSafeEqual } from 'node:crypto';
import { tx, one } from './db.js';
import { config } from './config.js';
import { fail } from './errors.js';
import { announce } from './dispatch/engine.js';

export const sign = (t, raw, secret = config.webhookSecret) =>
  createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');

export function verifySignature(header, raw) {
  const parts = Object.fromEntries(String(header ?? '').split(',').map((p) => p.trim().split('=')));
  if (!/^\d+$/.test(parts.t ?? '') || !/^[0-9a-f]{64}$/i.test(parts.v1 ?? '')) {
    throw fail(401, 'INVALID_SIGNATURE', 'Missing or malformed X-Signature');
  }
  if (!timingSafeEqual(Buffer.from(sign(parts.t, raw), 'hex'), Buffer.from(parts.v1, 'hex'))) {
    throw fail(401, 'INVALID_SIGNATURE', 'Signature mismatch');
  }
  if (Math.abs(Date.now() / 1000 - Number(parts.t)) > config.webhookToleranceSec) {
    throw fail(401, 'STALE_SIGNATURE', 'Timestamp outside tolerance');
  }
}

export async function processPayment(event) {
  const { order_id: orderId, amount } = event.data;
  await tx(async (c) => {
    const order = await one('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId], c);
    if (!order) throw fail(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (Math.round(amount * 100) !== Math.round(Number(order.total) * 100)) {
      throw fail(422, 'AMOUNT_MISMATCH', 'Amount does not match the order total');
    }
    // Recording the event and marking paid commit together or not at all.
    const fresh = await c.query(
      'INSERT INTO payment_events (id, order_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [event.id, orderId],
    );
    if (!fresh.rowCount) throw fail(409, 'DUPLICATE_EVENT', 'Event already processed');
    if (order.status === 'CANCELLED') return; // recorded; a real system would refund
    await c.query('UPDATE orders SET paid = true WHERE id = $1', [orderId]);
  });
  await announce(orderId, { type: 'payment', paid: true });
}
