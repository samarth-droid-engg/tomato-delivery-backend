import { Queue } from 'bullmq';
import { redis } from '../redis.js';
import { config } from '../config.js';

export const QUEUE = 'dispatch';
export const queue = new Queue(QUEUE, {
  connection: redis,
  defaultJobOptions: { removeOnComplete: true, removeOnFail: 1000, attempts: 3, backoff: { type: 'fixed', delay: 500 } },
});

export const enqueueDispatch = (orderId) => queue.add('dispatch', { orderId });
export const enqueueExpiry = (offerId) => queue.add('expire', { offerId }, { delay: config.offerTtlMs + 50 });
