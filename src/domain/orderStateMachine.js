import { AppError } from '../errors.js';

export const ORDER_STATUSES = Object.freeze([
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED'
]);

export const TERMINAL_STATUSES = Object.freeze(['DELIVERED', 'CANCELLED']);

/**
 * Allowed transitions with role enforcement.
 * Additional guards:
 * - PLACED -> ACCEPTED requires payment_status === 'SUCCEEDED' (M6)
 * - READY -> PICKED_UP requires order.rider_id to be assigned (and rider role must match order.rider_id)
 * - PICKED_UP -> DELIVERED requires assigned rider (or admin)
 * - PICKED_UP -> CANCELLED is disallowed (food is already with the rider)
 */
export const ALLOWED_TRANSITIONS = Object.freeze({
  PLACED: {
    ACCEPTED: ['restaurant', 'admin'],
    CANCELLED: ['customer', 'restaurant', 'admin']
  },
  ACCEPTED: {
    READY: ['restaurant', 'admin'],
    CANCELLED: ['customer', 'restaurant', 'admin']
  },
  READY: {
    PICKED_UP: ['rider', 'admin'],
    CANCELLED: ['restaurant', 'admin']
  },
  PICKED_UP: {
    DELIVERED: ['rider', 'admin']
  },
  DELIVERED: {},
  CANCELLED: {}
});

export function validateOrderTransition(order, targetStatus, actor) {
  if (!ORDER_STATUSES.includes(targetStatus)) {
    throw new AppError(400, 'INVALID_STATUS', `Unknown order status '${targetStatus}'`, {
      allowed_statuses: ORDER_STATUSES
    });
  }

  if (order.status === targetStatus) {
    throw new AppError(
      409,
      'INVALID_STATE_TRANSITION',
      `Order is already in status '${order.status}'`,
      { from: order.status, to: targetStatus }
    );
  }

  const nextMap = ALLOWED_TRANSITIONS[order.status] || {};
  const allowedRoles = nextMap[targetStatus];

  if (!allowedRoles) {
    throw new AppError(
      409,
      'INVALID_STATE_TRANSITION',
      `Illegal transition from '${order.status}' to '${targetStatus}'`,
      {
        from: order.status,
        to: targetStatus,
        allowed_next: Object.keys(nextMap)
      }
    );
  }

  if (!allowedRoles.includes(actor.role)) {
    throw new AppError(
      403,
      'FORBIDDEN',
      `Role '${actor.role}' cannot transition order from '${order.status}' to '${targetStatus}'`,
      { allowed_roles: allowedRoles }
    );
  }

  // Ownership checks for non-admin actors
  if (actor.role === 'customer' && order.customer_id !== actor.id) {
    throw new AppError(403, 'FORBIDDEN', 'You can only modify your own orders');
  }
  if (actor.role === 'restaurant' && order.restaurant_id !== actor.id) {
    throw new AppError(403, 'FORBIDDEN', 'You can only manage orders for your own restaurant');
  }
  if (actor.role === 'rider' && order.rider_id !== actor.id) {
    throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider can update this order');
  }

  // M6 Payment guard: cannot accept an unpaid order
  if (targetStatus === 'ACCEPTED' && order.payment_status !== 'SUCCEEDED') {
    throw new AppError(
      409,
      'PAYMENT_REQUIRED',
      `Cannot accept order before payment succeeds (current payment_status: '${order.payment_status}')`,
      { order_id: order.id, payment_status: order.payment_status }
    );
  }

  // Cannot pick up without an assigned rider
  if (targetStatus === 'PICKED_UP' && !order.rider_id) {
    throw new AppError(
      409,
      'RIDER_NOT_ASSIGNED',
      'Order cannot be picked up until a rider is assigned'
    );
  }
}

export function serializeOrder(row, riderLocation = null) {
  let items = [];
  try {
    items = JSON.parse(row.items_json || '[]');
  } catch {
    items = [];
  }

  return {
    id: row.id,
    status: row.status,
    total: Number(row.total),
    currency: row.currency || 'INR',
    payment_status: row.payment_status,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id || null,
    items,
    pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
    dropoff: { lat: row.dropoff_lat, lng: row.dropoff_lng },
    surge_multiplier: Number(row.surge_multiplier ?? 1.0),
    batched_with_order_id: row.batched_with_order_id || null,
    cancellation_reason: row.cancellation_reason || null,
    eta_seconds: row.eta_seconds ?? null,
    eta_minutes: row.eta_seconds != null ? Math.ceil(row.eta_seconds / 60) : null,
    rider_location: riderLocation
      ? {
          lat: riderLocation.lat,
          lng: riderLocation.lng,
          heading: riderLocation.heading ?? null,
          speed_mps: riderLocation.speed_mps ?? null,
          is_online: Boolean(riderLocation.is_online),
          last_seen_at: riderLocation.last_seen_at
        }
      : null,
    timestamps: {
      created_at: new Date(row.created_at).toISOString(),
      paid_at: row.paid_at ? new Date(row.paid_at).toISOString() : null,
      accepted_at: row.accepted_at ? new Date(row.accepted_at).toISOString() : null,
      ready_at: row.ready_at ? new Date(row.ready_at).toISOString() : null,
      assigned_at: row.assigned_at ? new Date(row.assigned_at).toISOString() : null,
      picked_up_at: row.picked_up_at ? new Date(row.picked_up_at).toISOString() : null,
      delivered_at: row.delivered_at ? new Date(row.delivered_at).toISOString() : null,
      cancelled_at: row.cancelled_at ? new Date(row.cancelled_at).toISOString() : null,
      updated_at: new Date(row.updated_at).toISOString()
    }
  };
}
