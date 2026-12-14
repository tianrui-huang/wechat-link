// Olm / Megolm built on the runtime's native WebCrypto
// (X25519, Ed25519, HKDF, HMAC, AES-CBC). It replaces libolm at runtime because
// libolm's pure-JS build takes hundreds of milliseconds of CPU per login, far
// over the Workers free plan's per-request CPU budget. Native crypto is ~100x
// cheaper. The tests check every format here against real libolm.
//
// Formats and key derivations follow the Olm and Megolm specifications
// (gitlab.matrix.org/matrix-org/olm/-/tree/master/docs) and libolm's code.
import { b64decode, b64encode, utf8 } from "./util.js";

const subtle = crypto.subtle;
const EMPTY = new Uint8Array(0);
const hexBytes = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16)));
const PKCS8_X25519 = hexBytes("302e020100300506032b656e04220420");
const PKCS8_ED25519 = hexBytes("302e020100300506032b657004220420");

export const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

export function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

// ---- primitives ---------------------------------------------------------
const pkcs8 = (prefix, raw) => concat(prefix, raw);

async function generate(name, usages) {
  const k = await subtle.generateKey({ name }, true, usages);
  const jwk = await subtle.exportKey("jwk", k.privateKey);
  return { priv: b64decode(jwk.d), pub: b64decode(jwk.x) };
}
export const x25519Generate = () => generate("X25519", ["deriveBits"]);
export const ed25519Generate = () => generate("Ed25519", ["sign", "verify"]);

async function publicFromPrivate(name, prefix, priv, usages) {
  const k = await subtle.importKey("pkcs8", pkcs8(prefix, priv), { name }, true, usages);
  return b64decode((await subtle.exportKey("jwk", k)).x);
}
export const x25519Public = (priv) => publicFromPrivate("X25519", PKCS8_X25519, priv, ["deriveBits"]);
export const ed25519Public = (seed) => publicFromPrivate("Ed25519", PKCS8_ED25519, seed, ["sign"]);

export async function x25519(priv, pub) {
  const sk = await subtle.importKey("pkcs8", pkcs8(PKCS8_X25519, priv), { name: "X25519" }, false, ["deriveBits"]);
  const pk = await subtle.importKey("raw", pub, { name: "X25519" }, false, []);
  return new Uint8Array(await subtle.deriveBits({ name: "X25519", public: pk }, sk, 256));
}

export async function ed25519Sign(seed, message) {
  const sk = await subtle.importKey("pkcs8", pkcs8(PKCS8_ED25519, seed), { name: "Ed25519" }, false, ["sign"]);
  return new Uint8Array(await subtle.sign("Ed25519", sk, message));
}

export async function ed25519Verify(pub, message, sig) {
  const pk = await subtle.importKey("raw", pub, { name: "Ed25519" }, false, ["verify"]);
  return subtle.verify("Ed25519", pk, sig, message);
}

export async function hmac(key, data) {
  const k = await subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await subtle.sign("HMAC", k, data));
}

export async function hkdf(ikm, salt, info, length) {
  const k = await subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: utf8(info) }, k, length * 8));
}

// libolm's "AES-SHA2" cipher: HKDF -> AES-256 key, HMAC key, IV.
async function cipherKeys(secret, info) {
  const k = await hkdf(secret, EMPTY, info, 80);
  return { aesKey: k.subarray(0, 32), macKey: k.subarray(32, 64), iv: k.subarray(64, 80) };
}

async function aesCbcDecrypt(key, iv, ciphertext) {
  const k = await subtle.importKey("raw", key, "AES-CBC", false, ["decrypt"]);
  return new Uint8Array(await subtle.decrypt({ name: "AES-CBC", iv }, k, ciphertext));
}

async function aesCbcEncrypt(key, iv, plaintext) {
  const k = await subtle.importKey("raw", key, "AES-CBC", false, ["encrypt"]);
  return new Uint8Array(await subtle.encrypt({ name: "AES-CBC", iv }, k, plaintext));
}

// ---- libolm's protobuf-like message encoding ----------------------------
function varint(n) {
  const out = [];
  while (n >= 0x80) {
    out.push((n % 128) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return new Uint8Array(out);
}
const varintField = (field, n) => concat(new Uint8Array([field * 8]), varint(n));
const lenField = (field, bytes) => concat(new Uint8Array([field * 8 + 2]), varint(bytes.length), bytes);

function readVarint(buf, pos) {
  let result = 0;
  let mul = 1;
  for (;;) {
    if (pos >= buf.length) throw new Error("bad message: truncated varint");
    const b = buf[pos++];
    result += (b & 0x7f) * mul;
    if (!(b & 0x80)) return [result, pos];
    mul *= 128;
    if (mul > 2 ** 49) throw new Error("bad message: varint too long");
  }
}

function readFields(buf, start, end) {
  const fields = {};
  let p = start;
  while (p < end) {
    const [tag, p1] = readVarint(buf, p);
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (wire === 0) {
      const [v, p2] = readVarint(buf, p1);
      fields[field] = v;
      p = p2;
    } else if (wire === 2) {
      const [len, p2] = readVarint(buf, p1);
      if (p2 + len > end) throw new Error("bad message: field overruns");
      fields[field] = buf.subarray(p2, p2 + len);
      p = p2 + len;
    } else {
      throw new Error("bad message: unknown wire type");
    }
  }
  return fields;
}

const OLM_MAC_LEN = 8;
const SIG_LEN = 64;

export function parseOlmMessage(buf) {
  if (buf.length < 1 + OLM_MAC_LEN || buf[0] !== 3) throw new Error("bad Olm message version");
  const f = readFields(buf, 1, buf.length - OLM_MAC_LEN);
  if (!(f[1] instanceof Uint8Array) || typeof f[2] !== "number" || !(f[4] instanceof Uint8Array))
    throw new Error("bad Olm message");
  return { ratchetKey: f[1], counter: f[2], ciphertext: f[4], macInput: buf.subarray(0, buf.length - OLM_MAC_LEN), mac: buf.subarray(buf.length - OLM_MAC_LEN) };
}

export function parsePreKeyMessage(buf) {
  if (buf.length < 1 || buf[0] !== 3) throw new Error("bad Olm pre-key message version");
  const f = readFields(buf, 1, buf.length);
  for (const n of [1, 2, 3, 4]) if (!(f[n] instanceof Uint8Array)) throw new Error("bad Olm pre-key message");
  return { oneTimeKey: f[1], baseKey: f[2], identityKey: f[3], message: f[4] };
}

// ---- Olm double ratchet --------------------------------------------------
// A session record is plain JSON (base64 strings), stored by the caller:
// { v:2, theirIdentity, baseKey, root, sender, receivers, skipped, received, preKey }
//   sender    : our current sending chain {priv, pub, chainKey, index} or null
//   receivers : their chains, newest first [{ratchetKey, chainKey, index}]
//   skipped   : keys of messages that arrived out of order [{ratchetKey, index, key}]
//   received  : false until we decrypt something (until then we send pre-key messages)
// Records written by the receive-only version ({ratchetKey, chainKey, counter,
// skipped}) are converted by upgradeOlmSession; they can still decrypt but not
// encrypt, because they never stored the root key.
const CHAIN_MESSAGE = new Uint8Array([1]);
const CHAIN_NEXT = new Uint8Array([2]);
const MAX_SKIPPED = 40;
const MAX_SKIP_AHEAD = 2000;
const MAX_RECEIVER_CHAINS = 5;

export function upgradeOlmSession(rec) {
  if (rec?.v === 2) return rec;
  return {
    v: 2,
    theirIdentity: rec.theirIdentity,
    baseKey: rec.baseKey,
    root: null,
    sender: null,
    receivers: [{ ratchetKey: rec.ratchetKey, chainKey: rec.chainKey, index: rec.counter || 0 }],
    skipped: (rec.skipped || []).map((k) => ({ ratchetKey: rec.ratchetKey, index: k.counter, key: k.key })),
    received: true,
    preKey: null,
  };
}

export const olmCanEncrypt = (s) => !!(s.sender || (s.root && s.receivers?.length));

async function ratchetStep(rootB64, ourPriv, theirPub) {
  const secret = await x25519(ourPriv, theirPub);
  const d = await hkdf(secret, b64decode(rootB64), "OLM_RATCHET", 64);
  return { root: b64encode(d.subarray(0, 32)), chainKey: b64encode(d.subarray(32, 64)) };
}

// Bob's side: a session started by their pre-key message.
export async function olmInboundSession({ ourIdentityPriv, ourOneTimePriv, preKey }) {
  const s1 = await x25519(ourOneTimePriv, preKey.identityKey);
  const s2 = await x25519(ourIdentityPriv, preKey.baseKey);
  const s3 = await x25519(ourOneTimePriv, preKey.baseKey);
  const derived = await hkdf(concat(s1, s2, s3), EMPTY, "OLM_ROOT", 64);
  const inner = parseOlmMessage(preKey.message);
  return {
    v: 2,
    theirIdentity: b64encode(preKey.identityKey),
    baseKey: b64encode(preKey.baseKey),
    root: b64encode(derived.subarray(0, 32)),
    sender: null,
    receivers: [{ ratchetKey: b64encode(inner.ratchetKey), chainKey: b64encode(derived.subarray(32, 64)), index: 0 }],
    skipped: [],
    received: true,
    preKey: null,
  };
}

// Alice's side: we start a session with their identity key and a one-time key we claimed.
export async function olmOutboundSession({ ourIdentityPriv, ourIdentityPub, theirIdentity, theirOneTimeKey }) {
  const base = await x25519Generate();
  const ratchet = await x25519Generate();
  const s1 = await x25519(ourIdentityPriv, theirOneTimeKey);
  const s2 = await x25519(base.priv, theirIdentity);
  const s3 = await x25519(base.priv, theirOneTimeKey);
  const derived = await hkdf(concat(s1, s2, s3), EMPTY, "OLM_ROOT", 64);
  return {
    v: 2,
    theirIdentity: b64encode(theirIdentity),
    baseKey: b64encode(base.pub),
    root: b64encode(derived.subarray(0, 32)),
    sender: { priv: b64encode(ratchet.priv), pub: b64encode(ratchet.pub), chainKey: b64encode(derived.subarray(32, 64)), index: 0 },
    receivers: [],
    skipped: [],
    received: false,
    preKey: { otk: b64encode(theirOneTimeKey), base: b64encode(base.pub), identity: b64encode(ourIdentityPub) },
  };
}

// Walk a chain forward to `counter`; returns the message key, the chain after
// it, and the keys of the messages skipped on the way.
async function walkChain(chain, counter) {
  if (counter - chain.index > MAX_SKIP_AHEAD) throw new Error("Olm message too far ahead");
  let ck = b64decode(chain.chainKey);
  const skipped = [];
  for (let c = chain.index; c < counter; c++) {
    skipped.push({ ratchetKey: chain.ratchetKey, index: c, key: b64encode(await hmac(ck, CHAIN_MESSAGE)) });
    ck = await hmac(ck, CHAIN_NEXT);
  }
  const messageKey = await hmac(ck, CHAIN_MESSAGE);
  return { messageKey, next: { ratchetKey: chain.ratchetKey, chainKey: b64encode(await hmac(ck, CHAIN_NEXT)), index: counter + 1 }, skipped };
}

// Decrypt one Olm message (the inner message, not the pre-key wrapper).
// Returns { plaintext, session } with an advanced copy; the input is not modified.
export async function olmDecrypt(session, messageBytes) {
  const s0 = upgradeOlmSession(session);
  const msg = parseOlmMessage(messageBytes);
  const rk = b64encode(msg.ratchetKey);
  const s = { ...s0, receivers: [...s0.receivers], skipped: [...s0.skipped] };
  let messageKey;
  const i = s.receivers.findIndex((c) => c.ratchetKey === rk);
  if (i < 0) {
    // They moved to a new ratchet key: derive the new receiving chain from our sending chain.
    if (!s.sender || !s.root) throw new Error("Olm message is for a ratchet step we can't follow");
    const step = await ratchetStep(s.root, b64decode(s.sender.priv), msg.ratchetKey);
    const w = await walkChain({ ratchetKey: rk, chainKey: step.chainKey, index: 0 }, msg.counter);
    messageKey = w.messageKey;
    s.receivers = [w.next, ...s.receivers].slice(0, MAX_RECEIVER_CHAINS);
    s.skipped.push(...w.skipped);
    s.root = step.root;
    s.sender = null; // next encrypt starts a new sending chain
  } else if (msg.counter < s.receivers[i].index) {
    const j = s.skipped.findIndex((k) => k.ratchetKey === rk && k.index === msg.counter);
    if (j < 0) throw new Error("Olm message key already used");
    messageKey = b64decode(s.skipped[j].key);
    s.skipped.splice(j, 1);
  } else {
    const w = await walkChain(s.receivers[i], msg.counter);
    messageKey = w.messageKey;
    s.receivers[i] = w.next;
    s.skipped.push(...w.skipped);
  }
  s.skipped = s.skipped.slice(-MAX_SKIPPED);
  const keys = await cipherKeys(messageKey, "OLM_KEYS");
  const mac = (await hmac(keys.macKey, msg.macInput)).subarray(0, OLM_MAC_LEN);
  if (!bytesEqual(mac, msg.mac)) throw new Error("Olm message MAC mismatch");
  const plaintext = await aesCbcDecrypt(keys.aesKey, keys.iv, msg.ciphertext);
  s.received = true;
  s.preKey = null;
  return { plaintext: new TextDecoder().decode(plaintext), session: s };
}

// Encrypt with a session. Returns { type, body (base64), session } where type is
// 0 (pre-key message) until the other side has answered, then 1.
export async function olmEncrypt(session, plaintext) {
  const s = { ...upgradeOlmSession(session) };
  if (!s.sender) {
    if (!s.root || !s.receivers.length) throw new Error("this Olm session can't send");
    const kp = await x25519Generate();
    const step = await ratchetStep(s.root, kp.priv, b64decode(s.receivers[0].ratchetKey));
    s.root = step.root;
    s.sender = { priv: b64encode(kp.priv), pub: b64encode(kp.pub), chainKey: step.chainKey, index: 0 };
  }
  const ck = b64decode(s.sender.chainKey);
  const messageKey = await hmac(ck, CHAIN_MESSAGE);
  const index = s.sender.index;
  s.sender = { ...s.sender, chainKey: b64encode(await hmac(ck, CHAIN_NEXT)), index: index + 1 };
  const keys = await cipherKeys(messageKey, "OLM_KEYS");
  const ct = await aesCbcEncrypt(keys.aesKey, keys.iv, utf8(plaintext));
  const head = concat(new Uint8Array([3]), lenField(1, b64decode(s.sender.pub)), varintField(2, index), lenField(4, ct));
  const mac = (await hmac(keys.macKey, head)).subarray(0, OLM_MAC_LEN);
  const message = concat(head, mac);
  if (s.received) return { type: 1, body: b64encode(message), session: s };
  const p = s.preKey;
  const pre = concat(
    new Uint8Array([3]),
    lenField(1, b64decode(p.otk)),
    lenField(2, b64decode(p.base)),
    lenField(3, b64decode(p.identity)),
    lenField(4, message),
  );
  return { type: 0, body: b64encode(pre), session: s };
}

// ---- Megolm -------------------------------------------------------------
const PART_INFO = [0, 1, 2, 3].map((i) => new Uint8Array([i]));

// Advance a 4-part Megolm ratchet (Uint8Array(128)) from `from` to `to`.
export async function megolmAdvance(ratchet, from, to) {
  const data = new Uint8Array(ratchet);
  let counter = from;
  for (let j = 0; j < 4; j++) {
    const shift = (3 - j) * 8;
    let steps = ((to >>> shift) - (counter >>> shift)) & 0xff;
    if (steps === 0) {
      if (to < counter) steps = 0x100;
      else continue;
    }
    const part = (k) => data.subarray(k * 32, k * 32 + 32);
    while (steps > 1) {
      data.set(await hmac(part(j), PART_INFO[j]), j * 32);
      steps--;
    }
    for (let k = 3; k >= j; k--) data.set(await hmac(part(j), PART_INFO[k]), k * 32);
    counter = (to & (0xffffffff << shift)) >>> 0;
  }
  return data;
}

// Parse a Megolm session key: version 2 (m.room_key, signed) or version 1
// (exported: forwarded keys and key backup).
export async function parseSessionKey(sessionKeyB64, { exported }) {
  const buf = b64decode(sessionKeyB64);
  const version = exported ? 1 : 2;
  const len = 1 + 4 + 128 + 32 + (exported ? 0 : SIG_LEN);
  if (buf.length !== len || buf[0] !== version) throw new Error("bad Megolm session key");
  const index = ((buf[1] << 24) | (buf[2] << 16) | (buf[3] << 8) | buf[4]) >>> 0;
  const ratchet = buf.slice(5, 133);
  const signingKey = buf.slice(133, 165);
  if (!exported && !(await ed25519Verify(signingKey, buf.subarray(0, 165), buf.subarray(165))))
    throw new Error("Megolm session key signature is invalid");
  return { index, ratchet, signingKey };
}

// Peek at a Megolm message's index without decrypting it.
export function megolmMessageIndex(ciphertextB64) {
  const buf = b64decode(ciphertextB64);
  if (buf.length < 1 + OLM_MAC_LEN + SIG_LEN || buf[0] !== 3) throw new Error("bad Megolm message version");
  const f = readFields(buf, 1, buf.length - OLM_MAC_LEN - SIG_LEN);
  if (typeof f[1] !== "number") throw new Error("bad Megolm message");
  return f[1];
}

export async function megolmDecrypt({ ratchet, index, signingKey }, ciphertextB64) {
  const buf = b64decode(ciphertextB64);
  if (buf.length < 1 + OLM_MAC_LEN + SIG_LEN || buf[0] !== 3) throw new Error("bad Megolm message version");
  const end = buf.length - OLM_MAC_LEN - SIG_LEN;
  const f = readFields(buf, 1, end);
  if (typeof f[1] !== "number" || !(f[2] instanceof Uint8Array)) throw new Error("bad Megolm message");
  const msgIndex = f[1];
  if (msgIndex < index) {
    const err = new Error("message is older than the room key we have");
    err.code = "MISSING_KEY";
    throw err;
  }
  if (!(await ed25519Verify(signingKey, buf.subarray(0, buf.length - SIG_LEN), buf.subarray(buf.length - SIG_LEN))))
    throw new Error("Megolm message signature is invalid");
  const r = await megolmAdvance(ratchet, index, msgIndex);
  const keys = await cipherKeys(r, "MEGOLM_KEYS");
  const mac = (await hmac(keys.macKey, buf.subarray(0, end))).subarray(0, OLM_MAC_LEN);
  if (!bytesEqual(mac, buf.subarray(end, end + OLM_MAC_LEN))) throw new Error("Megolm message MAC mismatch");
  const pt = await aesCbcDecrypt(keys.aesKey, keys.iv, f[2]);
  // `ratchet` is the state at messageIndex: callers keep it as a shortcut, since
  // walking the ratchet forward costs one HMAC per message in between.
  return { plaintext: new TextDecoder().decode(pt), messageIndex: msgIndex, ratchet: r };
}

// ---- key backup (libolm PkDecryption) -----------------------------------
export async function pkDecrypt(privateKey, { ephemeral, mac, ciphertext }) {
  const shared = await x25519(privateKey, b64decode(ephemeral));
  const keys = await cipherKeys(shared, "");
  const ct = b64decode(ciphertext);
  const want = b64decode(mac);
  // libolm computes this MAC over an empty string; the spec says over the
  // ciphertext. Accept either so both kinds of client work.
  const macEmpty = (await hmac(keys.macKey, EMPTY)).subarray(0, OLM_MAC_LEN);
  const macCt = (await hmac(keys.macKey, ct)).subarray(0, OLM_MAC_LEN);
  if (!bytesEqual(macEmpty, want) && !bytesEqual(macCt, want)) throw new Error("key backup MAC mismatch");
  return new TextDecoder().decode(await aesCbcDecrypt(keys.aesKey, keys.iv, ct));
}

// ---- Megolm outbound (our own messages) -----------------------------------
// Record: { ratchet, index, edPriv, edPub, sessionId, createdAt, count }
export async function megolmOutboundCreate() {
  const ed = await ed25519Generate();
  return {
    ratchet: b64encode(crypto.getRandomValues(new Uint8Array(128))),
    index: 0,
    edPriv: b64encode(ed.priv),
    edPub: b64encode(ed.pub),
    sessionId: b64encode(ed.pub),
    createdAt: Date.now(),
    count: 0,
  };
}

// The signed version-2 session key that goes in an m.room_key event.
export async function megolmSessionKey(og) {
  const i = og.index;
  const body = concat(
    new Uint8Array([2, (i >>> 24) & 255, (i >>> 16) & 255, (i >>> 8) & 255, i & 255]),
    b64decode(og.ratchet),
    b64decode(og.edPub),
  );
  return b64encode(concat(body, await ed25519Sign(b64decode(og.edPriv), body)));
}

// Encrypt one room event payload. Returns { ciphertext, og } with the ratchet
// advanced; the caller must save og before sending, so no index is ever reused.
export async function megolmEncrypt(og, plaintext) {
  const r = b64decode(og.ratchet);
  const keys = await cipherKeys(r, "MEGOLM_KEYS");
  const ct = await aesCbcEncrypt(keys.aesKey, keys.iv, utf8(plaintext));
  const head = concat(new Uint8Array([3]), varintField(1, og.index), lenField(2, ct));
  const mac = (await hmac(keys.macKey, head)).subarray(0, OLM_MAC_LEN);
  const signed = concat(head, mac);
  const sig = await ed25519Sign(b64decode(og.edPriv), signed);
  const next = await megolmAdvance(r, og.index, og.index + 1);
  return {
    ciphertext: b64encode(concat(signed, sig)),
    og: { ...og, ratchet: b64encode(next), index: og.index + 1, count: (og.count || 0) + 1 },
  };
}
