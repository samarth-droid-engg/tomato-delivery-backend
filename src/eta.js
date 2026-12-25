import { one } from './db.js';
import { position, distanceKm } from './geo.js';

const SPEED_KMH = 20;
const ROAD_FACTOR = 1.3; // straight line -> road distance
const PREP_SEC = 15 * 60;
const travel = (a, b) => (distanceKm(a, b) * ROAD_FACTOR * 3600) / SPEED_KMH;

export async function etaSeconds(order, riderPos) {
  if (order.status === 'DELIVERED') return 0;
  if (order.status === 'CANCELLED') return null;
  const r = await one('SELECT lat, lng FROM users WHERE id = $1', [order.restaurant_id]);
  const drop = { lat: order.drop_lat, lng: order.drop_lng };
  const rider = riderPos ?? (order.rider_id ? await position(order.rider_id) : null);
  if (order.status === 'PICKED_UP') return Math.round(travel(rider ?? r, drop));

  const since = order.accepted_at ? (Date.now() - order.accepted_at.getTime()) / 1000 : 0;
  const prepLeft = order.status === 'READY' ? 0 : Math.max(PREP_SEC - since, 60);
  const toRestaurant = rider ? travel(rider, r) : 5 * 60;
  return Math.round(Math.max(prepLeft, toRestaurant) + travel(r, drop));
}
