CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE,
  password_hash TEXT,
  role TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY,
  owner_id TEXT,
  name TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  avg_prep_minutes INTEGER NOT NULL DEFAULT 12,
  is_open INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS riders (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  capacity INTEGER NOT NULL DEFAULT 2 CHECK (capacity >= 1 AND capacity <= 10),
  active_orders INTEGER NOT NULL DEFAULT 0 CHECK (active_orders >= 0 AND active_orders <= capacity),
  is_online INTEGER NOT NULL DEFAULT 0,
  lat REAL,
  lng REAL,
  geohash TEXT,
  heading REAL,
  speed_mps REAL,
  last_seen_at INTEGER,
  last_ping_ts INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_riders_online_geohash ON riders (is_online, geohash);
CREATE INDEX IF NOT EXISTS idx_riders_last_seen ON riders (is_online, last_seen_at);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  restaurant_id TEXT NOT NULL,
  rider_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
  items_json TEXT NOT NULL,
  total REAL NOT NULL CHECK (total >= 0),
  currency TEXT NOT NULL DEFAULT 'INR',
  pickup_lat REAL NOT NULL,
  pickup_lng REAL NOT NULL,
  dropoff_lat REAL NOT NULL,
  dropoff_lng REAL NOT NULL,
  surge_multiplier REAL NOT NULL DEFAULT 1.0,
  batched_with_order_id TEXT,
  cancellation_reason TEXT,
  eta_seconds INTEGER,
  estimated_prep_minutes INTEGER NOT NULL DEFAULT 12,
  created_at INTEGER NOT NULL,
  paid_at INTEGER,
  accepted_at INTEGER,
  ready_at INTEGER,
  assigned_at INTEGER,
  picked_up_at INTEGER,
  delivered_at INTEGER,
  cancelled_at INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE (customer_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (status, updated_at);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders (customer_id, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_restaurant ON orders (restaurant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_rider ON orders (rider_id, status);

CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  actor_id TEXT,
  actor_role TEXT,
  reason TEXT,
  metadata_json TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events (order_id, id);

CREATE TABLE IF NOT EXISTS dispatch_offers (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  rider_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELLED')),
  distance_km REAL,
  score REAL,
  batched INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  responded_at INTEGER
);

-- Critical concurrency invariants enforced at the database layer:
-- 1) At most one PENDING offer per order at any instant.
-- 2) At most one ACCEPTED offer per order ever (zero double assignment).
CREATE UNIQUE INDEX IF NOT EXISTS idx_offers_one_pending_per_order
  ON dispatch_offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS idx_offers_one_accepted_per_order
  ON dispatch_offers (order_id) WHERE status = 'ACCEPTED';

CREATE INDEX IF NOT EXISTS idx_offers_rider_status ON dispatch_offers (rider_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_offers_order ON dispatch_offers (order_id, created_at);

CREATE TABLE IF NOT EXISTS dispatch_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_type TEXT NOT NULL CHECK (job_type IN ('DISPATCH_ORDER', 'OFFER_TIMEOUT', 'REDISPATCH_ORDER')),
  order_id TEXT NOT NULL,
  offer_id TEXT,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PROCESSING', 'DONE', 'DEAD')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  run_at INTEGER NOT NULL,
  locked_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_jobs_due ON dispatch_jobs (status, run_at, id);
CREATE INDEX IF NOT EXISTS idx_jobs_order ON dispatch_jobs (order_id, job_type, status);

CREATE TABLE IF NOT EXISTS payment_events (
  event_id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  amount REAL NOT NULL,
  signature_timestamp INTEGER NOT NULL,
  raw_payload TEXT NOT NULL,
  processed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_payment_events_order ON payment_events (order_id);
