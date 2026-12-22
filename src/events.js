// MCP Events (webhook delivery), as ChatGPT implements them:
// events/list, events/subscribe, events/unsubscribe, and signed POSTs to the
// subscriber's callback URL (Standard Webhooks HMAC-SHA256).
// New messages are found by the sync (cron) and queued in storage, then
// delivered with retries, so a failed delivery is tried again on later runs.
import { networkKey } from "./core.js";
import { b64decode, b64encode, canonicalJson, timingSafeEqual, utf8 } from "./util.js";

export const EVENT_NAMES = ["message.received", "wechat.message.received"];

const LINE_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", description: "Message id (use as reply_to)" },
    time: { type: "string", description: "ISO 8601" },
    sender: { type: "string", description: "Display name; 我 means the user" },
    text: { type: "string", description: "Message text (cut at 300 characters)" },
  },
  required: ["id", "time", "sender", "text"],
  additionalProperties: false,
};

// Every field is sent. text is null (text_status omitted) when the owner turned
// message text off on the setup page; context is then empty.
const PAYLOAD_SCHEMA = {
  type: "object",
  properties: {
    chat_id: { type: "string", description: "Use with get_messages and send_message" },
    message_id: { type: "string", description: "The new message's id (starts with $); use as reply_to" },
    network: { type: "string", description: "wechat, whatsapp, telegram, ..." },
    timestamp: { type: "string", description: "When the message was sent (ISO 8601)" },
    chat_name: { type: ["string", "null"], description: "The chat's name" },
    sender: { type: "string", description: "Sender's display name" },
    sender_id: { type: "string", description: "Sender's Matrix user id" },
    text: { type: ["string", "null"], description: "The message text (cut at 1000 characters); null when it couldn't be read here or message text is turned off" },
    text_status: {
      type: "string",
      enum: ["ok", "undecryptable", "omitted"],
      description: "ok: text is the message; undecryptable or omitted: read it with get_messages instead",
    },
    context: { type: "array", items: LINE_SCHEMA, description: "Up to 10 earlier lines of this chat, oldest first (only lines the plugin has seen since notifications began)" },
  },
  required: ["chat_id", "message_id", "network", "timestamp"],
  additionalProperties: false,
};

export const EVENT_DEFINITIONS = [
  {
    name: "message.received",
    description:
      "A new message from someone else arrived in one of the user's Beeper chats on a network the plugin's owner turned on. Carries the sender, the text and a few earlier lines (unless the owner turned that off; then only ids). When text_status is ok, answer from the payload without calling get_messages. Arrives within seconds when the plugin's realtime listener is deployed, otherwise within about a minute.",
    delivery: ["webhook"],
    inputSchema: {
      type: "object",
      properties: {
        network: { type: "string", description: "Only this network, for example wechat" },
        chat_id: { type: "string", description: "Only this chat (chat_id from list_chats)" },
      },
      additionalProperties: false,
    },
    payloadSchema: PAYLOAD_SCHEMA,
  },
  {
    name: "wechat.message.received",
    description:
      "A new WeChat message from someone else arrived in one of the user's chats. Carries the sender, the text and a few earlier lines (unless the owner turned that off; then only ids). When text_status is ok, answer from the payload without calling get_messages. Arrives within seconds when the plugin's realtime listener is deployed, otherwise within about a minute.",
    delivery: ["webhook"],
    inputSchema: {
      type: "object",
      properties: { chat_id: { type: "string", description: "Only this chat (chat_id from list_chats)" } },
      additionalProperties: false,
    },
    payloadSchema: PAYLOAD_SCHEMA,
  },
];

const DEFAULT_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_TTL_MS = 30 * 24 * 3600 * 1000;
const MIN_TTL_MS = 3600 * 1000;
const MAX_SUBSCRIPTIONS = 20;
const MAX_QUEUE = 200;
const MAX_DELIVERIES_PER_RUN = 25;
const MAX_ATTEMPTS = 8;
const DELIVERY_TIMEOUT_MS = 8000;
const VERIFIED_FOR_MS = 24 * 3600 * 1000;

function rpcError(code, message, data) {
  return Object.assign(new Error(message), { rpcCode: code, rpcData: data });
}
const invalid = (message) => rpcError(-32602, message);

async function sha256Hex(text) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(text)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function checkArguments(name, args) {
  const def = EVENT_DEFINITIONS.find((d) => d.name === name);
  if (!def) throw invalid(`unknown event ${name}; known events: ${EVENT_NAMES.join(", ")}`);
  if (args == null) args = {};
  if (typeof args !== "object" || Array.isArray(args)) throw invalid("arguments must be an object");
  const allowed = Object.keys(def.inputSchema.properties);
  for (const [k, v] of Object.entries(args)) {
    if (!allowed.includes(k)) throw invalid(`unknown argument ${k} for ${name}`);
    if (typeof v !== "string" || !v) throw invalid(`argument ${k} must be a non-empty string`);
  }
  return args;
}

function checkSecret(secret) {
  if (typeof secret !== "string" || !secret.startsWith("whsec_")) throw invalid("delivery.secret must start with whsec_");
  let key;
  try {
    key = b64decode(secret.slice(6));
  } catch {
    throw invalid("delivery.secret is not valid base64 after whsec_");
  }
  if (key.length < 24 || key.length > 64) throw invalid("delivery.secret must decode to 24-64 bytes");
  return key;
}

const PRIVATE_HOST =
  /^(localhost|.*\.localhost|.*\.local|.*\.internal|0\.0\.0\.0|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$|\[?f[cd][0-9a-f]{2}:|\[?fe80:)/i;

export function checkUrl(raw, env) {
  if (typeof raw !== "string" || raw.length > 2048) throw invalid("callback URL is missing or too long");
  let u;
  try {
    u = new URL(String(raw));
  } catch {
    throw rpcError(-32015, "callback url is not a valid URL", { reason: "invalid_url" });
  }
  const testing = env?.ALLOW_HTTP_FETCH === "1";
  if (u.protocol !== "https:" && !(testing && u.protocol === "http:"))
    throw rpcError(-32015, "callback url must use https", { reason: "invalid_url" });
  if (u.username || u.password || u.hash) throw rpcError(-32015, "callback url must not contain credentials or a fragment", { reason: "invalid_url" });
  if (!testing && PRIVATE_HOST.test(u.hostname)) throw rpcError(-32015, "callback url must be a public address", { reason: "invalid_url" });
  return u.toString();
}

async function sign(secret, webhookId, timestamp, body) {
  const key = await crypto.subtle.importKey("raw", checkSecret(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8(`${webhookId}.${timestamp}.${body}`)));
  return `v1,${b64encode(mac, { pad: true })}`;
}

async function signedPostOptions(sub, webhookId, bodyText) {
  const ts = Math.floor(Date.now() / 1000).toString();
  return {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      "webhook-id": webhookId,
      "webhook-timestamp": ts,
      "webhook-signature": await sign(sub.secret, webhookId, ts, bodyText),
      "X-MCP-Subscription-Id": sub.id,
    },
    body: bodyText,
  };
}

async function post(sub, webhookId, bodyText) {
  return fetch(sub.url, await signedPostOptions(sub, webhookId, bodyText));
}

async function verifyCallback(core, sub) {
  const verified = (await core.storage.get("eventVerified")) || {};
  const fingerprint = await sha256Hex(sub.secret);
  if (verified[sub.url]?.fingerprint === fingerprint && Date.now() - verified[sub.url].at < VERIFIED_FOR_MS) return;
  const challenge = b64encode(crypto.getRandomValues(new Uint8Array(24)), { url: true });
  const webhookId = `msg_verification_${b64encode(crypto.getRandomValues(new Uint8Array(12)), { url: true })}`;
  let res;
  try {
    res = await post(sub, webhookId, JSON.stringify({ type: "verification", challenge }));
  } catch (err) {
    const timeout = err?.name === "TimeoutError" || err?.name === "AbortError";
    throw rpcError(-32015, `callback verification failed: ${err.message}`, { reason: timeout ? "timeout" : "unreachable" });
  }
  const text = await res.text();
  if (res.status < 200 || res.status >= 300)
    throw rpcError(-32015, `callback verification failed: HTTP ${res.status}`, { reason: res.status >= 300 && res.status < 400 ? "redirect" : "http_error" });
  let echoed = text.trim();
  try {
    const j = JSON.parse(text);
    if (j && typeof j === "object" && typeof j.challenge === "string") echoed = j.challenge;
    else if (typeof j === "string") echoed = j;
  } catch {
    // plain-text echo
  }
  if (!timingSafeEqual(echoed, challenge)) throw rpcError(-32015, "callback did not echo the challenge", { reason: "challenge_failed" });
  verified[sub.url] = { at: Date.now(), fingerprint };
  for (const [u, v] of Object.entries(verified)) if (!v?.at || Date.now() - v.at > VERIFIED_FOR_MS) delete verified[u];
  await core.storage.put("eventVerified", verified);
}

async function subscriptionId(name, args, url) {
  return `sub_${(await sha256Hex(canonicalJson({ a: args, n: name, u: url }))).slice(0, 32)}`;
}

export function listEvents() {
  return { events: EVENT_DEFINITIONS };
}

export async function subscribe(core, params = {}) {
  const name = params.name;
  const args = checkArguments(name, params.arguments);
  const d = params.delivery || {};
  if (d.mode !== "webhook") throw invalid("delivery.mode must be webhook");
  const url = checkUrl(d.url, core.env);
  checkSecret(d.secret);
  let generation;
  let allowed = false;
  await core.locked(async () => {
    await core.assertRequestCurrent();
    core.storage.forget("settings");
    core.storage.forget("rooms");
    core.storage.forget("callbackApproved");
    const settings = await core.settings();
    const rooms = Object.values((await core.storage.get("rooms")) || {});
    const targetNetwork = name === "wechat.message.received" ? "wechat" : args.network?.toLowerCase();
    if (!rooms.some(room => core.roomAllowed(room, settings) && (!args.chat_id || room.id === args.chat_id) &&
        (!targetNetwork || networkKey(room) === targetNetwork)))
      throw invalid("no authorized chat matches this subscription");

    generation = await core.accessGeneration({ fresh: true });
    allowed = await core.callbackAllowed(url);
    if (!allowed) await core.notePendingCallback(url);
  });
  if (!allowed) throw rpcError(-32015, "callback requires owner approval in /setup; retry after approval", { reason: "owner_approval_required" });
  const id = await subscriptionId(name, args, url);
  let ttl = DEFAULT_TTL_MS;
  if (params.ttlMs === null) ttl = MAX_TTL_MS;
  else if (typeof params.ttlMs === "number" && params.ttlMs > 0) ttl = Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, params.ttlMs));
  const sub = { id, name, arguments: args, url, secret: d.secret, expiresAt: Date.now() + ttl };
  await verifyCallback(core, sub);
  await core.locked(async () => {
    await core.assertRequestCurrent();
    core.storage.forget("callbackApproved");
    if (generation !== await core.accessGeneration({ fresh: true }) || !(await core.callbackAllowed(url)) ||
        (args.chat_id && !(await core.allowedRoomId(args.chat_id, { fresh: true }))))
      throw invalid("permissions changed during subscription; retry");
    const subs = (await core.storage.get("eventSubs")) || {};
    for (const [k, s] of Object.entries(subs)) if (s.expiresAt < Date.now() || !(await core.callbackAllowed(s.url))) delete subs[k];
    if (!subs[id] && Object.keys(subs).length >= MAX_SUBSCRIPTIONS) throw invalid("too many subscriptions");
    subs[id] = { ...(subs[id] || {}), ...sub, createdAt: subs[id]?.createdAt || Date.now() };
    await core.storage.put("eventSubs", subs);
  });
  return { id, refreshBefore: new Date(sub.expiresAt).toISOString(), cursor: null, truncated: params.cursor ? true : false };
}

export async function unsubscribe(core, params = {}) {
  const name = params.name;
  const args = checkArguments(name, params.arguments);
  const d = params.delivery || {};
  if (d.mode && d.mode !== "webhook") throw invalid("delivery.mode must be webhook");
  let url;
  try {
    url = new URL(String(d.url)).toString();
  } catch {
    throw invalid("delivery.url is required");
  }
  const id = await subscriptionId(name, args, url);
  await core.locked(async () => {
    await core.assertRequestCurrent();
    const subs = (await core.storage.get("eventSubs")) || {};
    await core.invalidateAccess();
    if (subs[id]) {
      delete subs[id];
      await core.storage.put("eventSubs", subs);
      const queue = (await core.storage.get("eventQueue")) || [];
      await core.storage.put("eventQueue", queue.filter((q) => q.subId !== id));
    }
  });
  return {};
}

// Called by the sync (already holding the lock) with the new incoming messages.
export async function enqueueMessages(core, messages) {
  if (!messages.length) return 0;
  const subs = Object.values(await core.activeSubscriptions()).filter((s) => s.expiresAt > Date.now());
  if (!subs.length) return 0;
  const queue = (await core.storage.get("eventQueue")) || [];
  let added = 0;
  for (const m of messages) {
    if (!(await core.allowedRoomId(m.chat_id))) continue;
    for (const s of subs) {
      if (s.arguments.chat_id && s.arguments.chat_id !== m.chat_id) continue;
      if (s.name === "wechat.message.received" && m.network !== "wechat") continue;
      if (s.arguments.network && s.arguments.network.toLowerCase() !== m.network) continue;
      const eventId = `evt_${(await sha256Hex(`${s.id}|${m.message_id}`)).slice(0, 32)}`;
      if (queue.some((q) => q.eventId === eventId)) continue;
      queue.push({ eventId, subId: s.id, name: s.name, data: m, attempts: 0, nextAt: 0 });
      added++;
    }
  }
  await core.storage.put("eventQueue", queue.slice(-MAX_QUEUE));
  return added;
}

export function eventDataForSettings(data, settings) {
  if (!settings.eventText) return { ...data, text: null, text_status: "omitted", context: [] };
  return { ...data, context: settings.eventContext > 0 ? (data.context || []).slice(-settings.eventContext) : [] };
}

export function hasActiveSubscriptions(subs) {
  return Object.values(subs || {}).some((s) => s.expiresAt > Date.now());
}

// Deliver what is due. Network calls happen outside the lock; the queue is
// updated afterwards, keeping anything the sync added meanwhile.
const CLAIM_MS = 90000; // a claimed event is tried again after this if its sender died

export async function deliverEvents(core) {
  const now = Date.now();
  let subs = await core.activeSubscriptions();
  let queue = (await core.storage.get("eventQueue")) || [];
  let due = [];
  let prepared = [];
  let generation;
  if (queue.some((q) => q.nextAt <= now)) {
    // Claim and authorize the entire batch under one lock. This avoids dozens
    // of D1 lock round trips and prevents stale subscription snapshots.
    await core.locked(async () => {
      for (const k of ["eventQueue", "eventSubs", "callbackApproved", "settings", "rooms", "accessGeneration"]) core.storage.forget(k);
      queue = (await core.storage.get("eventQueue")) || [];
      const t = Date.now();
      due = queue.filter((q) => q.nextAt <= t).slice(0, MAX_DELIVERIES_PER_RUN);
      if (!due.length) return;
      subs = await core.activeSubscriptions();
      const settings = await core.settings();
      const rooms = (await core.storage.get("rooms")) || {};
      generation = await core.accessGeneration();
      prepared = due.map(q => {
        const sub = subs[q.subId];
        const room = Object.hasOwn(rooms, q.data.chat_id) ? rooms[q.data.chat_id] : null;
        return { q, sub: sub && sub.expiresAt > t && core.roomAllowed(room, settings) ? sub : null,
          data: eventDataForSettings(q.data, settings) };
      });
      const claimed = new Set(due.map((q) => `${q.eventId}|${q.subId}`));
      await core.storage.put("eventQueue", queue.map(q => claimed.has(`${q.eventId}|${q.subId}`) ? { ...q, nextAt: t + CLAIM_MS } : q));
    });
  }
  const remove = new Set();
  const retry = new Map();
  const goneSubs = new Map();
  let delivered = 0;
  const signed = await Promise.all(prepared.map(async ({ q, sub, data }) => {
    const key = `${q.eventId}|${q.subId}`;
    if (!sub) { remove.add(key); return null; }
    const body = JSON.stringify({ eventId: q.eventId, name: q.name, timestamp: data.timestamp, data, cursor: null });
    try { return { q, sub, opts: await signedPostOptions(sub, q.eventId, body) }; }
    catch { remove.add(key); return null; }
  }));
  // This check comes after signing, immediately before initiating the batch.
  // Once a network request starts, it cannot be recalled by later revocation.
  if (prepared.length && generation !== await core.accessGeneration({ fresh: true })) {
    remove.clear();
    for (const q of due) retry.set(`${q.eventId}|${q.subId}`, { attempts: q.attempts, nextAt: 0 });
  } else {
    await Promise.all(signed.filter(Boolean).map(async ({ q, sub, opts }) => {
      const key = `${q.eventId}|${q.subId}`;
      let status = 0;
      try {
        const res = await fetch(sub.url, opts);
        status = res.status;
        await res.body?.cancel?.();
      } catch { status = 0; }
      if (status >= 200 && status < 300) { delivered++; return remove.add(key); }
      if (status === 410) { goneSubs.set(q.subId, { sub, generation }); return remove.add(key); }
      if (status === 413) return remove.add(key);
      const attempts = q.attempts + 1;
      if (attempts >= MAX_ATTEMPTS) return remove.add(key);
      retry.set(key, { attempts, nextAt: now + Math.min(60, 2 ** (attempts - 1)) * 60000 });
    }));
  }
  if (remove.size || retry.size || goneSubs.size || Object.values(subs).some((s) => s.expiresAt < now)) {
    await core.locked(async () => {
      const fresh = (await core.storage.get("eventQueue")) || [];
      const liveGeneration = await core.accessGeneration({ fresh: true });
      const kept = [];
      for (const q of fresh) {
        const key = `${q.eventId}|${q.subId}`;
        if (remove.has(key) || (goneSubs.has(q.subId) && goneSubs.get(q.subId).generation === liveGeneration)) continue;
        kept.push(retry.has(key) ? { ...q, ...retry.get(key) } : q);
      }
      await core.storage.put("eventQueue", kept);
      const s2 = (await core.storage.get("eventSubs")) || {};
      let changed = false;
      for (const [k, s] of Object.entries(s2)) {
        const gone = goneSubs.get(k);
        if ((gone && gone.generation === liveGeneration && s.secret === gone.sub.secret && s.expiresAt === gone.sub.expiresAt) || s.expiresAt < Date.now()) {
          delete s2[k];
          changed = true;
        }
      }
      if (changed) await core.storage.put("eventSubs", s2);
    });
  }
  return { delivered, failed: retry.size, queued: queue.length - remove.size };
}

export async function eventsStatus(core) {
  const subs = Object.values((await core.storage.get("eventSubs")) || {}).filter((s) => s.expiresAt > Date.now());
  const queue = (await core.storage.get("eventQueue")) || [];
  return {
    eventSubscriptions: subs.map((s) => ({ name: s.name, arguments: s.arguments, host: new URL(s.url).host, refreshBefore: new Date(s.expiresAt).toISOString() })),
    eventsWaiting: queue.length,
  };
}
