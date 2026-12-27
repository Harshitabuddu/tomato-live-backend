
/**
 * G2: Tomato Live Load & Concurrency Simulator
 *
 * Runs against a live server (--base-url=https://...)
 * or starts an isolated in-process instance.
 *
 * Verifies:
 * - Order creation and payment webhook success
 * - Restaurant acceptance and READY transitions
 * - Rider location updates and offer acceptance
 * - PICKED_UP -> DELIVERED transitions
 * - Zero double assignments
 * - Zero over-capacity riders
 * - All requested orders successfully delivered
 */

import { buildTomatoLiveApp } from '../src/index.js';
import { computeWebhookSignature } from '../src/payments/paymentService.js';

function parseArgs(argv) {
  const args = {
    orders: 200,
    riders: 100,
    restaurants: 12,
    customers: 40,
    capacity: 2,
    baseUrl: null,
    secret: process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
    pingIntervalMs: 800,
    nearLat: 12.9716,
    nearLng: 77.5946
  };

  for (const raw of argv) {
    if (!raw.startsWith('--')) continue;

    const [k, v] = raw.slice(2).split('=');

    if (k === 'orders') args.orders = Number.parseInt(v, 10);
    else if (k === 'riders') args.riders = Number.parseInt(v, 10);
    else if (k === 'restaurants') args.restaurants = Number.parseInt(v, 10);
    else if (k === 'customers') args.customers = Number.parseInt(v, 10);
    else if (k === 'capacity') args.capacity = Number.parseInt(v, 10);
    else if (k === 'base-url') args.baseUrl = v.replace(/\/+$/, '');
    else if (k === 'secret') args.secret = v;
    else if (k === 'ping-interval-ms') args.pingIntervalMs = Number.parseInt(v, 10);
  }

  for (const key of ['orders', 'riders', 'restaurants', 'customers', 'capacity', 'pingIntervalMs']) {
    if (!Number.isInteger(args[key]) || args[key] <= 0) {
      throw new Error(`Invalid --${key}: expected a positive integer.`);
    }
  }

  return args;
}

async function reqJson(baseUrl, path, {
  method = 'GET',
  token,
  body,
  headers = {}
} = {}) {
  const hdrs = { ...headers };

  if (token) hdrs.Authorization = `Bearer ${token}`;

  let payload;

  if (body !== undefined) {
    hdrs['Content-Type'] = 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: hdrs,
    body: payload
  });

  const text = await res.text();

  let json;

  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw_response: text };
  }

  return {
    status: res.status,
    json
  };
}

function requireStatus(result, expected, operation) {
  if (!expected.includes(result.status)) {
    throw new Error(
      `${operation} failed: HTTP ${result.status} | ${JSON.stringify(result.json)}`
    );
  }

  return result.json;
}

async function main() {
  const cfg = parseArgs(process.argv.slice(2));

  let app = null;
  let baseUrl = cfg.baseUrl;

  if (!baseUrl) {
    app = buildTomatoLiveApp({
      dbPath: ':memory:',
      port: 0,
      host: '127.0.0.1',
      enableEvalHooks: true,
      paymentWebhookSecret: cfg.secret,
      offerTimeoutSeconds: 30,
      dispatchPollIntervalMs: 50,
      dispatchConcurrency: 32,
      enableBatching: true,
      rateLimitEnabled: false
    });

    const addr = await app.start();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }

  console.log(`Tomato Live Simulator starting -> ${baseUrl}`);
  console.log(
    `Plan: ${cfg.orders} orders | ${cfg.riders} moving riders (capacity ${cfg.capacity}) | ${cfg.restaurants} restaurants`
  );

  const startedAt = Date.now();

  let running = true;
  let riderLoopPromise = Promise.resolve();

  const failures = [];
  const assignedByOrder = new Map();

  let totalPings = 0;
  let totalAccepted = 0;
  let totalDelivered = 0;
  let totalDoubleAssignments = 0;

  let createdCount = 0;
  let paymentSuccessCount = 0;
  let acceptedStatusCount = 0;
  let readyStatusCount = 0;
  let pickedUpStatusCount = 0;

  try {
    const actorsRes = await reqJson(baseUrl, '/api/eval/actors', {
      method: 'POST',
      body: {
        riders: cfg.riders,
        restaurants: cfg.restaurants,
        customers: cfg.customers,
        near: {
          lat: cfg.nearLat,
          lng: cfg.nearLng
        },
        rider_capacity: cfg.capacity
      }
    });

    const actors = requireStatus(actorsRes, [201], 'Create evaluation actors');

    const { riders, restaurants, customers } = actors;

    if (
      !Array.isArray(riders) ||
      !Array.isArray(restaurants) ||
      !Array.isArray(customers) ||
      !riders.length ||
      !restaurants.length ||
      !customers.length
    ) {
      throw new Error('Evaluation actor response contains missing or empty actor arrays.');
    }

    const riderState = riders.map((r, i) => ({
      ...r,
      lat: cfg.nearLat + Math.cos(i) * 0.008,
      lng: cfg.nearLng + Math.sin(i) * 0.008,
      angle: (i * 0.7) % (Math.PI * 2)
    }));

    // Moving rider loop.
    // Each iteration is awaited before the next one begins.
    async function processRiders() {
      if (!running) return;

      await Promise.all(
        riderState.map(async (r) => {
          if (!running) return;

          try {
            r.angle += 0.15;
            r.lat += Math.cos(r.angle) * 0.0004;
            r.lng += Math.sin(r.angle) * 0.0004;

            const locationRes = await reqJson(
              baseUrl,
              `/api/riders/${r.id}/location`,
              {
                method: 'POST',
                token: r.token,
                body: {
                  lat: r.lat,
                  lng: r.lng,
                  speed_mps: 6.2
                }
              }
            );

            requireStatus(locationRes, [200], `Location update for ${r.id}`);
            totalPings += 1;

            const offersRes = await reqJson(
              baseUrl,
              `/api/riders/${r.id}/offers`,
              { token: r.token }
            );

            const offersData = requireStatus(
              offersRes,
              [200],
              `Fetch offers for ${r.id}`
            );

            for (const offer of offersData.offers || []) {
              if (!running) return;

              const acc = await reqJson(
                baseUrl,
                `/api/riders/${r.id}/offers/${offer.offer_id}/accept`,
                {
                  method: 'POST',
                  token: r.token
                }
              );

              // Another rider may have accepted or the offer may have expired.
              if (acc.status !== 200) continue;

              if (assignedByOrder.has(offer.order_id)) {
                totalDoubleAssignments += 1;
                failures.push(`Duplicate assignment detected: ${offer.order_id}`);
                continue;
              }

              assignedByOrder.set(offer.order_id, r.id);
              totalAccepted += 1;

              const pickupRes = await reqJson(
                baseUrl,
                `/api/orders/${offer.order_id}/status`,
                {
                  method: 'POST',
                  token: r.token,
                  body: { status: 'PICKED_UP' }
                }
              );

              requireStatus(
                pickupRes,
                [200],
                `PICKED_UP transition for ${offer.order_id}`
              );

              pickedUpStatusCount += 1;

              const deliveredRes = await reqJson(
                baseUrl,
                `/api/orders/${offer.order_id}/status`,
                {
                  method: 'POST',
                  token: r.token,
                  body: { status: 'DELIVERED' }
                }
              );

              requireStatus(
                deliveredRes,
                [200],
                `DELIVERED transition for ${offer.order_id}`
              );

              totalDelivered += 1;
            }
          } catch (err) {
            failures.push(`Rider ${r.id}: ${err.message}`);
          }
        })
      );
    }

    // Controlled non-overlapping rider polling.
    async function riderLoop() {
      while (running) {
        await processRiders();

        if (running) {
          await new Promise((resolve) =>
            setTimeout(resolve, cfg.pingIntervalMs)
          );
        }
      }
    }

    riderLoopPromise = riderLoop();

    // Create orders in concurrent waves.
    const waveSize = 25;

    for (let i = 0; i < cfg.orders; i += waveSize) {
      const sliceEnd = Math.min(cfg.orders, i + waveSize);

      await Promise.all(
        Array.from({ length: sliceEnd - i }, async (_, offset) => {
          const j = i + offset;
          const customer = customers[j % customers.length];
          const restaurant = restaurants[j % restaurants.length];

          try {
            const orderRes = await reqJson(baseUrl, '/api/orders', {
              method: 'POST',
              token: customer.token,
              headers: {
                'Idempotency-Key': `sim-${startedAt}-${j}`
              },
              body: {
                restaurant_id: restaurant.id,
                items: [
                  {
                    name: 'Masala Dosa',
                    quantity: 1,
                    price: 180
                  }
                ],
                dropoff: {
                  lat: cfg.nearLat + ((j % 11) - 5) * 0.0025,
                  lng: cfg.nearLng + ((j % 7) - 3) * 0.0025
                }
              }
            });

            const order = requireStatus(
              orderRes,
              [200, 201],
              `Create order ${j + 1}`
            );

            if (!order.id || !Number.isFinite(Number(order.total))) {
              throw new Error(`Order ${j + 1} response is missing id or total.`);
            }

            createdCount += 1;

            const hookBody = JSON.stringify({
              id: `evt_sim_${startedAt}_${j}`,
              type: 'payment.succeeded',
              data: {
                order_id: order.id,
                amount: order.total
              }
            });

            const timestamp = Math.floor(Date.now() / 1000);

            const signature = computeWebhookSignature(
              cfg.secret,
              timestamp,
              Buffer.from(hookBody, 'utf8')
            );

            const paymentRes = await reqJson(
              baseUrl,
              '/api/payments/webhook',
              {
                method: 'POST',
                headers: {
                  'X-Signature': `t=${timestamp},v1=${signature}`
                },
                body: hookBody
              }
            );

            requireStatus(paymentRes, [200], `Payment webhook for ${order.id}`);
            paymentSuccessCount += 1;

            const acceptRes = await reqJson(
              baseUrl,
              `/api/orders/${order.id}/status`,
              {
                method: 'POST',
                token: restaurant.token,
                body: { status: 'ACCEPTED' }
              }
            );

            requireStatus(acceptRes, [200], `ACCEPTED transition for ${order.id}`);
            acceptedStatusCount += 1;

            const readyRes = await reqJson(
              baseUrl,
              `/api/orders/${order.id}/status`,
              {
                method: 'POST',
                token: restaurant.token,
                body: { status: 'READY' }
              }
            );

            requireStatus(readyRes, [200], `READY transition for ${order.id}`);
            readyStatusCount += 1;
          } catch (err) {
            failures.push(`Order ${j + 1}: ${err.message}`);
          }
        })
      );
    }

    // Wait up to 20 seconds for all successfully created orders.
    const waitDeadline = Date.now() + 20000;

    while (
      totalDelivered < createdCount &&
      Date.now() < waitDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  } finally {
    running = false;
    await riderLoopPromise;
  }

  let metrics = null;

  try {
    const metricsRes = await reqJson(baseUrl, '/api/ops/metrics');

    requireStatus(metricsRes, [200], 'Fetch operations metrics');
    metrics = metricsRes.json;
  } catch (err) {
    failures.push(`Metrics: ${err.message}`);
  }
    if (app) {
    await app.stop();
  }

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);

  const dbDoubleAssignments =
    metrics?.invariants?.double_assignments ?? 'unavailable';

  const overCapacity =
    metrics?.invariants?.over_capacity_riders ?? 'unavailable';

  const healthy =
    metrics?.invariants?.healthy ?? false;

  const batchedOffers =
    metrics?.dispatch?.batchedOffersCreated ?? 'unavailable';

  const incompleteDeliveries = createdCount - totalDelivered;

  console.log('\n--- Simulation Report ---');
  console.log(`Elapsed:                  ${elapsedSec}s`);
  console.log(`Requested orders:         ${cfg.orders}`);
  console.log(`Orders created:           ${createdCount}/${cfg.orders}`);
  console.log(`Successful payments:      ${paymentSuccessCount}/${createdCount}`);
  console.log(`Accepted transitions:     ${acceptedStatusCount}/${createdCount}`);
  console.log(`Ready transitions:        ${readyStatusCount}/${createdCount}`);
  console.log(`Offers accepted:          ${totalAccepted}`);
  console.log(`Picked up transitions:    ${pickedUpStatusCount}`);
  console.log(`Orders delivered:         ${totalDelivered}/${createdCount}`);
  console.log(`Incomplete deliveries:    ${incompleteDeliveries}`);
  console.log(`Location pings sent:      ${totalPings}`);
  console.log(`Batched offers:           ${batchedOffers}`);
  console.log(`Double assignments:       ${totalDoubleAssignments}`);
  console.log(`Database double audit:    ${dbDoubleAssignments}`);
  console.log(`Over-capacity riders:     ${overCapacity}`);
  console.log(`Healthy invariants:       ${healthy}`);
  console.log(`Recorded failures:        ${failures.length}`);

  if (failures.length > 0) {
    console.log('\n--- Failure Details (first 20) ---');

    for (const failure of failures.slice(0, 20)) {
      console.log(`- ${failure}`);
    }
  }

  const passed =
    createdCount === cfg.orders &&
    paymentSuccessCount === cfg.orders &&
    acceptedStatusCount === cfg.orders &&
    readyStatusCount === cfg.orders &&
    totalAccepted === cfg.orders &&
    pickedUpStatusCount === cfg.orders &&
    totalDelivered === cfg.orders &&
    incompleteDeliveries === 0 &&
    totalDoubleAssignments === 0 &&
    dbDoubleAssignments === 0 &&
    overCapacity === 0 &&
    healthy === true &&
    failures.length === 0;

  console.log('\n================================');
  console.log(passed ? 'SIMULATION PASSED' : 'SIMULATION FAILED');
  console.log('================================');

  if (!passed) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('\nSIMULATOR ERROR:', err);
  process.exit(1);
});
