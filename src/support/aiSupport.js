import { AppError } from '../errors.js';
import { estimateOrderEtaSeconds } from '../location/geo.js';
import { serializeOrder } from '../domain/orderStateMachine.js';

/**
 * Grounded AI Support & Ops Delay Classification (M7).
 *
 * Strictly executes read-only, role-scoped tools against live DB + LocationStore.
 * - Never invents an order status.
 * - When GEMINI_API_KEY is configured, calls Gemini with function declarations and verifies
 *   the returned text never contradicts the real order status from the tool output.
 * - Falls back cleanly to a deterministic grounded tool-calling responder when no LLM key
 *   is configured or if the external API fails.
 */
export class AiSupportService {
  constructor({ database, config, locationStore }) {
    this.database = database;
    this.config = config;
    this.locationStore = locationStore;
    this._prepareStatements();
  }

  _prepareStatements() {
    const db = this.database.db;
    this.stmtGetOrder = db.prepare(`SELECT * FROM orders WHERE id = ?`);
    this.stmtGetEvents = db.prepare(`
      SELECT id, event_type, from_status, to_status, actor_id, actor_role, reason, metadata_json, created_at
      FROM order_events
      WHERE order_id = ?
      ORDER BY id ASC
    `);
    this.stmtGetOffers = db.prepare(`
      SELECT id, rider_id, status, distance_km, batched, created_at, expires_at, responded_at
      FROM dispatch_offers
      WHERE order_id = ?
      ORDER BY created_at ASC
    `);
    this.stmtGetActiveOrders = db.prepare(`
      SELECT * FROM orders
      WHERE status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP')
      ORDER BY created_at ASC
      LIMIT 200
    `);
  }

  _authorizeOrderAccess(order, actor) {
    if (actor.role === 'admin') return;
    if (actor.role === 'customer' && order.customer_id === actor.id) return;
    if (actor.role === 'restaurant' && order.restaurant_id === actor.id) return;
    if (actor.role === 'rider' && order.rider_id === actor.id) return;
    throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
  }

  // --- Read-only Tool Implementations ---

  toolGetOrderStatus(orderId, actor) {
    const order = this.stmtGetOrder.get(orderId);
    if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${orderId}' not found`);
    this._authorizeOrderAccess(order, actor);
    const riderLoc = order.rider_id ? this.locationStore.getLocation(order.rider_id) : null;
    const serialized = serializeOrder(order, riderLoc);
    return {
      order_id: serialized.id,
      status: serialized.status,
      payment_status: serialized.payment_status,
      total: serialized.total,
      rider_id: serialized.rider_id,
      surge_multiplier: serialized.surge_multiplier,
      batched_with_order_id: serialized.batched_with_order_id,
      eta_seconds: serialized.eta_seconds,
      eta_minutes: serialized.eta_minutes,
      rider_location: serialized.rider_location,
      timestamps: serialized.timestamps
    };
  }

  toolGetOrderTimeline(orderId, actor) {
    const order = this.stmtGetOrder.get(orderId);
    if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${orderId}' not found`);
    this._authorizeOrderAccess(order, actor);
    const events = this.stmtGetEvents.all(orderId).map((e) => ({
      event_type: e.event_type,
      from_status: e.from_status,
      to_status: e.to_status,
      reason: e.reason,
      created_at: new Date(e.created_at).toISOString()
    }));
    return { order_id: orderId, event_count: events.length, events };
  }

  toolGetDispatchOffers(orderId, actor) {
    const order = this.stmtGetOrder.get(orderId);
    if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${orderId}' not found`);
    this._authorizeOrderAccess(order, actor);
    const offers = this.stmtGetOffers.all(orderId);
    return {
      order_id: orderId,
      total_offers: offers.length,
      expired_offers: offers.filter((o) => o.status === 'EXPIRED').length,
      declined_offers: offers.filter((o) => o.status === 'DECLINED').length,
      pending_offers: offers.filter((o) => o.status === 'PENDING').length,
      accepted_offer: offers.find((o) => o.status === 'ACCEPTED')?.id || null
    };
  }

  toolGetRiderEta(orderId, actor) {
    const order = this.stmtGetOrder.get(orderId);
    if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${orderId}' not found`);
    this._authorizeOrderAccess(order, actor);
    const riderLoc = order.rider_id ? this.locationStore.getLocation(order.rider_id) : null;
    const elapsedPrep = order.accepted_at ? (Date.now() - order.accepted_at) / 60000 : 0;
    const prepRemaining = Math.max(2, (order.estimated_prep_minutes || 12) - elapsedPrep);
    const etaSeconds = estimateOrderEtaSeconds({
      status: order.status,
      riderLocation: riderLoc,
      pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
      dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
      surgeMultiplier: order.surge_multiplier || 1.0,
      prepMinutesRemaining: prepRemaining
    });
    return {
      order_id: orderId,
      status: order.status,
      rider_assigned: Boolean(order.rider_id),
      rider_online: riderLoc ? Boolean(riderLoc.is_online) : false,
      rider_last_ping_age_seconds: riderLoc?.age_seconds ?? null,
      eta_seconds: etaSeconds,
      eta_minutes: etaSeconds > 0 ? Math.ceil(etaSeconds / 60) : 0
    };
  }

  classifyDelayReason(order, offers = null, events = null, now = Date.now()) {
    if (order.status === 'DELIVERED') {
      return {
        reason_code: 'DELIVERED',
        severity: 'NONE',
        summary: 'Order has been delivered.',
        evidence: { delivered_at: order.delivered_at ? new Date(order.delivered_at).toISOString() : null }
      };
    }
    if (order.status === 'CANCELLED') {
      return {
        reason_code: 'CANCELLED',
        severity: 'NONE',
        summary: `Order was cancelled${order.cancellation_reason ? `: ${order.cancellation_reason}` : '.'}`,
        evidence: { cancellation_reason: order.cancellation_reason || null }
      };
    }

    const orderOffers = offers ?? this.stmtGetOffers.all(order.id);
    const orderEvents = events ?? this.stmtGetEvents.all(order.id);

    const expiredCount = orderOffers.filter((o) => o.status === 'EXPIRED').length;
    const declinedCount = orderOffers.filter((o) => o.status === 'DECLINED').length;
    const noRiderEvents = orderEvents.filter((e) => e.event_type === 'dispatch.no_rider').length;

    if (order.status === 'PLACED' && order.payment_status !== 'SUCCEEDED') {
      const waitSec = Math.round((now - order.created_at) / 1000);
      return {
        reason_code: 'PAYMENT_PENDING',
        severity: waitSec > 180 ? 'MEDIUM' : 'LOW',
        summary: `Waiting for payment confirmation (payment_status is ${order.payment_status}).`,
        evidence: { payment_status: order.payment_status, waiting_seconds: waitSec }
      };
    }

    if (order.status === 'PLACED' && order.payment_status === 'SUCCEEDED') {
      const waitSec = Math.round((now - (order.paid_at || order.created_at)) / 1000);
      if (waitSec > 180) {
        return {
          reason_code: 'RESTAURANT_CONFIRM_DELAY',
          severity: waitSec > 420 ? 'HIGH' : 'MEDIUM',
          summary: `Restaurant has not accepted the paid order for ${Math.round(waitSec / 60)} minute(s).`,
          evidence: { waiting_seconds: waitSec }
        };
      }
      return {
        reason_code: 'ON_TRACK',
        severity: 'NONE',
        summary: 'Order is paid and awaiting restaurant acceptance.',
        evidence: { waiting_seconds: waitSec }
      };
    }

    if (order.status === 'ACCEPTED') {
      const prepSec = Math.round((now - (order.accepted_at || order.created_at)) / 1000);
      const expectedSec = (order.estimated_prep_minutes || 12) * 60;
      if (prepSec > expectedSec) {
        return {
          reason_code: 'RESTAURANT_PREP_DELAY',
          severity: prepSec > expectedSec * 1.5 ? 'HIGH' : 'MEDIUM',
          summary: `Kitchen preparation has exceeded the ${order.estimated_prep_minutes || 12}-minute estimate.`,
          evidence: { prep_elapsed_seconds: prepSec, expected_prep_seconds: expectedSec }
        };
      }
      return {
        reason_code: 'ON_TRACK',
        severity: 'NONE',
        summary: 'Restaurant is preparing the order within the expected window.',
        evidence: { prep_elapsed_seconds: prepSec, expected_prep_seconds: expectedSec }
      };
    }

    if (order.status === 'READY' && !order.rider_id) {
      const readyWaitSec = Math.round((now - (order.ready_at || order.updated_at)) / 1000);
      if (expiredCount > 0 || declinedCount > 0) {
        return {
          reason_code: 'RIDER_OFFER_TIMEOUT',
          severity: expiredCount + declinedCount >= 3 ? 'HIGH' : 'MEDIUM',
          summary: `Food is ready, but ${expiredCount} offer(s) timed out and ${declinedCount} were declined; re-dispatching to the next nearby rider.`,
          evidence: { ready_waiting_seconds: readyWaitSec, expired_offers: expiredCount, declined_offers: declinedCount }
        };
      }
      if (noRiderEvents > 0 || readyWaitSec > 90) {
        return {
          reason_code: 'NO_RIDER_AVAILABLE',
          severity: readyWaitSec > 240 ? 'HIGH' : 'MEDIUM',
          summary: `Food is ready, but no available rider is currently within range (${noRiderEvents} retry event(s)).`,
          evidence: { ready_waiting_seconds: readyWaitSec, no_rider_retries: noRiderEvents, surge_multiplier: order.surge_multiplier }
        };
      }
      return {
        reason_code: 'ON_TRACK',
        severity: 'NONE',
        summary: 'Food is ready and dispatch is matching the nearest available rider.',
        evidence: { ready_waiting_seconds: readyWaitSec }
      };
    }

    if (order.status === 'READY' && order.rider_id) {
      const assignedWaitSec = Math.round((now - (order.assigned_at || order.updated_at)) / 1000);
      const riderLoc = this.locationStore.getLocation(order.rider_id, now);
      if (assignedWaitSec > 360 || (riderLoc && !riderLoc.is_online)) {
        return {
          reason_code: 'PICKUP_TRANSIT_DELAY',
          severity: assignedWaitSec > 600 || (riderLoc && !riderLoc.is_online) ? 'HIGH' : 'MEDIUM',
          summary:
            riderLoc && !riderLoc.is_online
              ? 'Assigned rider appears offline (no ping in the last 60s) while heading to pickup.'
              : `Assigned rider has been en route to pickup for ${Math.round(assignedWaitSec / 60)} minute(s).`,
          evidence: { assigned_waiting_seconds: assignedWaitSec, rider_online: riderLoc ? riderLoc.is_online : null }
        };
      }
      return {
        reason_code: 'ON_TRACK',
        severity: 'NONE',
        summary: 'Rider is assigned and heading to the restaurant for pickup.',
        evidence: { assigned_waiting_seconds: assignedWaitSec }
      };
    }

    if (order.status === 'PICKED_UP') {
      const transitSec = Math.round((now - (order.picked_up_at || order.updated_at)) / 1000);
      const riderLoc = order.rider_id ? this.locationStore.getLocation(order.rider_id, now) : null;
      if (transitSec > 1200 || (riderLoc && !riderLoc.is_online)) {
        return {
          reason_code: 'DELIVERY_TRANSIT_DELAY',
          severity: transitSec > 1800 || (riderLoc && !riderLoc.is_online) ? 'HIGH' : 'MEDIUM',
          summary:
            riderLoc && !riderLoc.is_online
              ? 'Assigned rider signal is stale (offline >60s) during delivery.'
              : `Delivery has been in transit for ${Math.round(transitSec / 60)} minute(s).`,
          evidence: { transit_seconds: transitSec, rider_online: riderLoc ? riderLoc.is_online : null }
        };
      }
      return {
        reason_code: 'ON_TRACK',
        severity: 'NONE',
        summary: 'Order has been picked up and is on the way to the customer.',
        evidence: { transit_seconds: transitSec }
      };
    }

    return { reason_code: 'ON_TRACK', severity: 'NONE', summary: 'Order is progressing normally.', evidence: {} };
  }

  toolClassifyDelayReason(orderId, actor) {
    const order = this.stmtGetOrder.get(orderId);
    if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${orderId}' not found`);
    this._authorizeOrderAccess(order, actor);
    return this.classifyDelayReason(order);
  }

  async ask({ orderId, question, actor }) {
    // Always execute real read-only tool calls first so every answer is grounded
    const statusData = this.toolGetOrderStatus(orderId, actor);
    const etaData = this.toolGetRiderEta(orderId, actor);
    const offersData = this.toolGetDispatchOffers(orderId, actor);
    const timelineData = this.toolGetOrderTimeline(orderId, actor);
    const delayData = this.toolClassifyDelayReason(orderId, actor);

    const toolCalls = [
      { tool: 'get_order_status', arguments: { order_id: orderId }, result: statusData },
      { tool: 'get_rider_eta', arguments: { order_id: orderId }, result: etaData },
      { tool: 'get_dispatch_offers', arguments: { order_id: orderId }, result: offersData },
      { tool: 'get_order_timeline', arguments: { order_id: orderId }, result: timelineData },
      { tool: 'classify_delay_reason', arguments: { order_id: orderId }, result: delayData }
    ];

    const deterministicAnswer = this._composeGroundedAnswer({ question, statusData, etaData, offersData, delayData });

    let answer = deterministicAnswer;
    let provider = 'deterministic-tools';

    if (this.config.geminiApiKey) {
      try {
        const llmText = await this._askGeminiGrounded({ question, toolCalls, realStatus: statusData.status });
        if (llmText && this._isGroundedAgainstStatus(llmText, statusData.status)) {
          answer = llmText;
          provider = 'gemini-tools';
        }
      } catch {
        // Safe fallback to deterministic grounded response
      }
    }

    return {
      order_id: orderId,
      question,
      answer,
      status: statusData.status,
      payment_status: statusData.payment_status,
      eta_seconds: etaData.eta_seconds,
      eta_minutes: etaData.eta_minutes,
      delay_classification: delayData,
      tool_calls: toolCalls,
      facts: {
        status: statusData.status,
        payment_status: statusData.payment_status,
        rider_id: statusData.rider_id,
        rider_online: etaData.rider_online,
        expired_offers: offersData.expired_offers,
        declined_offers: offersData.declined_offers,
        surge_multiplier: statusData.surge_multiplier
      },
      grounded: true,
      provider
    };
  }

  _composeGroundedAnswer({ question, statusData, etaData, offersData, delayData }) {
    const q = String(question || '').toLowerCase();
    const parts = [`Order ${statusData.order_id} is currently ${statusData.status} (payment: ${statusData.payment_status}).`];

    if (statusData.status === 'DELIVERED') {
      parts.push(`It was delivered at ${statusData.timestamps.delivered_at}.`);
    } else if (statusData.status === 'CANCELLED') {
      parts.push(delayData.summary);
    } else {
      if (statusData.rider_id) {
        parts.push(
          `Rider ${statusData.rider_id} is assigned (${etaData.rider_online ? 'online' : 'offline / stale signal'}).`
        );
      } else {
        parts.push('No rider is assigned yet.');
      }

      if (etaData.eta_minutes > 0) {
        parts.push(`Estimated time remaining is about ${etaData.eta_minutes} minute(s).`);
      }

      if (q.includes('late') || q.includes('delay') || q.includes('why') || delayData.reason_code !== 'ON_TRACK') {
        parts.push(`Delay assessment [${delayData.reason_code}]: ${delayData.summary}`);
      } else if (offersData.expired_offers > 0 || offersData.declined_offers > 0) {
        parts.push(
          `Dispatch note: ${offersData.expired_offers} offer(s) timed out and ${offersData.declined_offers} were declined so far.`
        );
      }
    }

    return parts.join(' ');
  }

  _isGroundedAgainstStatus(text, realStatus) {
    // Reject LLM response if it contradicts the actual status by asserting another status
    const upper = text.toUpperCase();
    if (!upper.includes(realStatus)) return false;
    const otherStatuses = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'].filter(
      (s) => s !== realStatus
    );
    for (const s of otherStatuses) {
      const claimPattern = new RegExp(`(IS CURRENTLY|STATUS IS|STATUS:|CURRENT STATUS:?\\s*)\\s*${s}\\b`, 'i');
      if (claimPattern.test(text)) return false;
    }
    return true;
  }

  async _askGeminiGrounded({ question, toolCalls, realStatus }) {
    const model = this.config.geminiModel || 'gemini-2.5-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(this.config.geminiApiKey)}`;
    const toolContext = JSON.stringify(
      toolCalls.map((t) => ({ tool: t.tool, result: t.result })),
      null,
      2
    );

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          systemInstruction: {
            parts: [
              {
                text: `You are Tomato Live support. Answer ONLY using the provided tool outputs. The exact verified order status is ${realStatus}. Never invent or alter any status, ETA, or rider detail. Keep the answer concise (2-4 sentences).`
              }
            ]
          },
          contents: [
            {
              role: 'user',
              parts: [{ text: `Customer question: ${question}\n\nVerified tool call outputs:\n${toolContext}` }]
            }
          ],
          generationConfig: { temperature: 0.1, maxOutputTokens: 220 }
        })
      });
      if (!resp.ok) return null;
      const json = await resp.json();
      const text = json?.candidates?.[0]?.content?.parts?.[0]?.text;
      return typeof text === 'string' ? text.trim() : null;
    } finally {
      clearTimeout(timer);
    }
  }

  getOpsDelaySummary() {
    const activeOrders = this.stmtGetActiveOrders.all();
    const byReason = {};
    const delayedOrders = [];

    for (const order of activeOrders) {
      const classification = this.classifyDelayReason(order);
      byReason[classification.reason_code] = (byReason[classification.reason_code] || 0) + 1;
      if (classification.reason_code !== 'ON_TRACK') {
        delayedOrders.push({
          order_id: order.id,
          status: order.status,
          rider_id: order.rider_id || null,
          reason_code: classification.reason_code,
          severity: classification.severity,
          summary: classification.summary,
          evidence: classification.evidence
        });
      }
    }

    return {
      total_active_orders: activeOrders.length,
      total_delayed_orders: delayedOrders.length,
      counts_by_reason: byReason,
      delayed_orders: delayedOrders
    };
  }
}
