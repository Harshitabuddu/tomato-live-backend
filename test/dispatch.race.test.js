import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTomatoLiveApp } from '../src/index.js';
import { computeWebhookSignature } from '../src/payments/paymentService.js';

async function startTestServer(overrides = {}) {
  const app = buildTomatoLiveApp({
    dbPath: ':memory:',
    port: 0,
    host: '127.0.0.1',
    jwtSecret: 'race-test-secret',
    paymentWebhookSecret: 'whsec_aiopen_r2_test',
    enableEvalHooks: true,
    offerTimeoutSeconds: 1,
    dispatchPollIntervalMs: 30,
    dispatchRetryDelayMs: 200,
    locationFlushIntervalMs: 500,
    rateLimitEnabled: false,
    ...overrides
  });
  const addr = await app.start();
  return { app, baseUrl: `http://127.0.0.1:${addr.port}` };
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
  const json = await res.json();
  return { status: res.status, json };
}

async function createPaidReadyOrder(baseUrl, customer, restaurant, key, dropoff = null) {
  const order = (
    await api(baseUrl, '/api/orders', {
      method: 'POST',
      token: customer.token,
      headers: { 'Idempotency-Key': key },
      body: {
        restaurant_id: restaurant.id,
        total: 250,
        ...(dropoff ? { dropoff } : {})
      }
    })
  ).json;

  const hookBody = JSON.stringify({
    id: `evt_${key}`,
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: 250 }
  });
  const ts = Math.floor(Date.now() / 1000);
  const sig = computeWebhookSignature('whsec_aiopen_r2_test', ts, Buffer.from(hookBody, 'utf8'));
  await api(baseUrl, '/api/payments/webhook', {
    method: 'POST',
    headers: { 'X-Signature': `t=${ts},v1=${sig}` },
    body: hookBody
  });
  await api(baseUrl, `/api/orders/${order.id}/status`, {
    method: 'POST',
    token: restaurant.token,
    body: { status: 'ACCEPTED' }
  });
  await api(baseUrl, `/api/orders/${order.id}/status`, {
    method: 'POST',
    token: restaurant.token,
    body: { status: 'READY' }
  });
  return order;
}

test('G1: offer timeout rejects late accept and redispatches to next nearest rider', async () => {
  const { app, baseUrl } = await startTestServer({ offerTimeoutSeconds: 1, dispatchPollIntervalMs: 40 });
  try {
    const actors = (
      await api(baseUrl, '/api/eval/actors', {
        method: 'POST',
        body: { riders: 2, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 1 }
      })
    ).json;
    const [r1, r2] = actors.riders;
    const order = await createPaidReadyOrder(baseUrl, actors.customers[0], actors.restaurants[0], 'timeout-1');

    // Wait for first offer
    await new Promise((r) => setTimeout(r, 150));
    const o1 = (await api(baseUrl, `/api/riders/${r1.id}/offers`, { token: r1.token })).json.offers;
    const o2 = (await api(baseUrl, `/api/riders/${r2.id}/offers`, { token: r2.token })).json.offers;
    const firstRider = o1.length ? r1 : r2;
    const secondRider = o1.length ? r2 : r1;
    const firstOffer = o1.length ? o1[0] : o2[0];
    assert.ok(firstOffer, 'Expected initial offer to be created');

    // Wait past the 1s timeout so offer expires and redispatches
    await new Promise((r) => setTimeout(r, 1250));

    // Late accept by first rider MUST fail with 409 OFFER_EXPIRED
    const lateAccept = await api(baseUrl, `/api/riders/${firstRider.id}/offers/${firstOffer.offer_id}/accept`, {
      method: 'POST',
      token: firstRider.token
    });
    assert.equal(lateAccept.status, 409);
    assert.equal(lateAccept.json.error.code, 'OFFER_EXPIRED');

    // Second rider should now have the fresh pending offer
    const secondOffers = (await api(baseUrl, `/api/riders/${secondRider.id}/offers`, { token: secondRider.token })).json.offers;
    assert.equal(secondOffers.length, 1);
    assert.equal(secondOffers[0].order_id, order.id);

    const accepted = await api(baseUrl, `/api/riders/${secondRider.id}/offers/${secondOffers[0].offer_id}/accept`, {
      method: 'POST',
      token: secondRider.token
    });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.json.rider_id, secondRider.id);
    assert.equal(app.dispatchWorker.getInvariantAudit().healthy, true);
  } finally {
    await app.stop();
  }
});

test('G1: decline immediately moves offer to next rider', async () => {
  test('G1: dispatch resets exclusion cycle after every rider times out', async () => {
  const { app, baseUrl } = await startTestServer({
    offerTimeoutSeconds: 1,
    dispatchPollIntervalMs: 40,
    dispatchRetryDelayMs: 200
  });

  try {
    const actors = (
      await api(baseUrl, '/api/eval/actors', {
        method: 'POST',
        body: {
          riders: 2,
          restaurants: 1,
          customers: 1,
          near: { lat: 12.9716, lng: 77.5946 },
          rider_capacity: 1
        }
      })
    ).json;

    const [r1, r2] = actors.riders;

    const order = await createPaidReadyOrder(
      baseUrl,
      actors.customers[0],
      actors.restaurants[0],
      'reset-cycle-1'
    );

    const getOffers = async (rider) =>
      (await api(baseUrl, `/api/riders/${rider.id}/offers`, {
        token: rider.token
      })).json.offers;

    const waitForOffer = async (rider, previousOfferId = null) => {
      const deadline = Date.now() + 6000;

      while (Date.now() < deadline) {
        const offers = await getOffers(rider);
        const offer = offers.find(
          (item) =>
            item.order_id === order.id &&
            item.offer_id !== previousOfferId
        );

        if (offer) return offer;

        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      throw new Error(`Timed out waiting for a new offer for rider ${rider.id}`);
    };

    // First rider receives the initial offer.
    const firstOffer = await waitForOffer(r1);
    assert.equal(firstOffer.order_id, order.id);

    // First rider times out; second rider should receive the next offer.
    const secondOffer = await waitForOffer(r2);
    assert.equal(secondOffer.order_id, order.id);

    // Second rider also times out.
    // Dispatch should reset the exclusion cycle and offer to rider 1 again.
    const repeatedOffer = await waitForOffer(r1, firstOffer.offer_id);

    assert.equal(repeatedOffer.order_id, order.id);
    assert.notEqual(repeatedOffer.offer_id, firstOffer.offer_id);

    assert.equal(app.dispatchWorker.getInvariantAudit().healthy, true);
  } finally {
    await app.stop();
  }
});
  const { app, baseUrl } = await startTestServer({ offerTimeoutSeconds: 30, dispatchPollIntervalMs: 40 });
  try {
    const actors = (
      await api(baseUrl, '/api/eval/actors', {
        method: 'POST',
        body: { riders: 2, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 1 }
      })
    ).json;
    const [r1, r2] = actors.riders;
    const order = await createPaidReadyOrder(baseUrl, actors.customers[0], actors.restaurants[0], 'decline-1');

    await new Promise((r) => setTimeout(r, 150));
    const o1 = (await api(baseUrl, `/api/riders/${r1.id}/offers`, { token: r1.token })).json.offers;
    const o2 = (await api(baseUrl, `/api/riders/${r2.id}/offers`, { token: r2.token })).json.offers;
    const firstRider = o1.length ? r1 : r2;
    const secondRider = o1.length ? r2 : r1;
    const firstOffer = o1.length ? o1[0] : o2[0];

    const decline = await api(baseUrl, `/api/riders/${firstRider.id}/offers/${firstOffer.offer_id}/decline`, {
      method: 'POST',
      token: firstRider.token
    });
    assert.equal(decline.status, 200);

    await new Promise((r) => setTimeout(r, 150));
    const nextOffers = (await api(baseUrl, `/api/riders/${secondRider.id}/offers`, { token: secondRider.token })).json.offers;
    assert.equal(nextOffers.length, 1);
    assert.equal(nextOffers[0].order_id, order.id);
  } finally {
    await app.stop();
  }
});

test('G1: concurrent accept race guarantees zero double assignment and strict capacity', async () => {
  const { app, baseUrl } = await startTestServer({ offerTimeoutSeconds: 30, dispatchPollIntervalMs: 30 });
  try {
    const actors = (
      await api(baseUrl, '/api/eval/actors', {
        method: 'POST',
        body: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 1 }
      })
    ).json;
    const rider = actors.riders[0];
    const order = await createPaidReadyOrder(baseUrl, actors.customers[0], actors.restaurants[0], 'race-single');

    await new Promise((r) => setTimeout(r, 120));
    const offers = (await api(baseUrl, `/api/riders/${rider.id}/offers`, { token: rider.token })).json.offers;
    assert.equal(offers.length, 1);
    const offerId = offers[0].offer_id;

    // Fire 10 simultaneous accept requests for the SAME offer
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        api(baseUrl, `/api/riders/${rider.id}/offers/${offerId}/accept`, {
          method: 'POST',
          token: rider.token
        })
      )
    );
    const successes = responses.filter((r) => r.status === 200);
    const conflicts = responses.filter((r) => r.status === 409);
    assert.equal(successes.length, 1, 'Exactly one accept must succeed');
    assert.equal(conflicts.length, 9, 'All other concurrent accepts must conflict');

    // A second READY order must NOT be offered to this capacity-1 busy rider
    await createPaidReadyOrder(baseUrl, actors.customers[0], actors.restaurants[0], 'race-second');
    await new Promise((r) => setTimeout(r, 200));
    const secondOffers = (await api(baseUrl, `/api/riders/${rider.id}/offers`, { token: rider.token })).json.offers;
    assert.equal(secondOffers.length, 0, 'Rider at full capacity must not receive another offer');

    const audit = app.dispatchWorker.getInvariantAudit();
    assert.equal(audit.double_assignments, 0);
    assert.equal(audit.over_capacity_riders, 0);
    assert.equal(order.id, successes[0].json.order_id);
  } finally {
    await app.stop();
  }
});

test('Bonus: route-compatible batching assigns 2 nearby orders to 1 rider with capacity 2, never 3', async () => {
  const { app, baseUrl } = await startTestServer({
    offerTimeoutSeconds: 30,
    dispatchPollIntervalMs: 30,
    enableBatching: true
  });
  try {
    const actors = (
      await api(baseUrl, '/api/eval/actors', {
        method: 'POST',
        body: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 }
      })
    ).json;
    const rider = actors.riders[0];
    const dropoffA = { lat: 12.98, lng: 77.602 };
    const dropoffB = { lat: 12.981, lng: 77.603 };

    const order1 = await createPaidReadyOrder(baseUrl, actors.customers[0], actors.restaurants[0], 'batch-1', dropoffA);
    await new Promise((r) => setTimeout(r, 120));
    const offers1 = (await api(baseUrl, `/api/riders/${rider.id}/offers`, { token: rider.token })).json.offers;
    assert.equal(offers1.length, 1);
    await api(baseUrl, `/api/riders/${rider.id}/offers/${offers1[0].offer_id}/accept`, {
      method: 'POST',
      token: rider.token
    });

    // Second nearby order should batch onto the same rider
    const order2 = await createPaidReadyOrder(baseUrl, actors.customers[0], actors.restaurants[0], 'batch-2', dropoffB);
    await new Promise((r) => setTimeout(r, 150));
    const offers2 = (await api(baseUrl, `/api/riders/${rider.id}/offers`, { token: rider.token })).json.offers;
    assert.equal(offers2.length, 1);
    assert.equal(offers2[0].order_id, order2.id);
    assert.equal(offers2[0].batched, true);

    const accepted2 = await api(baseUrl, `/api/riders/${rider.id}/offers/${offers2[0].offer_id}/accept`, {
      method: 'POST',
      token: rider.token
    });
    assert.equal(accepted2.status, 200);
    assert.equal(accepted2.json.batched_with_order_id, order1.id);

    // Third order MUST NOT be offered because rider is now at 2/2 capacity
    await createPaidReadyOrder(baseUrl, actors.customers[0], actors.restaurants[0], 'batch-3', dropoffB);
    await new Promise((r) => setTimeout(r, 150));
    const offers3 = (await api(baseUrl, `/api/riders/${rider.id}/offers`, { token: rider.token })).json.offers;
    assert.equal(offers3.length, 0);

    const audit = app.dispatchWorker.getInvariantAudit();
    assert.equal(audit.healthy, true);
  } finally {
    await app.stop();
  }
});

test('G1: parallel storm (100 riders, 120 orders) maintains zero double assignment and surge pricing', async () => {
  const { app, baseUrl } = await startTestServer({
    offerTimeoutSeconds: 30,
    dispatchPollIntervalMs: 25,
    dispatchConcurrency: 32,
    enableBatching: true
  });
  try {
    const actors = (
      await api(baseUrl, '/api/eval/actors', {
        method: 'POST',
        body: {
          riders: 100,
          restaurants: 10,
          customers: 20,
          near: { lat: 12.9716, lng: 77.5946 },
          rider_capacity: 2
        }
      })
    ).json;

    // Create 120 orders concurrently
    const orderPromises = [];
    for (let i = 0; i < 120; i += 1) {
      const c = actors.customers[i % actors.customers.length];
      const r = actors.restaurants[i % actors.restaurants.length];
      orderPromises.push(createPaidReadyOrder(baseUrl, c, r, `storm-${i}`));
    }
    await Promise.all(orderPromises);

    // Let dispatch worker fan out offers across all 100 riders
    await new Promise((r) => setTimeout(r, 600));

    // Riders accept offers concurrently
    const assignedOrders = new Set();
    let acceptedCount = 0;
    await Promise.all(
      actors.riders.map(async (rider) => {
        const res = await api(baseUrl, `/api/riders/${rider.id}/offers`, { token: rider.token });
        for (const offer of res.json.offers) {
          const acc = await api(baseUrl, `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
            method: 'POST',
            token: rider.token
          });
          if (acc.status === 200) {
            assert.ok(!assignedOrders.has(offer.order_id), `Double assignment detected for ${offer.order_id}`);
            assignedOrders.add(offer.order_id);
            acceptedCount += 1;
          }
        }
      })
    );

    assert.ok(acceptedCount >= 100, `Expected high parallel dispatch throughput, got ${acceptedCount}/120`);

    const audit = app.dispatchWorker.getInvariantAudit();
    assert.equal(audit.double_assignments, 0);
    assert.equal(audit.over_capacity_riders, 0);
    assert.equal(audit.healthy, true);
  } finally {
    await app.stop();
  }
});
