import crypto from 'node:crypto';
import { AppError } from '../errors.js';
import { estimateOrderEtaSeconds, haversineKm } from '../location/geo.js';

/**
 * Async Dispatch Worker driven by DispatchQueue (never runs inside HTTP request handlers).
 *
 * Guarantees:
 * - Zero double assignment (DB partial unique indexes + atomic BEGIN IMMEDIATE transitions)
 * - Zero over-capacity (rider active_orders < capacity checked atomically on accept + reserved on offer)
 * - Late accept safety (expires_at > now enforced inside SQL UPDATE before timeout worker even fires)
 * - Bonus: Surge-aware assignment + route-compatible 2-order batching
 */
export class DispatchWorker {
  constructor({ database, config, queue, locationStore, realtimeHub }) {
    this.database = database;
    this.config = config;
    this.queue = queue;
    this.locationStore = locationStore;
    this.realtimeHub = realtimeHub;

    this.pollTimer = null;
    this.pendingImmediate = null;
    this.stopped = true;
    this.draining = false;
    this.drainRequested = false;

    this.metrics = {
      jobsProcessed: 0,
      jobsFailed: 0,
      offersCreated: 0,
      offersAccepted: 0,
      offersDeclined: 0,
      offersExpired: 0,
      batchedOffersCreated: 0,
      lateAcceptsRejected: 0,
      noRiderRetries: 0
    };

    this._onJob = () => this.kick();
    this._prepareStatements();
  }

  _prepareStatements() {
    const db = this.database.db;
    this.stmtGetOrder = db.prepare(`SELECT * FROM orders WHERE id = ?`);
    this.stmtGetPendingOfferForOrder = db.prepare(`
      SELECT * FROM dispatch_offers WHERE order_id = ? AND status = 'PENDING' LIMIT 1
    `);
    this.stmtGetOfferById = db.prepare(`SELECT * FROM dispatch_offers WHERE id = ?`);
    this.stmtGetRiderById = db.prepare(`SELECT * FROM riders WHERE id = ?`);
    this.stmtCountPendingByRider = db.prepare(`
      SELECT rider_id, COUNT(*) as cnt
      FROM dispatch_offers
      WHERE status = 'PENDING' AND expires_at > ?
      GROUP BY rider_id
    `);
    this.stmtGetActiveOrdersForRider = db.prepare(`
      SELECT id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, status
      FROM orders
      WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP')
    `);
    this.stmtGetAttemptedRiders = db.prepare(`
      SELECT DISTINCT rider_id FROM dispatch_offers
      WHERE order_id = ? AND status IN ('DECLINED', 'EXPIRED')
    `);
    this.stmtCountReadyUnassigned = db.prepare(`
      SELECT COUNT(*) as cnt FROM orders WHERE status = 'READY' AND rider_id IS NULL
    `);
    this.stmtInsertOffer = db.prepare(`
      INSERT INTO dispatch_offers (id, order_id, rider_id, status, distance_km, score, batched, created_at, expires_at)
      VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?, ?)
    `);
    this.stmtUpdateOrderSurge = db.prepare(`
      UPDATE orders SET surge_multiplier = ?, updated_at = ? WHERE id = ?
    `);
    this.stmtAcceptOfferAtomic = db.prepare(`
      UPDATE dispatch_offers
      SET status = 'ACCEPTED', responded_at = ?
      WHERE id = ? AND rider_id = ? AND status = 'PENDING' AND expires_at > ?
    `);
    this.stmtReserveRiderCapacityAtomic = db.prepare(`
      UPDATE riders
      SET active_orders = active_orders + 1, updated_at = ?
      WHERE id = ? AND active_orders < capacity
    `);
    this.stmtAssignOrderAtomic = db.prepare(`
      UPDATE orders
      SET rider_id = ?, assigned_at = ?, batched_with_order_id = ?, eta_seconds = ?, updated_at = ?
      WHERE id = ? AND rider_id IS NULL AND status = 'READY'
    `);
    this.stmtExpireOfferAtomic = db.prepare(`
      UPDATE dispatch_offers
      SET status = 'EXPIRED', responded_at = ?
      WHERE id = ? AND status = 'PENDING'
    `);
    this.stmtDeclineOfferAtomic = db.prepare(`
      UPDATE dispatch_offers
      SET status = 'DECLINED', responded_at = ?
      WHERE id = ? AND rider_id = ? AND status = 'PENDING'
    `);
    this.stmtCancelPendingOffersForOrder = db.prepare(`
      UPDATE dispatch_offers
      SET status = 'CANCELLED', responded_at = ?
      WHERE order_id = ? AND status = 'PENDING'
    `);
    this.stmtInsertOrderEvent = db.prepare(`
      INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, reason, metadata_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.stmtGetOffersForRider = db.prepare(`
      SELECT id as offer_id, order_id, rider_id, status, distance_km, score, batched, created_at, expires_at, responded_at
      FROM dispatch_offers
      WHERE rider_id = ? AND status = 'PENDING' AND expires_at > ?
      ORDER BY created_at DESC
    `);
    this.stmtGetAllOffersForRider = db.prepare(`
      SELECT id as offer_id, order_id, rider_id, status, distance_km, score, batched, created_at, expires_at, responded_at
      FROM dispatch_offers
      WHERE rider_id = ?
      ORDER BY created_at DESC
      LIMIT 100
    `);
    this.stmtGetAllRidersCapacity = db.prepare(`
      SELECT id, capacity, active_orders, is_online FROM riders
    `);
    this.stmtCheckDoubleAssignments = db.prepare(`
      SELECT order_id, COUNT(*) as cnt
      FROM dispatch_offers
      WHERE status = 'ACCEPTED'
      GROUP BY order_id
      HAVING cnt > 1
    `);
    this.stmtCheckOverCapacity = db.prepare(`
      SELECT id, active_orders, capacity
      FROM riders
      WHERE active_orders > capacity
    `);
  }

  start() {
    this.stopped = false;
    this.queue.on('job', this._onJob);
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => {
        this.kick();
      }, this.config.dispatchPollIntervalMs || 200);
      this.pollTimer.unref();
    }
    this.kick();
  }

  stop() {
    this.stopped = true;
    this.drainRequested = false;
    this.queue.off('job', this._onJob);
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.pendingImmediate) {
      clearImmediate(this.pendingImmediate);
      this.pendingImmediate = null;
    }
  }

  kick() {
    if (this.stopped) return;
    if (this.draining) {
      this.drainRequested = true;
      return;
    }
    if (this.pendingImmediate) return;
    this.pendingImmediate = setImmediate(() => {
      this.pendingImmediate = null;
      this._drain();
    });
  }

  _drain() {
    if (this.stopped || this.draining) return;
    this.draining = true;
    try {
      let loops = 0;
      while (!this.stopped && loops < 25) {
        loops += 1;
        this.drainRequested = false;
        const jobs = this.queue.claimDueBatch(this.config.dispatchConcurrency || 16);
        if (jobs.length === 0) break;

        for (const job of jobs) {
          if (this.stopped) break;
          try {
            this._processJob(job);
            this.queue.markDone(job.id);
            this.metrics.jobsProcessed += 1;
          } catch (err) {
            if (this.stopped) break;
            this.metrics.jobsFailed += 1;
            this.queue.markFailed(job, err?.message || String(err));
          }
        }
        if (this.stopped || (!this.drainRequested && jobs.length < (this.config.dispatchConcurrency || 16))) break;
      }
    } finally {
      this.draining = false;
      if (!this.stopped && this.drainRequested) this.kick();
    }
  }

  _processJob(job) {
    if (job.job_type === 'DISPATCH_ORDER' || job.job_type === 'REDISPATCH_ORDER') {
      return this._handleDispatchOrder(job);
    }
    if (job.job_type === 'OFFER_TIMEOUT') {
      return this._handleOfferTimeout(job);
    }
    throw new Error(`Unknown job type: ${job.job_type}`);
  }

  _handleDispatchOrder(job) {
    const now = Date.now();
    const order = this.stmtGetOrder.get(job.order_id);
    if (!order || order.status !== 'READY' || order.rider_id) {
      return { skipped: true, reason: 'ORDER_NOT_DISPATCHABLE' };
    }

    // If a non-expired PENDING offer already exists for this order, do not duplicate
    const existingPending = this.stmtGetPendingOfferForOrder.get(order.id);
    if (existingPending) {
      if (existingPending.expires_at > now) {
        return { skipped: true, reason: 'OFFER_ALREADY_PENDING', offer_id: existingPending.id };
      }
      // Clean up stale expired offer right here
      this.stmtExpireOfferAtomic.run(now, existingPending.id);
      this.metrics.offersExpired += 1;
    }

    // Build exclusion set for the current dispatch cycle.
// Once a cycle resets, previously timed-out riders become eligible again.
const attemptedRows = this.stmtGetAttemptedRiders.all(order.id);

const excluded = job.payload?.reset_cycle
  ? new Set()
  : new Set(attemptedRows.map((r) => r.rider_id));

if (Array.isArray(job.payload?.exclude_rider_ids)) {
  for (const id of job.payload.exclude_rider_ids) {
    excluded.add(id);
  }
}

    // Pending offer counts per rider so we reserve capacity during the offer window
    // and avoid head-of-line blocking on the single nearest rider.
    const pendingByRider = new Map();
    for (const row of this.stmtCountPendingByRider.all(now)) {
      pendingByRider.set(row.rider_id, Number(row.cnt));
    }

    const riderMeta = new Map();
    for (const r of this.stmtGetAllRidersCapacity.all()) {
      riderMeta.set(r.id, r);
    }

    // Compute live surge multiplier for the pickup zone
    const openReadyCount = Number(this.stmtCountReadyUnassigned.get()?.cnt || 0);
    const baseRadius = this.config.dispatchRadiusKm || 5;
    const maxRadius = Math.max(baseRadius, this.config.dispatchMaxRadiusKm || 20);
    const surgeMultiplier = this.locationStore.computeSurgeMultiplier(
      order.pickup_lat,
      order.pickup_lng,
      openReadyCount,
      baseRadius,
      now
    );

    const searchRadii = [...new Set([baseRadius, Math.min(maxRadius, baseRadius * 2), maxRadius])];
    let bestCandidate = null;

    for (const radiusKm of searchRadii) {
      const nearby = this.locationStore.findNearbyRiders(order.pickup_lat, order.pickup_lng, radiusKm, now);
      const candidates = [];

      for (const loc of nearby) {
        if (excluded.has(loc.riderId)) continue;
        const meta = riderMeta.get(loc.riderId);
        if (!meta) continue;

        const reserved = pendingByRider.get(loc.riderId) || 0;
        const effectiveLoad = meta.active_orders + reserved;
        if (effectiveLoad >= meta.capacity) continue;

        let batched = false;
        let batchedWithOrderId = null;
        let batchBonus = 0;

        if (meta.active_orders > 0) {
          if (!this.config.enableBatching) continue;
          const activeOrders = this.stmtGetActiveOrdersForRider.all(loc.riderId);
          const compatible = this._findCompatibleBatchOrder(order, activeOrders);
          if (!compatible) continue;
          batched = true;
          batchedWithOrderId = compatible.id;
          // Reward route-compatible batching during high surge
          batchBonus = surgeMultiplier > 1.15 ? 1.2 : 0.35;
        }

        // Composite score (lower is better): distance + mild load balance penalty - surge batch bonus
        const loadPenalty = effectiveLoad * 0.4;
        const score = loc.distanceKm + loadPenalty - batchBonus;

        candidates.push({
          riderId: loc.riderId,
          distanceKm: loc.distanceKm,
          score,
          batched,
          batchedWithOrderId
        });
      }

      if (candidates.length > 0) {
        candidates.sort((a, b) => a.score - b.score || a.distanceKm - b.distanceKm);
        bestCandidate = candidates[0];
        break;
      }
    }

    if (!bestCandidate) {
      // If all riders were tried and excluded, clear the exclusion list on retry so
      // previously busy/timed-out riders can receive fresh offers when available.
      this.metrics.noRiderRetries += 1;
      const retryDelay = this.config.dispatchRetryDelayMs || 2000;
      const retryCount = (job.payload?.retry_count || 0) + 1;

      this.stmtUpdateOrderSurge.run(surgeMultiplier, now, order.id);
      this.stmtInsertOrderEvent.run(
        order.id,
        'dispatch.no_rider',
        order.status,
        order.status,
        'dispatch-worker',
        'admin',
        'No available rider within radius; retrying',
        JSON.stringify({ retry_count: retryCount, max_radius_km: maxRadius, surge_multiplier: surgeMultiplier }),
        now
      );

      if (retryCount <= 30) {
        this.queue.enqueue({
          jobType: 'REDISPATCH_ORDER',
          orderId: order.id,
          payload: { retry_count: retryCount, reset_cycle: true },
          runAt: now + retryDelay
        });
      }
      return { offered: false, reason: 'NO_RIDER_AVAILABLE' };
    }

    const offerId = `off_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const timeoutMs = (this.config.offerTimeoutSeconds || 30) * 1000;
    const expiresAt = now + timeoutMs;

    let created = false;
    try {
      this.database.withTransaction(() => {
        // Double-check order still needs a rider inside transaction
        const freshOrder = this.stmtGetOrder.get(order.id);
        if (!freshOrder || freshOrder.status !== 'READY' || freshOrder.rider_id) {
          return;
        }
        this.stmtUpdateOrderSurge.run(surgeMultiplier, now, order.id);
        this.stmtInsertOffer.run(
          offerId,
          order.id,
          bestCandidate.riderId,
          Math.round(bestCandidate.distanceKm * 1000) / 1000,
          Math.round(bestCandidate.score * 1000) / 1000,
          bestCandidate.batched ? 1 : 0,
          now,
          expiresAt
        );
        this.stmtInsertOrderEvent.run(
          order.id,
          'offer.created',
          freshOrder.status,
          freshOrder.status,
          'dispatch-worker',
          'admin',
          bestCandidate.batched ? 'Batched offer sent to nearby rider' : 'Offer sent to nearest available rider',
          JSON.stringify({
            offer_id: offerId,
            rider_id: bestCandidate.riderId,
            distance_km: Math.round(bestCandidate.distanceKm * 1000) / 1000,
            batched: bestCandidate.batched,
            batched_with_order_id: bestCandidate.batchedWithOrderId,
            surge_multiplier: surgeMultiplier,
            expires_at: new Date(expiresAt).toISOString()
          }),
          now
        );
        created = true;
      });
    } catch (err) {
      // Unique index violation on idx_offers_one_pending_per_order or idx_offers_one_accepted_per_order
      if (String(err?.message || '').includes('UNIQUE constraint')) {
        return { offered: false, reason: 'CONCURRENT_OFFER_EXISTS' };
      }
      throw err;
    }

    if (!created) return { offered: false, reason: 'ORDER_STATE_CHANGED' };

    this.metrics.offersCreated += 1;
    if (bestCandidate.batched) this.metrics.batchedOffersCreated += 1;

    // Schedule delayed timeout check at expiresAt
    this.queue.enqueue({
      jobType: 'OFFER_TIMEOUT',
      orderId: order.id,
      offerId,
      payload: { rider_id: bestCandidate.riderId },
      runAt: expiresAt
    });

    this.realtimeHub.publishOrderEvent(order.id, 'offer.created', {
      order_id: order.id,
      offer_id: offerId,
      rider_id: bestCandidate.riderId,
      batched: bestCandidate.batched,
      surge_multiplier: surgeMultiplier,
      expires_at: new Date(expiresAt).toISOString()
    });

    return { offered: true, offer_id: offerId, rider_id: bestCandidate.riderId, batched: bestCandidate.batched };
  }

  _findCompatibleBatchOrder(newOrder, activeOrders) {
    if (!activeOrders || activeOrders.length === 0) return null;
    const maxPickupDetour = this.config.batchMaxPickupDetourKm ?? 2.0;
    const maxDropoffDetour = this.config.batchMaxDropoffDetourKm ?? 3.0;

    for (const active of activeOrders) {
      const pickupDist = haversineKm(newOrder.pickup_lat, newOrder.pickup_lng, active.pickup_lat, active.pickup_lng);
      const dropoffDist = haversineKm(newOrder.dropoff_lat, newOrder.dropoff_lng, active.dropoff_lat, active.dropoff_lng);
      if (pickupDist <= maxPickupDetour && dropoffDist <= maxDropoffDetour) {
        return active;
      }
    }
    return null;
  }

  _handleOfferTimeout(job) {
    const now = Date.now();
    let expiredOffer = null;

    this.database.withTransaction(() => {
      const offer = this.stmtGetOfferById.get(job.offer_id);
      if (!offer || offer.status !== 'PENDING') return;
      if (offer.expires_at > now) {
        // Fired slightly early; reschedule to exact expiry
        this.queue.enqueue({
          jobType: 'OFFER_TIMEOUT',
          orderId: offer.order_id,
          offerId: offer.id,
          payload: { rider_id: offer.rider_id },
          runAt: offer.expires_at
        });
        return;
      }

      const res = this.stmtExpireOfferAtomic.run(now, offer.id);
      if (res.changes === 1) {
        expiredOffer = offer;
        this.stmtInsertOrderEvent.run(
          offer.order_id,
          'offer.expired',
          'READY',
          'READY',
          'dispatch-worker',
          'admin',
          `Offer ${offer.id} timed out after ${this.config.offerTimeoutSeconds}s`,
          JSON.stringify({ offer_id: offer.id, rider_id: offer.rider_id }),
          now
        );
      }
    });

    if (!expiredOffer) return { expired: false };

    this.metrics.offersExpired += 1;
    this.realtimeHub.publishOrderEvent(expiredOffer.order_id, 'offer.expired', {
      order_id: expiredOffer.order_id,
      offer_id: expiredOffer.id,
      rider_id: expiredOffer.rider_id
    });

    // Move to the next nearest rider immediately
    const order = this.stmtGetOrder.get(expiredOffer.order_id);
    if (order && order.status === 'READY' && !order.rider_id) {
      this.queue.enqueue({
        jobType: 'REDISPATCH_ORDER',
        orderId: order.id,
        payload: { exclude_rider_ids: [expiredOffer.rider_id] },
        runAt: now
      });
    }

    return { expired: true, offer_id: expiredOffer.id };
  }

  /**
   * Atomically accepts an offer inside a BEGIN IMMEDIATE transaction.
   * Guarantees zero double assignment and strict rider capacity enforcement.
   */
  acceptOffer(riderId, offerId) {
    const now = Date.now();
    let result = null;

    this.database.withTransaction(() => {
      const offer = this.stmtGetOfferById.get(offerId);
      if (!offer) {
        throw new AppError(404, 'OFFER_NOT_FOUND', `Offer '${offerId}' not found`);
      }
      if (offer.rider_id !== riderId) {
        throw new AppError(403, 'FORBIDDEN', 'This offer belongs to a different rider');
      }

      if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && offer.expires_at <= now)) {
        // Eagerly expire if the timeout worker hasn't flipped it yet
        if (offer.status === 'PENDING') {
          this.stmtExpireOfferAtomic.run(now, offer.id);
          this.metrics.offersExpired += 1;
          this.stmtInsertOrderEvent.run(
            offer.order_id,
            'offer.expired',
            'READY',
            'READY',
            'dispatch-system',
            'admin',
            `Offer ${offer.id} expired before accept attempt`,
            JSON.stringify({ offer_id: offer.id, rider_id: riderId }),
            now
          );
          const orderForRetry = this.stmtGetOrder.get(offer.order_id);
          if (orderForRetry && orderForRetry.status === 'READY' && !orderForRetry.rider_id) {
            this.queue.enqueue({
              jobType: 'REDISPATCH_ORDER',
              orderId: offer.order_id,
              payload: { exclude_rider_ids: [riderId] },
              runAt: now
            });
          }
        }
        this.metrics.lateAcceptsRejected += 1;
        throw new AppError(409, 'OFFER_EXPIRED', 'Offer has expired and can no longer be accepted', {
          offer_id: offer.id,
          expired_at: new Date(offer.expires_at).toISOString()
        });
      }

      if (offer.status !== 'PENDING') {
        throw new AppError(
          409,
          'OFFER_NOT_PENDING',
          `Offer cannot be accepted in status '${offer.status}'`,
          { offer_id: offer.id, status: offer.status }
        );
      }

      const order = this.stmtGetOrder.get(offer.order_id);
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${offer.order_id}' not found`);
      }
      if (order.rider_id) {
        throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order has already been assigned to another rider', {
          order_id: order.id
        });
      }
      if (order.status !== 'READY') {
        throw new AppError(
          409,
          'INVALID_STATE_TRANSITION',
          `Order is in status '${order.status}' and cannot be assigned`,
          { order_id: order.id, status: order.status }
        );
      }

      // Check existing active order for batching linkage
      const activeOrders = this.stmtGetActiveOrdersForRider.all(riderId);
      const batchedWithOrderId = offer.batched && activeOrders.length > 0 ? activeOrders[0].id : null;

      // 1. Atomic offer status flip with expires_at guard
      const offerUpdate = this.stmtAcceptOfferAtomic.run(now, offer.id, riderId, now);
      if (offerUpdate.changes !== 1) {
        this.metrics.lateAcceptsRejected += 1;
        throw new AppError(409, 'OFFER_EXPIRED', 'Offer expired or was already handled');
      }

      // 2. Atomic rider capacity check & increment
      const riderUpdate = this.stmtReserveRiderCapacityAtomic.run(now, riderId);
      if (riderUpdate.changes !== 1) {
        throw new AppError(409, 'RIDER_AT_CAPACITY', 'Rider is already at maximum delivery capacity');
      }

      // Compute initial ETA with rider's live location
      const riderLoc = this.locationStore.getLocation(riderId, now);
      const etaSeconds = estimateOrderEtaSeconds({
        status: order.status,
        riderLocation: riderLoc,
        pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
        dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
        surgeMultiplier: order.surge_multiplier || 1.0
      });

      // 3. Atomic order assignment (WHERE rider_id IS NULL AND status = 'READY')
      const orderUpdate = this.stmtAssignOrderAtomic.run(
        riderId,
        now,
        batchedWithOrderId,
        etaSeconds,
        now,
        order.id
      );
      if (orderUpdate.changes !== 1) {
        throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order was assigned concurrently');
      }

      // Cancel any remaining pending offers for this order (defensive)
      this.stmtCancelPendingOffersForOrder.run(now, order.id);

      this.stmtInsertOrderEvent.run(
        order.id,
        'offer.accepted',
        order.status,
        order.status,
        riderId,
        'rider',
        batchedWithOrderId ? `Accepted as batched order with ${batchedWithOrderId}` : 'Rider accepted dispatch offer',
        JSON.stringify({
          offer_id: offer.id,
          rider_id: riderId,
          batched_with_order_id: batchedWithOrderId,
          eta_seconds: etaSeconds
        }),
        now
      );

      result = {
        offer_id: offer.id,
        order_id: order.id,
        rider_id: riderId,
        status: 'ACCEPTED',
        order_status: order.status,
        batched_with_order_id: batchedWithOrderId,
        eta_seconds: etaSeconds,
        eta_minutes: Math.ceil(etaSeconds / 60),
        accepted_at: new Date(now).toISOString()
      };
    });

    this.metrics.offersAccepted += 1;
    this.queue.cancelPendingForOrder(result.order_id);

    this.realtimeHub.publishOrderEvent(result.order_id, 'offer.accepted', {
      order_id: result.order_id,
      offer_id: result.offer_id,
      rider_id: result.rider_id,
      batched_with_order_id: result.batched_with_order_id,
      eta_seconds: result.eta_seconds,
      eta_minutes: result.eta_minutes
    });

    return result;
  }

  declineOffer(riderId, offerId) {
    const now = Date.now();
    let declined = null;

    this.database.withTransaction(() => {
      const offer = this.stmtGetOfferById.get(offerId);
      if (!offer) throw new AppError(404, 'OFFER_NOT_FOUND', `Offer '${offerId}' not found`);
      if (offer.rider_id !== riderId) {
        throw new AppError(403, 'FORBIDDEN', 'This offer belongs to a different rider');
      }
      if (offer.status !== 'PENDING') {
        throw new AppError(409, 'OFFER_NOT_PENDING', `Offer cannot be declined in status '${offer.status}'`);
      }

      const res = this.stmtDeclineOfferAtomic.run(now, offer.id, riderId);
      if (res.changes !== 1) {
        throw new AppError(409, 'OFFER_NOT_PENDING', 'Offer is no longer pending');
      }

      declined = offer;
      this.stmtInsertOrderEvent.run(
        offer.order_id,
        'offer.declined',
        'READY',
        'READY',
        riderId,
        'rider',
        'Rider declined dispatch offer',
        JSON.stringify({ offer_id: offer.id, rider_id: riderId }),
        now
      );
    });

    this.metrics.offersDeclined += 1;
    this.queue.enqueue({
      jobType: 'REDISPATCH_ORDER',
      orderId: declined.order_id,
      payload: { exclude_rider_ids: [riderId] },
      runAt: now
    });

    return { offer_id: declined.id, order_id: declined.order_id, status: 'DECLINED' };
  }

  getOffersForRider(riderId, { includeHistory = false } = {}) {
    const now = Date.now();
    const rows = includeHistory
      ? this.stmtGetAllOffersForRider.all(riderId)
      : this.stmtGetOffersForRider.all(riderId, now);

    return rows.map((row) => ({
      offer_id: row.offer_id,
      order_id: row.order_id,
      status: row.status,
      distance_km: row.distance_km,
      batched: Boolean(row.batched),
      created_at: new Date(row.created_at).toISOString(),
      expires_at: new Date(row.expires_at).toISOString(),
      responded_at: row.responded_at ? new Date(row.responded_at).toISOString() : null
    }));
  }

  getInvariantAudit() {
    const doubleAssignments = this.stmtCheckDoubleAssignments.all();
    const overCapacityRiders = this.stmtCheckOverCapacity.all();
    return {
      double_assignments: doubleAssignments.length,
      over_capacity_riders: overCapacityRiders.length,
      healthy: doubleAssignments.length === 0 && overCapacityRiders.length === 0
    };
  }
}
