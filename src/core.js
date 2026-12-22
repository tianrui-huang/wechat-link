// All account logic, independent of Cloudflare APIs so it can be tested in Node.
// `storage` needs get/put/delete (Durable Object storage has exactly these).
import { BeeperLoginApi, MatrixClient, endpoints } from "./matrix.js";
import { E2EE, ALGORITHMS } from "./e2ee.js";
import { decodeRecoveryKey, checkKey, readSecret, findWorkingKeyId } from "./ssss.js";
import { b64decode, b64encode, timingSafeEqual, utf8 } from "./util.js";
import { enqueueMessages, deliverEvents, eventsStatus, hasActiveSubscriptions, checkUrl, eventDataForSettings } from "./events.js";
import { CachedStorage } from "./cached-storage.js";
import { floeDecrypt } from "./floe.js";
import { PdfSplitter } from "./pdfsplit.js";

const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

// Kept low because every setup action checks the password and the Workers
// free plan allows ~10 ms of CPU per request. Guessing online is already
// limited by the setup lock below.
const PBKDF2_ITERATIONS = 5000;
const LEGACY_PBKDF2_ITERATIONS = 100000; // first dashboard build

async function pbkdf2(password, salt, iterations = PBKDF2_ITERATIONS) {
  const key = await crypto.subtle.importKey("raw", utf8(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
  return b64encode(new Uint8Array(bits));
}

const SYNC_FILTER = {
  room: {
    state: {
      lazy_load_members: true,
      types: ["m.room.name", "m.room.canonical_alias", "m.bridge", "uk.half-shot.bridge", "m.room.member", "m.room.encryption"],
    },
    timeline: { limit: 1, lazy_load_members: true },
    // Our own read receipts: Beeper's server sends no unread counts, so we work them out.
    ephemeral: { types: ["m.receipt"] },
    account_data: { types: ["m.marked_unread", "com.famedly.marked_unread"] },
  },
  presence: { not_types: ["*"] },
  account_data: { not_types: ["*"] },
};

// Bump when the sync filter asks for something the stored state doesn't have yet;
// the next sync then starts from scratch once to fill it in.
const SYNC_SCHEMA = 2;
const MESSAGE_TYPES = ["m.room.message", "m.room.encrypted", "m.sticker"];
const WATCH_FILTER = { ...SYNC_FILTER, room: { ...SYNC_FILTER.room, timeline: { limit: 30, lazy_load_members: true } } };
const REALTIME_POLL_MS = 25000; // how long one long-poll waits for news
const LISTENER_FRESH_MS = 90000; // the listener synced this recently: tools skip their own sync
const LISTENER_MARK_MS = 60000; // how often the listener notes that it is alive
const DEVICE_CACHE_MS = 30 * 60000; // who to share room keys with, kept between sends
const RECENT_KEEP = 10; // recent lines kept per chat for event context
const MAX_EVENT_DECRYPTS = 40; // per sync, to stay inside the CPU limit
const EVENT_TEXT_MAX = 1000;
const CONTEXT_TEXT_MAX = 300;
const COMMON_KEYS = ["session", "settings", "rooms", "mcpToken", "setupPassword", "syncSchema", "nextBatch", "eventSubs", "listenerAt", "lastSyncAt", "accessGeneration"];
const UNREAD_SCAN = 30; // most messages counted per chat; more shows as unread_more
const UNREAD_FETCHES = 20; // chats whose unread count one list_chats may look up

const MAX_SETUP_FAILURES = 10;
const SETUP_LOCK_MS = 60 * 60 * 1000;

function localpart(userId) {
  return String(userId || "").replace(/^@/, "").split(":")[0];
}

// A short, stable key for a chat's network: "wechat", "whatsapp", "telegram"...
// Chats that aren't bridged (Beeper's own chats) are "beeper".
export function networkKey(room) {
  const n = String(room?.network || "").toLowerCase().trim();
  if (!n) return "beeper";
  if (n.includes("wechat") || n.includes("weixin")) return "wechat";
  return n.replace(/go$/, "").replace(/[^a-z0-9_.-]/g, "") || "beeper";
}

export function parseNetworks(value) {
  const list = (Array.isArray(value) ? value : String(value || "").split(","))
    .map((n) => String(n).trim().toLowerCase())
    .filter(Boolean)
    .map((n) => (n === "all" ? "*" : n === "weixin" ? "wechat" : n));
  return list.length ? [...new Set(list)] : ["wechat"];
}

export function isNetwork(room, networks) {
  const list = parseNetworks(networks);
  return list.includes("*") || list.includes(networkKey(room));
}

export function renderMessage(type, content) {
  if (type === "m.room.message") {
    const body = content.body ?? "";
    switch (content.msgtype) {
      case "m.text":
      case "m.notice":
        return body;
      case "m.emote":
        return `* ${body}`;
      case "m.image":
        return `[图片] ${body}`;
      case "m.video":
        return `[视频] ${body}`;
      case "m.audio":
        return `[语音] ${body}`;
      case "m.file":
        return `[文件] ${body}`;
      case "m.location":
        return `[位置] ${body}`;
      default:
        return body || `[${content.msgtype || "消息"}]`;
    }
  }
  if (type === "m.sticker") return `[表情] ${content.body ?? ""}`;
  if (type === "m.reaction") return `[回应 ${content["m.relates_to"]?.key ?? ""}]`;
  return null;
}

// A claim code from a secret must be long enough that nobody can guess it
// before the owner opens the setup page (and not a leftover placeholder).
export const claimCodeUsable = (code) => typeof code === "string" && /^[A-Za-z0-9_-]{12,}$/.test(code);

export class BeeperCore {
  constructor({ storage, env = {} }) {
    this.stats = {};
    this.storage = new CachedStorage(storage, this.stats);
    this.env = env;
    this.ep = endpoints(env);
    this._syncing = null;
    this.waitUntil = null; // set by the Worker: lets work finish after the reply
    this.resetTiming();
  }

  resetTiming() {
    for (const k of Object.keys(this.stats)) delete this.stats[k];
    this.t0 = Date.now();
    this._lastStep = this.t0;
    this.steps = {};
  }

  // ---- per-request timing and caching ------------------------------------
  // Each MCP call starts here: fresh cache, fresh counters, and one query that
  // reads the keys nearly every call needs.
  async beginRequest(extraKeys = []) {
    this.storage.drop();
    this.resetTiming();
    await this.storage.prefetch([...COMMON_KEYS, ...extraKeys]);
    this.step("prefetch");
    this.authorizationSnapshot = true;
  }

  step(name) {
    const now = Date.now();
    this.steps[name] = (this.steps[name] || 0) + (now - this._lastStep);
    this._lastStep = now;
  }

  // Where the time of this call went (milliseconds). Shown in tool results so
  // the assistant can tell slow storage, slow Beeper and lock waits apart.
  timing() {
    return {
      total_ms: Date.now() - this.t0,
      steps_ms: { ...this.steps },
      storage_queries: this.stats.storage_queries || 0,
      storage_ms: this.stats.storage_ms || 0,
      lock_wait_ms: this.stats.lock_wait_ms || 0,
      beeper_requests: this.stats.matrix_requests || 0,
      beeper_ms: this.stats.matrix_ms || 0,
    };
  }

  // Run fn after the reply when the Worker allows it; otherwise now.
  async later(fn) {
    if (this.waitUntil) this.waitUntil(fn().catch(() => {}));
    else await fn();
  }

  // ---- state helpers -----------------------------------------------------
  async session() {
    return (await this.storage.get("session")) || null;
  }

  async e2ee() {
    const s = await this.session();
    if (!s) throw new Error("not logged in — open the /setup page first");
    return new E2EE(this.storage, { userId: s.userId, deviceId: s.deviceId });
  }

  async matrix() {
    const s = await this.session();
    if (!s) throw new Error("not logged in — open the /setup page first");
    return new MatrixClient(this.ep.hs, s.accessToken, this.stats);
  }

  // Brute-force protection for the setup password.
  async setupGate(passwordOk) {
    const now = Date.now();
    const st = (await this.storage.get("setupGate")) || { failures: 0, lockedUntil: 0 };
    if (st.lockedUntil > now) return { ok: false, locked: true };
    if (passwordOk) {
      if (st.failures) await this.storage.put("setupGate", { failures: 0, lockedUntil: 0 });
      return { ok: true };
    }
    st.failures += 1;
    if (st.failures >= MAX_SETUP_FAILURES) {
      st.lockedUntil = now + SETUP_LOCK_MS;
      st.failures = 0;
    }
    await this.storage.put("setupGate", st);
    return { ok: false, locked: st.lockedUntil > now };
  }

  // Run fn while holding the storage lock, if the storage has one (D1 does; a
  // Durable Object is single-threaded per request already).
  async locked(fn) {
    return this.storage.withLock ? this.storage.withLock(fn) : fn();
  }

  // ---- setup password and MCP token -----------------------------------
  // Either both come from Worker secrets (wrangler route), or the owner claims
  // the Worker once on the setup page with a one-time claim code.
  async isClaimed(env = this.env) {
    return !!(env.SETUP_PASSWORD || (await this.storage.get("setupPassword")));
  }

  async claim(claimCode, expectedCode, password) {
    if (await this.isClaimed()) throw new Error("这个插件已经设置过密码了");
    if (!claimCodeUsable(expectedCode)) throw new Error("这个 Worker 还没有设置认领码：请在 Cloudflare 里给它加一个叫 CLAIM_CODE 的密钥（至少 12 位字母或数字），见 README");
    if (!timingSafeEqual(String(claimCode || "").trim(), expectedCode)) throw new Error("认领码不对：请填部署时设置的 CLAIM_CODE");
    if (!password || password.length < 10) throw new Error("设置密码至少 10 位");
    const salt = crypto.getRandomValues(new Uint8Array(16));
    await this.storage.put("setupPassword", { salt: b64encode(salt), hash: await pbkdf2(password, salt), iterations: PBKDF2_ITERATIONS });
    await this.storage.put("mcpToken", hex(crypto.getRandomValues(new Uint8Array(32))));
    return true;
  }

  async checkSetupPassword(password) {
    if (this.env.SETUP_PASSWORD) return timingSafeEqual(String(password || ""), this.env.SETUP_PASSWORD);
    const rec = await this.storage.get("setupPassword");
    if (!rec) return false;
    const iterations = rec.iterations || LEGACY_PBKDF2_ITERATIONS;
    const salt = b64decode(rec.salt);
    const ok = timingSafeEqual(await pbkdf2(String(password || ""), salt, iterations), rec.hash);
    if (ok && iterations !== PBKDF2_ITERATIONS) {
      // Re-hash once with the cheaper setting so later checks fit the CPU budget.
      await this.storage.put("setupPassword", { salt: rec.salt, hash: await pbkdf2(String(password), salt), iterations: PBKDF2_ITERATIONS });
    }
    return ok;
  }

  async mcpToken() {
    return (await this.storage.get("mcpToken")) || this.env.MCP_TOKEN || null;
  }

  // A new generation invalidates pending operations that started before an
  // owner changed permissions. Keep it in shared storage, not process memory.
  async accessGeneration({ fresh = false } = {}) {
    if (fresh) this.storage.forget("accessGeneration");
    return (await this.storage.get("accessGeneration")) || "";
  }

  async invalidateAccess() {
    await this.storage.put("accessGeneration", crypto.randomUUID());
  }

  async rotateMcpToken() {
    await this.invalidateAccess();
    await this.storage.put("mcpToken", hex(crypto.getRandomValues(new Uint8Array(32))));
    await this.clearEventSubscriptions();
    await this.storage.delete("downloads");
    await this.storage.delete("callbackApproved");
    await this.storage.delete("callbackPending");
    await this.storage.delete("eventVerified");
    await this.invalidateAccess();
    return this.mcpToken();
  }

  async assertRequestCurrent({ fresh = true } = {}) {
    if (this.requestToken === undefined) return; // internal calls and unit tests
    if (fresh) this.storage.forget("mcpToken");
    if (!timingSafeEqual(this.requestToken, (await this.mcpToken()) || ""))
      throw new Error("MCP credential was revoked; reconnect using the new URL");
  }

  async checkAccessGeneration(generation) {
    for (const key of ["mcpToken", "accessGeneration"]) this.storage.forget(key);
    await this.storage.prefetch(["mcpToken", "accessGeneration"]);
    await this.assertRequestCurrent({ fresh: false });
    if (generation !== await this.accessGeneration()) throw new Error("permissions changed while this request was running; retry");
  }

  async callbackAllowed(url) {
    return ((await this.storage.get("callbackApproved")) || []).includes(url);
  }

  async notePendingCallback(url) {
    const now = Date.now();
    const pending = ((await this.storage.get("callbackPending")) || [])
      .filter(v => v.url !== url && v.at > now - 86400000);
    await this.storage.put("callbackPending", [...pending, { url, at: now }].slice(-20));
  }

  async ownerCallbacks() {
    return { approved: (await this.storage.get("callbackApproved")) || [],
      pending: ((await this.storage.get("callbackPending")) || []).filter(v => v.at > Date.now() - 86400000).map(v => v.url) };
  }

  async approveCallback(raw) {
    const url = checkUrl(raw, this.env);
    const approved = (await this.storage.get("callbackApproved")) || [];
    if (!approved.includes(url)) {
      if (approved.length >= 20) throw new Error("too many approved callbacks");
      // Do not re-activate old, unapproved subscriptions from earlier versions.
      await this.revokeCallback(url);
      await this.storage.put("callbackApproved", [...approved, url]);
    }
    await this.storage.put("callbackPending", ((await this.storage.get("callbackPending")) || []).filter(v => v.url !== url));
  }

  async revokeCallback(raw) {
    const url = checkUrl(raw, this.env);
    await this.invalidateAccess();
    const approved = (await this.storage.get("callbackApproved")) || [];
    await this.storage.put("callbackApproved", approved.filter(v => v !== url));
    const subs = (await this.storage.get("eventSubs")) || {};
    const removed = new Set(Object.keys(subs).filter(k => subs[k].url === url));
    await this.storage.put("eventSubs", Object.fromEntries(Object.entries(subs).filter(([k]) => !removed.has(k))));
    const queue = (await this.storage.get("eventQueue")) || [];
    await this.storage.put("eventQueue", queue.filter(q => !removed.has(q.subId)));
    const verified = (await this.storage.get("eventVerified")) || {};
    delete verified[url];
    await this.storage.put("eventVerified", verified);
    await this.storage.put("callbackPending", ((await this.storage.get("callbackPending")) || []).filter(v => v.url !== url));
    await this.invalidateAccess();
  }

  async activeSubscriptions() {
    const subs = (await this.storage.get("eventSubs")) || {};
    const approved = (await this.storage.get("callbackApproved")) || [];
    return Object.fromEntries(Object.entries(subs).filter(([, sub]) => approved.includes(sub.url)));
  }

  async status() {
    const s = await this.session();
    const backup = await this.storage.get("backup");
    const xs = await this.storage.get("crossSigned");
    const rooms = (await this.storage.get("rooms")) || {};
    const list = Object.values(rooms);
    const settings = await this.settings();
    const byNetwork = {};
    for (const r of list) {
      const k = networkKey(r);
      byNetwork[k] ||= { network: k, name: k === "beeper" ? "Beeper" : r.networkName || k, chats: 0 };
      byNetwork[k].chats++;
    }
    return {
      version: VERSION,
      loggedIn: !!s,
      userId: s?.userId ?? null,
      deviceId: s?.deviceId ?? null,
      deviceCrossSigned: !!xs,
      keyBackupConnected: !!backup,
      knownChats: list.length,
      knownWechatChats: list.filter((r) => networkKey(r) === "wechat").length,
      allowedChatsCount: list.filter((r) => this.roomAllowed(r, settings)).length,
      networksSeen: Object.values(byNetwork).sort((a, b) => b.chats - a.chats),
      allowedNetworks: settings.networks,
      sendingEnabled: settings.allowSend,
      writeAvailable: settings.writeAvailable,
      eventText: settings.eventText,
      eventContext: settings.eventContext,
      lastSync: (await this.storage.get("lastSyncAt")) || null,
      realtimeListener: !!this.env.REALTIME,
      ...(await eventsStatus(this)),
    };
  }

  // ---- login -------------------------------------------------------------
  async loginStart(email) {
    if (!email || !/^[^@\s]+@[^@\s]+$/.test(email)) throw new Error("please enter a valid email address");
    const api = new BeeperLoginApi(this.ep.api, this.env.BEEPER_APP_TYPE || "bbctl");
    const start = await api.start();
    await api.sendEmail(start.request, email);
    await this.storage.put("loginRequest", { request: start.request, at: Date.now() });
    return { emailSent: true };
  }

  loginCode(code) {
    return this.locked(() => this._loginCode(code));
  }

  async _loginCode(code) {
    const pending = await this.storage.get("loginRequest");
    if (!pending) throw new Error("start with your email address first");
    const api = new BeeperLoginApi(this.ep.api, this.env.BEEPER_APP_TYPE || "bbctl");
    const resp = await api.sendCode(pending.request, String(code).trim());
    if (!resp.token) throw new Error("Beeper did not return a login token");
    const mx = new MatrixClient(this.ep.hs);
    const login = await mx.login({
      type: "org.matrix.login.jwt",
      token: resp.token,
      initial_device_display_name: this.env.DEVICE_NAME || "wechat-link (Cloudflare Worker)",
    });
    await this.storage.delete("loginRequest");
    // A previous login (for example one cut off half-way) leaves a device in
    // the account; sign it out so it doesn't linger in Beeper's device list.
    const previous = await this.session();
    if (previous?.accessToken) {
      try {
        await new MatrixClient(this.ep.hs, previous.accessToken).post("/logout", {});
      } catch {
        // already gone
      }
    }
    await this.resetCryptoState();
    if (previous) await this.rotateMcpToken();
    await this.storage.put("session", { userId: login.user_id, deviceId: login.device_id, accessToken: login.access_token });

    const e2ee = await this.e2ee();
    await e2ee.createAccount();
    const body = { device_keys: await e2ee.deviceKeys(), ...(await e2ee.keysToUpload(null, { needFallback: true })) };
    await (await this.matrix()).post("/keys/upload", body);
    return { userId: login.user_id, deviceId: login.device_id };
  }

  async resetCryptoState() {
    await this.invalidateAccess();
    const keys = [
      "session",
      "account",
      "olm:account",
      "backup",
      "crossSigned",
      "rooms",
      "nextBatch",
      "lastSyncAt",
      "backupTried",
      "sskPub",
      "eventSubs", "eventQueue", "downloads", "callbackApproved", "callbackPending", "eventVerified", "listenerAt",
    ];
    for (const k of keys) await this.storage.delete(k);
    const old = (await this.storage.get("settings")) || {};
    await this.storage.put("settings", { ...old, allowedChats: [], allowSend: false });
    if (this.storage.list) {
      for (const prefix of ["olmsess:", "igs:", "ogs:", "recent:", "devcache:"]) {
        const m = await this.storage.list({ prefix });
        for (const k of m.keys()) await this.storage.delete(k);
      }
    }
  }

  async logout() {
    return this.locked(() => this._logout());
  }

  async _logout() {
    const s = await this.session();
    if (s) {
      try {
        await (await this.matrix()).post("/logout", {});
      } catch {
        // token may already be invalid
      }
    }
    await this.resetCryptoState();
    await this.rotateMcpToken();
    return { loggedOut: true };
  }

  // ---- recovery code: verify this device and connect key backup ---------
  useRecoveryCode(recoveryCode) {
    return this.locked(() => this._useRecoveryCode(recoveryCode));
  }

  async _useRecoveryCode(recoveryCode) {
    const s = await this.session();
    if (!s) throw new Error("log in first");
    const mx = await this.matrix();
    const e2ee = await this.e2ee();
    const key = decodeRecoveryKey(recoveryCode);

    const def = await mx.accountData(s.userId, "m.secret_storage.default_key");
    const sskSecret = await mx.accountData(s.userId, "m.cross_signing.self_signing");
    const backupSecret = await mx.accountData(s.userId, "m.megolm_backup.v1");
    if (!def?.key && !sskSecret && !backupSecret)
      throw new Error("这个 Beeper 账号没有设置恢复码（服务器上没有加密的密钥存储）");

    // Find the secret storage key this recovery code opens. Normally it is the
    // default key and its check value matches; otherwise try every key id the
    // secrets are stored under and accept the one that really decrypts them.
    let keyId = null;
    const keyInfo = def?.key ? await mx.accountData(s.userId, `m.secret_storage.key.${def.key}`) : null;
    if (keyInfo && (await checkKey(key, keyInfo))) keyId = def.key;
    if (!keyId && sskSecret) keyId = await findWorkingKeyId(key, "m.cross_signing.self_signing", sskSecret);
    if (!keyId && backupSecret) keyId = await findWorkingKeyId(key, "m.megolm_backup.v1", backupSecret);
    if (!keyId) {
      const ids = new Set([...Object.keys(sskSecret?.encrypted || {}), ...Object.keys(backupSecret?.encrypted || {})]);
      throw new Error(
        `恢复码格式是对的，但打不开这个账号的密钥存储（账号里有 ${ids.size || 0} 把存储密钥，都对不上）。` +
          "最常见的原因是在 Beeper 里重新生成过恢复码，手上这份是旧的。",
      );
    }

    const out = { crossSigned: false, keyBackup: false };

    // 1) Cross-sign this device so Beeper's bridges share message keys with it.
    if (sskSecret) {
      const seed = b64decode(await readSecret(key, keyId, "m.cross_signing.self_signing", sskSecret));
      const q = await mx.post("/keys/query", { device_keys: { [s.userId]: [] } });
      const ssk = q.self_signing_keys?.[s.userId];
      const expected = ssk ? Object.values(ssk.keys)[0] : undefined;
      const { signed, publicKey } = await e2ee.selfSignDevice(seed, expected);
      await this.storage.put("sskPub", publicKey);
      await mx.post("/keys/signatures/upload", { [s.userId]: { [s.deviceId]: signed } });
      await this.storage.put("crossSigned", true);
      out.crossSigned = true;
    }

    // 2) Key backup, for messages sent before this device existed.
    if (backupSecret?.encrypted?.[keyId]) {
      let version = null;
      try {
        version = await mx.get("/room_keys/version");
      } catch (e) {
        if (e.status !== 404) throw e;
      }
      if (version && version.algorithm === ALGORITHMS.BACKUP_ALGO) {
        const priv = b64decode(await readSecret(key, keyId, "m.megolm_backup.v1", backupSecret));
        await e2ee.setBackupKey(priv, version.version, version.auth_data?.public_key);
        out.keyBackup = true;
      }
    }
    await this.storage.delete("backupTried");
    return out;
  }

  // ---- sync ----------------------------------------------------------------
  sync() {
    if (!this._syncing) {
      this._syncing = this.locked(() => this._sync()).finally(() => {
        this._syncing = null;
      });
    }
    return this._syncing;
  }

  async _sync() {
    const s = await this.session();
    if (!s) throw new Error("not logged in — open the /setup page first");
    const mx = await this.matrix();
    const schemaOk = (await this.storage.get("syncSchema")) === SYNC_SCHEMA;
    const since = schemaOk ? await this.storage.get("nextBatch") : null;
    // With event subscriptions, fetch more of each chat's new messages so none is missed between syncs.
    const watching = !!since && hasActiveSubscriptions(await this.activeSubscriptions());
    const resp = await mx.get("/sync", { filter: watching ? WATCH_FILTER : SYNC_FILTER, timeout: 0, since: since || undefined });
    return this._applySync(resp, { s, mx, since, schemaOk, watching });
  }

  // ---- near-real-time loop ----------------------------------------------
  // Whether the always-on listener has anything to do: logged in, and some
  // assistant is subscribed to new-message events.
  async realtimeWanted() {
    if (!(await this.session())) return false;
    if (!hasActiveSubscriptions(await this.activeSubscriptions())) return false;
    const settings = await this.settings();
    const rooms = (await this.storage.get("rooms")) || {};
    return Object.values(rooms).some((r) => this.roomAllowed(r, settings));
  }

  // One long-poll: wait up to timeoutMs for anything new, then (under the lock)
  // apply it only if nobody else synced from the same point meanwhile, and send
  // the events at once. The wait itself holds no lock, so tool calls go on.
  async pollOnce({ timeoutMs = REALTIME_POLL_MS } = {}) {
    if (!(await this.realtimeWanted())) return { stop: "idle" };
    const s = await this.session();
    const mx = await this.matrix();
    const schemaOk = (await this.storage.get("syncSchema")) === SYNC_SCHEMA;
    const since = schemaOk ? await this.storage.get("nextBatch") : null;
    if (!since) {
      const r = await this.sync();
      return { applied: true, initial: true, ...r, events: r.eventsQueued ? await deliverEvents(this) : null };
    }
    const resp = await mx.get(
      "/sync",
      { filter: WATCH_FILTER, timeout: timeoutMs, since },
      { signal: AbortSignal.timeout(timeoutMs + 20000) },
    );
    const r = await this.locked(async () => {
      const at = await this.storage.get("listenerAt");
      if (!(Date.now() - (at || 0) < LISTENER_MARK_MS)) await this.storage.put("listenerAt", Date.now());
      // Someone (a tool call, the minute timer) already moved on from `since`:
      // they got the same news, so this copy is dropped.
      if ((await this.storage.get("nextBatch")) !== since) return null;
      return this._applySync(resp, { s, mx, since, schemaOk: true, watching: true });
    });
    if (!r) return { applied: false };
    return { applied: true, ...r, events: r.eventsQueued ? await deliverEvents(this) : null };
  }

  async _applySync(resp, { s, mx, since, schemaOk, watching }) {
    const e2ee = await this.e2ee();
    const settings = watching ? await this.settings() : null;
    const incoming = [];
    const roomLines = [];
    const staleDevices = new Set();
    let decrypts = 0;

    // to-device: room keys from the bridge
    const keyEvents = [];
    for (const ev of resp.to_device?.events || []) {
      try {
        const dec = await e2ee.decryptToDevice(ev);
        if (dec) keyEvents.push(await e2ee.handleToDevicePayload(dec));
      } catch (err) {
        keyEvents.push(`error: ${err.message}`);
      }
    }

    // keep enough one-time keys on the server for new key exchanges
    const otkCount = resp.device_one_time_keys_count?.signed_curve25519 ?? 0;
    const fallbackMissing =
      Array.isArray(resp.device_unused_fallback_key_types) && !resp.device_unused_fallback_key_types.includes("signed_curve25519");
    const upload = await e2ee.keysToUpload(otkCount, { needFallback: fallbackMissing });
    if (upload.one_time_keys || upload.fallback_keys) await mx.post("/keys/upload", upload);

    // room metadata
    const rooms = (await this.storage.get("rooms")) || {};
    for (const [roomId, r] of Object.entries(resp.rooms?.join || {})) {
      const room = rooms[roomId] || { id: roomId, members: {} };
      room.members ||= {};
      const events = [...(r.state?.events || []), ...(r.timeline?.events || [])];
      for (const ev of events) {
        if (ev.type === "m.room.name") room.name = ev.content?.name || room.name;
        else if (ev.type === "m.room.canonical_alias") room.alias = ev.content?.alias || room.alias;
        else if (ev.type === "m.bridge" || ev.type === "uk.half-shot.bridge") {
          const p = ev.content?.protocol || {};
          room.network = p.id || p.displayname || room.network;
          room.networkName = p.displayname || room.networkName;
        } else if (ev.type === "m.room.encryption" && ev.state_key === "") {
          room.encrypted = true;
        } else if (ev.type === "m.room.member" && ev.state_key) {
          if (ev.content?.displayname) room.members[ev.state_key] = ev.content.displayname;
          if (!room.network && /^wechat/i.test(localpart(ev.state_key))) room.network = "wechat";
        }
        if (!room.network && /^wechat/i.test(localpart(ev.sender))) room.network = "wechat";
        if (ev.origin_server_ts && ev.type !== "m.room.member") room.lastTs = Math.max(room.lastTs || 0, ev.origin_server_ts);
        // Sending a message counts as having read the chat up to it.
        if (ev.sender === s.userId && MESSAGE_TYPES.includes(ev.type) && ev.origin_server_ts && ev.content?.["m.relates_to"]?.rel_type !== "m.annotation")
          room.ownTs = Math.max(room.ownTs || 0, ev.origin_server_ts);
      }
      // A membership change means a different set of devices to share keys with.
      if (since && (r.timeline?.events || []).some((ev) => ev.type === "m.room.member")) staleDevices.add(roomId);
      if (watching && this.roomAllowed(room, settings)) {
        const lines = [];
        for (const ev of r.timeline?.events || []) {
          if (!MESSAGE_TYPES.includes(ev.type) || isBotUser(ev.sender)) continue;
          const rel = ev.content?.["m.relates_to"]?.rel_type;
          if (rel === "m.annotation" || rel === "m.replace" || ev.unsigned?.redacted_because) continue;
          const own = ev.sender === s.userId;
          const line = { ev, own, msg: null };
          if (settings.eventText && decrypts < MAX_EVENT_DECRYPTS) {
            decrypts++;
            line.msg = await this.describeForEvent(e2ee, room, s, ev);
            if (line.msg === null) continue; // not a message we show (an edit inside the encryption)
          }
          lines.push(line);
        }
        if (lines.length) roomLines.push({ roomId, room, lines });
      }
      for (const ev of r.ephemeral?.events || []) {
        if (ev.type !== "m.receipt") continue;
        for (const [eventId, byType] of Object.entries(ev.content || {})) {
          for (const kind of ["m.read", "m.read.private"]) {
            const ts = byType?.[kind]?.[s.userId]?.ts;
            if (typeof ts === "number" && ts > (room.readTs || 0)) {
              room.readTs = ts;
              room.readEvent = eventId;
            }
          }
        }
      }
      for (const ev of r.account_data?.events || []) {
        if (ev.type === "m.marked_unread" || ev.type === "com.famedly.marked_unread") room.markedUnread = !!ev.content?.unread;
      }
      if (!room.name && r.summary?.["m.heroes"]?.length) {
        room.name = r.summary["m.heroes"].map((h) => room.members[h] || localpart(h)).join(", ");
      }
      // keep the member cache small
      const memberIds = Object.keys(room.members);
      if (memberIds.length > 50) for (const id of memberIds.slice(0, memberIds.length - 50)) delete room.members[id];
      rooms[roomId] = room;
    }
    const left = Object.keys(resp.rooms?.leave || {});
    for (const roomId of left) {
      delete rooms[roomId];
      await this.storage.delete(`recent:${roomId}`);
    }
    for (const { roomId, room, lines } of roomLines) incoming.push(...(await this.eventPayloads(roomId, room, lines, settings)));
    if (decrypts) await e2ee.flush();
    await this.dropDeviceCaches(resp.device_lists, staleDevices);
    // An empty answer (a long-poll that timed out) changes nothing worth writing.
    const touched = !!(Object.keys(resp.rooms?.join || {}).length || left.length || !since);
    if (touched) await this.storage.put("rooms", rooms);
    if (left.length) {
      const curSettings = await this.storage.get("settings");
      if (Array.isArray(curSettings?.allowedChats) && curSettings.allowedChats.some((id) => left.includes(id))) {
        await this.saveSettings({ allowedChats: curSettings.allowedChats.filter((id) => !left.includes(id)) });
      }
    }
    const events = incoming.length ? await enqueueMessages(this, incoming) : 0;
    if (resp.next_batch !== since) await this.storage.put("nextBatch", resp.next_batch);
    if (!schemaOk) await this.storage.put("syncSchema", SYNC_SCHEMA);
    const lastAt = Date.parse((await this.storage.get("lastSyncAt")) || 0) || 0;
    if (touched || Date.now() - lastAt > 5 * 60000) await this.storage.put("lastSyncAt", new Date().toISOString());
    return { keyEvents, rooms: Object.keys(rooms).length, newMessages: incoming.length, eventsQueued: events };
  }

  // Sender and text of one new message, for an event payload. No key-backup
  // lookups here: this runs inside the sync and has to stay quick.
  async describeForEvent(e2ee, room, s, ev) {
    const sender = ev.sender === s.userId ? "我" : room.members?.[ev.sender] || localpart(ev.sender);
    let type = ev.type;
    let content = ev.content || {};
    if (type === "m.room.encrypted") {
      try {
        ({ type, content } = await e2ee.decryptRoomEvent(room.id, ev));
      } catch {
        return { sender, text: null, status: "undecryptable" };
      }
    }
    const rel = content["m.relates_to"] || {};
    if (rel.rel_type === "m.replace") return null;
    let text = renderMessage(type, content);
    if (text === null) return null;
    if (rel["m.in_reply_to"]) text = text.replace(/^(> .*\n)+\n?/, "") || text;
    return { sender, text, status: "ok" };
  }

  // Event payloads for one chat's new messages, plus the chat's short memory
  // of recent lines (kept so the next event can carry context for free).
  async eventPayloads(roomId, room, lines, settings) {
    const key = `recent:${roomId}`;
    let recent = settings.eventText ? (await this.storage.get(key)) || [] : [];
    let changed = false;
    const out = [];
    for (const { ev, own, msg } of lines) {
      const time = new Date(ev.origin_server_ts || Date.now()).toISOString();
      if (!own) {
        const p = { chat_id: roomId, message_id: ev.event_id, network: networkKey(room), timestamp: time };
        p.chat_name = room.name || null;
        p.sender = msg?.sender ?? (room.members?.[ev.sender] || localpart(ev.sender));
        p.sender_id = ev.sender;
        p.text = settings.eventText && msg?.text != null ? clip(msg.text, EVENT_TEXT_MAX) : null;
        p.text_status = settings.eventText && msg ? msg.status : "omitted";
        p.context = settings.eventText && settings.eventContext > 0 ? recent.slice(-settings.eventContext) : [];
        out.push(p);
      }
      if (settings.eventText && msg?.text != null && !recent.some((x) => x.id === ev.event_id)) {
        recent.push({ id: ev.event_id, time, sender: msg.sender, text: clip(msg.text, CONTEXT_TEXT_MAX) });
        changed = true;
      }
    }
    if (changed) await this.storage.put(key, recent.slice(-RECENT_KEEP));
    return out;
  }

  // Forget cached device lists that a sync says may have changed.
  async dropDeviceCaches(deviceLists, staleRooms) {
    for (const roomId of staleRooms) await this.storage.delete(`devcache:${roomId}`);
    const users = new Set([...(deviceLists?.changed || []), ...(deviceLists?.left || [])]);
    if (!users.size) return;
    for (const [k, dc] of await this.storage.list({ prefix: "devcache:" })) {
      if (staleRooms.has(k.slice(9))) continue;
      if ((dc?.users || []).some((u) => users.has(u))) await this.storage.delete(k);
    }
  }

  // The listener synced moments ago, so a tool call can skip its own sync.
  async listenerFresh() {
    const at = await this.storage.get("listenerAt");
    return typeof at === "number" && Date.now() - at < LISTENER_FRESH_MS;
  }

  async syncUnlessFresh() {
    if (await this.listenerFresh()) {
      this.step("sync_skipped");
      return false;
    }
    await this.sync();
    this.step("sync");
    return true;
  }

  // The scheduled run: sync, then deliver subscribed events.
  async cronTick() {
    if (!(await this.session())) return null;
    const sync = await this.sync();
    const events = await deliverEvents(this);
    return { ...sync, events };
  }

  // ---- settings (chosen on the setup page) --------------------------------
  async settings() {
    const st = (await this.storage.get("settings")) || {};
    return {
      networks: parseNetworks(st.networks || this.env.NETWORK || "wechat"),
      allowedChats: Array.isArray(st.allowedChats) ? st.allowedChats.filter(id => typeof id === "string") : [],
      allowSend: this.env.ALLOW_MCP_WRITE === "1" && !!st.allowSend,
      writeAvailable: this.env.ALLOW_MCP_WRITE === "1",
      // New-message events carry the sender, the text and a few earlier lines,
      // so the assistant can answer without reading the chat first.
      eventText: st.eventText !== false,
      eventContext: Number.isInteger(st.eventContext) ? st.eventContext : 5,
    };
  }

  async saveSettings({ networks, allowedChats, allowSend, eventText, eventContext }) {
    await this.invalidateAccess();
    const old = (await this.storage.get("settings")) || {};
    const ctx = eventContext === undefined ? old.eventContext : Math.min(10, Math.max(0, Number(eventContext) || 0));
    await this.storage.put("settings", {
      networks: parseNetworks(networks ?? old.networks ?? this.env.NETWORK ?? "wechat"),
      allowedChats: allowedChats === undefined ? (Array.isArray(old.allowedChats) ? old.allowedChats : []) : [...new Set(allowedChats.filter(id => typeof id === "string" && id.startsWith("!") && id.length <= 512))],
      allowSend: this.env.ALLOW_MCP_WRITE === "1" && (allowSend === undefined ? !!old.allowSend : !!allowSend),
      eventText: eventText === undefined ? old.eventText !== false : !!eventText,
      ...(Number.isInteger(ctx) ? { eventContext: ctx } : {}),
    });
    const settings = await this.settings();
    // Remove retained plaintext context and queued events for newly forbidden
    // conversations, including previously issued file download capabilities.
    const rooms = (await this.storage.get("rooms")) || {};
    const canRead = (id) => typeof id === "string" && Object.hasOwn(rooms, id) && this.roomAllowed(rooms[id], settings);
    if (this.storage.list) {
      for (const k of (await this.storage.list({prefix:"recent:"})).keys())
        if (!settings.eventText || !canRead(k.slice("recent:".length))) await this.storage.delete(k);
    }
    const queue = await this.storage.get("eventQueue");
    if (queue) await this.storage.put("eventQueue", queue.filter(q => canRead(q.data?.chat_id)).map(q => ({ ...q, data: eventDataForSettings(q.data, settings) })));
    const subs = await this.storage.get("eventSubs");
    if (subs) {
      const hasAllowedRoom = settings.allowedChats.length > 0 && (!Object.keys(rooms).length || Object.values(rooms).some((r) => this.roomAllowed(r, settings)));
      const keptSubs = Object.fromEntries(
        Object.entries(subs).filter(([, s]) => {
          if (!hasAllowedRoom) return false;
          if (s.arguments?.chat_id && !canRead(s.arguments.chat_id)) return false;
          if (s.name === "wechat.message.received" && !isNetwork({ network: "wechat" }, settings.networks)) return false;
          if (s.arguments?.network && !isNetwork({ network: s.arguments.network }, settings.networks)) return false;
          return true;
        }),
      );
      if (Object.keys(keptSubs).length !== Object.keys(subs).length) await this.storage.put("eventSubs", keptSubs);
    }
    const downloads = await this.storage.get("downloads");
    if (downloads) await this.storage.put("downloads", Object.fromEntries(Object.entries(downloads).filter(([, v]) => canRead(v.chatId))));
    await this.invalidateAccess();
    return settings;
  }

  async clearEventSubscriptions() {
    await this.invalidateAccess();
    await this.storage.delete("eventSubs");
    await this.storage.delete("eventQueue");
    if (this.storage.list) {
      for (const k of (await this.storage.list({ prefix: "recent:" })).keys()) await this.storage.delete(k);
    }
    await this.invalidateAccess();
  }

  // Owner-selected grants are deny-by-default. Network filtering is an additional
  // restriction, never a substitute for the room grant.
  roomAllowed(room, settings) {
    return !!room && typeof room.id === "string" && Array.isArray(settings.allowedChats) && settings.allowedChats.includes(room.id) && isNetwork(room, settings.networks);
  }

  async allowedRoomId(chatId, { fresh = false } = {}) {
    if (typeof chatId !== "string" || !chatId) return false;
    if (fresh) { this.storage.forget("settings"); this.storage.forget("rooms"); }
    const settings = await this.settings();
    const rooms = (await this.storage.get("rooms")) || {};
    return Object.hasOwn(rooms, chatId) && this.roomAllowed(rooms[chatId], settings);
  }

  // Only authenticated owner setup calls this; never exposed through MCP.
  async ownerRooms() {
    const rooms = (await this.storage.get("rooms")) || {};
    const settings = await this.settings();
    return Object.values(rooms)
      .sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0) || String(a.id).localeCompare(String(b.id)))
      .map((r) => ({
        id: r.id,
        name: r.name || r.alias || r.id,
        network: networkKey(r),
        networkEnabled: isNetwork(r, settings.networks),
        lastTs: r.lastTs || null,
      }));
  }

  async scopedStatus() {
    const st = await this.status();
    const settings = await this.settings();
    const rooms = (await this.storage.get("rooms")) || {};
    return { loggedIn: st.loggedIn, deviceCrossSigned: st.deviceCrossSigned,
      keyBackupConnected: st.keyBackupConnected, allowedNetworks: st.allowedNetworks,
      allowedChats: Object.values(rooms).filter(r => this.roomAllowed(r, settings)).length,
      sendingEnabled: st.sendingEnabled, realtimeListener: st.realtimeListener };
  }

  // The chat a tool call names, if the settings allow touching it.
  // Returns the exact same error for unknown, wrong-network, and unapproved IDs
  // so unauthorized room existence and network membership cannot be probed.
  async chat(chatId, { write = false } = {}) {
    if (typeof chatId !== "string" || !chatId) throw new Error("chat_id is required");
    const settings = await this.settings();
    if (write && !settings.allowSend)
      throw new Error(
        settings.writeAvailable
          ? "Sending is turned off. The owner can turn it on at step 5 of the plugin's /setup page (发送功能没打开，请在设置页第 5 步打开)."
          : "Sending is turned off on this read-only deployment (只读部署：写操作已在服务器端禁用).",
      );
    const rooms = (await this.storage.get("rooms")) || {};
    const room = Object.hasOwn(rooms, chatId) ? rooms[chatId] : null;
    if (!this.roomAllowed(room, settings)) throw new Error("this chat is not allowed by owner");
    return { room, rooms, settings };
  }

  // ---- reading ---------------------------------------------------------------
  async listChats({ limit = 20, network, unreadOnly = false } = {}) {
    await this.syncUnlessFresh();
    const settings = await this.settings();
    const want = network ? networkKey({ network }) : null;
    if (want && !isNetwork({ network: want }, settings.networks))
      throw new Error(`the ${want} network is not turned on in the plugin's settings`);
    const n = Math.min(Math.max(1, limit), 100);
    let rooms = Object.values((await this.storage.get("rooms")) || {})
      .filter((r) => this.roomAllowed(r, settings) && (!want || networkKey(r) === want))
      .sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0));
    if (unreadOnly) rooms = rooms.filter((r) => r.markedUnread || unreadState(r) !== 0);
    else rooms = rooms.slice(0, n);
    await this.countUnread(rooms);
    if (unreadOnly) rooms = rooms.filter((r) => r.markedUnread || r.unread > 0 || r.unread == null);
    rooms = rooms.slice(0, n);
    return {
      chats: rooms.map((r) => ({
        chat_id: r.id,
        name: r.name || r.alias || r.id,
        network: networkKey(r),
        network_name: r.networkName || networkKey(r),
        unread: r.unread ?? null,
        ...(r.unreadMore ? { unread_more: true } : {}),
        ...(r.markedUnread ? { marked_unread: true } : {}),
        last_activity: r.lastTs ? new Date(r.lastTs).toISOString() : null,
      })),
      sending_enabled: settings.allowSend,
    };
  }

  // Count each chat's unread messages: messages from others after our last read
  // receipt or our own last message. Cached until the chat has new activity.
  async countUnread(rooms) {
    const s = await this.session();
    const mx = await this.matrix();
    const todo = [];
    for (const r of rooms) {
      const st = unreadState(r);
      if (st === 0) {
        r.unread = 0;
        r.unreadMore = false;
      } else if (st === null && todo.length < UNREAD_FETCHES) todo.push(r);
      else if (st === null) r.unread = null;
    }
    if (!todo.length) return;
    const results = await Promise.all(
      todo.map(async (r) => {
        try {
          const resp = await mx.get(`/rooms/${encodeURIComponent(r.id)}/messages`, {
            dir: "b",
            limit: UNREAD_SCAN,
            filter: { lazy_load_members: true, types: MESSAGE_TYPES },
          });
          return [r, countAfterRead(resp.chunk || [], r, s.userId)];
        } catch {
          return [r, null];
        }
      })
    );
    const updates = {};
    for (const [r, res] of results) {
      if (!res) {
        r.unread = null;
        continue;
      }
      r.unread = res.count;
      r.unreadMore = res.more;
      r.unreadKey = readKey(r);
      if (res.newestOwnTs) r.ownTs = Math.max(r.ownTs || 0, res.newestOwnTs);
      updates[r.id] = { unread: r.unread, unreadMore: r.unreadMore, unreadKey: r.unreadKey, ownTs: r.ownTs };
    }
    await this.locked(async () => {
      const fresh = (await this.storage.get("rooms")) || {};
      for (const [id, u] of Object.entries(updates)) if (fresh[id]) Object.assign(fresh[id], u);
      await this.storage.put("rooms", fresh);
    });
  }

  async getMessages(args) {
    const synced = await this.syncUnlessFresh();
    let r = await this._getMessages(args);
    // A key may be in a to-device message the listener hasn't handled yet.
    if (!synced && r.undecryptable) {
      await this.sync();
      r = await this._getMessages(args);
    }
    return r;
  }

  async _getMessages({ chatId, limit = 30, before }) {
    const { room } = await this.chat(chatId);
    const mx = await this.matrix();
    const e2ee = await this.e2ee();
    const s = await this.session();
    const n = Math.min(Math.max(1, limit), MAX_READ);
    const resp = await this.fetchPage(mx, chatId, n, before);
    for (const ev of resp.state || []) {
      if (ev.type === "m.room.member" && ev.content?.displayname) room.members[ev.state_key] = ev.content.displayname;
    }
    const out = [];
    let undecryptable = 0;
    for (const ev of (resp.chunk || []).slice().reverse()) {
      const m = await this.toMessage(e2ee, mx, room, s, ev);
      if (!m) continue;
      if (m.undecryptable) undecryptable++;
      out.push(m.message);
    }
    await e2ee.flush();
    return {
      chat: room.name || chatId,
      network: networkKey(room),
      messages: out,
      undecryptable,
      older: resp.end && (resp.chunk || []).length >= n ? resp.end : null,
    };
  }

  fetchPage(mx, chatId, limit, from) {
    return mx.get(`/rooms/${encodeURIComponent(chatId)}/messages`, {
      dir: "b",
      limit,
      from: from || undefined,
      filter: { lazy_load_members: true, types: ["m.room.message", "m.room.encrypted", "m.sticker"] },
    });
  }

  // Decrypt and describe one timeline event; null for events we don't show.
  async toMessage(e2ee, mx, room, s, ev) {
    let type = ev.type;
    let content = ev.content || {};
    const redacted = !!ev.unsigned?.redacted_because || (type !== "m.room.encrypted" && !Object.keys(content).length) || (type === "m.room.encrypted" && !content.ciphertext);
    if (redacted) return { message: this.formatMsg(room, s, ev, "[已撤回]") };
    if (type === "m.room.encrypted") {
      try {
        ({ type, content } = await this.decryptWithBackup(e2ee, mx, room.id, ev));
      } catch {
        return { undecryptable: true, message: this.formatMsg(room, s, ev, "[无法解密：这台设备还没有这条消息的密钥]") };
      }
    }
    const rel = content["m.relates_to"] || {};
    if (rel.rel_type === "m.replace") return null; // edits
    let text = renderMessage(type, content);
    if (text === null) return null;
    const msg = this.formatMsg(room, s, ev, text);
    const replyTo = rel["m.in_reply_to"]?.event_id;
    if (replyTo) {
      msg.reply_to = replyTo;
      // Drop the quoted "> <@user> ..." fallback some clients put in the body.
      msg.text = text.replace(/^(> .*\n)+\n?/, "") || text;
    }
    if (content.file || content.url) {
      const info = content.info || {};
      msg.attachment = {
        kind: (type === "m.sticker" ? "sticker" : content.msgtype || "").replace(/^m\./, ""),
        name: content.filename || content.body || null,
        mimetype: info.mimetype || null,
        size: info.size ?? null,
      };
    }
    return { message: msg };
  }

  formatMsg(room, s, ev, text) {
    return {
      id: ev.event_id,
      time: new Date(ev.origin_server_ts).toISOString(),
      sender: ev.sender === s.userId ? "我" : room.members?.[ev.sender] || localpart(ev.sender),
      text,
    };
  }

  // Search recent messages. Encrypted chats can only be searched here, after
  // decrypting, so each call looks at a bounded number of recent messages.
  async searchMessages({ query, chatId, before }) {
    const words = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) throw new Error("query is required");
    await this.syncUnlessFresh();
    const settings = await this.settings();
    let targets;
    if (chatId) targets = [(await this.chat(chatId)).room];
    else
      targets = Object.values((await this.storage.get("rooms")) || {})
        .filter((r) => this.roomAllowed(r, settings))
        .sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0))
        .slice(0, SEARCH_CHATS);
    const perChat = chatId ? SEARCH_ONE_CHAT : SEARCH_PER_CHAT;
    const mx = await this.matrix();
    const e2ee = await this.e2ee();
    const s = await this.session();
    const matches = [];
    let scanned = 0;
    let older = null;
    for (const room of targets) {
      const resp = await this.fetchPage(mx, room.id, perChat, chatId ? before : undefined);
      for (const ev of resp.state || []) {
        if (ev.type === "m.room.member" && ev.content?.displayname) room.members[ev.state_key] = ev.content.displayname;
      }
      for (const ev of resp.chunk || []) {
        const m = await this.toMessage(e2ee, mx, room, s, ev);
        scanned++;
        if (!m || m.undecryptable) continue;
        const hay = `${m.message.sender} ${m.message.text} ${m.message.attachment?.name || ""}`.toLowerCase();
        if (words.every((w) => hay.includes(w))) matches.push({ chat_id: room.id, chat: room.name || room.id, ...m.message });
      }
      if (chatId && resp.end && (resp.chunk || []).length >= perChat) older = resp.end;
    }
    await e2ee.flush();
    return {
      query,
      matches,
      scanned_messages: scanned,
      chats_searched: targets.map((r) => r.name || r.id),
      older,
      note: chatId
        ? `Searched the latest ${scanned} messages of this chat${older ? "; pass older as before to search further back" : ""}.`
        : `Searched the latest ${perChat} messages of the ${targets.length} most recent chats; give chat_id to search one chat further back.`,
    };
  }

  // Download (and decrypt) a message's picture or file and hand over the
  // original: pictures as images, every other file (Word, PDF, video, voice,
  // anything) as an embedded resource with its name and type, for the
  // assistant to open itself. meta.status is ok, too_large or damaged.
  async getAttachment({ chatId, messageId, page, whole, partBytes, format, delivery }) {
    const generation = await this.accessGeneration({ fresh: true });
    this.storage.forget("settings");
    this.storage.forget("rooms");
    const { room } = await this.chat(chatId);
    const mx = await this.matrix();
    const e2ee = await this.e2ee();
    const ev = await this.getEvent(mx, chatId, messageId);
    if (ev.unsigned?.redacted_because) throw new Error("this message was unsent");
    let { type, content } = ev.type === "m.room.encrypted" ? await this.decryptWithBackup(e2ee, mx, chatId, ev) : { type: ev.type, content: ev.content || {} };
    if ((type !== "m.room.message" && type !== "m.sticker") || !(content.file || content.url)) throw new Error("this message has no image or file");
    const info = content.info || {};
    const kind = type === "m.sticker" ? "sticker" : String(content.msgtype || "").replace(/^m\./, "");
    const meta = {
      chat: room.name || chatId,
      kind,
      name: content.filename || content.body || null,
      mimetype: info.mimetype || null,
      size: info.size ?? null,
      ...(info.w && info.h ? { width: info.w, height: info.h } : {}),
      ...(info.duration ? { duration_seconds: Math.round(info.duration / 1000) } : {}),
    };
    // Files (anything but a picture) go over as a real file: a short-lived
    // download link, so no file's bytes sit inside the tool result.
    const isPictureKind = kind === "image" || kind === "sticker";
    if (delivery === "link" || (delivery !== "inline" && !isPictureKind)) return this.linkFor(meta, chatId, messageId, info, generation);
    const tooLarge = () => ({
      meta: {
        ...meta,
        status: "too_large",
        limit_bytes: MAX_ORIGINAL_BYTES,
        note: `This ${kind === "image" || kind === "sticker" ? "picture" : "file"} is larger than the ${mb(MAX_ORIGINAL_BYTES)} that can be passed on (it is ${mb(meta.size)}).`,
      },
    });
    if ((meta.size ?? 0) > MAX_ORIGINAL_BYTES) return tooLarge();
    let bytes;
    try {
      bytes = await this.fetchMedia(mx, content.file ? { file: content.file } : { url: content.url }, MAX_ORIGINAL_BYTES);
    } catch (err) {
      if (!err.tooLarge) throw err;
      meta.size = meta.size || err.size;
      return tooLarge();
    }
    if (meta.size === null) meta.size = bytes.length;
    const name = meta.name || "attachment";
    const isPdf = /pdf/i.test(info.mimetype || "") || /\.pdf$/i.test(name) || String.fromCharCode(...bytes.subarray(0, 1024)).includes("%PDF-");
    const limit = Math.min(Math.max(Math.floor(Number(partBytes) || PDF_PART_BYTES), 200_000), MAX_ORIGINAL_BYTES);
    if (isPdf && !whole && bytes.length > limit) return this.pdfPart(meta, name, bytes, page, limit, format);
    const data = b64encode(bytes, { pad: true });
    const picture = (kind === "image" || kind === "sticker") && sniffImage(bytes);
    if (picture) return { meta: { ...meta, status: "ok", sent: "image" }, images: [{ data, mimeType: picture }] };
    return { meta: { ...meta, status: "ok", sent: "file" }, file: { data, mimeType: info.mimetype || guessMime(name), name } };
  }

  // A download link for one message's attachment: an unguessable token that
  // works for LINK_TTL_MS. Nothing is downloaded until the link is opened.
  async linkFor(meta, chatId, messageId, info, generation = undefined) {
    return this.locked(async () => {
      await this.assertRequestCurrent();
      if ((generation !== undefined && generation !== await this.accessGeneration({ fresh: true })) || !(await this.allowedRoomId(chatId, { fresh: true }))) throw new Error("chat permissions changed; retry");
      if ((meta.size ?? 0) > MAX_LINK_BYTES)
        return { meta: { ...meta, status: "too_large", limit_bytes: MAX_LINK_BYTES, note: `This file is larger than the ${mb(MAX_LINK_BYTES)} that can be passed on (it is ${mb(meta.size)}).` } };
      const token = b64encode(crypto.getRandomValues(new Uint8Array(24)), { url: true });
      const now = Date.now();
      const links = Object.fromEntries(Object.entries((await this.storage.get("downloads")) || {}).filter(([, v]) => v.exp > now).slice(-200));
      const name = meta.name || "attachment";
      const mimeType = info.mimetype || guessMime(name);
      links[token] = { chatId, messageId, exp: now + LINK_TTL_MS, name, mimeType };
      await this.storage.put("downloads", links);
      return {
        meta: {
          ...meta,
          status: "ok",
          sent: "link",
          expires_at: new Date(now + LINK_TTL_MS).toISOString(),
          note: `The original file, unchanged, as a download link that works for ${Math.round(LINK_TTL_MS / 60000)} minutes. Download it and open it yourself; call get_attachment again for a fresh link.`,
        },
        link: { path: `/files/${token}/${encodeURIComponent(name)}`, name, mimeType, size: meta.size },
      };
    });
  }

  // The file behind a download link: { bytes, name, mimeType }, or { status } when the link is unknown, expired or too big.
  async download(token) {
    const generation = await this.accessGeneration({ fresh: true });
    const links = (await this.storage.get("downloads")) || {};
    const l = links[token];
    if (!l || l.exp <= Date.now() || !(await this.allowedRoomId(l.chatId, {fresh:true}))) return { status: 404 };
    const mx = await this.matrix();
    const e2ee = await this.e2ee();
    const ev = await this.getEvent(mx, l.chatId, l.messageId);
    const { content } = ev.type === "m.room.encrypted" ? await this.decryptWithBackup(e2ee, mx, l.chatId, ev) : { content: ev.content || {} };
    if (!(content.file || content.url)) return { status: 404 };
    let bytes;
    try {
      bytes = await this.fetchMedia(mx, content.file ? { file: content.file } : { url: content.url }, MAX_LINK_BYTES);
    } catch (err) {
      if (err.tooLarge) return { status: 413 };
      throw err;
    }
    this.storage.forget("downloads");
    if (generation !== await this.accessGeneration({ fresh: true }) || !(await this.storage.get("downloads"))?.[token] || !(await this.allowedRoomId(l.chatId, { fresh: true }))) return { status: 404 };
    return { bytes, name: l.name, mimeType: l.mimeType };
  }

  // A large PDF goes over in parts of whole pages, each a complete PDF of its
  // own, because some assistants drop a tool result of several megabytes
  // (ChatGPT's connection closes). Pages are copied unchanged.
  async pdfPart(meta, name, bytes, page, limit, format) {
    let sp;
    try {
      sp = await PdfSplitter.open(bytes);
    } catch (err) {
      return {
        meta: {
          ...meta,
          status: "too_large",
          limit_bytes: limit,
          note: `This PDF is ${mb(bytes.length)} and can't be split into pages (${err.message}). Call again with whole: true to get the whole file in one piece; some assistants can't take a result that large.`,
        },
      };
    }
    const first = Math.min(Math.max(1, Math.floor(Number(page) || 1)), sp.pageCount);
    // Scanned pages go over as their pictures, which assistants take far larger than files.
    if (format !== "pdf") {
      const images = [];
      let total = 0;
      for (let i = first - 1; i < sp.pageCount; i++) {
        let img = null;
        try {
          img = await sp.pageImage(i);
        } catch {}
        if (!img || (images.length && total + img.bytes.length > PAGE_IMAGE_BYTES)) break;
        images.push(img);
        total += img.bytes.length;
      }
      if (images.length) {
        const last = first + images.length - 1;
        const next = last < sp.pageCount ? last + 1 : null;
        return {
          meta: {
            ...meta,
            status: "ok",
            sent: "page_images",
            page_count: sp.pageCount,
            pages: { first_page: first, last_page: last, bytes: total },
            next_page: next,
            note:
              `This PDF is ${mb(bytes.length)}. Pages ${first}-${last} of ${sp.pageCount} are scans, so they come as the page pictures themselves (pixels unchanged), one image per page.` +
              (next ? ` For the rest, call get_attachment again with page: ${next}.` : " This is the last page.") +
              ` Pass format: "pdf" to get the pages as PDF files instead.`,
          },
          images: images.map((im) => ({ data: b64encode(im.bytes, { pad: true }), mimeType: im.mimeType })),
        };
      }
    }
    const part = sp.part(first, limit);
    const next = part.last < sp.pageCount ? part.last + 1 : null;
    const base = name.replace(/\.pdf$/i, "");
    const partName = `${base} (pages ${part.first}-${part.last} of ${sp.pageCount}).pdf`;
    return {
      meta: {
        ...meta,
        status: "ok",
        sent: "file_part",
        page_count: sp.pageCount,
        part: { first_page: part.first, last_page: part.last, bytes: part.bytes.length },
        next_page: next,
        note:
          `This PDF is ${mb(bytes.length)}, too large to hand over in one piece, so it comes in parts of whole pages (each a complete PDF; pages unchanged). ` +
          `This part holds pages ${part.first}-${part.last} of ${sp.pageCount}.` +
          (next ? ` For the rest, call get_attachment again with page: ${next}.` : " This is the last part."),
      },
      file: { data: b64encode(part.bytes, { pad: true }), mimeType: "application/pdf", name: partName },
    };
  }

  async fetchMedia(mx, src, maxBytes) {
    if (src.url) return (await mx.download(src.url, maxBytes)).bytes;
    const f = src.file;
    const { bytes } = await mx.download(f.url, maxBytes);
    return decryptAttachment(f, bytes);
  }

  async getEvent(mx, chatId, eventId) {
    if (typeof eventId !== "string" || !eventId.startsWith("$")) throw new Error("message_id must be a message id from get_messages (it starts with $)");
    try {
      return await mx.get(`/rooms/${encodeURIComponent(chatId)}/event/${encodeURIComponent(eventId)}`);
    } catch (e) {
      if (e.status === 404) throw new Error("that message_id is not in this chat");
      throw e;
    }
  }

  async decryptWithBackup(e2ee, mx, roomId, ev) {
    try {
      return await e2ee.decryptRoomEvent(roomId, ev);
    } catch (err) {
      if (err.code !== "MISSING_KEY") throw err;
      const backup = await this.storage.get("backup");
      if (!backup) throw err;
      const sessionId = ev.content.session_id;
      const triedKey = `${roomId}|${sessionId}`;
      const tried = (await this.storage.get("backupTried")) || {};
      if (tried[triedKey] && Date.now() - tried[triedKey] < 10 * 60 * 1000) throw err;
      tried[triedKey] = Date.now();
      await this.storage.put("backupTried", tried);
      try {
        const data = await mx.get(
          `/room_keys/keys/${encodeURIComponent(roomId)}/${encodeURIComponent(sessionId)}`,
          { version: backup.version },
        );
        await e2ee.importFromBackup(roomId, sessionId, data.session_data);
      } catch {
        throw err;
      }
      return e2ee.decryptRoomEvent(roomId, ev);
    }
  }

  // ---- sending ---------------------------------------------------------------
  async sendMessage({ chatId, text, replyTo }) {
    if (typeof text !== "string" || !text.trim()) throw new Error("text is required");
    if (text.length > MAX_TEXT) throw new Error(`text is too long (max ${MAX_TEXT} characters)`);
    const { room } = await this.chat(chatId, { write: true });
    const content = { msgtype: "m.text", body: text };
    if (replyTo) {
      if (!/^\$[^\s]+$/.test(String(replyTo))) throw new Error("reply_to must be a message id starting with $");
      content["m.relates_to"] = { "m.in_reply_to": { event_id: replyTo } };
    }
    const r = await this.sendEvent(chatId, "m.room.message", content);
    return { sent: true, chat: room.name || chatId, network: networkKey(room), message_id: r.eventId, text, ...(replyTo ? { reply_to: replyTo } : {}), ...(r.warnings.length ? { warnings: r.warnings } : {}) };
  }

  async react({ chatId, messageId, emoji }) {
    if (typeof emoji !== "string" || !emoji.trim() || emoji.length > 32) throw new Error("emoji is required");
    const { room } = await this.chat(chatId, { write: true });
    await this.getEvent(await this.matrix(), chatId, messageId);
    const r = await this.sendEvent(chatId, "m.reaction", { "m.relates_to": { rel_type: "m.annotation", event_id: messageId, key: emoji } });
    return { reacted: true, chat: room.name || chatId, network: networkKey(room), message_id: messageId, emoji, reaction_id: r.eventId };
  }

  async unsend({ chatId, messageId }) {
    const { room } = await this.chat(chatId, { write: true });
    const mx = await this.matrix();
    const s = await this.session();
    const ev = await this.getEvent(mx, chatId, messageId);
    if (ev.sender !== s.userId) throw new Error("only your own messages can be unsent");
    if (ev.unsigned?.redacted_because) return { unsent: true, chat: room.name || chatId, message_id: messageId, note: "already unsent" };
    await mx.put(`/rooms/${encodeURIComponent(chatId)}/redact/${encodeURIComponent(messageId)}/${mx.txnId()}`, {});
    return { unsent: true, chat: room.name || chatId, network: networkKey(room), message_id: messageId };
  }

  async markRead({ chatId, messageId }) {
    const { room } = await this.chat(chatId, { write: true });
    const mx = await this.matrix();
    const s = await this.session();
    let eventId = messageId;
    let readTs;
    if (eventId) readTs = (await this.getEvent(mx, chatId, eventId)).origin_server_ts;
    else {
      // The newest message; a reaction, unsend or status event after it isn't something to read.
      const page = (filter) => mx.get(`/rooms/${encodeURIComponent(chatId)}/messages`, { dir: "b", limit: 1, filter });
      let resp = await page({ types: MESSAGE_TYPES });
      if (!resp.chunk?.length) resp = await page(undefined);
      eventId = resp.chunk?.[0]?.event_id;
      if (!eventId) throw new Error("this chat has no messages");
      readTs = Date.now(); // everything up to now counts as read
    }
    await mx.post(`/rooms/${encodeURIComponent(chatId)}/read_markers`, { "m.fully_read": eventId, "m.read": eventId });
    // A chat the user marked as unread in a Beeper app stays marked until this is cleared.
    if (!messageId && room.markedUnread) {
      for (const type of ["m.marked_unread", "com.famedly.marked_unread"]) {
        try {
          await mx.put(`/user/${encodeURIComponent(s.userId)}/rooms/${encodeURIComponent(chatId)}/account_data/${type}`, { unread: false });
        } catch {
          // the older name may not be allowed; the newer one is what counts
        }
      }
    }
    await this.updateRoom(chatId, (r) => {
      if (typeof readTs === "number" && readTs > (r.readTs || 0)) {
        r.readTs = readTs;
        r.readEvent = eventId;
      }
      if (!messageId) {
        r.markedUnread = false;
        r.unread = 0;
        r.unreadMore = false;
        r.unreadKey = readKey(r);
      }
    });
    return { marked_read: true, chat: room.name || chatId, up_to: eventId };
  }

  // Sending counts as having read the chat.
  noteOwnMessage(chatId) {
    const now = Date.now();
    return this.updateRoom(chatId, (r) => {
      r.ownTs = Math.max(r.ownTs || 0, now);
      r.lastTs = Math.max(r.lastTs || 0, now);
    });
  }

  async updateRoom(chatId, fn) {
    await this.locked(async () => {
      const fresh = (await this.storage.get("rooms")) || {};
      if (!fresh[chatId]) return;
      fn(fresh[chatId]);
      await this.storage.put("rooms", fresh);
    });
  }

  // Send an image or file the Worker downloads from a public link.
  async sendFile({ chatId, url, filename }) {
    const { room } = await this.chat(chatId, { write: true });
    let u;
    try {
      u = new URL(String(url));
    } catch {
      throw new Error("url must be a full https:// link");
    }
    if (u.protocol !== "https:" && !(u.protocol === "http:" && this.env.ALLOW_HTTP_FETCH === "1")) throw new Error("url must start with https://");
    const res = await fetch(u.toString(), { redirect: "follow", headers: DOWNLOAD_HEADERS });
    if (!res.ok) {
      const refused = [401, 403, 429, 451].includes(res.status);
      throw new Error(
        refused
          ? `the site holding the file refused the download (HTTP ${res.status}); it blocks requests that don't come from a signed-in browser. Use a direct public link from another host, for example an image host or a raw GitHub link (存文件的网站拒绝了下载，请换一个能直接打开的公开链接).`
          : `could not download the file (HTTP ${res.status})`
      );
    }
    const ctype = (res.headers.get("Content-Type") || "").toLowerCase();
    if (ctype.startsWith("text/html"))
      throw new Error("the link opens a web page, not the file itself; use the direct link to the file (这个链接打开的是网页，不是文件本身)");
    if (Number(res.headers.get("Content-Length") || 0) > MAX_UPLOAD_BYTES) throw new Error(`file is larger than ${MAX_UPLOAD_BYTES / 1e6} MB`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > MAX_UPLOAD_BYTES) throw new Error(`file is larger than ${MAX_UPLOAD_BYTES / 1e6} MB`);
    if (!bytes.length) throw new Error("the file is empty");
    let mime = (res.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
    const sniffed = sniffImage(bytes);
    if (sniffed) mime = sniffed;
    if (!mime) mime = "application/octet-stream";
    const name = (String(filename || "").trim() || decodeURIComponent(u.pathname.split("/").pop() || "") || "file").slice(0, 200);
    const msgtype = mime.startsWith("image/") ? "m.image" : mime.startsWith("video/") ? "m.video" : mime.startsWith("audio/") ? "m.audio" : "m.file";
    const info = { mimetype: mime, size: bytes.length, ...imageSize(bytes) };
    const mx = await this.matrix();
    const content = { msgtype, body: name, filename: name, info };
    if (await this.isEncrypted(mx, room)) {
      const enc = await encryptAttachment(bytes);
      enc.file.url = await mx.upload(enc.ciphertext, "application/octet-stream");
      content.file = enc.file;
    } else {
      content.url = await mx.upload(bytes, mime, name);
    }
    const r = await this.sendEvent(chatId, "m.room.message", content);
    return { sent: true, chat: room.name || chatId, network: networkKey(room), message_id: r.eventId, kind: msgtype.slice(2), name, size: bytes.length, ...(r.warnings.length ? { warnings: r.warnings } : {}) };
  }

  async isEncrypted(mx, room) {
    if (room.encrypted) return true;
    try {
      await mx.get(`/rooms/${encodeURIComponent(room.id)}/state/m.room.encryption/`);
    } catch (e) {
      if (e.status === 404) return false;
      throw e;
    }
    await this.locked(async () => {
      const rooms = (await this.storage.get("rooms")) || {};
      if (rooms[room.id]) {
        rooms[room.id].encrypted = true;
        await this.storage.put("rooms", rooms);
      }
    });
    room.encrypted = true;
    return true;
  }

  // Send one event, encrypting it when the chat is encrypted.
  // Usual case: the room key is current and every device in the chat already
  // has it, so this is one storage read, one compare-and-set write and the
  // send itself, with no lock. Otherwise the key is shared first, under the lock.
  async sendEvent(chatId, type, content) {
    const { room } = await this.chat(chatId, { write: true });
    const mx = await this.matrix();
    if (!(await this.isEncrypted(mx, room))) {
      const res = await mx.put(`/rooms/${encodeURIComponent(chatId)}/send/${encodeURIComponent(type)}/${mx.txnId()}`, content);
      this.step("send");
      if (type !== "m.reaction") await this.later(() => this.noteOwnMessage(chatId));
      return { eventId: res.event_id, warnings: [] };
    }
    const e2ee = await this.e2ee();
    await this.storage.prefetch([`ogs:${chatId}`, `devcache:${chatId}`, "account"]);
    // Two sends at once may both try the same key index; the loser retries.
    let out = null;
    for (let i = 0; i < 3 && !out; i++) {
      if (i) this.storage.forget(`ogs:${chatId}`);
      const r = await this.encryptFast(e2ee, chatId, type, content);
      if (!r) break;
      if (r !== "conflict") out = r;
    }
    this.step(out ? "encrypt" : "encrypt_check");
    if (!out) {
      out = await this.locked(async () => {
        this.step("lock");
        // A lock-free send elsewhere may advance the key at any moment, so the
        // final save is compare-and-set too: never send with a used index.
        for (let i = 0; i < 4; i++) {
          const og = await e2ee.outboundGroupSession(chatId);
          const shared = await this.shareRoomKey(mx, e2ee, chatId, og);
          this.step("share_key");
          this.storage.forget(`ogs:${chatId}`);
          const raw = await this.storage.getRaw(`ogs:${chatId}`);
          const cur = raw === undefined ? null : JSON.parse(raw);
          if (!cur || cur.sessionId !== shared.og.sessionId) continue;
          const encrypted = await e2ee.encryptRoomEvent(chatId, cur, type, content, { expectRaw: raw });
          this.step("encrypt");
          if (encrypted) return { encrypted, warnings: shared.warnings };
        }
        throw new Error("the chat's message key kept changing; try again");
      });
    }
    const res = await mx.put(`/rooms/${encodeURIComponent(chatId)}/send/m.room.encrypted/${mx.txnId()}`, out.encrypted);
    this.step("send");
    if (type !== "m.reaction") await this.later(() => this.noteOwnMessage(chatId));
    return { eventId: res.event_id, warnings: out.warnings };
  }

  async encryptFast(e2ee, chatId, type, content) {
    const raw = await this.storage.getRaw(`ogs:${chatId}`);
    const og = raw === undefined ? null : JSON.parse(raw);
    if (!e2ee.outboundUsable(og)) return null;
    const dc = await this.deviceCache(chatId);
    if (!dc || dc.devices.some((d) => !og.sharedWith?.[deviceKey(d)])) return null;
    const encrypted = await e2ee.encryptRoomEvent(chatId, og, type, content, { expectRaw: raw });
    return encrypted ? { encrypted, warnings: deviceWarnings(dc) } : "conflict";
  }

  // The verified devices in a chat, as last looked up (cleared when a sync
  // reports a changed device list or membership, and after 30 minutes).
  async deviceCache(roomId) {
    const dc = await this.storage.get(`devcache:${roomId}`);
    return dc && Date.now() - dc.at < DEVICE_CACHE_MS ? dc : null;
  }

  async lookUpDevices(mx, e2ee, roomId) {
    const cached = await this.deviceCache(roomId);
    if (cached) return cached;
    const s = await this.session();
    const joined = await mx.get(`/rooms/${encodeURIComponent(roomId)}/joined_members`);
    const users = Object.keys(joined.joined || {});
    if (!users.includes(s.userId)) throw new Error("you're not a member of this chat");
    if (users.length > MAX_KEY_USERS) throw new Error("this chat has too many members to send to from here");
    const q = await mx.post("/keys/query", { device_keys: Object.fromEntries(users.map((u) => [u, []])) });
    const serverSsk = Object.values(q.self_signing_keys?.[s.userId]?.keys || {})[0];
    let ssk = await this.storage.get("sskPub");
    if (!ssk && serverSsk) {
      ssk = serverSsk;
      await this.storage.put("sskPub", ssk);
    }
    const devices = [];
    let ownUnverified = 0;
    for (const u of users) {
      for (const [deviceId, dk] of Object.entries(q.device_keys?.[u] || {})) {
        if (u === s.userId && deviceId === s.deviceId) continue;
        const d = await e2ee.verifyDeviceKeys(u, deviceId, dk, u === s.userId ? ssk || "none" : null);
        if (d) devices.push(d);
        else if (u === s.userId) ownUnverified++;
      }
    }
    if (devices.length > MAX_KEY_DEVICES) throw new Error("too many devices in this chat to send to from here");
    const dc = { at: Date.now(), users, devices, ownUnverified, hasOther: devices.some((d) => d.userId !== s.userId) };
    await this.storage.put(`devcache:${roomId}`, dc);
    return dc;
  }

  // Give our room key to every verified device in the chat that doesn't have it:
  // the bridge's device (so it can pass the message on) and the owner's own
  // cross-signed devices (so their Beeper apps can read what was sent).
  async shareRoomKey(mx, e2ee, roomId, og) {
    const s = await this.session();
    const dc = await this.lookUpDevices(mx, e2ee, roomId);
    const devices = dc.devices;
    const warnings = deviceWarnings(dc);

    const sharedWith = { ...(og.sharedWith || {}) };
    const id = deviceKey;
    const todo = devices.filter((d) => !sharedWith[id(d)]);
    if (!todo.length) return { og, warnings };

    const needOtk = [];
    for (const d of todo) if (!(await e2ee.canEncryptTo(d.curve))) needOtk.push(d);
    const otks = {};
    if (needOtk.length) {
      const req = {};
      for (const d of needOtk) (req[d.userId] ||= {})[d.deviceId] = "signed_curve25519";
      const claim = await mx.post("/keys/claim", { one_time_keys: req });
      for (const d of needOtk) {
        const keys = claim.one_time_keys?.[d.userId]?.[d.deviceId] || {};
        const k = Object.entries(keys).find(([kid]) => kid.startsWith("signed_curve25519:"))?.[1];
        if (k && (await e2ee.verifyOneTimeKey(d, k))) otks[d.curve] = k.key;
      }
    }
    const content = await e2ee.roomKeyContent(roomId, og);
    const messages = {};
    const failed = [];
    for (const d of todo) {
      if (needOtk.includes(d) && !otks[d.curve]) {
        failed.push(d);
        continue;
      }
      try {
        (messages[d.userId] ||= {})[d.deviceId] = await e2ee.encryptToDevice(d, "m.room_key", content, otks[d.curve]);
      } catch {
        failed.push(d);
      }
    }
    const others = failed.filter((d) => d.userId !== s.userId);
    if (others.length)
      throw new Error(`couldn't hand the message key to ${others.map((d) => d.userId).join(", ")}, so nothing was sent`);
    if (failed.length) warnings.push(`${failed.length} of your own devices couldn't get the key for this message.`);
    if (Object.keys(messages).length) await mx.put(`/sendToDevice/m.room.encrypted/${mx.txnId()}`, { messages });
    for (const d of todo) if (!failed.includes(d)) sharedWith[id(d)] = true;
    const next = { ...og, sharedWith };
    await e2ee.saveOutboundGroupSession(roomId, next);
    return { og: next, warnings };
  }
}

// ---- limits (the free plan allows ~10 ms of CPU per request) ---------------
// When the chat was last read: our read receipt or our own last message.
function readMark(r) {
  return Math.max(r.readTs || 0, r.ownTs || 0);
}
function readKey(r) {
  return `${r.lastTs || 0}|${readMark(r)}`;
}
// 0 when nothing came in after the chat was read, the cached count if nothing
// changed since we counted, or null when it has to be counted.
function unreadState(r) {
  if (r.lastTs && readMark(r) >= r.lastTs) return 0;
  if (r.unread != null && r.unreadKey === readKey(r)) return r.unread;
  return null;
}
function clip(text, max) {
  const t = String(text);
  return t.length > max ? t.slice(0, max) + "…" : t;
}
function deviceKey(d) {
  return `${d.userId}|${d.deviceId}|${d.curve}`;
}
function deviceWarnings(dc) {
  const w = [];
  if (!dc.hasOther) w.push("No device of the bridge or the other side was found in this chat, so the message may not be delivered.");
  if (dc.ownUnverified) w.push(`${dc.ownUnverified} of your own unverified devices won't be able to read this message.`);
  return w;
}
function isBotUser(userId) {
  return /bot$/i.test(localpart(userId));
}
// Newest-first events: count others' messages until the read point.
function countAfterRead(chunk, r, userId) {
  const mark = readMark(r);
  let count = 0;
  let newestOwnTs = 0;
  for (const ev of chunk) {
    if (ev.event_id === r.readEvent) return { count, more: false, newestOwnTs };
    if (mark && ev.origin_server_ts <= mark) return { count, more: false, newestOwnTs };
    // Reactions (their relation stays readable outside the encryption) aren't messages.
    if (ev.content?.["m.relates_to"]?.rel_type === "m.annotation") continue;
    if (ev.sender === userId) return { count, more: false, newestOwnTs: ev.origin_server_ts };
    if (isBotUser(ev.sender)) continue; // the bridge's own notices

    if (ev.unsigned?.redacted_because) continue;
    if (ev.content?.["m.relates_to"]?.rel_type === "m.replace") continue;
    count++;
  }
  return { count, more: chunk.length >= UNREAD_SCAN, newestOwnTs };
}

// Some file hosts refuse requests that don't look like a browser.
const DOWNLOAD_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
};

const MAX_READ = 50;
const SEARCH_CHATS = 6;
const SEARCH_PER_CHAT = 12;
const SEARCH_ONE_CHAT = 40;
const MAX_TEXT = 4000;
// Pictures and files are handed over whole. The only limit guards memory: a
// Worker has 128 MB, and a file takes several times its size while it is
// decrypted, turned into base64 and sent. How big a file the assistant can
// take is up to the assistant.
export const VERSION = "0.7.0";
// Download links for files: how long one works, and the largest file one may serve.
const LINK_TTL_MS = 30 * 60 * 1000;
const MAX_LINK_BYTES = 25_000_000;
const MAX_ORIGINAL_BYTES = 10_000_000;
// Largest PDF part handed over in one result: ChatGPT counts a file's bytes against its context, so parts stay small.
const PDF_PART_BYTES = 500_000;
// Scanned pages handed over as pictures per result (ChatGPT read single 3.2 MB pictures).
const PAGE_IMAGE_BYTES = 3_000_000;
const MAX_UPLOAD_BYTES = 1_500_000;
const MAX_KEY_USERS = 600;
const MAX_KEY_DEVICES = 40;

// ---- attachments -------------------------------------------------------------
const mb = (n) => `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")} MB`;

// A type for a file whose message gave none, from its name.
const MIME_BY_EXT = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  zip: "application/zip",
  mp4: "video/mp4",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  amr: "audio/amr",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
};
export function guessMime(name) {
  const ext = (/\.([A-Za-z0-9]{1,8})$/.exec(String(name || "")) || [])[1]?.toLowerCase();
  return MIME_BY_EXT[ext] || "application/octet-stream";
}

function sniffImage(b) {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.length > 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif";
  if (b.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return null;
}

// Width and height of a PNG, GIF or JPEG, if easy to read.
export function imageSize(b) {
  const type = sniffImage(b);
  if (type === "image/png" && b.length > 24) return { w: ((b[16] << 24) | (b[17] << 16) | (b[18] << 8) | b[19]) >>> 0, h: ((b[20] << 24) | (b[21] << 16) | (b[22] << 8) | b[23]) >>> 0 };
  if (type === "image/gif") return { w: b[6] | (b[7] << 8), h: b[8] | (b[9] << 8) };
  if (type === "image/jpeg") {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return {};
      const marker = b[i + 1];
      const len = (b[i + 2] << 8) | b[i + 3];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
        return { h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8] };
      i += 2 + len;
    }
  }
  return {};
}

// Matrix encrypted attachments: AES-256-CTR, SHA-256 of the ciphertext. v2
// (and v1) count with the low 64 bits of the IV, the old v0 with all 128.
// Beeper's "com.beeper.floe.v1" is segmented AES-GCM (see floe.js).
export async function decryptAttachment(file, bytes) {
  const v = typeof file.v === "string" ? file.v.trim().toLowerCase() : file.v === undefined || file.v === null ? "v2" : String(file.v);
  const floe = v === "com.beeper.floe.v1";
  if (!floe && !/^v[012]$/.test(v)) throw new Error(`unsupported attachment encryption version ${JSON.stringify(file.v)}`);
  const norm = (h) => String(h || "").replace(/=+$/, "").replace(/-/g, "+").replace(/_/g, "/");
  const want = norm(file.hashes?.sha256);
  if (!want && !floe) throw new Error("attachment has no hash");
  if (want) {
    const got = b64encode(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
    if (norm(got) !== want) throw new Error("attachment hash mismatch");
  }
  if (floe) {
    if (!file.floe_key || !file.floe_header) throw new Error("attachment floe_key or floe_header missing");
    return floeDecrypt(bytes, { key: b64decode(file.floe_key), header: b64decode(file.floe_header) });
  }
  if (!file.key?.k || !file.iv) throw new Error("attachment key or iv missing");
  const key = await crypto.subtle.importKey("raw", b64decode(file.key.k), "AES-CTR", false, ["decrypt"]);
  const iv = b64decode(file.iv);
  if (iv.length !== 16) throw new Error("attachment iv has the wrong length");
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CTR", counter: iv, length: v === "v0" ? 128 : 64 }, key, bytes));
}

export async function encryptAttachment(bytes) {
  const rawKey = crypto.getRandomValues(new Uint8Array(32));
  const iv = new Uint8Array(16);
  iv.set(crypto.getRandomValues(new Uint8Array(8)));
  const key = await crypto.subtle.importKey("raw", rawKey, "AES-CTR", false, ["encrypt"]);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CTR", counter: iv, length: 64 }, key, bytes));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", ciphertext));
  return {
    ciphertext,
    file: {
      v: "v2",
      key: { kty: "oct", key_ops: ["encrypt", "decrypt"], alg: "A256CTR", k: b64encode(rawKey, { url: true }), ext: true },
      iv: b64encode(iv),
      hashes: { sha256: b64encode(hash) },
    },
  };
}
