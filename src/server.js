import crypto from 'node:crypto';
import http from 'node:http';
import { AppError, sendError, sendJson } from './errors.js';
import {
  assertEnum,
  assertLatLng,
  assertNumber,
  assertObject,
  assertString,
  roundMoney
} from './validation.js';
import { hashPassword, requireAuth, requireRole, ROLES, signJwt, verifyPassword } from './auth/jwt.js';
import { serializeOrder, validateOrderTransition } from './domain/orderStateMachine.js';
import { estimateOrderEtaSeconds } from './location/geo.js';
import { buildOpenApiSpec } from './openapi/spec.js';
import { renderDocsHtml } from './openapi/docsHtml.js';

const MAX_BODY_BYTES = 1024 * 1024; // 1 MB

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        reject(new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 1 MB limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const raw = await readRawBody(req);
  if (raw.length === 0) return {};
  try {
    const parsed = JSON.parse(raw.toString('utf8'));
    return assertObject(parsed, 'body');
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(400, 'INVALID_JSON', 'Request body must be valid JSON');
  }
}

function stableRequestHash(payload) {
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function jitterLatLng(center, maxMeters = 350, seedIndex = 0) {
  const angle = ((seedIndex * 137.508) % 360) * (Math.PI / 180);
  const distMeters = 30 + ((seedIndex * 73) % Math.max(50, maxMeters));
  const dLat = (Math.cos(angle) * distMeters) / 111320;
  const cosLat = Math.max(0.1, Math.cos((center.lat * Math.PI) / 180));
  const dLng = (Math.sin(angle) * distMeters) / (111320 * cosLat);
  return {
    lat: Math.round((center.lat + dLat) * 1e6) / 1e6,
    lng: Math.round((center.lng + dLng) * 1e6) / 1e6
  };
}

export function createApp({
  config,
  database,
  locationStore,
  realtimeHub,
  dispatchQueue,
  dispatchWorker,
  paymentService,
  aiSupport,
  rateLimiter
}) {
  const db = database.db;

  // Prepared statements for hot paths
  const stmtGetOrder = db.prepare(`SELECT * FROM orders WHERE id = ?`);
  const stmtGetOrderByIdempotency = db.prepare(`
    SELECT * FROM orders WHERE customer_id = ? AND idempotency_key = ?
  `);
  const stmtGetRestaurant = db.prepare(`SELECT * FROM restaurants WHERE id = ?`);
  const stmtListRestaurants = db.prepare(`SELECT * FROM restaurants ORDER BY created_at DESC LIMIT 200`);
  const stmtGetRider = db.prepare(`SELECT * FROM riders WHERE id = ?`);
  const stmtGetUserByEmail = db.prepare(`SELECT * FROM users WHERE email = ?`);
  const stmtInsertUser = db.prepare(`
    INSERT INTO users (id, email, password_hash, role, name, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const stmtInsertRestaurant = db.prepare(`
    INSERT INTO restaurants (id, owner_id, name, lat, lng, avg_prep_minutes, is_open, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?)
  `);
  const stmtInsertRider = db.prepare(`
    INSERT INTO riders (id, name, capacity, active_orders, is_online, lat, lng, geohash, last_seen_at, last_ping_ts, created_at, updated_at)
    VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtInsertOrder = db.prepare(`
    INSERT INTO orders (
      id, idempotency_key, request_hash, customer_id, restaurant_id, rider_id,
      status, payment_status, items_json, total, currency,
      pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
      surge_multiplier, eta_seconds, estimated_prep_minutes,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, NULL, 'PLACED', 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtInsertOrderEvent = db.prepare(`
    INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, reason, metadata_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtGetOrderEvents = db.prepare(`
    SELECT id, order_id, event_type, from_status, to_status, actor_id, actor_role, reason, metadata_json, created_at
    FROM order_events WHERE order_id = ? ORDER BY id ASC
  `);
  const stmtGetActiveOrdersForRider = db.prepare(`
    SELECT * FROM orders WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP')
  `);
  const stmtUpdateOrderEta = db.prepare(`UPDATE orders SET eta_seconds = ?, updated_at = ? WHERE id = ?`);
  const stmtReleaseRiderCapacity = db.prepare(`
    UPDATE riders SET active_orders = MAX(0, active_orders - 1), updated_at = ? WHERE id = ?
  `);
  const stmtCancelPendingOffers = db.prepare(`
    UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ? WHERE order_id = ? AND status = 'PENDING'
  `);
  const stmtListOrdersAdmin = db.prepare(`SELECT * FROM orders ORDER BY created_at DESC LIMIT 100`);
  const stmtListOrdersCustomer = db.prepare(`SELECT * FROM orders WHERE customer_id = ? ORDER BY created_at DESC LIMIT 100`);
  const stmtListOrdersRestaurant = db.prepare(`SELECT * FROM orders WHERE restaurant_id = ? ORDER BY created_at DESC LIMIT 100`);
  const stmtListOrdersRider = db.prepare(`SELECT * FROM orders WHERE rider_id = ? ORDER BY created_at DESC LIMIT 100`);
  const stmtOrderCountsByStatus = db.prepare(`SELECT status, COUNT(*) as count FROM orders GROUP BY status`);

  function authorizeOrderRead(order, actor) {
    if (actor.role === 'admin') return;
    if (actor.role === 'customer' && order.customer_id === actor.id) return;
    if (actor.role === 'restaurant' && order.restaurant_id === actor.id) return;
    if (actor.role === 'rider' && order.rider_id === actor.id) return;
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to view this order');
  }

  function hydrateOrder(row) {
    const riderLoc = row.rider_id ? locationStore.getLocation(row.rider_id) : null;
    return serializeOrder(row, riderLoc);
  }

  function setCorsHeaders(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Idempotency-Key, X-Signature');
    res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Idempotent-Replayed');
  }

  async function handleRequest(req, res) {
    const requestId = `req_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
    res.setHeader('X-Request-Id', requestId);
    setCorsHeaders(res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const method = (req.method || 'GET').toUpperCase();

    // Bonus: Rate Limiting (skips health checks and docs)
    let rateHeaders = {};
    if (
      rateLimiter &&
      config.rateLimitEnabled &&
      pathname.startsWith('/api/') &&
      pathname !== '/api/health'
    ) {
      const clientKey =
        req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
        req.socket?.remoteAddress ||
        'unknown';
      const rl = rateLimiter.check(`${clientKey}`);
      rateHeaders = {
        'X-RateLimit-Limit': String(rl.limit),
        'X-RateLimit-Remaining': String(rl.remaining),
        'X-RateLimit-Reset': String(Math.ceil(rl.resetAt / 1000))
      };
      if (!rl.allowed) {
        sendError(
          res,
          new AppError(429, 'RATE_LIMITED', 'Too many requests, please slow down', {
            retry_after_seconds: Math.max(1, Math.ceil((rl.resetAt - Date.now()) / 1000))
          }),
          requestId,
          rateHeaders
        );
        return;
      }
    }

    try {
      // --- Public & System Routes ---
      if (method === 'GET' && pathname === '/') {
        return sendJson(res, 200, {
          service: 'Tomato Live — Order Dispatch & Live Tracking Backend',
          status: 'ok',
          docs: '/docs',
          openapi: '/openapi.json',
          health: '/health',
          metrics: '/api/ops/metrics'
        }, rateHeaders);
      }

      if (method === 'GET' && (pathname === '/health' || pathname === '/api/health')) {
        return sendJson(res, 200, {
          status: 'ok',
          uptime_seconds: Math.round(process.uptime()),
          online_riders: locationStore.getOnlineRiderCount(),
          active_sse_streams: realtimeHub.getActiveStreamCount(),
          queue: dispatchQueue.getStats(),
          invariants: dispatchWorker.getInvariantAudit()
        }, rateHeaders);
      }

      if (method === 'GET' && pathname === '/openapi.json') {
        const baseUrl = config.baseUrl || '';
        return sendJson(res, 200, buildOpenApiSpec(baseUrl));
      }

      if (method === 'GET' && pathname === '/docs') {
        const html = renderDocsHtml();
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': Buffer.byteLength(html)
        });
        res.end(html);
        return;
      }

      if (method === 'GET' && pathname === '/api/ops/metrics') {
        const statusRows = stmtOrderCountsByStatus.all();
        const ordersByStatus = {};
        for (const r of statusRows) ordersByStatus[r.status] = Number(r.count);
        return sendJson(res, 200, {
          orders_by_status: ordersByStatus,
          online_riders: locationStore.getOnlineRiderCount(),
          active_sse_streams: realtimeHub.getActiveStreamCount(),
          queue: dispatchQueue.getStats(),
          dispatch: dispatchWorker.metrics,
          locations: locationStore.metrics,
          invariants: dispatchWorker.getInvariantAudit(),
          features: {
            eval_hooks: config.enableEvalHooks,
            batching: config.enableBatching,
            rate_limiting: config.rateLimitEnabled,
            gemini_ai_enabled: Boolean(config.geminiApiKey)
          }
        }, rateHeaders);
      }

      // --- Eval Test Hook: POST /api/eval/actors ---
      if (method === 'POST' && pathname === '/api/eval/actors') {
        if (!config.enableEvalHooks) {
          throw new AppError(403, 'EVAL_HOOKS_DISABLED', 'Eval hooks are disabled on this server (set ENABLE_EVAL_HOOKS=true)');
        }
        const body = await readJsonBody(req);
        const ridersCount = assertNumber(body.riders ?? 0, 'riders', { min: 0, max: 1000, integer: true });
        const restaurantsCount = assertNumber(body.restaurants ?? 0, 'restaurants', { min: 0, max: 500, integer: true });
        const customersCount = assertNumber(body.customers ?? 0, 'customers', { min: 0, max: 1000, integer: true });
        const near = assertLatLng(body.near, 'near');
        const riderCapacity = assertNumber(body.rider_capacity ?? 2, 'rider_capacity', { min: 1, max: 10, integer: true });

        const now = Date.now();
        const riders = [];
        const restaurants = [];
        const customers = [];

        database.withTransaction(() => {
          for (let i = 0; i < ridersCount; i += 1) {
            const id = `rid_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
            const pos = jitterLatLng(near, 300, i);
            stmtInsertUser.run(id, null, null, 'rider', `Eval Rider ${i + 1}`, now);
            stmtInsertRider.run(id, `Eval Rider ${i + 1}`, riderCapacity, 1, pos.lat, pos.lng, null, now, now, now, now);
            const locRes = locationStore.updateLocation(id, { lat: pos.lat, lng: pos.lng, timestamp: now }, now);
            riders.push({
              id,
              token: signJwt({ sub: id, role: 'rider', name: `Eval Rider ${i + 1}` }, config.jwtSecret, config.jwtTtlSeconds),
              capacity: riderCapacity,
              location: { lat: locRes.location.lat, lng: locRes.location.lng }
            });
          }

          for (let i = 0; i < restaurantsCount; i += 1) {
            const id = `rst_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
            const pos = jitterLatLng(near, 200, i + 10);
            stmtInsertUser.run(id, null, null, 'restaurant', `Eval Restaurant ${i + 1}`, now);
            stmtInsertRestaurant.run(id, id, `Eval Restaurant ${i + 1}`, pos.lat, pos.lng, 10, now);
            restaurants.push({
              id,
              token: signJwt({ sub: id, role: 'restaurant', name: `Eval Restaurant ${i + 1}` }, config.jwtSecret, config.jwtTtlSeconds)
            });
          }

          for (let i = 0; i < customersCount; i += 1) {
            const id = `cus_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
            stmtInsertUser.run(id, null, null, 'customer', `Eval Customer ${i + 1}`, now);
            customers.push({
              id,
              token: signJwt({ sub: id, role: 'customer', name: `Eval Customer ${i + 1}` }, config.jwtSecret, config.jwtTtlSeconds)
            });
          }
        });

        locationStore.flush();
        return sendJson(res, 201, { riders, restaurants, customers }, rateHeaders);
      }

      // --- Auth Routes ---
      if (method === 'POST' && pathname === '/api/auth/register') {
        const body = await readJsonBody(req);
        const role = assertEnum(body.role, ROLES, 'role');
        const email = assertString(body.email, 'email', { min: 3, max: 200 }).toLowerCase();
        const password = assertString(body.password, 'password', { min: 6, max: 200 });
        const name = assertString(body.name || email.split('@')[0], 'name', { min: 1, max: 120 });

        if (stmtGetUserByEmail.get(email)) {
          throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
        }

        const prefix = role === 'customer' ? 'cus' : role === 'restaurant' ? 'rst' : role === 'rider' ? 'rid' : 'adm';
        const id = `${prefix}_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
        const now = Date.now();
        const passwordHash = hashPassword(password);

        database.withTransaction(() => {
          stmtInsertUser.run(id, email, passwordHash, role, name, now);
          if (role === 'restaurant') {
            const loc = assertLatLng(body.location, 'location', { optional: true }) || { lat: 12.9716, lng: 77.5946 };
            const prep = assertNumber(body.avg_prep_minutes ?? 12, 'avg_prep_minutes', { min: 1, max: 120, integer: true });
            stmtInsertRestaurant.run(id, id, name, loc.lat, loc.lng, prep, now);
          } else if (role === 'rider') {
            const cap = assertNumber(body.capacity ?? 2, 'capacity', { min: 1, max: 10, integer: true });
            const loc = assertLatLng(body.location, 'location', { optional: true });
            stmtInsertRider.run(id, name, cap, loc ? 1 : 0, loc?.lat ?? null, loc?.lng ?? null, null, loc ? now : null, loc ? now : null, now, now);
            if (loc) locationStore.updateLocation(id, { lat: loc.lat, lng: loc.lng, timestamp: now }, now);
          }
        });

        const token = signJwt({ sub: id, role, email, name }, config.jwtSecret, config.jwtTtlSeconds);
        return sendJson(res, 201, { user: { id, email, role, name }, token }, rateHeaders);
      }

      if (method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJsonBody(req);
        const email = assertString(body.email, 'email', { min: 3, max: 200 }).toLowerCase();
        const password = assertString(body.password, 'password', { min: 1, max: 200 });
        const user = stmtGetUserByEmail.get(email);
        if (!user || !verifyPassword(password, user.password_hash)) {
          throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
        }
        const token = signJwt({ sub: user.id, role: user.role, email: user.email, name: user.name }, config.jwtSecret, config.jwtTtlSeconds);
        return sendJson(res, 200, {
          user: { id: user.id, email: user.email, role: user.role, name: user.name },
          token
        }, rateHeaders);
      }

      if (method === 'GET' && pathname === '/api/auth/me') {
        const actor = requireAuth(req, config.jwtSecret, url.searchParams);
        return sendJson(res, 200, { user: actor }, rateHeaders);
      }

      // --- Payment Webhook (HMAC signed, no JWT required) ---
      if (method === 'POST' && pathname === '/api/payments/webhook') {
        const rawBody = await readRawBody(req);
        const sigHeader = req.headers['x-signature'];
        const outcome = paymentService.processWebhook(rawBody, sigHeader);
        return sendJson(res, 200, outcome, rateHeaders);
      }

      // --- Restaurants listing ---
      if (method === 'GET' && pathname === '/api/restaurants') {
        const rows = stmtListRestaurants.all();
        return sendJson(res, 200, {
          restaurants: rows.map((r) => ({
            id: r.id,
            name: r.name,
            location: { lat: r.lat, lng: r.lng },
            avg_prep_minutes: r.avg_prep_minutes,
            is_open: Boolean(r.is_open)
          }))
        }, rateHeaders);
      }

      // --- Orders: POST /api/orders (idempotent) ---
      if (method === 'POST' && pathname === '/api/orders') {
        const actor = requireAuth(req, config.jwtSecret, url.searchParams);
        requireRole(actor, ['customer', 'admin']);

        const rawKey = req.headers['idempotency-key'];
        if (!rawKey || typeof rawKey !== 'string' || !rawKey.trim()) {
          throw new AppError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required for order creation');
        }
        const idempotencyKey = rawKey.trim().slice(0, 200);

        const body = await readJsonBody(req);
        const restaurantId = assertString(body.restaurant_id, 'restaurant_id', { min: 1, max: 120 });
        const customerId =
          actor.role === 'admin' && body.customer_id
            ? assertString(body.customer_id, 'customer_id', { min: 1, max: 120 })
            : actor.id;

        const restaurant = stmtGetRestaurant.get(restaurantId);
        if (!restaurant) {
          throw new AppError(404, 'RESTAURANT_NOT_FOUND', `Restaurant '${restaurantId}' not found`);
        }

        // Parse items flexibly (supports quantity/qty and price/unit_price)
        let items = [];
        let computedTotal = 0;
        if (Array.isArray(body.items) && body.items.length > 0) {
          for (let i = 0; i < body.items.length; i += 1) {
            const rawItem = assertObject(body.items[i], `items[${i}]`);
            const name = assertString(rawItem.name || `Item ${i + 1}`, `items[${i}].name`, { min: 1, max: 200 });
            const qty = assertNumber(rawItem.quantity ?? rawItem.qty ?? 1, `items[${i}].quantity`, {
              min: 1,
              max: 100,
              integer: true
            });
            const unitPriceRaw = rawItem.price ?? rawItem.unit_price;
            const unitPrice = unitPriceRaw !== undefined ? assertNumber(unitPriceRaw, `items[${i}].price`, { min: 0 }) : 0;
            items.push({ name, quantity: qty, price: roundMoney(unitPrice) });
            computedTotal += qty * unitPrice;
          }
        }

        let total;
        if (body.total !== undefined) {
          total = roundMoney(assertNumber(body.total, 'total', { min: 0, max: 1000000 }));
        } else if (items.length > 0 && computedTotal > 0) {
          total = roundMoney(computedTotal);
        } else {
          throw new AppError(400, 'VALIDATION_ERROR', 'Order must specify a positive total or priced items');
        }

        const currency = assertString(body.currency || 'INR', 'currency', { min: 3, max: 3 }).toUpperCase();
        const dropoffInput = body.dropoff ?? body.delivery_location;
        const dropoff = dropoffInput
          ? assertLatLng(dropoffInput, 'dropoff')
          : {
              lat: Math.round((restaurant.lat + 0.012) * 1e6) / 1e6,
              lng: Math.round((restaurant.lng + 0.012) * 1e6) / 1e6
            };

        const canonicalRequest = { restaurantId, customerId, items, total, currency, dropoff };
        const reqHash = stableRequestHash(canonicalRequest);

        let existingOrder = null;
        let createdOrder = null;

        database.withTransaction(() => {
          const found = stmtGetOrderByIdempotency.get(customerId, idempotencyKey);
          if (found) {
            if (found.request_hash !== reqHash) {
              throw new AppError(
                409,
                'IDEMPOTENCY_CONFLICT',
                'Idempotency-Key was already used with a different order payload'
              );
            }
            existingOrder = found;
            return;
          }

          const now = Date.now();
          const orderId = `ord_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
          const pickup = { lat: restaurant.lat, lng: restaurant.lng };
          const etaSeconds = estimateOrderEtaSeconds({
            status: 'PLACED',
            riderLocation: null,
            pickup,
            dropoff,
            surgeMultiplier: 1.0,
            prepMinutesRemaining: restaurant.avg_prep_minutes || 12
          });

          stmtInsertOrder.run(
            orderId,
            idempotencyKey,
            reqHash,
            customerId,
            restaurantId,
            JSON.stringify(items),
            total,
            currency,
            pickup.lat,
            pickup.lng,
            dropoff.lat,
            dropoff.lng,
            1.0,
            etaSeconds,
            restaurant.avg_prep_minutes || 12,
            now,
            now
          );
          stmtInsertOrderEvent.run(
            orderId,
            'order.placed',
            null,
            'PLACED',
            actor.id,
            actor.role,
            'Order placed (awaiting payment)',
            JSON.stringify({ total, currency, idempotency_key: idempotencyKey }),
            now
          );
          createdOrder = stmtGetOrder.get(orderId);
        });

        if (existingOrder) {
          return sendJson(res, 200, hydrateOrder(existingOrder), {
            ...rateHeaders,
            'Idempotent-Replayed': 'true'
          });
        }

        return sendJson(res, 201, hydrateOrder(createdOrder), rateHeaders);
      }

      // --- Orders: GET /api/orders ---
      if (method === 'GET' && pathname === '/api/orders') {
        const actor = requireAuth(req, config.jwtSecret, url.searchParams);
        let rows;
        if (actor.role === 'admin') rows = stmtListOrdersAdmin.all();
        else if (actor.role === 'customer') rows = stmtListOrdersCustomer.all(actor.id);
        else if (actor.role === 'restaurant') rows = stmtListOrdersRestaurant.all(actor.id);
        else rows = stmtListOrdersRider.all(actor.id);
        return sendJson(res, 200, { orders: rows.map(hydrateOrder) }, rateHeaders);
      }

      // --- Order detail: GET /api/orders/:id ---
      let match = pathname.match(/^\/api\/orders\/([^/]+)$/);
      if (method === 'GET' && match) {
        const actor = requireAuth(req, config.jwtSecret, url.searchParams);
        const orderId = decodeURIComponent(match[1]);
        const order = stmtGetOrder.get(orderId);
        if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${orderId}' not found`);
        authorizeOrderRead(order, actor);
        return sendJson(res, 200, hydrateOrder(order), rateHeaders);
      }

      // --- Order events timeline: GET /api/orders/:id/events ---
      match = pathname.match(/^\/api\/orders\/([^/]+)\/events$/);
      if (method === 'GET' && match) {
        const actor = requireAuth(req, config.jwtSecret, url.searchParams);
        const orderId = decodeURIComponent(match[1]);
        const order = stmtGetOrder.get(orderId);
        if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${orderId}' not found`);
        authorizeOrderRead(order, actor);
        const events = stmtGetOrderEvents.all(orderId).map((e) => ({
          id: e.id,
          event_type: e.event_type,
          from_status: e.from_status,
          to_status: e.to_status,
          actor_id: e.actor_id,
          actor_role: e.actor_role,
          reason: e.reason,
          metadata: e.metadata_json ? JSON.parse(e.metadata_json) : null,
          created_at: new Date(e.created_at).toISOString()
        }));
        return sendJson(res, 200, { order_id: orderId, events }, rateHeaders);
      }

      // --- Order status transition: POST /api/orders/:id/status ---
      match = pathname.match(/^\/api\/orders\/([^/]+)\/status$/);
      if (method === 'POST' && match) {
        const actor = requireAuth(req, config.jwtSecret, url.searchParams);
        const orderId = decodeURIComponent(match[1]);
        const body = await readJsonBody(req);
        const targetStatus = assertString(body.status, 'status', { min: 1, max: 40 }).toUpperCase();
        const reason = assertString(body.reason, 'reason', { min: 1, max: 300, optional: true }) || null;

        let updatedOrder = null;
        let previousStatus = null;
        let enqueueDispatch = false;
        let releasedRiderId = null;

        database.withTransaction(() => {
          const order = stmtGetOrder.get(orderId);
          if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${orderId}' not found`);

          validateOrderTransition(order, targetStatus, actor);
          previousStatus = order.status;
          const now = Date.now();

          const riderLoc = order.rider_id ? locationStore.getLocation(order.rider_id, now) : null;
          const etaSeconds = estimateOrderEtaSeconds({
            status: targetStatus,
            riderLocation: riderLoc,
            pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
            dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
            surgeMultiplier: order.surge_multiplier || 1.0,
            prepMinutesRemaining: targetStatus === 'ACCEPTED' ? order.estimated_prep_minutes || 12 : 0
          });

          const tsColumnMap = {
            ACCEPTED: 'accepted_at',
            READY: 'ready_at',
            PICKED_UP: 'picked_up_at',
            DELIVERED: 'delivered_at',
            CANCELLED: 'cancelled_at'
          };
          const tsCol = tsColumnMap[targetStatus];

          if (targetStatus === 'CANCELLED') {
            db.prepare(
              `UPDATE orders SET status = ?, cancellation_reason = ?, eta_seconds = 0, ${tsCol} = ?, updated_at = ? WHERE id = ?`
            ).run(targetStatus, reason || `Cancelled by ${actor.role}`, now, now, orderId);
            stmtCancelPendingOffers.run(now, orderId);
            if (order.rider_id) {
              stmtReleaseRiderCapacity.run(now, order.rider_id);
              releasedRiderId = order.rider_id;
            }
          } else {
            db.prepare(
              `UPDATE orders SET status = ?, eta_seconds = ?, ${tsCol} = ?, updated_at = ? WHERE id = ?`
            ).run(targetStatus, etaSeconds, now, now, orderId);
            if (targetStatus === 'DELIVERED' && order.rider_id) {
              stmtReleaseRiderCapacity.run(now, order.rider_id);
              releasedRiderId = order.rider_id;
            }
            if (targetStatus === 'READY') {
              enqueueDispatch = true;
            }
          }

          stmtInsertOrderEvent.run(
            orderId,
            'order.status_changed',
            previousStatus,
            targetStatus,
            actor.id,
            actor.role,
            reason,
            JSON.stringify({ eta_seconds: etaSeconds }),
            now
          );

          updatedOrder = stmtGetOrder.get(orderId);
        });

        // Async dispatch strictly via queue (never inside HTTP handler)
        if (enqueueDispatch) {
          dispatchQueue.enqueue({
            jobType: 'DISPATCH_ORDER',
            orderId,
            payload: { triggered_by: actor.id },
            runAt: Date.now()
          });
        }

        if (targetStatus === 'CANCELLED' || targetStatus === 'DELIVERED') {
          dispatchQueue.cancelPendingForOrder(orderId);
        }

        // If a rider freed up capacity, wake the dispatch worker so waiting orders can match
        if (releasedRiderId) {
          dispatchWorker.kick();
        }

        const serialized = hydrateOrder(updatedOrder);
        realtimeHub.publishOrderEvent(orderId, 'order.status', {
          order_id: orderId,
          from_status: previousStatus,
          status: serialized.status,
          rider_id: serialized.rider_id,
          eta_seconds: serialized.eta_seconds,
          eta_minutes: serialized.eta_minutes,
          cancellation_reason: serialized.cancellation_reason
        });

        return sendJson(res, 200, serialized, rateHeaders);
      }

      // --- Realtime SSE Tracking: GET /api/orders/:id/track ---
      match = pathname.match(/^\/api\/orders\/([^/]+)\/track$/);
      if (method === 'GET' && match) {
        const actor = requireAuth(req, config.jwtSecret, url.searchParams);
        const orderId = decodeURIComponent(match[1]);
        const order = stmtGetOrder.get(orderId);
        if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${orderId}' not found`);
        authorizeOrderRead(order, actor);
        realtimeHub.subscribeOrder(orderId, req, res, hydrateOrder(order));
        return;
      }

      // --- Nearby riders spatial query: GET /api/riders/nearby ---
      if (method === 'GET' && pathname === '/api/riders/nearby') {
        requireAuth(req, config.jwtSecret, url.searchParams);
        const lat = Number.parseFloat(url.searchParams.get('lat'));
        const lng = Number.parseFloat(url.searchParams.get('lng'));
        const radiusKm = Number.parseFloat(url.searchParams.get('radius_km') || '5');
        assertNumber(lat, 'lat', { min: -90, max: 90 });
        assertNumber(lng, 'lng', { min: -180, max: 180 });
        assertNumber(radiusKm, 'radius_km', { min: 0.1, max: 50 });

        const nearby = locationStore.findNearbyRiders(lat, lng, radiusKm).map((r) => ({
          rider_id: r.riderId,
          lat: r.lat,
          lng: r.lng,
          geohash: r.geohash,
          distance_km: Math.round(r.distanceKm * 1000) / 1000,
          is_online: true,
          last_seen_at: new Date(r.lastSeenAt).toISOString()
        }));
        return sendJson(res, 200, { count: nearby.length, radius_km: radiusKm, riders: nearby }, rateHeaders);
      }

      // --- Rider profile: GET /api/riders/:id ---
      match = pathname.match(/^\/api\/riders\/([^/]+)$/);
      if (method === 'GET' && match) {
        const actor = requireAuth(req, config.jwtSecret, url.searchParams);
        const riderId = decodeURIComponent(match[1]);
        if (actor.role !== 'admin' && actor.id !== riderId) {
          throw new AppError(403, 'FORBIDDEN', 'You can only view your own rider profile');
        }
        const rider = stmtGetRider.get(riderId);
        if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', `Rider '${riderId}' not found`);
        const liveLoc = locationStore.getLocation(riderId);
        return sendJson(res, 200, {
          id: rider.id,
          name: rider.name,
          capacity: rider.capacity,
          active_orders: rider.active_orders,
          is_online: liveLoc ? liveLoc.is_online : Boolean(rider.is_online),
          location: liveLoc
        }, rateHeaders);
      }

            // --- Rider location ping: POST /api/riders/:id/location ---
      match = pathname.match(/^\/api\/riders\/([^/]+)\/location$/);

      if (method === 'POST' && match) {
        const actor = requireAuth(req, config.jwtSecret, url.searchParams);
        const riderId = decodeURIComponent(match[1]);

        if (actor.role !== 'admin' && !(actor.role === 'rider' && actor.id === riderId)) {
          throw new AppError(403, 'FORBIDDEN', 'Only the rider or an admin can update rider location');
        }

        const rider = stmtGetRider.get(riderId);
        if (!rider) {
          throw new AppError(404, 'RIDER_NOT_FOUND', `Rider '${riderId}' not found`);
        }

        const body = await readJsonBody(req);
        const lat = assertNumber(body.lat, 'lat', { min: -90, max: 90 });
        const lng = assertNumber(body.lng, 'lng', { min: -180, max: 180 });
        const heading = assertNumber(body.heading, 'heading', { min: 0, max: 360, optional: true });
        const speedMps = assertNumber(body.speed_mps, 'speed_mps', { min: 0, max: 60, optional: true });
        const timestamp = assertNumber(body.timestamp, 'timestamp', { min: 0, optional: true });

        const now = Date.now();

        const ingestResult = locationStore.updateLocation(
          riderId,
          {
            lat,
            lng,
            heading: heading ?? null,
            speed_mps: speedMps ?? null,
            timestamp: timestamp ?? null
          },
          now
        );

        // Broadcast location and recompute ETA on EVERY accepted GPS update.
        if (ingestResult.accepted) {
          const activeOrders = stmtGetActiveOrdersForRider.all(riderId);

          for (const order of activeOrders) {
            const etaSeconds = estimateOrderEtaSeconds({
              status: order.status,
              riderLocation: ingestResult.location,
              pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
              dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
              surgeMultiplier: order.surge_multiplier || 1.0
            });

            stmtUpdateOrderEta.run(etaSeconds, now, order.id);

            realtimeHub.publishOrderEvent(order.id, 'rider.location', {
              order_id: order.id,
              rider_id: riderId,
              location: {
                lat: ingestResult.location.lat,
                lng: ingestResult.location.lng,
                heading: ingestResult.location.heading,
                speed_mps: ingestResult.location.speed_mps
              },
              eta_seconds: etaSeconds,
              eta_minutes: Math.ceil(etaSeconds / 60)
            });
          }
        }

        // Retry unassigned READY orders when a rider comes online.
        if (ingestResult.accepted && ingestResult.becameOnline) {
          const readyOrders = db.prepare(`
            SELECT id
            FROM orders
            WHERE status = 'READY'
              AND rider_id IS NULL
            ORDER BY ready_at ASC
            LIMIT 500
          `).all();

          for (const order of readyOrders) {
            dispatchQueue.enqueue({
              jobType: 'REDISPATCH_ORDER',
              orderId: order.id,
              payload: {
                triggered_by: 'rider_online',
                rider_id: riderId
              },
              runAt: Date.now()
            });
          }
        }

        return sendJson(res, 200, {
          rider_id: riderId,
          accepted: ingestResult.accepted,
          stale: ingestResult.stale,
          is_online: ingestResult.location.isOnline,
          geohash: ingestResult.location.geohash,
          lat: ingestResult.location.lat,
          lng: ingestResult.location.lng
        }, rateHeaders);
      }

      // --- Rider offers listing: GET /api/riders/:id/offers ---
      match = pathname.match(/^\/api\/riders\/([^/]+)\/offers$/);
      if (method === 'GET' && match) {
        const actor = requireAuth(req, config.jwtSecret, url.searchParams);
        const riderId = decodeURIComponent(match[1]);
        if (actor.role !== 'admin' && !(actor.role === 'rider' && actor.id === riderId)) {
          throw new AppError(403, 'FORBIDDEN', 'Only the rider or an admin can view these offers');
        }
        const includeHistory = (url.searchParams.get('status') || '').toUpperCase() === 'ALL';
        const offers = dispatchWorker.getOffersForRider(riderId, { includeHistory });
        return sendJson(res, 200, { offers }, rateHeaders);
      }

      // --- Rider offer accept: POST /api/riders/:id/offers/:offerId/accept ---
      match = pathname.match(/^\/api\/riders\/([^/]+)\/offers\/([^/]+)\/accept$/);
      if (method === 'POST' && match) {
        const actor = requireAuth(req, config.jwtSecret, url.searchParams);
        const riderId = decodeURIComponent(match[1]);
        const offerId = decodeURIComponent(match[2]);
        if (actor.role !== 'admin' && !(actor.role === 'rider' && actor.id === riderId)) {
          throw new AppError(403, 'FORBIDDEN', 'Only the offered rider or an admin can accept this offer');
        }
        const accepted = dispatchWorker.acceptOffer(riderId, offerId);
        return sendJson(res, 200, accepted, rateHeaders);
      }

      // --- Rider offer decline: POST /api/riders/:id/offers/:offerId/decline ---
      match = pathname.match(/^\/api\/riders\/([^/]+)\/offers\/([^/]+)\/decline$/);
      if (method === 'POST' && match) {
        const actor = requireAuth(req, config.jwtSecret, url.searchParams);
        const riderId = decodeURIComponent(match[1]);
        const offerId = decodeURIComponent(match[2]);
        if (actor.role !== 'admin' && !(actor.role === 'rider' && actor.id === riderId)) {
          throw new AppError(403, 'FORBIDDEN', 'Only the offered rider or an admin can decline this offer');
        }
        const declined = dispatchWorker.declineOffer(riderId, offerId);
        return sendJson(res, 200, declined, rateHeaders);
      }

      // --- AI Support: POST /api/support/ask ---
      if (method === 'POST' && pathname === '/api/support/ask') {
        const actor = requireAuth(req, config.jwtSecret, url.searchParams);
        const body = await readJsonBody(req);
        const orderId = assertString(body.order_id, 'order_id', { min: 1, max: 200 });
        const question = assertString(body.question, 'question', { min: 1, max: 1000 });
        const response = await aiSupport.ask({ orderId, question, actor });
        return sendJson(res, 200, response, rateHeaders);
      }

      // --- Ops Delay Summary: GET /api/ops/delays ---
      if (method === 'GET' && pathname === '/api/ops/delays') {
        const actor = requireAuth(req, config.jwtSecret, url.searchParams);
        requireRole(actor, ['admin', 'restaurant']);
        return sendJson(res, 200, aiSupport.getOpsDelaySummary(), rateHeaders);
      }

      throw new AppError(404, 'NOT_FOUND', `Route '${method} ${pathname}' not found`);
    } catch (err) {
      if (!(err instanceof AppError)) {
        console.error(`[${requestId}] Unhandled error:`, err);
      }
      sendError(res, err, requestId, rateHeaders);
    }
  }

  return http.createServer(handleRequest);
}
