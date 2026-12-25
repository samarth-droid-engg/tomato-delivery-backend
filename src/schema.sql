CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name text NOT NULL,
  email text UNIQUE,
  password_hash text,
  lat double precision,
  lng double precision,
  capacity int NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  load int NOT NULL DEFAULT 0,
  -- Last line of defence: even buggy application code cannot overload a rider.
  CONSTRAINT load_within_capacity CHECK (load >= 0 AND load <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES users(id),
  restaurant_id uuid NOT NULL REFERENCES users(id),
  rider_id uuid REFERENCES users(id),
  status text NOT NULL DEFAULT 'PLACED'
    CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  items jsonb NOT NULL,
  total numeric(12,2) NOT NULL CHECK (total >= 0),
  drop_lat double precision NOT NULL,
  drop_lng double precision NOT NULL,
  paid boolean NOT NULL DEFAULT false,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  accepted_at timestamptz,
  ready_at timestamptz,
  assigned_at timestamptz,
  picked_up_at timestamptz,
  delivered_at timestamptz,
  UNIQUE (customer_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS orders_waiting ON orders (ready_at) WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX IF NOT EXISTS orders_rider_open ON orders (rider_id) WHERE status NOT IN ('DELIVERED','CANCELLED');

CREATE TABLE IF NOT EXISTS offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  rider_id uuid NOT NULL REFERENCES users(id),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','CANCELLED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
-- At most one live offer, and at most one winner, per order.
CREATE UNIQUE INDEX IF NOT EXISTS one_live_offer_per_order ON offers (order_id) WHERE status IN ('PENDING','ACCEPTED');
CREATE INDEX IF NOT EXISTS offers_rider_pending ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_by_order ON offers (order_id, created_at);

CREATE TABLE IF NOT EXISTS payment_events (
  id text PRIMARY KEY,
  order_id uuid NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
