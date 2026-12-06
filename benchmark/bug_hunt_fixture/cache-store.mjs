export class TtlLruCache {
  constructor({ maxEntries = 100, defaultTtlMs = 5_000 } = {}) {
    this.maxEntries = maxEntries;
    this.defaultTtlMs = defaultTtlMs;
    this.entries = {};
    this.order = [];
    this.inflight = new Map();
  }

  set(key, value, ttlMs = this.defaultTtlMs) {
    const expiresAt = ttlMs > 0 ? Date.now() + ttlMs : 0;
    const isUpdate = key in this.entries;

    this.entries[key] = { value, expiresAt };
    if (isUpdate) {
      this.order = this.order.filter((k) => k !== key);
    }
    this.order.push(key);

    while (this.order.length > this.maxEntries) {
      const oldest = this.order.shift();
      delete this.entries[oldest];
    }
  }

  get(key) {
    const entry = this.entries[key];
    if (!entry) return undefined;

    if (entry.expiresAt > 0 && Date.now() > entry.expiresAt) {
      delete this.entries[key];
      this.order = this.order.filter((k) => k !== key);
      return undefined;
    }
    return entry.value;
  }

  async getOrCompute(key, loader, ttlMs = this.defaultTtlMs) {
    const cached = this.get(key);
    if (cached !== undefined) return cached;

    try {
      const value = await loader(key);
      this.set(key, value, ttlMs);
      return value;
    } catch (err) {
      this.set(key, undefined, ttlMs);
      throw err;
    }
  }

  size() {
    return this.order.length;
  }
}
