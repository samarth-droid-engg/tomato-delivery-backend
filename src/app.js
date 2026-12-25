import Fastify from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import rateLimit from '@fastify/rate-limit';
import { config } from './config.js';
import { one } from './db.js';
import { redis } from './redis.js';
import { AppError } from './errors.js';
import { readToken } from './auth.js';
import accounts from './routes/accounts.js';
import orders from './routes/orders.js';
import riders from './routes/riders.js';

const body = (code, message, details) => ({ error: { code, message, ...(details && { details }) } });

export async function buildApp({ logger = true } = {}) {
  const app = Fastify({
    logger: logger && { level: process.env.LOG_LEVEL || 'warn', redact: ['req.headers.authorization'],
      serializers: { req: (r) => ({ method: r.method, url: r.url.split('?')[0] }) } },
    // TRUST_PROXY=true only where the edge overwrites X-Forwarded-For (Railway does);
    // elsewhere a client could spoof it, so trust a single hop.
    trustProxy: process.env.TRUST_PROXY === 'true' ? true : 1,
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) return reply.code(err.status).send(body(err.code, err.message, err.details));
    if (err.validation) return reply.code(400).send(body('VALIDATION_ERROR', err.message, err.validation));
    if (err.statusCode === 429) return reply.code(429).send(body('RATE_LIMITED', err.message));
    if (err.statusCode < 500) return reply.code(err.statusCode).send(body('BAD_REQUEST', err.message));
    req.log.error({ err });
    return reply.code(500).send(body('INTERNAL_ERROR', 'Something went wrong'));
  });
  app.setNotFoundHandler((req, reply) => reply.code(404).send(body('NOT_FOUND', 'No such route')));

  app.decorateRequest('user', null);
  app.addHook('onRequest', async (req) => { req.user = readToken(req); });
    app.addHook("onRequest", async (req) => {
      if (req.url !== "/api/auth/login") return;
      req.log.warn(
        {
          trust: process.env.TRUST_PROXY,
          ip: req.ip,
          socket: req.socket.remoteAddress,
          xff: req.headers["x-forwarded-for"],
          xreal: req.headers["x-real-ip"],
        },
        "IPDEBUG",
      );
    });

  await app.register(swagger, {
    openapi: { info: { title: 'Tomato Live API', version: '1.0.0' },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } } },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });
  // Keyed per user (falls back to IP). Generous by default so a load test from one machine passes.
  await app.register(rateLimit, {
    max: Number(process.env.RATE_LIMIT_MAX || 1200), timeWindow: '1 minute', redis,
    hook: 'preHandler', keyGenerator: (req) => req.user?.id ?? req.ip,
  });

  app.get('/health', { config: { rateLimit: false } }, async () => {
    await Promise.all([one('SELECT 1'), redis.ping()]);
    return { ok: true };
  });

  await app.register(accounts);
  await app.register(orders);
  await app.register(riders);
  return app;
}
