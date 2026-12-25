import { Worker } from 'bullmq';
import { redis } from '../redis.js';
import { query } from '../db.js';
import { config } from '../config.js';
import { dropOffline } from '../geo.js';
import { QUEUE } from './queue.js';
import { dispatch, expireOffer } from './engine.js';

/**
 * Safety net: if a job is lost (crash between DB commit and enqueue, Redis flush)
 * or no rider was free, Postgres still knows what is outstanding.
 */
async function sweep() {
  await dropOffline();
  const overdue = await query(`SELECT id FROM offers WHERE status = 'PENDING' AND expires_at <= now() LIMIT 500`);
  for (const { id } of overdue.rows) await expireOffer(id);
  const waiting = await query(
    `SELECT id FROM orders o WHERE status = 'READY' AND rider_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
     ORDER BY ready_at LIMIT 200`,
  );
  for (const { id } of waiting.rows) await dispatch(id);
}

export function startWorker(log) {
  const worker = new Worker(
    QUEUE,
    (job) => (job.name === 'expire' ? expireOffer(job.data.offerId) : dispatch(job.data.orderId)),
    { connection: redis.duplicate(), concurrency: config.workerConcurrency },
  );
  worker.on('failed', (job, err) => log.error({ err, job: job?.name }, 'job failed'));
  worker.on('error', (err) => log.error({ err }, 'worker error'));

  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    await sweep().catch((err) => log.error({ err }, 'sweep failed'));
    running = false;
  }, config.sweepMs);

  return async () => {
    clearInterval(timer);
    await worker.close();
  };
}
