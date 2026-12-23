/**
 * Real-time pub/sub hub for SSE order tracking streams.
 * Keeps per-order subscriber sets with sequenced events and heartbeat keep-alives.
 */
export class RealtimeHub {
  constructor() {
    /** @type {Map<string, Set<{res: import('node:http').ServerResponse, id: number}>>} */
    this.orderSubscribers = new Map();
    this.seq = 0;
    this.nextSubId = 1;
    this.heartbeatTimer = null;
  }

  start() {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      for (const subs of this.orderSubscribers.values()) {
        for (const sub of subs) {
          try {
            sub.res.write(`: heartbeat ${Date.now()}\n\n`);
          } catch {
            subs.delete(sub);
          }
        }
      }
    }, 15000);
    this.heartbeatTimer.unref();
  }

  stop() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const subs of this.orderSubscribers.values()) {
      for (const sub of subs) {
        try {
          sub.res.end();
        } catch {
          // ignore
        }
      }
    }
    this.orderSubscribers.clear();
  }

  subscribeOrder(orderId, req, res, initialSnapshot) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.flushHeaders?.();

    const sub = { res, id: this.nextSubId++ };
    let subs = this.orderSubscribers.get(orderId);
    if (!subs) {
      subs = new Set();
      this.orderSubscribers.set(orderId, subs);
    }
    subs.add(sub);

    // Send initial snapshot immediately so subscribers always have current state
    this._writeEvent(res, 'order.snapshot', initialSnapshot);

    const cleanup = () => {
      const current = this.orderSubscribers.get(orderId);
      if (current) {
        current.delete(sub);
        if (current.size === 0) this.orderSubscribers.delete(orderId);
      }
    };

    req.on('close', cleanup);
    req.on('error', cleanup);
    res.on('close', cleanup);
  }

  _writeEvent(res, eventType, data) {
    this.seq += 1;
    const payload = JSON.stringify({
      seq: this.seq,
      type: eventType,
      timestamp: new Date().toISOString(),
      ...data
    });
    res.write(`id: ${this.seq}\nevent: ${eventType}\ndata: ${payload}\n\n`);
  }

  publishOrderEvent(orderId, eventType, data) {
    const subs = this.orderSubscribers.get(orderId);
    if (!subs || subs.size === 0) return 0;
    let delivered = 0;
    for (const sub of subs) {
      try {
        this._writeEvent(sub.res, eventType, data);
        delivered += 1;
      } catch {
        subs.delete(sub);
      }
    }
    if (subs.size === 0) this.orderSubscribers.delete(orderId);
    return delivered;
  }

  publishRiderStatus(_riderId, _payload) {
    // Reserved for fleet ops dashboards / Redis PubSub fan-out
  }

  getActiveStreamCount() {
    let total = 0;
    for (const subs of this.orderSubscribers.values()) total += subs.size;
    return total;
  }
}
