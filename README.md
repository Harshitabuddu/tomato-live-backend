# Tomato Live — Order Dispatch & Live Tracking Backend

Backend service for high-throughput order dispatch, rider location ingestion, live tracking with dynamic ETA, HMAC-SHA256 payment webhooks, and grounded AI support.

> Built with zero runtime dependencies on Node.js (`>=22.13`, `node:http`, `node:sqlite` WAL mode, `node:crypto`, `node:test`) so it boots in <100ms locally, in Docker, and on Render/Railway/Fly.io without external database setup.

---

## Architecture

```mermaid
flowchart LR
  Client[Customer / Restaurant / Rider] --> API[HTTP API + Auth + Rate Limiter]
  Payment[Payment Provider] -->|X-Signature HMAC-SHA256| Webhook[Payment Webhook Service]
  API --> DB[(SQLite WAL\nACID + Partial Unique Indexes)]
  Webhook --> DB
  API -->|POST /location\n5s pings| Loc[LocationStore\nGeohash Spatial Grid\nWrite-Behind Coalescer]
  Loc -->|Batch Flush 1s| DB
  Loc -->|Live Push + ETA| SSE[RealtimeHub\nSSE /api/orders/:id/track]
  API -->|ACCEPTED -> READY\nenqueues job| Q[(dispatch_jobs Queue)]
  Q -->|Async Worker Loop| W[DispatchWorker\nSurge + Batching + 30s Timeout]
  W --> Loc
  W --> DB
  W --> SSE
  API --> AI[Grounded AI Support\nRead-Only Tool Calls + Delay Classifier]
  AI --> DB
  AI --> Loc
```

### Module Layout
| Module | Responsibility |
| --- | --- |
| `src/config.js` | Environment configuration & `.env` loader |
| `src/errors.js` | Consistent error envelope (`{ error: { code, message, details?, request_id } }`) |
| `src/validation.js` | Strict input validation (bounds, enums, lat/lng, types) |
| `src/auth/jwt.js` | HS256 JWT sign/verify, `scrypt` password hashing, RBAC (`customer`, `restaurant`, `rider`, `admin`) |
| `src/db/schema.sql` & `database.js` | SQLite WAL schema, partial unique concurrency indexes, nested savepoint transactions |
| `src/domain/orderStateMachine.js` | Legal transitions (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`), cancellation rules, payment guard |
| `src/location/geo.js` | Haversine distance, Geohash encoder/neighbor lookup, ETA estimator |
| `src/location/locationStore.js` | In-memory Geohash spatial grid, latest-wins write-behind batch flush, out-of-order ping rejection, 60s silent offline sweeper |
| `src/queue/dispatchQueue.js` | Persistent SQLite-backed async job queue (`DISPATCH_ORDER`, `OFFER_TIMEOUT`, `REDISPATCH_ORDER`) |
| `src/dispatch/dispatchWorker.js` | Expanding radius search, capacity reservation, route-compatible 2-order batching, surge multiplier, atomic offer accept/decline/timeout |
| `src/realtime/realtimeHub.js` | SSE streaming hub (`/api/orders/:id/track`) with heartbeats and initial snapshot |
| `src/payments/paymentService.js` | Raw-body HMAC-SHA256 verification, replay window (`300s`), idempotent `payment_events` ledger, amount check |
| `src/support/aiSupport.js` | Tool-calling grounded AI support (`POST /api/support/ask`) + ops delay classifier (`GET /api/ops/delays`), optional Gemini integration |
| `src/rateLimit/rateLimiter.js` | Bonus per-client rate limiter with `X-RateLimit-*` headers (`429 RATE_LIMITED`) |
| `src/openapi/` | OpenAPI 3.1 JSON (`/openapi.json`) and self-contained interactive API explorer (`/docs`) |
| `scripts/simulate.js` | G2 simulator (200 or 300 orders + 100 moving riders) |

---

## Core Requirements & Bonus Coverage

| Area | Status | Notes |
| --- | --- | --- |
| **M1** Auth, roles, validation, consistent errors | Done | HS256 JWT, RBAC + ownership checks, consistent `{ error: { code, message, request_id } }` |
| **M2** Order state machine & idempotency | Done | `Idempotency-Key` required (200 replay, 409 payload conflict); legal transitions & cancellation rules (`PICKED_UP → CANCELLED` rejected) |
| **M3** Rider locations & 60s offline detection | Done | Geohash spatial grid, out-of-order timestamp protection, write-behind coalescing, automatic 60s silent offline sweeper |
| **M4** Async dispatch, 30s timeout, zero double assignment | Done | Queue-driven worker (never inside HTTP handler), capacity reservation during pending offers, atomic DB-enforced accept |
| **M5** Realtime tracking & live ETA | Done | SSE at `GET /api/orders/:id/track` emits `order.snapshot`, `order.status`, `offer.*`, and `rider.location` with recomputed ETA |
| **M6** Signed payment webhook | Done | `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw>")>`, replay check, amount check, idempotent event table, blocks `ACCEPTED` before payment |
| **M7** Grounded AI support & ops delay classifier | Done | Executes read-only role-scoped tools before responding; optional `GEMINI_API_KEY` with post-check preventing status hallucination |
| **G1** Dispatch race integration tests | Done | `test/dispatch.race.test.js` covers concurrent accepts, timeouts, declines, capacity limits, batching, and 100-rider/120-order storms |
| **G2** Simulator script | Done | `npm run simulate` (200 orders / 100 riders) and `npm run simulate:eval` (300 orders / 100 riders) |
| **Bonus** Route-compatible batching | Done | Riders with `capacity >= 2` can take 2 nearby orders on one route (`ENABLE_BATCHING=true`) |
| **Bonus** Surge-aware assignment | Done | Dynamic zone surge multiplier from `open_ready_orders / nearby_riders`, applied to candidate scoring & ETA traffic factor |
| **Bonus** Rate limiting | Done | Configurable window limiter returning `429 RATE_LIMITED` + `X-RateLimit-*` headers |

---

## API Contract & Eval Test Hooks

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/docs` | Interactive OpenAPI 3.1 docs UI |
| `GET` | `/openapi.json` | OpenAPI 3.1 JSON specification |
| `GET` | `/health` | Health check, queue depth, online riders, invariant audit |
| `GET` | `/api/ops/metrics` | Dispatch, location store, queue, and invariant metrics |
| `POST` | `/api/eval/actors` | Enabled by `ENABLE_EVAL_HOOKS=true`; returns `{ riders: [{ id, token, capacity }], restaurants: [{ id, token }], customers: [{ id, token }] }` |
| `POST` | `/api/auth/register`, `/api/auth/login`, `GET /api/auth/me` | JWT auth |
| `POST` | `/api/orders` | Requires `Idempotency-Key` header; order JSON includes `id`, `status`, `total` |
| `GET` | `/api/orders/:id` | Role-scoped order detail + ETA + rider location |
| `POST` | `/api/orders/:id/status` | State machine transition; `READY` enqueues async dispatch |
| `GET` | `/api/orders/:id/events` | Immutable audit timeline |
| `GET` | `/api/orders/:id/track` | SSE stream (`Authorization: Bearer ...` or `?token=...`) |
| `POST` | `/api/riders/:id/location` | Location ping ingest + SSE broadcast + ETA update |
| `GET` | `/api/riders/:id/offers` | Returns `{ offers: [{ offer_id, order_id, status, distance_km, batched, expires_at }] }` |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | Atomic accept (`409` on expiry, already assigned, or full capacity) |
| `POST` | `/api/riders/:id/offers/:offerId/decline` | Declines offer and immediately redispatches |
| `GET` | `/api/riders/nearby` | Spatial Geohash query (`?lat=&lng=&radius_km=`) |
| `POST` | `/api/payments/webhook` | Raw-body HMAC-SHA256 webhook (`PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`) |
| `POST` | `/api/support/ask` | Grounded AI support answering status & delay reasons via tool calls |
| `GET` | `/api/ops/delays` | Ops delay breakdown across active orders |

---

## Walkthrough Answers

### 1. How do you prevent double assignment?
Defense in depth across four layers:
1. **Queue atomicity:** Jobs in `dispatch_jobs` are claimed inside a `BEGIN IMMEDIATE` transaction via conditional `UPDATE ... WHERE status = 'PENDING'`.
2. **Database partial unique indexes:**
   - `idx_offers_one_pending_per_order` guarantees at most one `PENDING` offer per order at any instant.
   - `idx_offers_one_accepted_per_order` makes it physically impossible for two riders to ever hold an `ACCEPTED` offer for the same order.
3. **Atomic acceptance transaction:** `acceptOffer()` runs in `BEGIN IMMEDIATE` and requires all three conditional updates to change exactly 1 row:
   - `dispatch_offers`: `WHERE id = ? AND rider_id = ? AND status = 'PENDING' AND expires_at > ?`
   - `riders`: `WHERE id = ? AND active_orders < capacity`
   - `orders`: `WHERE id = ? AND rider_id IS NULL AND status = 'READY'`
   If any update affects 0 rows, the entire transaction rolls back cleanly.
4. **Pending-offer capacity reservation:** When selecting candidates, the worker checks `active_orders + pending_offers < capacity`, preventing thundering-herd offers to the single nearest rider.

### 2. What happens when a rider accepts after the 30-second timeout?
- Every offer stores `expires_at = created_at + 30s`, and a delayed `OFFER_TIMEOUT` job is enqueued at `expires_at`.
- Inside `acceptOffer()`, the SQL predicate `expires_at > now` is checked atomically **even if the timeout worker hasn't flipped the row to `EXPIRED` yet**.
- A late accept is eagerly transitioned to `EXPIRED`, enqueues `REDISPATCH_ORDER` (excluding the timed-out rider), and returns `409 OFFER_EXPIRED`.
- If another rider has already been offered or accepted the order, the original rider cannot steal it.

### 3. How do rider location writes scale?
- **Hot path (zero disk I/O):** Incoming 5-second pings update an in-memory `Map<riderId, Location>` and move the rider's ID between O(1) Geohash cell buckets (`precision = 6`, ~1.2km × 0.6km).
- **Latest-wins write-behind coalescing:** Dirty locations are buffered in a `Map` and flushed to SQLite inside a single batched transaction every `LOCATION_FLUSH_INTERVAL_MS` (default `1000ms`). If a rider pings multiple times before a flush, only the newest coordinate hits disk.
- **Out-of-order protection:** Pings older than `last_ping_ts` are ignored cleanly.
- **Horizontal scaling path:** The `LocationStore` interface maps 1-to-1 to Redis GEO (`GEOADD` / `GEOSEARCH`) + a sorted set heartbeat index (`ZADD` / `ZRANGEBYSCORE` for O(log N) 60s offline expiry), while `dispatch_jobs` maps to Redis Streams/BullMQ and `RealtimeHub` to Redis Pub/Sub.

---

## Local Development, Tests & Simulator

```powershell
# Copy environment template (Windows PowerShell)
Copy-Item .env.example .env

# Start server (default http://localhost:3000, docs at /docs)
npm start

# Run integration + concurrency race tests
npm test

# Run G2 simulator (200 orders, 100 moving riders)
npm run simulate

# Run evaluator-scale simulator (300 orders, 100 moving riders)
npm run simulate:eval

# Run simulator against a deployed URL
node scripts/simulate.js --base-url=https://your-service.onrender.com --orders=300 --riders=100
```

### Latest Local Benchmark (`npm run simulate:eval`)

The latest verified local simulation completed successfully:

- **Orders created:** 300 / 300
- **Successful payments:** 300 / 300
- **Orders accepted:** 300 / 300
- **Orders ready:** 300 / 300
- **Offers accepted:** 300
- **Orders picked up:** 300
- **Orders delivered:** 300 / 300
- **Elapsed:** 4.23 seconds
- **Location pings ingested:** 400
- **Batched offers:** 0 in this run
- **Double assignments:** 0 (DB audit: 0)
- **Over-capacity riders:** 0
- **Incomplete deliveries:** 0
- **Recorded failures:** 0
- **Healthy invariants:** true

This is a local functional and concurrency simulation, not a sustained 120-second load test or proof of production capacity at 50,000 orders per day.

See [BENCHMARKS.md](BENCHMARKS.md) for configuration, methodology, results, and limitations.

---

## Deployment

### Render (Blueprint)

1. Push this repository to a public GitHub repository.
2. Connect the repository in Render using `render.yaml`.
3. Confirm environment variables are configured:
   - `ENABLE_EVAL_HOOKS=true`
   - `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`
   - `JWT_SECRET` (auto-generated by Render)
   - Optional: `GEMINI_API_KEY` for LLM-backed phrasing in `POST /api/support/ask`

**Deployment storage limitation:** The current Render Free deployment does not have a persistent disk configured. SQLite data may be lost when the service restarts, spins down, or is redeployed. The deployed instance is intended for demonstration and evaluation, not as a production-persistent database deployment.

### Docker

```bash
docker build -t tomato-live .
docker run -p 3000:3000 \
  -e ENABLE_EVAL_HOOKS=true \
  -e PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test \
  -e JWT_SECRET=change-me-in-production \
  tomato-live
```

For persistent local Docker data, configure a mounted volume and set `DB_PATH` to a file inside that volume.

---