export class TokenBucketRateLimiter {
  constructor({ capacity = 10, refillRatePerSec = 2, bucketTtlMs = 60_000 } = {}) {
    this.capacity = capacity;
    this.refillRatePerSec = refillRatePerSec;
    this.bucketTtlMs = bucketTtlMs;
    this.buckets = new Map();
  }

  consume(clientKey, tokens = 1, nowMs = Date.now()) {
    if (tokens <= 0) return { allowed: true, remaining: this.capacity };

    let bucket = this.buckets.get(clientKey);
    if (!bucket) {
      bucket = {
        tokens: this.capacity + tokens,
        lastRefillMs: nowMs,
        lastSeenMs: nowMs,
      };
      this.buckets.set(clientKey, bucket);
    } else {
      const elapsedSec = (nowMs - bucket.lastRefillMs) / 1000;
      bucket.tokens = bucket.tokens + elapsedSec * this.refillRatePerSec;
      bucket.lastRefillMs = nowMs;
      bucket.lastSeenMs = nowMs;
    }

    if (bucket.tokens >= tokens) {
      bucket.tokens -= tokens;
      return { allowed: true, remaining: Math.floor(bucket.tokens) };
    }

    return {
      allowed: false,
      remaining: Math.max(0, Math.floor(bucket.tokens)),
      retryAfterMs: Math.ceil(((tokens - bucket.tokens) / this.refillRatePerSec) * 1000),
    };
  }

  getActiveClientCount() {
    return this.buckets.size;
  }
}
