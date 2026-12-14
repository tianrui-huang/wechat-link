// End-to-end encryption for one Matrix device on native WebCrypto (see olm.js).
// All state is plain JSON in a key-value store.
import { canonicalJson, b64decode, b64encode, utf8 } from "./util.js";
import {
  x25519Generate,
  ed25519Generate,
  ed25519Sign,
  ed25519Public,
  x25519Public,
  ed25519Verify,
  parsePreKeyMessage,
  olmInboundSession,
  olmOutboundSession,
  olmDecrypt,
  olmEncrypt,
  olmCanEncrypt,
  upgradeOlmSession,
  megolmOutboundCreate,
  megolmSessionKey,
  megolmEncrypt,
  parseSessionKey,
  megolmDecrypt,
  megolmMessageIndex,
  pkDecrypt,
} from "./olm.js";

const OLM_ALGO = "m.olm.v1.curve25519-aes-sha2";
const MEGOLM_ALGO = "m.megolm.v1.aes-sha2";
const BACKUP_ALGO = "m.megolm_backup.v1.curve25519-aes-sha2";

// Keep only a few one-time keys on the server: the bridge claims one only when
// it starts a new Olm session with us, and the fallback key covers the rest.
// Each key costs CPU to make, and the free plan allows ~10 ms per request.
export const OTK_TARGET = 5;
const MAX_OLM_SESSIONS = 8;
// Ratchet shortcuts kept per room key (see decryptRoomEvent).
const CHECKPOINT_GAP = 4;
const MAX_CHECKPOINTS = 24;
// Start a new outgoing room key after this many messages or this long.
const MEGOLM_ROTATE_MESSAGES = 100;
const MEGOLM_ROTATE_MS = 7 * 24 * 3600 * 1000;

const keyId = (n) => b64encode(new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]));

export class E2EE {
  constructor(storage, { userId, deviceId }) {
    this.storage = storage;
    this.userId = userId;
    this.deviceId = deviceId;
    this._igs = new Map(); // room keys read during this request
    this._dirty = new Set(); // ...that got new ratchet shortcuts, saved by flush()
  }

  // ---- account ---------------------------------------------------------
  async account() {
    const acc = await this.storage.get("account");
    if (!acc) throw new Error("no device keys yet");
    return acc;
  }

  async createAccount() {
    const ed = await ed25519Generate();
    const curve = await x25519Generate();
    const acc = {
      ed: { priv: b64encode(ed.priv), pub: b64encode(ed.pub) },
      curve: { priv: b64encode(curve.priv), pub: b64encode(curve.pub) },
      otks: {}, // public -> private, keys still on the server
      nextKeyId: 1,
      fallback: null,
      prevFallback: null,
    };
    await this.storage.put("account", acc);
    return { curve25519: acc.curve.pub, ed25519: acc.ed.pub };
  }

  async identityKeys() {
    if (!this._idKeys) {
      const acc = await this.account();
      this._idKeys = { curve25519: acc.curve.pub, ed25519: acc.ed.pub };
    }
    return this._idKeys;
  }

  async sign(acc, obj) {
    return b64encode(await ed25519Sign(b64decode(acc.ed.priv), utf8(canonicalJson(obj))));
  }

  async deviceKeys() {
    const acc = await this.account();
    const dk = {
      user_id: this.userId,
      device_id: this.deviceId,
      algorithms: [OLM_ALGO, MEGOLM_ALGO],
      keys: {
        [`curve25519:${this.deviceId}`]: acc.curve.pub,
        [`ed25519:${this.deviceId}`]: acc.ed.pub,
      },
    };
    dk.signatures = { [this.userId]: { [`ed25519:${this.deviceId}`]: await this.sign(acc, dk) } };
    return dk;
  }

  // Build the one-time-key / fallback-key part of a /keys/upload body.
  // `published` is the server's current signed_curve25519 count (or null on first upload).
  async keysToUpload(published, { needFallback = false } = {}) {
    const want = Math.max(0, OTK_TARGET - (published ?? 0));
    if (!want && !needFallback) return {};
    const acc = await this.account();
    const body = {};
    const signedKey = async (pub, extra = {}) => {
      const unsigned = { key: pub, ...extra };
      return { ...unsigned, signatures: { [this.userId]: { [`ed25519:${this.deviceId}`]: await this.sign(acc, unsigned) } } };
    };
    if (want) {
      body.one_time_keys = {};
      for (let i = 0; i < want; i++) {
        const k = await x25519Generate();
        const pub = b64encode(k.pub);
        acc.otks[pub] = b64encode(k.priv);
        body.one_time_keys[`signed_curve25519:${keyId(acc.nextKeyId++)}`] = await signedKey(pub);
      }
      // Don't let keys the server forgot about pile up forever.
      const pubs = Object.keys(acc.otks);
      for (const p of pubs.slice(0, Math.max(0, pubs.length - 50))) delete acc.otks[p];
    }
    if (needFallback) {
      const k = await x25519Generate();
      acc.prevFallback = acc.fallback;
      acc.fallback = { pub: b64encode(k.pub), priv: b64encode(k.priv) };
      body.fallback_keys = {
        [`signed_curve25519:${keyId(acc.nextKeyId++)}`]: await signedKey(acc.fallback.pub, { fallback: true }),
      };
    }
    await this.storage.put("account", acc);
    return body;
  }

  // ---- cross-signing ---------------------------------------------------
  // Sign our own device with the user's self-signing key (seed from secret storage).
  async selfSignDevice(seedBytes, expectedPublicKey) {
    const pub = b64encode(await ed25519Public(seedBytes));
    if (expectedPublicKey && pub !== expectedPublicKey)
      throw new Error("self-signing key from the recovery code does not match the server's");
    const dk = await this.deviceKeys();
    const { signatures, ...unsigned } = dk;
    const sig = b64encode(await ed25519Sign(seedBytes, utf8(canonicalJson(unsigned))));
    return {
      publicKey: pub,
      signed: { ...unsigned, signatures: { [this.userId]: { ...signatures[this.userId], [`ed25519:${pub}`]: sig } } },
    };
  }

  // ---- Olm (to-device) -------------------------------------------------
  async decryptToDevice(event) {
    const content = event.content || {};
    if (event.type !== "m.room.encrypted" || content.algorithm !== OLM_ALGO) return null;
    const { curve25519: ourKey, ed25519: ourEd } = await this.identityKeys();
    const ct = content.ciphertext?.[ourKey];
    if (!ct) return null;
    const senderKey = content.sender_key;
    const storeKey = `olmsess:${senderKey}`;
    const sessions = ((await this.storage.get(storeKey)) || []).map(upgradeOlmSession);
    const body = b64decode(ct.body);
    let plaintext = null;
    let updated = [...sessions];
    let usedOtk = null;

    let inner = body;
    let preKey = null;
    if (ct.type === 0) {
      preKey = parsePreKeyMessage(body);
      if (b64encode(preKey.identityKey) !== senderKey) throw new Error("Olm pre-key message sender key mismatch");
      inner = preKey.message;
    }
    for (let i = 0; i < sessions.length && plaintext === null; i++) {
      if (preKey && sessions[i].baseKey !== b64encode(preKey.baseKey)) continue;
      try {
        const r = await olmDecrypt(sessions[i], inner);
        plaintext = r.plaintext;
        updated[i] = r.session;
      } catch {
        // not this session
      }
    }

    if (plaintext === null) {
      if (!preKey) throw new Error("Olm message for an unknown session (needs a new key exchange)");
      const acc = await this.account();
      const otkPub = b64encode(preKey.oneTimeKey);
      const otkPriv = acc.otks[otkPub] || (acc.fallback?.pub === otkPub && acc.fallback.priv) || (acc.prevFallback?.pub === otkPub && acc.prevFallback.priv);
      if (!otkPriv) throw new Error("Olm pre-key message uses a one-time key we don't have");
      const session = await olmInboundSession({ ourIdentityPriv: b64decode(acc.curve.priv), ourOneTimePriv: b64decode(otkPriv), preKey });
      const r = await olmDecrypt(session, inner);
      plaintext = r.plaintext;
      updated = [r.session, ...updated];
      if (acc.otks[otkPub]) usedOtk = { acc, otkPub };
    }

    const payload = JSON.parse(plaintext);
    if (payload.recipient !== this.userId || payload.recipient_keys?.ed25519 !== ourEd)
      throw new Error("Olm payload was not addressed to this device");
    if (payload.sender !== event.sender) throw new Error("Olm payload sender mismatch");

    await this.storage.put(storeKey, updated.slice(0, MAX_OLM_SESSIONS));
    if (usedOtk) {
      delete usedOtk.acc.otks[usedOtk.otkPub];
      await this.storage.put("account", usedOtk.acc);
    }
    return { senderKey, payload };
  }

  // Handle a decrypted to-device payload; returns a short description.
  async handleToDevicePayload({ senderKey, payload }) {
    const c = payload.content || {};
    if (payload.type === "m.room_key" && c.algorithm === MEGOLM_ALGO) {
      await this.storeGroupSession(c.room_id, c.session_id, c.session_key, {
        senderKey,
        claimedEd25519: payload.keys?.ed25519,
        exported: false,
      });
      return `room_key ${c.room_id}`;
    }
    if (payload.type === "m.forwarded_room_key" && c.algorithm === MEGOLM_ALGO) {
      await this.storeGroupSession(c.room_id, c.session_id, c.session_key, {
        senderKey: c.sender_key,
        claimedEd25519: c.sender_claimed_ed25519_key,
        exported: true,
      });
      return `forwarded_room_key ${c.room_id}`;
    }
    return `ignored ${payload.type}`;
  }

  // ---- Megolm (room messages) -----------------------------------------
  async storeGroupSession(roomId, sessionId, sessionKey, meta) {
    const key = `igs:${roomId}|${sessionId}`;
    const parsed = await parseSessionKey(sessionKey, { exported: meta.exported });
    if (b64encode(parsed.signingKey) !== sessionId) throw new Error("room key session id mismatch");
    const existing = await this.storage.get(key);
    if (existing && existing.firstIndex <= parsed.index) return false;
    this._igs.delete(key);
    this._dirty.delete(key);
    await this.storage.put(key, {
      ratchet: b64encode(parsed.ratchet),
      signingKey: b64encode(parsed.signingKey),
      senderKey: meta.senderKey,
      claimedEd25519: meta.claimedEd25519,
      firstIndex: parsed.index,
    });
    return true;
  }

  async hasGroupSession(roomId, sessionId) {
    return !!(await this.storage.get(`igs:${roomId}|${sessionId}`));
  }

  async groupSession(roomId, sessionId) {
    const key = `igs:${roomId}|${sessionId}`;
    if (!this._igs.has(key)) this._igs.set(key, (await this.storage.get(key)) || null);
    return this._igs.get(key);
  }

  async decryptRoomEvent(roomId, event) {
    const c = event.content || {};
    if (c.algorithm !== MEGOLM_ALGO) throw new Error(`unsupported room algorithm ${c.algorithm}`);
    const key = `igs:${roomId}|${c.session_id}`;
    const rec = await this.groupSession(roomId, c.session_id);
    if (!rec || !rec.ratchet) {
      const err = new Error("missing room key");
      err.code = "MISSING_KEY";
      throw err;
    }
    // Start from the nearest saved ratchet state at or before this message.
    const msgIndex = megolmMessageIndex(c.ciphertext);
    let start = { index: rec.firstIndex, ratchet: rec.ratchet };
    for (const cp of rec.checkpoints || []) if (cp.index <= msgIndex && cp.index > start.index) start = cp;
    const res = await megolmDecrypt(
      { ratchet: b64decode(start.ratchet), index: start.index, signingKey: b64decode(rec.signingKey) },
      c.ciphertext,
    );
    if (res.messageIndex - start.index >= CHECKPOINT_GAP) {
      const cps = [...(rec.checkpoints || []), { index: res.messageIndex, ratchet: b64encode(res.ratchet) }].sort((a, b) => a.index - b.index);
      while (cps.length > MAX_CHECKPOINTS) {
        // drop the one closest to its neighbour below
        let drop = 0;
        let best = Infinity;
        for (let i = 0; i < cps.length; i++) {
          const gap = cps[i].index - (i ? cps[i - 1].index : rec.firstIndex);
          if (gap < best) [best, drop] = [gap, i];
        }
        cps.splice(drop, 1);
      }
      rec.checkpoints = cps;
      this._dirty.add(key);
    }
    const parsed = JSON.parse(res.plaintext);
    if (parsed.room_id && parsed.room_id !== roomId) throw new Error("decrypted event belongs to another room");
    return { type: parsed.type, content: parsed.content };
  }

  // Save the ratchet shortcuts found while reading, unless the key itself was
  // replaced in the meantime (for example by an older key from the backup).
  async flush() {
    for (const key of this._dirty) {
      const rec = this._igs.get(key);
      const now = await this.storage.get(key);
      if (rec && now && now.ratchet === rec.ratchet && now.firstIndex === rec.firstIndex) await this.storage.put(key, { ...now, checkpoints: rec.checkpoints });
    }
    this._dirty.clear();
  }


  // ---- sending: Olm to one device ---------------------------------------
  // device = { userId, deviceId, curve, ed }. Returns true if we already have an
  // Olm session we can send on, so no one-time key needs to be claimed.
  async canEncryptTo(curve) {
    const sessions = ((await this.storage.get(`olmsess:${curve}`)) || []).map(upgradeOlmSession);
    return sessions.some(olmCanEncrypt);
  }

  // Encrypt a to-device payload for one device; pass the device's claimed
  // one-time key when canEncryptTo was false. Returns the event content.
  async encryptToDevice(device, type, content, oneTimeKey) {
    const acc = await this.account();
    const storeKey = `olmsess:${device.curve}`;
    const sessions = ((await this.storage.get(storeKey)) || []).map(upgradeOlmSession);
    let i = sessions.findIndex(olmCanEncrypt);
    if (i < 0) {
      if (!oneTimeKey) throw new Error(`no Olm session with ${device.userId} ${device.deviceId}`);
      sessions.unshift(
        await olmOutboundSession({
          ourIdentityPriv: b64decode(acc.curve.priv),
          ourIdentityPub: b64decode(acc.curve.pub),
          theirIdentity: b64decode(device.curve),
          theirOneTimeKey: b64decode(oneTimeKey),
        }),
      );
      i = 0;
    }
    const payload = {
      type,
      content,
      sender: this.userId,
      sender_device: this.deviceId,
      keys: { ed25519: acc.ed.pub },
      recipient: device.userId,
      recipient_keys: { ed25519: device.ed },
    };
    const r = await olmEncrypt(sessions[i], JSON.stringify(payload));
    sessions[i] = r.session;
    // Saved before the message leaves, so a ratchet step is never reused.
    await this.storage.put(storeKey, sessions.slice(0, MAX_OLM_SESSIONS));
    return { algorithm: OLM_ALGO, sender_key: acc.curve.pub, ciphertext: { [device.curve]: { type: r.type, body: r.body } } };
  }

  // Check a device's keys from /keys/query: the device must sign itself, and
  // when `crossSigningKey` is given, the user's self-signing key must sign it too.
  async verifyDeviceKeys(userId, deviceId, dk, crossSigningKey) {
    if (!dk || dk.user_id !== userId || dk.device_id !== deviceId) return null;
    if (!dk.algorithms?.includes(OLM_ALGO)) return null;
    const curve = dk.keys?.[`curve25519:${deviceId}`];
    const ed = dk.keys?.[`ed25519:${deviceId}`];
    if (!curve || !ed) return null;
    const { signatures, unsigned: _u, ...signed } = dk;
    const msg = utf8(canonicalJson(signed));
    const own = signatures?.[userId]?.[`ed25519:${deviceId}`];
    try {
      if (!own || !(await ed25519Verify(b64decode(ed), msg, b64decode(own)))) return null;
      if (crossSigningKey) {
        const xs = signatures?.[userId]?.[`ed25519:${crossSigningKey}`];
        if (!xs || !(await ed25519Verify(b64decode(crossSigningKey), msg, b64decode(xs)))) return null;
      }
    } catch {
      return null;
    }
    return { userId, deviceId, curve, ed };
  }

  // Check the signature on a claimed one-time key.
  async verifyOneTimeKey(device, keyObj) {
    if (!keyObj?.key) return false;
    const { signatures, unsigned: _u, ...signed } = keyObj;
    const sig = signatures?.[device.userId]?.[`ed25519:${device.deviceId}`];
    if (!sig) return false;
    try {
      return await ed25519Verify(b64decode(device.ed), utf8(canonicalJson(signed)), b64decode(sig));
    } catch {
      return false;
    }
  }

  // ---- sending: Megolm in a room ----------------------------------------
  // Our current outgoing room key for a room, made fresh when missing or old.
  async outboundGroupSession(roomId) {
    let og = await this.storage.get(`ogs:${roomId}`);
    if (this.outboundUsable(og)) return og;
    og = { ...(await megolmOutboundCreate()), sharedWith: {} };
    // Keep our own copy so we can read what we sent.
    const { curve25519, ed25519 } = await this.identityKeys();
    await this.storeGroupSession(roomId, og.sessionId, await megolmSessionKey(og), { senderKey: curve25519, claimedEd25519: ed25519, exported: false });
    await this.storage.put(`ogs:${roomId}`, og);
    return og;
  }

  async saveOutboundGroupSession(roomId, og) {
    await this.storage.put(`ogs:${roomId}`, og);
  }

  async roomKeyContent(roomId, og) {
    return { algorithm: MEGOLM_ALGO, room_id: roomId, session_id: og.sessionId, session_key: await megolmSessionKey(og) };
  }

  // Whether an outgoing room key can still be used (not too old or too used).
  outboundUsable(og) {
    return !!og && og.count < MEGOLM_ROTATE_MESSAGES && Date.now() - og.createdAt < MEGOLM_ROTATE_MS;
  }

  // Encrypt a room event; saves the advanced session before returning.
  // With expectRaw, saves only if nobody else used the session meanwhile and
  // returns null otherwise (nothing may be sent then: the index was taken).
  async encryptRoomEvent(roomId, og, type, content, { expectRaw } = {}) {
    const { curve25519 } = await this.identityKeys();
    const r = await megolmEncrypt(og, JSON.stringify({ type, content, room_id: roomId }));
    if (expectRaw !== undefined) {
      if (!(await this.storage.putIf(`ogs:${roomId}`, r.og, expectRaw))) return null;
    } else await this.saveOutboundGroupSession(roomId, r.og);
    const out = { algorithm: MEGOLM_ALGO, sender_key: curve25519, ciphertext: r.ciphertext, session_id: og.sessionId, device_id: this.deviceId };
    if (content["m.relates_to"]?.rel_type) out["m.relates_to"] = content["m.relates_to"];
    return out;
  }

  // ---- key backup ------------------------------------------------------
  async setBackupKey(privateKeyBytes, version, publicKey) {
    const pub = b64encode(await x25519Public(privateKeyBytes));
    if (publicKey && pub !== publicKey) throw new Error("backup key from the recovery code does not match the server's backup");
    await this.storage.put("backup", { key: b64encode(privateKeyBytes), version, algorithm: BACKUP_ALGO });
    return pub;
  }

  async importFromBackup(roomId, sessionId, sessionData) {
    const backup = await this.storage.get("backup");
    if (!backup) return false;
    const data = JSON.parse(await pkDecrypt(b64decode(backup.key), sessionData));
    if (data.algorithm && data.algorithm !== MEGOLM_ALGO) return false;
    return this.storeGroupSession(roomId, sessionId, data.session_key, {
      senderKey: data.sender_key,
      claimedEd25519: data.sender_claimed_keys?.ed25519,
      exported: true,
    });
  }
}

export const ALGORITHMS = { OLM_ALGO, MEGOLM_ALGO, BACKUP_ALGO };
