import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTomatoLiveApp } from '../src/index.js';
import { computeWebhookSignature } from '../src/payments/paymentService.js';

async function startTestServer(overrides = {}) {
  const app = buildTomatoLiveApp({
    dbPath: ':memory:',
    port: 0,
    host: '127.0.0.1',
    jwtSecret: 'test-jwt-secret',
    paymentWebhookSecret: 'whsec_aiopen_r2_test',
    enableEvalHooks: true,
    offerTimeoutSeconds: 30,
    dispatchPollIntervalMs: 50,
    locationFlushIntervalMs: 200,
    locationSweepIntervalMs: 5000,
    rateLimitEnabled: false,
    ...overrides
  });
  const addr = await app.start();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return { app, baseUrl };
}

async function api(baseUrl, path, { method = 'GET', token, body, headers = {} } = {}) {
  const hdrs = { ...headers };
  if (token) hdrs.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    hdrs['Content-Type'] = 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${path}`, { method, headers: hdrs, body: payload });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, json, text };
}

function signWebhook(secret, rawBody, timestampSec = Math.floor(Date.now() / 1000)) {
  const sig = computeWebhookSignature(secret, timestampSec, Buffer.from(rawBody, 'utf8'));
  return `t=${timestampSec},v1=${sig}`;
}

test('OpenAPI docs, /openapi.json, health, and eval actors contract', async () => {
  const { app, baseUrl } = await startTestServer();
  try {
    const health = await api(baseUrl, '/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.status, 'ok');

    const docs = await api(baseUrl, '/docs');
    assert.equal(docs.status, 200);
    assert.match(docs.text, /Tomato Live API Docs/);

    const spec = await api(baseUrl, '/openapi.json');
    assert.equal(spec.status, 200);
    assert.equal(spec.json.openapi, '3.1.0');
    assert.ok(spec.json.paths['/api/orders']);
    assert.ok(spec.json.paths['/api/eval/actors']);
    assert.ok(spec.json.paths['/api/payments/webhook']);

    const evalRes = await api(baseUrl, '/api/eval/actors', {
      method: 'POST',
      body: {
        riders: 3,
        restaurants: 1,
        customers: 2,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2
      }
    });
    assert.equal(evalRes.status, 201);
    assert.equal(evalRes.json.riders.length, 3);
    assert.equal(evalRes.json.restaurants.length, 1);
    assert.equal(evalRes.json.customers.length, 2);
    assert.equal(evalRes.json.riders[0].capacity, 2);
    assert.ok(evalRes.json.riders[0].id);
    assert.ok(evalRes.json.riders[0].token);
    assert.ok(evalRes.json.restaurants[0].id);
    assert.ok(evalRes.json.customers[0].token);
  } finally {
    await app.stop();
  }
});

test('Eval hook is rejected when ENABLE_EVAL_HOOKS is false', async () => {
  const { app, baseUrl } = await startTestServer({ enableEvalHooks: false });
  try {
    const res = await api(baseUrl, '/api/eval/actors', {
      method: 'POST',
      body: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.97, lng: 77.59 } }
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, 'EVAL_HOOKS_DISABLED');
  } finally {
    await app.stop();
  }
});

test('M1/M2/M6: auth, idempotent orders, payment webhook security, and state machine', async () => {
  const { app, baseUrl } = await startTestServer();
  try {
    // Register & login flow
    const reg = await api(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { email: 'alice@example.com', password: 'secretpassword', role: 'customer', name: 'Alice' }
    });
    assert.equal(reg.status, 201);
    assert.ok(reg.json.token);

    const login = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: 'alice@example.com', password: 'secretpassword' }
    });
    assert.equal(login.status, 200);
    assert.ok(login.json.token);

    // Bad auth token returns consistent error envelope
    const unauth = await api(baseUrl, '/api/orders', { token: 'bad.token.here' });
    assert.equal(unauth.status, 401);
    assert.ok(unauth.json.error.code);
    assert.ok(unauth.json.error.message);
    assert.ok(unauth.json.error.request_id);

    // Seed actors
    const actors = (
      await api(baseUrl, '/api/eval/actors', {
        method: 'POST',
        body: {
          riders: 1,
          restaurants: 1,
          customers: 1,
          near: { lat: 12.9716, lng: 77.5946 },
          rider_capacity: 2
        }
      })
    ).json;
    const customer = actors.customers[0];
    const restaurant = actors.restaurants[0];
    const rider = actors.riders[0];

    // Missing Idempotency-Key rejected
    const missingKey = await api(baseUrl, '/api/orders', {
      method: 'POST',
      token: customer.token,
      body: { restaurant_id: restaurant.id, items: [{ name: 'Paneer Roll', qty: 2, price: 150 }] }
    });
    assert.equal(missingKey.status, 400);
    assert.equal(missingKey.json.error.code, 'MISSING_IDEMPOTENCY_KEY');

    // Create order idempotently
    const orderPayload = {
      restaurant_id: restaurant.id,
      items: [{ name: 'Paneer Roll', quantity: 2, price: 150 }],
      dropoff: { lat: 12.9816, lng: 77.6046 }
    };
    const created = await api(baseUrl, '/api/orders', {
      method: 'POST',
      token: customer.token,
      headers: { 'Idempotency-Key': 'idem-order-001' },
      body: orderPayload
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.status, 'PLACED');
    assert.equal(created.json.total, 300);
    assert.equal(created.json.payment_status, 'PENDING');
    const orderId = created.json.id;

    // Replay same Idempotency-Key -> same order id, 200 OK
    const replay = await api(baseUrl, '/api/orders', {
      method: 'POST',
      token: customer.token,
      headers: { 'Idempotency-Key': 'idem-order-001' },
      body: orderPayload
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.json.id, orderId);
    assert.equal(replay.headers.get('idempotent-replayed'), 'true');

    // Reuse Idempotency-Key with DIFFERENT payload -> 409 conflict
    const conflict = await api(baseUrl, '/api/orders', {
      method: 'POST',
      token: customer.token,
      headers: { 'Idempotency-Key': 'idem-order-001' },
      body: { ...orderPayload, total: 999 }
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.error.code, 'IDEMPOTENCY_CONFLICT');

    // Illegal state jump PLACED -> DELIVERED rejected
    const illegalJump = await api(baseUrl, `/api/orders/${orderId}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'DELIVERED' }
    });
    assert.equal(illegalJump.status, 409);
    assert.equal(illegalJump.json.error.code, 'INVALID_STATE_TRANSITION');

    // M6: Accepting BEFORE payment succeeds must fail with 409 PAYMENT_REQUIRED
    const acceptBeforePay = await api(baseUrl, `/api/orders/${orderId}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'ACCEPTED' }
    });
    assert.equal(acceptBeforePay.status, 409);
    assert.equal(acceptBeforePay.json.error.code, 'PAYMENT_REQUIRED');

    // Forged payment webhook rejected
    const webhookBody = JSON.stringify({
      id: 'evt_pay_001',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 300 }
    });
    const forged = await api(baseUrl, '/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': signWebhook('wrong_secret', webhookBody) },
      body: webhookBody
    });
    assert.equal(forged.status, 401);
    assert.equal(forged.json.error.code, 'INVALID_SIGNATURE');

    // Replayed old timestamp webhook rejected
    const oldTs = Math.floor(Date.now() / 1000) - 900;
    const staleHook = await api(baseUrl, '/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': signWebhook('whsec_aiopen_r2_test', webhookBody, oldTs) },
      body: webhookBody
    });
    assert.equal(staleHook.status, 401);
    assert.equal(staleHook.json.error.code, 'WEBHOOK_TIMESTAMP_EXPIRED');

    // Wrong amount webhook rejected
    const badAmountBody = JSON.stringify({
      id: 'evt_pay_bad_amt',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 1 }
    });
    const badAmount = await api(baseUrl, '/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': signWebhook('whsec_aiopen_r2_test', badAmountBody) },
      body: badAmountBody
    });
    assert.equal(badAmount.status, 400);
    assert.equal(badAmount.json.error.code, 'PAYMENT_AMOUNT_MISMATCH');

    // Valid payment webhook succeeds
    const validHook = await api(baseUrl, '/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': signWebhook('whsec_aiopen_r2_test', webhookBody) },
      body: webhookBody
    });
    assert.equal(validHook.status, 200);
    assert.equal(validHook.json.received, true);
    assert.equal(validHook.json.duplicate, false);

    // Duplicate webhook event id is idempotently ignored
    const dupHook = await api(baseUrl, '/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': signWebhook('whsec_aiopen_r2_test', webhookBody) },
      body: webhookBody
    });
    assert.equal(dupHook.status, 200);
    assert.equal(dupHook.json.duplicate, true);

    // Restaurant can now ACCEPT -> READY
    const accepted = await api(baseUrl, `/api/orders/${orderId}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'ACCEPTED' }
    });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.json.status, 'ACCEPTED');

    const ready = await api(baseUrl, `/api/orders/${orderId}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'READY' }
    });
    assert.equal(ready.status, 200);
    assert.equal(ready.json.status, 'READY');

    // Wait briefly for async dispatch worker to send offer
    await new Promise((r) => setTimeout(r, 150));
    const offersRes = await api(baseUrl, `/api/riders/${rider.id}/offers`, { token: rider.token });
    assert.equal(offersRes.status, 200);
    assert.equal(offersRes.json.offers.length, 1);
    assert.equal(offersRes.json.offers[0].order_id, orderId);

    const offerId = offersRes.json.offers[0].offer_id;
    const acceptOfferRes = await api(baseUrl, `/api/riders/${rider.id}/offers/${offerId}/accept`, {
      method: 'POST',
      token: rider.token
    });
    assert.equal(acceptOfferRes.status, 200);
    assert.equal(acceptOfferRes.json.order_id, orderId);

    // Rider picks up -> cannot cancel after PICKED_UP -> delivers
    const pickedUp = await api(baseUrl, `/api/orders/${orderId}/status`, {
      method: 'POST',
      token: rider.token,
      body: { status: 'PICKED_UP' }
    });
    assert.equal(pickedUp.status, 200);

    const cancelAfterPickup = await api(baseUrl, `/api/orders/${orderId}/status`, {
      method: 'POST',
      token: customer.token,
      body: { status: 'CANCELLED', reason: 'Changed my mind' }
    });
    assert.equal(cancelAfterPickup.status, 409);

    const delivered = await api(baseUrl, `/api/orders/${orderId}/status`, {
      method: 'POST',
      token: rider.token,
      body: { status: 'DELIVERED' }
    });
    assert.equal(delivered.status, 200);
    assert.equal(delivered.json.status, 'DELIVERED');
  } finally {
    await app.stop();
  }
});

test('M3/M5/M7: location offline detection, live SSE tracking with ETA, and grounded AI support', async () => {
  const { app, baseUrl } = await startTestServer({ riderOfflineSeconds: 60 });
  try {
    const actors = (
      await api(baseUrl, '/api/eval/actors', {
        method: 'POST',
        body: { riders: 2, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 }
      })
    ).json;
    const [riderA, riderB] = actors.riders;
    const restaurant = actors.restaurants[0];
    const customer = actors.customers[0];

    // Verify stale out-of-order ping is rejected
    const now = Date.now();
    await api(baseUrl, `/api/riders/${riderA.id}/location`, {
      method: 'POST',
      token: riderA.token,
      body: { lat: 12.972, lng: 77.595, timestamp: now }
    });
    const stalePing = await api(baseUrl, `/api/riders/${riderA.id}/location`, {
      method: 'POST',
      token: riderA.token,
      body: { lat: 12.999, lng: 77.999, timestamp: now - 5000 }
    });
    assert.equal(stalePing.status, 200);
    assert.equal(stalePing.json.stale, true);

    // Simulate riderB silent for 65 seconds -> sweeper marks offline
    const entryB = app.locationStore.riders.get(riderB.id);
    entryB.lastSeenAt = now - 65000;
    const offlineIds = app.locationStore.sweepOffline(now);
    assert.ok(offlineIds.includes(riderB.id));
    assert.equal(app.locationStore.getLocation(riderB.id, now).is_online, false);

    // Create, pay, accept, ready an order
    const order = (
      await api(baseUrl, '/api/orders', {
        method: 'POST',
        token: customer.token,
        headers: { 'Idempotency-Key': 'track-1' },
        body: { restaurant_id: restaurant.id, total: 220, dropoff: { lat: 12.985, lng: 77.61 } }
      })
    ).json;

    const hookBody = JSON.stringify({ id: 'evt_track_1', type: 'payment.succeeded', data: { order_id: order.id, amount: 220 } });
    await api(baseUrl, '/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': signWebhook('whsec_aiopen_r2_test', hookBody) },
      body: hookBody
    });
    await api(baseUrl, `/api/orders/${order.id}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'ACCEPTED' }
    });

    // Open SSE tracking stream
    const ac = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/orders/${order.id}/track`, {
      headers: { Authorization: `Bearer ${customer.token}` },
      signal: ac.signal
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type'), /text\/event-stream/);

    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let receivedText = '';
    const collectUntil = async (substr, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (!receivedText.includes(substr) && Date.now() < deadline) {
        const chunk = await Promise.race([
          reader.read(),
          new Promise((_, rej) => setTimeout(() => rej(new Error(`Timeout waiting for ${substr}`)), 500))
        ]);
        if (chunk.done) break;
        receivedText += decoder.decode(chunk.value, { stream: true });
      }
      assert.ok(receivedText.includes(substr), `Expected SSE stream to include '${substr}'`);
    };

    await collectUntil('event: order.snapshot');

    // Trigger READY -> offer -> accept -> rider ping
    await api(baseUrl, `/api/orders/${order.id}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'READY' }
    });
    await collectUntil('event: offer.created');

    const offers = (await api(baseUrl, `/api/riders/${riderA.id}/offers`, { token: riderA.token })).json.offers;
    assert.equal(offers.length, 1);
    await api(baseUrl, `/api/riders/${riderA.id}/offers/${offers[0].offer_id}/accept`, {
      method: 'POST',
      token: riderA.token
    });
    await collectUntil('event: offer.accepted');

    await api(baseUrl, `/api/riders/${riderA.id}/location`, {
      method: 'POST',
      token: riderA.token,
      body: { lat: 12.976, lng: 77.601, speed_mps: 6.5 }
    });
    await collectUntil('event: rider.location');
    assert.match(receivedText, /"eta_seconds":\d+/);
    ac.abort();

    // M7: AI Support answers grounded in real tool calls
    const supportRes = await api(baseUrl, '/api/support/ask', {
      method: 'POST',
      token: customer.token,
      body: { order_id: order.id, question: 'Where is my order and why is it late?' }
    });
    assert.equal(supportRes.status, 200);
    assert.equal(supportRes.json.grounded, true);
    assert.equal(supportRes.json.status, 'READY');
    assert.match(supportRes.json.answer, /READY/);
    assert.ok(Array.isArray(supportRes.json.tool_calls));
    assert.ok(supportRes.json.tool_calls.length >= 4);
    assert.ok(supportRes.json.delay_classification.reason_code);

    // Non-owner cannot ask AI support about another customer's order
    const otherActors = (
      await api(baseUrl, '/api/eval/actors', {
        method: 'POST',
        body: { riders: 0, restaurants: 0, customers: 1, near: { lat: 12.97, lng: 77.59 } }
      })
    ).json;
    const forbiddenSupport = await api(baseUrl, '/api/support/ask', {
      method: 'POST',
      token: otherActors.customers[0].token,
      body: { order_id: order.id, question: 'Where is it?' }
    });
    assert.equal(forbiddenSupport.status, 403);

    // Ops delay endpoint returns classified active orders
    const opsDelays = await api(baseUrl, '/api/ops/delays', { token: restaurant.token });
    assert.equal(opsDelays.status, 200);
    assert.ok(opsDelays.json.total_active_orders >= 1);
  } finally {
    await app.stop();
  }
});

test('Bonus: rate limiter enforces 429 RATE_LIMITED with headers', async () => {
  const { app, baseUrl } = await startTestServer({
    rateLimitEnabled: true,
    rateLimitMaxRequests: 3,
    rateLimitWindowMs: 10000
  });
  try {
    for (let i = 0; i < 3; i += 1) {
      const ok = await api(baseUrl, '/api/restaurants');
      assert.equal(ok.status, 200);
      assert.equal(ok.headers.get('x-ratelimit-limit'), '3');
    }
    const blocked = await api(baseUrl, '/api/restaurants');
    assert.equal(blocked.status, 429);
    assert.equal(blocked.json.error.code, 'RATE_LIMITED');
  } finally {
    await app.stop();
  }
});
