# Architecture

One Node.js (Fastify) service. PostgreSQL holds the truth. Redis holds rider positions, the job queue,
pub/sub and rate-limit counters.

## Diagram

```mermaid
flowchart LR
  C[Customer] -->|orders, support| API
  R[Restaurant] -->|status| API
  D[Rider] -->|location, accept, status| API
  P[Payment provider] -->|signed webhook| API
  API[Fastify API] --> PG[(PostgreSQL)]
  API -->|GEOADD, PUBLISH| RD[(Redis)]
  API -->|enqueue| Q[BullMQ queue]
  Q --> W[Dispatch worker and sweeper]
  W --> PG
  W --> RD
  RD -->|pub/sub| SSE[SSE stream]
  SSE --> C
  API -->|optional wording| LLM[LLM API]
```

The API, worker and SSE stream run in one process. `RUN_WORKER=false` gives API-only instances.

## Dispatch flow

```mermaid
sequenceDiagram
  participant Rs as Restaurant
  participant A as API
  participant W as Worker
  participant DB as PostgreSQL
  participant Rd as Rider
  Rs->>A: status = READY
  A->>DB: commit
  A->>W: enqueue dispatch
  W->>DB: lock order, reserve capacity, insert offer (30 s)
  Rd->>A: poll offers, accept
  A->>DB: lock order then offer, check expiry, assign rider
  Note over W,DB: No accept in time: offer expires, slot is released, next rider is tried
```

## Data model

```mermaid
erDiagram
  users ||--o{ orders : "customer, restaurant, rider"
  orders ||--o{ offers : has
  users ||--o{ offers : receives
  orders ||--o{ payment_events : "paid by"
  users {
    uuid id PK
    text role
    text email UK
    int capacity
    int load
  }
  orders {
    uuid id PK
    uuid customer_id FK
    uuid restaurant_id FK
    uuid rider_id FK
    text status
    numeric total
    boolean paid
    text idempotency_key
    text request_hash
  }
  offers {
    uuid id PK
    uuid order_id FK
    uuid rider_id FK
    text status
    timestamptz expires_at
  }
  payment_events {
    text id PK
    uuid order_id
  }
```

Constraints that protect correctness:

- `UNIQUE (customer_id, idempotency_key)`: concurrent retries create one order.
- `CHECK (load >= 0 AND load <= capacity)`: a rider cannot be overloaded.
- Partial unique index on `offers(order_id)` for `PENDING` and `ACCEPTED`: one live offer per order.
- `payment_events.id` primary key: a replayed event changes nothing.

Redis keys: `riders:geo` (positions), `riders:seen` (last ping time); channels `order:{id}` and `rider:{id}`.

## Trade-offs

| Choice | Why | Cost |
|---|---|---|
| Row locks in PostgreSQL, not Redis locks | One source of truth; assignment and capacity commit together | Writes to one order are serialised |
| Capacity reserved at offer time | An accept can never overload a rider | An ignored offer blocks a slot for up to 30 s |
| Queue plus a sweeper every 2 s | A lost job is recovered from the database | Extra polling queries |
| Positions only in Redis | A ping never writes to PostgreSQL | No location history; lost if Redis is wiped, until riders ping again |
| SSE, not WebSockets | Updates flow one way; plain HTTP | Browsers must pass the token in the URL |
| One deployable | Simple to run and review | API and worker compete for the same CPU |
| LLM only words the answer | Facts come from the database; unsafe text falls back to a template | Replies are less flexible |
| Client sends item prices | There is no menu service | Not safe for real payments |

## Scaling

5,000 riders pinging every 5 s is 1,000 location writes per second. This is an estimate of the load, not a
measured result. API instances can be added because SSE updates go through Redis pub/sub. Past one Redis node,
split location keys by city or geo cell.

## Known limits

- An assigned rider who goes offline is not replaced.
- Surge compares waiting orders everywhere with free riders near one point. It needs a per-area count.
- Order and payment events are published after commit. A crash in between loses that live update.
- With `EVAL_MODE=true`, `/api/eval/actors` creates test users and tokens with no login. Turn it off in real use.
- `WEBHOOK_SECRET` has a public test default. Real use needs a private secret.
- A payment for a cancelled order is recorded but not refunded.
