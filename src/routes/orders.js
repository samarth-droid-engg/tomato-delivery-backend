import { allow } from '../auth.js';
import { fail } from '../errors.js';
import { createOrder, getOrder, changeStatus, view, TRANSITIONS } from '../orders.js';
import { verifySignature, processPayment } from '../payments.js';
import { ask, delayReport } from '../support.js';
import { surge } from '../dispatch/engine.js';
import { uuid, point, idParams, secured } from './schemas.js';

export default async function orders(app) {
  app.post('/api/orders', {
    preHandler: allow('customer'),
    schema: {
      tags: ['orders'], security: secured,
      headers: { type: 'object', required: ['idempotency-key'],
        properties: { 'idempotency-key': { type: 'string', minLength: 1, maxLength: 200 } } },
      body: {
        type: 'object', required: ['restaurant_id'],
        properties: {
          restaurant_id: uuid, drop: point, total: { type: 'number', minimum: 0, maximum: 1e7 },
          items: { type: 'array', maxItems: 100, items: { type: 'object', required: ['name', 'qty', 'price'],
            properties: { name: { type: 'string', maxLength: 200 }, qty: { type: 'integer', minimum: 1, maximum: 100 },
              price: { type: 'number', minimum: 0, maximum: 100000 } } } },
        },
      },
    },
  }, async (req, reply) => {
    const { order, replayed } = await createOrder(req.user, req.headers['idempotency-key'], req.body);
    if (replayed) reply.header('idempotent-replayed', 'true');
    return reply.code(replayed ? 200 : 201).send(view(order));
  });

  app.get('/api/orders/:id', {
    preHandler: allow(), schema: { tags: ['orders'], security: secured, params: idParams('id') },
  }, async (req) => view(await getOrder(req.params.id, req.user)));

  app.post('/api/orders/:id/status', {
    preHandler: allow(),
    schema: { tags: ['orders'], security: secured, params: idParams('id'),
      body: { type: 'object', required: ['status'], properties: { status: { enum: Object.keys(TRANSITIONS) } } } },
  }, async (req) => view(await changeStatus(req.params.id, req.user, req.body.status)));

  app.post('/api/support/ask', {
    preHandler: allow('customer', 'admin'),
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: { tags: ['support'], security: secured,
      body: { type: 'object', required: ['question'],
        properties: { question: { type: 'string', minLength: 1, maxLength: 500 }, order_id: uuid } } },
  }, async (req) => ask(req.user, req.body.question, req.body.order_id, req.log));

  app.get('/api/ops/delays', {
    preHandler: allow('admin'), schema: { tags: ['ops'], security: secured },
  }, () => delayReport());

  app.get('/api/ops/surge', {
    preHandler: allow('admin'),
    schema: { tags: ['ops'], security: secured, querystring: point },
  }, (req) => surge(req.query.lat, req.query.lng));

  // Encapsulated so only the webhook keeps the raw body for HMAC.
  app.register(async (hook) => {
    hook.removeContentTypeParser('application/json');
    hook.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => done(null, body));
    hook.post('/api/payments/webhook', {
      config: { rateLimit: false },
      schema: { tags: ['payments'], description: 'JSON body signed with X-Signature: t=<unix>,v1=<hmac>' },
    }, async (req) => {
      const raw = typeof req.body === 'string' ? req.body : '';
      verifySignature(req.headers['x-signature'], raw);
      let event;
      try { event = JSON.parse(raw); } catch { throw fail(400, 'VALIDATION_ERROR', 'Body is not JSON'); }
      const d = event?.data;
      if (typeof event?.id !== 'string' || event.type !== 'payment.succeeded' ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(d?.order_id ?? '') || typeof d.amount !== 'number') {
        throw fail(400, 'VALIDATION_ERROR', 'Unexpected event shape');
      }
      await processPayment(event);
      return { received: true };
    });
  });
}
