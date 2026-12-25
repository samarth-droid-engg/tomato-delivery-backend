import { redis } from './redis.js';
import { config } from './config.js';

const GEO = 'riders:geo';
const SEEN = 'riders:seen';

export async function ping(riderId, lat, lng) {
  const at = Date.now();
  // Hot path: one round trip, no Postgres.
  await redis
    .pipeline()
    .geoadd(GEO, lng, lat, riderId)
    .zadd(SEEN, at, riderId)
    .publish(`rider:${riderId}`, JSON.stringify({ lat, lng, at }))
    .exec();
}

export async function position(riderId) {
  const [pos] = await redis.geopos(GEO, riderId);
  return pos ? { lng: Number(pos[0]), lat: Number(pos[1]) } : null;
}

/** Online rider ids within radius, nearest first, as [{id, km}]. */
export async function nearby(lat, lng, radiusKm, limit = 200) {
  const hits = await redis.geosearch(GEO, 'FROMLONLAT', lng, lat, 'BYRADIUS', radiusKm, 'km', 'ASC', 'COUNT', limit, 'WITHDIST');
  if (!hits.length) return [];
  const seen = await redis.zmscore(SEEN, ...hits.map(([id]) => id));
  const cutoff = Date.now() - config.offlineAfterMs;
  return hits.filter((_, i) => Number(seen[i]) >= cutoff).map(([id, km]) => ({ id, km: Number(km) }));
}

export async function dropOffline() {
  const stale = await redis.zrangebyscore(SEEN, '-inf', `(${Date.now() - config.offlineAfterMs}`, 'LIMIT', 0, 1000);
  if (!stale.length) return 0;
  // Lua keeps a rider who pinged a millisecond ago from being removed.
  return redis.eval(
    `local n = 0
     for i = 2, #ARGV do
       local s = redis.call('ZSCORE', KEYS[1], ARGV[i])
       if s and tonumber(s) < tonumber(ARGV[1]) then
         redis.call('ZREM', KEYS[1], ARGV[i]); redis.call('ZREM', KEYS[2], ARGV[i]); n = n + 1
       end
     end
     return n`,
    2, SEEN, GEO, Date.now() - config.offlineAfterMs, ...stale,
  );
}

export function distanceKm(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
