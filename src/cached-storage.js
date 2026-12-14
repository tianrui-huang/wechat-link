// A thin layer over the real storage (D1, a Durable Object, or a test map) that
// keeps what one request has already read, so the same key isn't fetched
// twice, and can fetch many keys in one query. Every D1 round trip can cost
// 100-200 ms when the database sits far from where the Worker runs, so this
// matters more than CPU.
//
// Values are kept as JSON text and parsed on every read, so callers can change
// what they got without changing the cache. Writes go straight through.
// Entering the lock drops the cache, so code under the lock sees what other
// requests wrote.

const enc = (v) => (v === undefined ? undefined : JSON.stringify(v));
const dec = (raw) => (raw === undefined ? undefined : JSON.parse(raw));

export class CachedStorage {
  constructor(base, stats = {}) {
    this.base = base;
    this.stats = stats;
    this.cache = new Map(); // key -> JSON text, or undefined for "known missing"
    if (base.withLock)
      this.withLock = (fn, opts) => {
        const t = Date.now();
        return base.withLock(() => {
          this.stats.lock_wait_ms = (this.stats.lock_wait_ms || 0) + (Date.now() - t);
          this.drop();
          return fn();
        }, opts);
      };
  }

  async timed(fn, queries = 1) {
    const t = Date.now();
    try {
      return await fn();
    } finally {
      this.stats.storage_ms = (this.stats.storage_ms || 0) + (Date.now() - t);
      this.stats.storage_queries = (this.stats.storage_queries || 0) + queries;
    }
  }

  drop() {
    this.cache.clear();
  }

  forget(k) {
    this.cache.delete(k);
  }

  async getRaw(k) {
    if (this.cache.has(k)) return this.cache.get(k);
    const raw = this.base.getRaw ? await this.timed(() => this.base.getRaw(k)) : enc(await this.timed(() => this.base.get(k)));
    this.cache.set(k, raw);
    return raw;
  }

  async get(k) {
    return dec(await this.getRaw(k));
  }

  // Read many keys at once (one query on D1). Keys already read are skipped.
  async prefetch(keys) {
    const want = [...new Set(keys)].filter((k) => !this.cache.has(k));
    if (!want.length) return;
    if (this.base.getManyRaw) {
      const found = await this.timed(() => this.base.getManyRaw(want));
      for (const k of want) this.cache.set(k, found.get(k));
    } else {
      await Promise.all(want.map((k) => this.getRaw(k)));
    }
  }

  async put(k, v) {
    const raw = enc(v);
    await this.timed(() => (this.base.putRaw ? this.base.putRaw(k, raw) : this.base.put(k, v)));
    this.cache.set(k, raw);
  }

  // Write only if the stored value is still exactly what we read. Returns
  // false when someone else changed it first (nothing written then).
  async putIf(k, v, expectedRaw) {
    const raw = enc(v);
    let ok;
    if (this.base.putIfRaw) ok = await this.timed(() => this.base.putIfRaw(k, raw, expectedRaw));
    else {
      // Durable Object storage: one request runs at a time between awaits.
      const now = enc(await this.timed(() => this.base.get(k)));
      ok = now === expectedRaw;
      if (ok) await this.timed(() => this.base.put(k, v));
    }
    if (ok) this.cache.set(k, raw);
    else this.cache.delete(k);
    return ok;
  }

  async delete(k) {
    await this.timed(() => this.base.delete(k));
    this.cache.set(k, undefined);
  }

  async list(opts) {
    const m = await this.timed(() => this.base.list(opts));
    return m;
  }
}
