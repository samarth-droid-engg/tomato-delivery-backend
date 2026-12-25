import { Redis } from 'ioredis';
import { config } from './config.js';

const opts = { maxRetriesPerRequest: null }; // required by BullMQ
export const redis = new Redis(config.redisUrl, opts);
const sub = new Redis(config.redisUrl, opts);

// One Redis subscriber per process, fanned out to local SSE clients.
const listeners = new Map();
sub.on('message', (channel, msg) => listeners.get(channel)?.forEach((fn) => fn(JSON.parse(msg))));

export const publish = (channel, data) => redis.publish(channel, JSON.stringify(data));

export async function subscribe(channel, fn) {
  if (!listeners.has(channel)) listeners.set(channel, new Set());
  listeners.get(channel).add(fn);
  await sub.subscribe(channel);
  return () => {
    const set = listeners.get(channel);
    set?.delete(fn);
    if (set && !set.size) {
      listeners.delete(channel);
      sub.unsubscribe(channel).catch(() => {});
    }
  };
}

export async function closeRedis() {
  sub.disconnect();
  redis.disconnect();
}
