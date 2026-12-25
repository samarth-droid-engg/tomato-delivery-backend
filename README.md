# Tomato Live: order dispatch and live tracking backend

Node.js (Fastify), PostgreSQL (source of truth), Redis (geo index, BullMQ queue, pub/sub).

**Live API:** https://tomato-delivery-backend-production.up.railway.app  
**API docs:** https://tomato-delivery-backend-production.up.railway.app/docs  
**Health check:** https://tomato-delivery-backend-production.up.railway.app/health

The code and documentation were written with Claude (AI).

## Run

```bash
docker compose up --build          # API on :3000, OpenAPI docs on /docs
npm ci && npm run simulate         # load test against it: 100 riders, 300 orders, 2 min
```

Tests need Postgres and Redis. They use their own database (`tomato_test`) and Redis DB 15, and wipe only those.
Override with `TEST_DATABASE_URL` and `TEST_REDIS_URL`.

```bash
docker compose up -d db redis && npm test
```

## Architecture

```
client -> Order API -> Postgres
              |  status = READY
              v
        BullMQ queue -> dispatch worker -> offer (30 s TTL) -> rider accepts
rider ping -> Redis GEO + PUBLISH rider:{id} -> SSE gateway -> customer
```

One deployable. Set `RUN_WORKER=false` to run API-only instances.

## API

| Method and path | Who | Body |
|---|---|---|
| `POST /api/auth/register`, `/login` | public | `{role, name, email, password, location?}` |
| `POST /api/orders` + `Idempotency-Key` | customer | `{restaurant_id, items:[{name,qty,price}] or total, drop?:{lat,lng}}` |
| `POST /api/orders/:id/status` | by role | `{status}` |
| `GET /api/orders/:id` | owner, restaurant, rider, admin | |
| `GET /api/orders/:id/track` | owner, admin | SSE; events `snapshot`, `status`, `location` (`?token=` allowed) |
| `POST /api/riders/:id/location` | that rider | `{lat,lng}` |
| `GET /api/riders/:id/offers` | that rider | |
| `POST /api/riders/:id/offers/:offerId/accept` | that rider | |
| `POST /api/payments/webhook` | signed | `X-Signature: t=..,v1=..` |
| `POST /api/support/ask` | customer, admin | `{question, order_id?}` |
| `GET /api/ops/delays`, `/api/ops/surge?lat=&lng=` | admin | |

Errors are always `{"error":{"code","message","details?"}}`.

## Rules

- Transitions: `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`. `ACCEPTED` needs a successful payment.
- Cancel: customer while `PLACED`; restaurant up to `ACCEPTED`; admin up to `READY`; nobody after pickup.
- Idempotency: same key and body returns the original order (200); same key with another body is 422.
- Webhook: bad signature or timestamp older than 5 min is 401; a repeated event id is 409 and changes nothing.

## How double assignment is prevented

1. Every assignment change locks the order row first (`FOR UPDATE`).
2. Capacity is reserved when the offer is made: `UPDATE ... SET load = load + 1 WHERE load < capacity`.
3. A partial unique index allows one live (pending or accepted) offer per order.
4. A `CHECK (load <= capacity)` constraint rejects any overload, whatever the code does.

The queue is not trusted for correctness. A duplicated job is a no-op, and a lost job is picked up by a
sweeper that reads outstanding work from Postgres.

## Accept after the timeout

Expiry is judged by the database clock (`clock_timestamp()`, read after the lock is held). A late accept
gets `409 OFFER_EXPIRED`, the slot is released, and the order is offered to another rider. A rider is not
re-offered the same order for 120 s.

## How location writes scale

A ping is one Redis pipeline (`GEOADD`, `ZADD`, `PUBLISH`) and never touches Postgres. 5,000 riders pinging
every 5 s is 1,000 pings/s. Beyond one Redis node, split the keys by city or geo cell. Riders silent for
60 s are filtered out of queries at once and removed by the sweeper.

## AI support

A tool call reads the order the caller owns; the model only words the answer. Its text is rejected if it
names another status or an unknown number, and a template built from the same facts is used instead.
Without `LLM_*` settings the template is always used. Delay reasons are rule-based so ops can audit them.

## Bonus

- **Batching:** a rider already holding an order from the same restaurant, with drops within 2 km, is offered first.
- **Surge-aware:** when waiting orders outnumber free riders, the search radius grows by 60%; oldest orders go first.
- **Rate limiting:** Redis-backed, per user; strict on auth.

## Known limits

- An assigned rider who goes offline is not automatically replaced.
- There is no menu service, so item prices come from the client. A real system must price on the server.
- ETA uses straight-line distance × 1.3 at 20 km/h, not a routing engine.
- A payment for a cancelled order is recorded but not refunded.
