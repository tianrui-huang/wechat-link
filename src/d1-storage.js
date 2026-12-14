// Key-value storage on Cloudflare D1, with a lease lock so that a cron sync and
// a tool call never update the encryption state at the same time.
export class D1Storage {
  constructor(db) {
    this.db = db;
  }
  async init() {
    await this.db.prepare("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)").run();
    return this;
  }
  async get(k) {
    const row = await this.db.prepare("SELECT v FROM kv WHERE k = ?").bind(k).first();
    return row ? JSON.parse(row.v) : undefined;
  }
  async put(k, v) {
    await this.db
      .prepare("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
      .bind(k, JSON.stringify(v))
      .run();
  }
  // JSON text as stored, for the request cache and compare-and-set.
  async getRaw(k) {
    const row = await this.db.prepare("SELECT v FROM kv WHERE k = ?").bind(k).first();
    return row ? row.v : undefined;
  }
  async getManyRaw(keys) {
    const out = new Map();
    for (let i = 0; i < keys.length; i += 90) {
      const part = keys.slice(i, i + 90);
      const { results } = await this.db
        .prepare(`SELECT k, v FROM kv WHERE k IN (${part.map(() => "?").join(",")})`)
        .bind(...part)
        .all();
      for (const r of results) out.set(r.k, r.v);
    }
    return out;
  }
  async putRaw(k, raw) {
    await this.db.prepare("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(k, raw).run();
  }
  async putIfRaw(k, raw, expectedRaw) {
    const res =
      expectedRaw === undefined
        ? await this.db.prepare("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO NOTHING").bind(k, raw).run()
        : await this.db.prepare("UPDATE kv SET v = ? WHERE k = ? AND v = ?").bind(raw, k, expectedRaw).run();
    return (res.meta?.changes || 0) > 0;
  }
  async delete(k) {
    await this.db.prepare("DELETE FROM kv WHERE k = ?").bind(k).run();
  }
  async list({ prefix = "" } = {}) {
    const { results } = await this.db
      .prepare("SELECT k, v FROM kv WHERE k >= ? AND k < ? ORDER BY k")
      .bind(prefix, prefix + "￿")
      .all();
    return new Map(results.map((r) => [r.k, JSON.parse(r.v)]));
  }
  async withLock(fn, { ttlMs = 60000, waitMs = 25000 } = {}) {
    const owner = crypto.randomUUID();
    const deadline = Date.now() + waitMs;
    for (;;) {
      const now = Date.now();
      const res = await this.db
        .prepare(
          "INSERT INTO kv (k, v) VALUES ('__lock', ?1) ON CONFLICT(k) DO UPDATE SET v = ?1 WHERE json_extract(kv.v, '$.until') < ?2",
        )
        .bind(JSON.stringify({ owner, until: now + ttlMs }), now)
        .run();
      if (res.meta?.changes > 0) break;
      if (Date.now() > deadline) throw new Error("busy: another sync is running, try again in a moment");
      await new Promise((r) => setTimeout(r, 300));
    }
    try {
      return await fn();
    } finally {
      await this.db.prepare("DELETE FROM kv WHERE k = '__lock' AND json_extract(v, '$.owner') = ?").bind(owner).run();
    }
  }
}
