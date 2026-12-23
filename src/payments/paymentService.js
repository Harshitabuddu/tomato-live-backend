import crypto from 'node:crypto';
import { AppError } from '../errors.js';
import { assertEnum, assertNumber, assertObject, assertString } from '../validation.js';

/**
 * Payment Webhook Verification & Idempotent Processor (M6).
 *
 * Signature header format:
 *   X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
 */
export function parseSignatureHeader(headerValue) {
  if (!headerValue || typeof headerValue !== 'string') {
    throw new AppError(401, 'MISSING_SIGNATURE', 'Missing X-Signature header');
  }

  const parts = {};
  for (const segment of headerValue.split(',')) {
    const eqIndex = segment.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = segment.slice(0, eqIndex).trim();
    const val = segment.slice(eqIndex + 1).trim();
    parts[key] = val;
  }

  if (!parts.t || !parts.v1) {
    throw new AppError(401, 'INVALID_SIGNATURE_FORMAT', 'X-Signature must contain t=<unix_seconds>,v1=<hex>');
  }

  const timestamp = Number.parseInt(parts.t, 10);
  if (!Number.isFinite(timestamp) || String(timestamp) !== parts.t) {
    throw new AppError(401, 'INVALID_SIGNATURE_FORMAT', 'Signature timestamp t must be a valid unix integer');
  }

  if (!/^[0-9a-fA-F]{64}$/.test(parts.v1)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Signature v1 must be a 64-char hex HMAC-SHA256 digest');
  }

  return { timestamp, signatureHex: parts.v1.toLowerCase() };
}

export function computeWebhookSignature(secret, timestamp, rawBodyBuffer) {
  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(`${timestamp}.`);
  hmac.update(rawBodyBuffer);
  return hmac.digest('hex');
}

export function verifyWebhookSignature(rawBodyBuffer, signatureHeader, secret, toleranceSeconds = 300) {
  const { timestamp, signatureHex } = parseSignatureHeader(signatureHeader);
  const nowSec = Math.floor(Date.now() / 1000);

  if (Math.abs(nowSec - timestamp) > toleranceSeconds) {
    throw new AppError(
      401,
      'WEBHOOK_TIMESTAMP_EXPIRED',
      `Webhook timestamp is outside the ${toleranceSeconds}s tolerance window`,
      { timestamp, now: nowSec, tolerance_seconds: toleranceSeconds }
    );
  }

  const expectedHex = computeWebhookSignature(secret, timestamp, rawBodyBuffer);
  const providedBuf = Buffer.from(signatureHex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook HMAC signature verification failed');
  }

  return { timestamp };
}

export class PaymentService {
  constructor({ database, config, realtimeHub }) {
    this.database = database;
    this.config = config;
    this.realtimeHub = realtimeHub;
    this._prepareStatements();
  }

  _prepareStatements() {
    const db = this.database.db;
    this.stmtGetOrder = db.prepare(`SELECT * FROM orders WHERE id = ?`);
    this.stmtGetEvent = db.prepare(`SELECT * FROM payment_events WHERE event_id = ?`);
    this.stmtInsertEvent = db.prepare(`
      INSERT INTO payment_events (event_id, order_id, event_type, amount, signature_timestamp, raw_payload, processed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    this.stmtMarkPaid = db.prepare(`
      UPDATE orders
      SET payment_status = 'SUCCEEDED', paid_at = ?, updated_at = ?
      WHERE id = ?
    `);
    this.stmtMarkFailed = db.prepare(`
      UPDATE orders
      SET payment_status = 'FAILED', updated_at = ?
      WHERE id = ? AND payment_status != 'SUCCEEDED'
    `);
    this.stmtInsertOrderEvent = db.prepare(`
      INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, reason, metadata_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
  }

  processWebhook(rawBodyBuffer, signatureHeader) {
    // 1. Verify HMAC-SHA256 signature and timestamp freshness using RAW bytes
    const { timestamp } = verifyWebhookSignature(
      rawBodyBuffer,
      signatureHeader,
      this.config.paymentWebhookSecret,
      this.config.webhookToleranceSeconds
    );

    // 2. Parse & validate payload
    let body;
    try {
      body = JSON.parse(rawBodyBuffer.toString('utf8'));
    } catch {
      throw new AppError(400, 'INVALID_JSON', 'Webhook body must be valid JSON');
    }

    assertObject(body, 'body');
    const eventId = assertString(body.id, 'id', { min: 1, max: 200 });
    const eventType = assertEnum(body.type, ['payment.succeeded', 'payment.failed'], 'type');
    assertObject(body.data, 'data');
    const orderId = assertString(body.data.order_id, 'data.order_id', { min: 1, max: 200 });
    const amount = assertNumber(body.data.amount, 'data.amount', { min: 0 });

    const now = Date.now();
    let outcome = null;

    this.database.withTransaction(() => {
      // 3. Idempotency check on event.id
      const existing = this.stmtGetEvent.get(eventId);
      if (existing) {
        outcome = {
          received: true,
          duplicate: true,
          event_id: eventId,
          order_id: existing.order_id,
          type: existing.event_type
        };
        return;
      }

      const order = this.stmtGetOrder.get(orderId);
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${orderId}' not found for payment webhook`);
      }

      // 4. Amount verification (tolerance of 0.01 for floating point rounding)
      if (Math.abs(amount - Number(order.total)) > 0.01) {
        throw new AppError(400, 'PAYMENT_AMOUNT_MISMATCH', 'Payment amount does not match order total', {
          expected_amount: Number(order.total),
          received_amount: amount
        });
      }

      // 5. Persist processed event first (unique PK protects against concurrent retries)
      this.stmtInsertEvent.run(
        eventId,
        orderId,
        eventType,
        amount,
        timestamp,
        rawBodyBuffer.toString('utf8'),
        now
      );

      if (eventType === 'payment.succeeded') {
        this.stmtMarkPaid.run(now, now, orderId);
        this.stmtInsertOrderEvent.run(
          orderId,
          'payment.succeeded',
          order.status,
          order.status,
          'payment-webhook',
          'admin',
          'Payment succeeded via verified webhook',
          JSON.stringify({ event_id: eventId, amount }),
          now
        );
      } else {
        this.stmtMarkFailed.run(now, orderId);
        this.stmtInsertOrderEvent.run(
          orderId,
          'payment.failed',
          order.status,
          order.status,
          'payment-webhook',
          'admin',
          'Payment failed via verified webhook',
          JSON.stringify({ event_id: eventId, amount }),
          now
        );
      }

      outcome = {
        received: true,
        duplicate: false,
        event_id: eventId,
        order_id: orderId,
        type: eventType,
        payment_status: eventType === 'payment.succeeded' ? 'SUCCEEDED' : 'FAILED'
      };
    });

    if (!outcome.duplicate) {
      this.realtimeHub.publishOrderEvent(orderId, outcome.type, {
        order_id: orderId,
        payment_status: outcome.payment_status,
        event_id: eventId
      });
    }

    return outcome;
  }
}
