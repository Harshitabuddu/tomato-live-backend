/**
 * Lightweight fixed/sliding-window rate limiter keyed by client identity (actor id or IP).
 * Sets standard X-RateLimit-* headers.
 */
export class RateLimiter {
  constructor({ enabled = true, windowMs = 60000, maxRequests = 6000 } = {}) {
    this.enabled = enabled;
    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
    /** @type {Map<string, {count: number, resetAt: number}>} */
    this.buckets = new Map();

    this.cleanupTimer = setInterval(() => this._cleanup(), Math.max(10000, windowMs));
    this.cleanupTimer.unref();
  }

  check(key, now = Date.now()) {
    if (!this.enabled) {
      return { allowed: true, remaining: this.maxRequests, resetAt: now + this.windowMs, limit: this.maxRequests };
    }

    let bucket = this.buckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
      bucket = { count: 0, resetAt: now + this.windowMs };
      this.buckets.set(key, bucket);
    }

    bucket.count += 1;
    const allowed = bucket.count <= this.maxRequests;
    const remaining = Math.max(0, this.maxRequests - bucket.count);
    return { allowed, remaining, resetAt: bucket.resetAt, limit: this.maxRequests };
  }

  _cleanup() {
    const now = Date.now();
    for (const [key, bucket] of this.buckets.entries()) {
      if (now >= bucket.resetAt) this.buckets.delete(key);
    }
  }

  stop() {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }
}
