const env = process.env;
const num = (v, d) => (v === undefined || v === '' ? d : Number(v));

export const config = {
  port: num(env.PORT, 3000),
  databaseUrl: env.DATABASE_URL || 'postgres://tomato:tomato@localhost:5432/tomato',
  redisUrl: env.REDIS_URL || 'redis://localhost:6379',
  jwtSecret: env.JWT_SECRET || 'dev-only-secret',
  webhookSecret: env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  webhookToleranceSec: 300,
  evalMode: env.EVAL_MODE === 'true',
  adminEmail: env.ADMIN_EMAIL,
  adminPassword: env.ADMIN_PASSWORD,
  offerTtlMs: num(env.OFFER_TTL_MS, 30_000),
  sweepMs: num(env.SWEEP_MS, 2_000),
  offlineAfterMs: num(env.OFFLINE_AFTER_MS, 60_000),
  radiusKm: num(env.DISPATCH_RADIUS_KM, 5),
  reofferCooldownSec: num(env.REOFFER_COOLDOWN_SEC, 120),
  workerConcurrency: num(env.WORKER_CONCURRENCY, 10),
  runWorker: env.RUN_WORKER !== 'false',
  llm: { baseUrl: env.LLM_BASE_URL, apiKey: env.LLM_API_KEY, model: env.LLM_MODEL },
};

// The placeholder in .env.example is public: anyone could sign an admin token with it.
if (env.NODE_ENV === 'production' && (!env.JWT_SECRET || env.JWT_SECRET === 'change-me-to-a-long-random-string')) {
  throw new Error('Set JWT_SECRET to a long random value');
}
