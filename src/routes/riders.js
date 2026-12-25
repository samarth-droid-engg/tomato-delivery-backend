import { allow } from '../auth.js';
import { fail } from '../errors.js';
import { query } from '../db.js';
import { ping, position } from '../geo.js';
import { subscribe } from '../redis.js';
import { acceptOffer } from '../dispatch/engine.js';
import { getOrder, view } from '../orders.js';
import { etaSeconds } from '../eta.js';
import { point, idParams, secured } from './schemas.js';

const self = async (req) => {
  if (req.user.id !== req.params.id) throw fail(403, 'FORBIDDEN', 'You can only act as yourself');
};
const TERMINAL = ['DELIVERED', 'CANCELLED'];

export default async function riders(app) {
  const guard = [allow('rider'), self];

  app.post('/api/riders/:id/location', {
    preHandler: guard, config: { rateLimit: false },
    schema: { tags: ['riders'], security: secured, params: idParams('id'), body: point },
  }, async (req, reply) => {
    await ping(req.params.id, req.body.lat, req.body.lng);
    return reply.code(204).send();
  });

  app.get('/api/riders/:id/offers', {
    preHandler: guard, config: { rateLimit: false },
    schema: { tags: ['riders'], security: secured, params: idParams('id') },
  }, async (req) => {
    const { rows } = await query(
      `SELECT id AS offer_id, order_id, expires_at FROM offers
        WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > now() ORDER BY created_at`,
      [req.params.id],
    );
    return { offers: rows };
  });

  app.post('/api/riders/:id/offers/:offerId/accept', {
    preHandler: guard, config: { rateLimit: false },
    schema: { tags: ['riders'], security: secured, params: idParams('id', 'offerId') },
  }, async (req) => view(await acceptOffer(req.params.offerId, req.params.id)));

  app.get('/api/orders/:id/track', {
    preHandler: allow('customer', 'admin'),
    schema: { tags: ['tracking'], security: secured, params: idParams('id'),
      description: 'Server-Sent Events. Browsers may pass the JWT as ?token=',
      querystring: { type: 'object', properties: { token: { type: 'string' } } } },
  }, async (req, reply) => {
    let order = await getOrder(req.params.id, req.user);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive', 'x-accel-buffering': 'no', 'access-control-allow-origin': '*',
    });

    let closed = false;
    let riderId = null;
    let offRider = () => {};
    const send = (event, data) => !closed && res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

    const onLocation = async (loc) =>
      send('location', { lat: loc.lat, lng: loc.lng, at: loc.at, eta_seconds: await etaSeconds(order, loc) });

    const follow = async () => {
      if (!order.rider_id || riderId === order.rider_id) return;
      riderId = order.rider_id;
      offRider();
      offRider = await subscribe(`rider:${riderId}`, (l) => onLocation(l).catch((err) => req.log.warn({ err })));
      if (closed) offRider();
    };

    const refresh = async (event) => {
      order = await getOrder(order.id, req.user);
      await follow();
      send(event, {
        order_id: order.id, status: order.status, paid: order.paid, rider_id: order.rider_id,
        location: order.rider_id ? await position(order.rider_id) : null, eta_seconds: await etaSeconds(order),
      });
      if (TERMINAL.includes(order.status)) res.end();
    };

    const offOrder = await subscribe(`order:${order.id}`, () => refresh('status').catch((err) => req.log.warn({ err })));
    const beat = setInterval(() => res.write(': ping\n\n'), 15_000);
    const cleanup = () => { closed = true; clearInterval(beat); offOrder(); offRider(); };
    res.on('close', cleanup);
    if (res.destroyed) return cleanup();
    await refresh('snapshot').catch((err) => { req.log.error({ err }); res.end(); });
  });
}
