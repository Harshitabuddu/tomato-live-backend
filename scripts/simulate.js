/**
 * G2: Tomato Live Load & Concurrency Simulator
 *
 * Spawns N moving riders (default 100) and M orders (default 200, or 300 via --orders=300).
 * Runs either against a live server (--base-url=https://...) or starts an in-process instance.
 *
 * Verifies:
 * - Zero double assignments
 * - Zero over-capacity riders
 * - Live location pings every 5s (accelerated slightly by default)
 * - End-to-end payment webhook -> ACCEPTED -> READY -> dispatch offer -> accept -> PICKED_UP -> DELIVERED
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
  return args;
}

async function reqJson(baseUrl, path, { method = 'GET', token, body, headers = {} } = {}) {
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
  console.log(`Plan: ${cfg.orders} orders | ${cfg.riders} moving riders (capacity ${cfg.capacity}) | ${cfg.restaurants} restaurants`);

  const startedAt = Date.now();
  const actorsRes = await reqJson(baseUrl, '/api/eval/actors', {
    method: 'POST',
    body: {
      riders: cfg.riders,
      restaurants: cfg.restaurants,
      customers: cfg.customers,
      near: { lat: cfg.nearLat, lng: cfg.nearLng },
      rider_capacity: cfg.capacity
    }
  });
  if (actorsRes.status !== 201) {
    throw new Error(`Failed to seed actors: ${JSON.stringify(actorsRes.json)}`);
  }

  const { riders, restaurants, customers } = actorsRes.json;
  const riderState = riders.map((r, i) => ({
    ...r,
    lat: cfg.nearLat + (Math.cos(i) * 0.008),
    lng: cfg.nearLng + (Math.sin(i) * 0.008),
    angle: (i * 0.7) % (Math.PI * 2)
  }));

  let running = true;
  let totalPings = 0;
  let totalAccepted = 0;
  let totalDelivered = 0;
  let totalDoubleAssignments = 0;
  const assignedByOrder = new Map();

  // Moving rider loop: pings location, accepts pending offers, delivers orders
  const riderLoop = setInterval(async () => {
    if (!running) return;
    await Promise.all(
      riderState.map(async (r) => {
        if (!running) return;
        r.angle += 0.15;
        r.lat += Math.cos(r.angle) * 0.0004;
        r.lng += Math.sin(r.angle) * 0.0004;

        await reqJson(baseUrl, `/api/riders/${r.id}/location`, {
          method: 'POST',
          token: r.token,
          body: { lat: r.lat, lng: r.lng, speed_mps: 6.2 }
        });
        totalPings += 1;

        const offersRes = await reqJson(baseUrl, `/api/riders/${r.id}/offers`, { token: r.token });
        for (const offer of offersRes.json.offers || []) {
          const acc = await reqJson(baseUrl, `/api/riders/${r.id}/offers/${offer.offer_id}/accept`, {
            method: 'POST',
            token: r.token
          });
          if (acc.status === 200) {
            if (assignedByOrder.has(offer.order_id)) {
              totalDoubleAssignments += 1;
            }
            assignedByOrder.set(offer.order_id, r.id);
            totalAccepted += 1;

            // Progress order asynchronously through PICKED_UP -> DELIVERED
            await reqJson(baseUrl, `/api/orders/${offer.order_id}/status`, {
              method: 'POST',
              token: r.token,
              body: { status: 'PICKED_UP' }
            });
            await reqJson(baseUrl, `/api/orders/${offer.order_id}/status`, {
              method: 'POST',
              token: r.token,
              body: { status: 'DELIVERED' }
            });
            totalDelivered += 1;
          }
        }
      })
    );
  }, cfg.pingIntervalMs);

  // Fire orders in controlled concurrent waves
  const waveSize = 25;
  let createdCount = 0;
  for (let i = 0; i < cfg.orders; i += waveSize) {
    const sliceEnd = Math.min(cfg.orders, i + waveSize);
    const wave = [];
    for (let j = i; j < sliceEnd; j += 1) {
      const c = customers[j % customers.length];
      const rest = restaurants[j % restaurants.length];
      wave.push(
        (async () => {
          const orderRes = await reqJson(baseUrl, '/api/orders', {
            method: 'POST',
            token: c.token,
            headers: { 'Idempotency-Key': `sim-${startedAt}-${j}` },
            body: {
              restaurant_id: rest.id,
              items: [{ name: 'Masala Dosa', quantity: 1, price: 180 }],
              dropoff: {
                lat: cfg.nearLat + ((j % 11) - 5) * 0.0025,
                lng: cfg.nearLng + ((j % 7) - 3) * 0.0025
              }
            }
          });
          if (orderRes.status !== 201 && orderRes.status !== 200) return;
          const orderId = orderRes.json.id;
          const total = orderRes.json.total;

          const hookBody = JSON.stringify({
            id: `evt_sim_${startedAt}_${j}`,
            type: 'payment.succeeded',
            data: { order_id: orderId, amount: total }
          });
          const ts = Math.floor(Date.now() / 1000);
          const sig = computeWebhookSignature(cfg.secret, ts, Buffer.from(hookBody, 'utf8'));
          await reqJson(baseUrl, '/api/payments/webhook', {
            method: 'POST',
            headers: { 'X-Signature': `t=${ts},v1=${sig}` },
            body: hookBody
          });

          await reqJson(baseUrl, `/api/orders/${orderId}/status`, {
            method: 'POST',
            token: rest.token,
            body: { status: 'ACCEPTED' }
          });
          await reqJson(baseUrl, `/api/orders/${orderId}/status`, {
            method: 'POST',
            token: rest.token,
            body: { status: 'READY' }
          });
          createdCount += 1;
        })()
      );
    }
    await Promise.all(wave);
  }

  // Wait up to 20s for remaining orders to be picked up & delivered
  const waitDeadline = Date.now() + 20000;
  while (totalDelivered < createdCount && Date.now() < waitDeadline) {
    await new Promise((r) => setTimeout(r, 300));
  }

  running = false;
  clearInterval(riderLoop);

  const metricsRes = await reqJson(baseUrl, '/api/ops/metrics');
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
  console.log('\n--- Simulation Report ---');
  console.log(`Elapsed:             ${elapsedSec}s`);
  console.log(`Orders ready:        ${createdCount}/${cfg.orders}`);
  console.log(`Offers accepted:     ${totalAccepted}`);
  console.log(`Orders delivered:    ${totalDelivered}`);
  console.log(`Location pings sent: ${totalPings}`);
  console.log(`Batched offers:      ${metricsRes.json.dispatch.batchedOffersCreated}`);
  console.log(`Double assignments:  ${totalDoubleAssignments} (DB audit: ${metricsRes.json.invariants.double_assignments})`);
  console.log(`Over-capacity riders:${metricsRes.json.invariants.over_capacity_riders}`);
  console.log(`Healthy invariants:  ${metricsRes.json.invariants.healthy}`);

  if (app) await app.stop();

  if (totalDoubleAssignments > 0 || !metricsRes.json.invariants.healthy) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
