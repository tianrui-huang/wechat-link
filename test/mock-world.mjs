// A fake Beeper: login API + Matrix homeserver + a simulated WeChat bridge that
// encrypts messages exactly like a real Matrix client would (libolm in Node).
import http from "node:http";
import { initOlm } from "./olm-loader.mjs";
import { canonicalJson, b64encode } from "../src/util.js";
import { encodeRecoveryKey, encryptSecret } from "../src/ssss.js";
import { encryptAttachment, decryptAttachment } from "../src/core.js";
import { floeEncryptAttachment } from "./floe-encrypt.mjs";

export const USER = "@alice:beeper.com";
export const EMAIL = "alice@example.com";
export const LOGIN_CODE = "123456";
export const WX_ROOM = "!wechat1:beeper.com";
export const WA_ROOM = "!whatsapp1:beeper.com";
export const BRIDGE_USER = "@wechatbot:beeper.local";
const BRIDGE_DEVICE = "BRIDGEDEV";
const GHOST = "@wechat_zhangsan:beeper.local";
// A 1x1 PNG.
export const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));

export async function createWorld({ keyCheck = "ok" } = {}) {
  const Olm = await initOlm();
  const util = new Olm.Utility();

  // --- user's cross-signing + secret storage + key backup ---------------
  const ssssKey = crypto.getRandomValues(new Uint8Array(32));
  const recoveryKey = encodeRecoveryKey(ssssKey);
  const keyId = "ssskey1";
  const check = await encryptSecret(ssssKey, "", "\0".repeat(32));
  const sskSigning = new Olm.PkSigning();
  const sskSeed = sskSigning.generate_seed();
  const sskPub = sskSigning.init_with_seed(sskSeed);
  const backupDec = new Olm.PkDecryption();
  const backupPub = backupDec.generate_key();
  const backupPriv = backupDec.get_private_key();

  const accountData = {
    "m.secret_storage.default_key": { key: keyId },
    // keyCheck "bad": the key description's check value doesn't verify (some
    // clients compute it differently); the secrets themselves still decrypt.
    [`m.secret_storage.key.${keyId}`]: { algorithm: "m.secret_storage.v1.aes-hmac-sha2", iv: check.iv, mac: keyCheck === "bad" ? "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" : check.mac },
    "m.cross_signing.self_signing": {
      encrypted: { [keyId]: await encryptSecret(ssssKey, "m.cross_signing.self_signing", b64encode(sskSeed, { pad: true })) },
    },
    "m.megolm_backup.v1": {
      encrypted: { [keyId]: await encryptSecret(ssssKey, "m.megolm_backup.v1", b64encode(backupPriv, { pad: true })) },
    },
  };

  // --- other devices (libolm): the bridge, the owner's phone (cross-signed) and an
  // old unverified laptop of the owner's that must not get room keys.
  function makeDevice(userId, deviceId, { crossSign = false } = {}) {
    const acc = new Olm.Account();
    acc.create();
    const keys = JSON.parse(acc.identity_keys());
    acc.generate_one_time_keys(5);
    const otks = {};
    for (const [id, key] of Object.entries(JSON.parse(acc.one_time_keys()).curve25519)) {
      otks[`signed_curve25519:${id}`] = { key, signatures: { [userId]: { [`ed25519:${deviceId}`]: acc.sign(canonicalJson({ key })) } } };
    }
    acc.mark_keys_as_published();
    const dk = {
      user_id: userId,
      device_id: deviceId,
      algorithms: ["m.olm.v1.curve25519-aes-sha2", "m.megolm.v1.aes-sha2"],
      keys: { [`curve25519:${deviceId}`]: keys.curve25519, [`ed25519:${deviceId}`]: keys.ed25519 },
    };
    dk.signatures = { [userId]: { [`ed25519:${deviceId}`]: acc.sign(canonicalJson(dk)) } };
    if (crossSign) {
      const { signatures, ...unsigned } = dk;
      dk.signatures[userId][`ed25519:${sskPub}`] = sskSigning.sign(canonicalJson(unsigned));
    }
    return { userId, deviceId, acc, keys, dk, otks, sessions: [], groups: {}, received: [] };
  }
  const bridge = makeDevice(BRIDGE_USER, BRIDGE_DEVICE);
  const phone = makeDevice(USER, "PHONE", { crossSign: true });
  const oldPc = makeDevice(USER, "OLDPC");
  const devices = [bridge, phone, oldPc];
  const bridgeAcc = bridge.acc;
  const bridgeKeys = bridge.keys;

  const rooms = {
    [WX_ROOM]: { state: [], timeline: [] },
    [WA_ROOM]: { state: [], timeline: [] },
  };
  const st = (room, type, state_key, content) =>
    rooms[room].state.push({ type, state_key, content, sender: BRIDGE_USER, event_id: `$s${Math.random()}`, origin_server_ts: Date.now() - 1e6 });
  st(WX_ROOM, "m.room.name", "", { name: "张三" });
  st(WX_ROOM, "m.bridge", "wechat", { protocol: { id: "wechat", displayname: "WeChat" } });
  st(WX_ROOM, "m.room.member", GHOST, { membership: "join", displayname: "张三" });
  st(WX_ROOM, "m.room.member", USER, { membership: "join", displayname: "Alice" });
  st(WX_ROOM, "m.room.member", BRIDGE_USER, { membership: "join", displayname: "WeChat bridge bot" });
  st(WX_ROOM, "m.room.encryption", "", { algorithm: "m.megolm.v1.aes-sha2" });
  st(WA_ROOM, "m.room.member", USER, { membership: "join" });
  st(WA_ROOM, "m.room.member", "@whatsapp_bob:beeper.local", { membership: "join", displayname: "Bob" });
  st(WA_ROOM, "m.room.name", "", { name: "Bob" });
  st(WA_ROOM, "m.bridge", "whatsapp", { protocol: { id: "whatsapp", displayname: "WhatsApp" } });

  let ts = Date.now() - 500000;
  // Server time: never behind the real clock, like a real homeserver.
  const nextTs = () => (ts = Math.max(ts + 1000, Date.now()));
  function megolmEncrypt(room, outbound, sender, body) {
    const content = typeof body === "string" ? { msgtype: "m.text", body } : body;
    const payload = { type: "m.room.message", content, room_id: room };
    const ev = {
      type: "m.room.encrypted",
      sender,
      event_id: `$e${Math.random().toString(36).slice(2)}`,
      origin_server_ts: nextTs(),
      content: {
        algorithm: "m.megolm.v1.aes-sha2",
        sender_key: bridgeKeys.curve25519,
        device_id: BRIDGE_DEVICE,
        session_id: outbound.session_id(),
        ciphertext: outbound.encrypt(JSON.stringify(payload)),
      },
    };
    rooms[room].timeline.push(ev);
    timelineLog.push([timelineLog.length + 1, room, ev]);
    return ev;
  }

  // An "old" megolm session whose key only lives in the key backup.
  const oldSession = new Olm.OutboundGroupSession();
  oldSession.create();
  const backupKeys = {};
  {
    const enc = new Olm.PkEncryption();
    enc.set_recipient_key(backupPub);
    const data = enc.encrypt(
      JSON.stringify({
        algorithm: "m.megolm.v1.aes-sha2",
        sender_key: bridgeKeys.curve25519,
        sender_claimed_keys: { ed25519: bridgeKeys.ed25519 },
        forwarding_curve25519_key_chain: [],
        session_key: exportOutbound(Olm, oldSession),
      }),
    );
    backupKeys[`${WX_ROOM}|${oldSession.session_id()}`] = { first_message_index: 0, forwarded_count: 0, is_verified: true, session_data: data };
    enc.free();
  }
  // Every new timeline event, numbered: a sync since sN returns those after N (like a real server).
  const timelineLog = [];
  megolmEncrypt(WX_ROOM, oldSession, "@wechat_zhangsan:beeper.local", "这是设置前的旧消息");
  // An unencrypted WhatsApp message that must never be exposed.
  rooms[WA_ROOM].timeline.push({
    type: "m.room.message",
    sender: "@whatsapp_bob:beeper.local",
    event_id: "$wa1",
    origin_server_ts: nextTs(),
    content: { msgtype: "m.text", body: "secret whatsapp text" },
  });

  // --- server state -------------------------------------------------------
  const server = {
    loginRequests: {},
    token: null,
    deviceId: null,
    deviceKeys: null,
    otks: {},
    fallback: {},
    toDevice: [],
    syncCount: 0,
    paths: {},
    deviceListsChanged: [],

    longPolls: 0,
    deviceSignatureVerified: false,
    loggedOut: false,
  };
  let currentMegolm = null; // the bridge's current outbound session for WX_ROOM
  const sharedWith = new Set();

  // Bridge policy (like mautrix "share: cross-signed-tofu"): only share keys with cross-signed devices.
  function shareKeyIfAllowed() {
    if (!server.deviceKeys || !server.deviceSignatureVerified || sharedWith.has(`${server.deviceId}|${currentMegolm.session_id()}`)) return;
    const ourCurve = server.deviceKeys.keys[`curve25519:${server.deviceId}`];
    const ourEd = server.deviceKeys.keys[`ed25519:${server.deviceId}`];
    // Like libolm clients: use the newest Olm session with that device if there is one.
    let s = bridge.sessions.find((x) => x.theirKey === ourCurve)?.session;
    if (!s) {
      const [otkId] = Object.keys(server.otks);
      if (!otkId) throw new Error("no one-time keys left to claim");
      const otk = server.otks[otkId];
      delete server.otks[otkId];
      util.ed25519_verify(ourEd, canonicalJson({ key: otk.key }), otk.signatures[USER][`ed25519:${server.deviceId}`]);
      s = new Olm.Session();
      s.create_outbound(bridgeAcc, ourCurve, otk.key);
      bridge.sessions.unshift({ theirKey: ourCurve, session: s });
    }
    const payload = {
      type: "m.room_key",
      content: { algorithm: "m.megolm.v1.aes-sha2", room_id: WX_ROOM, session_id: currentMegolm.session_id(), session_key: currentMegolm.session_key() },
      sender: BRIDGE_USER,
      sender_device: BRIDGE_DEVICE,
      keys: { ed25519: bridgeKeys.ed25519 },
      recipient: USER,
      recipient_keys: { ed25519: ourEd },
    };
    const enc = s.encrypt(JSON.stringify(payload));
    server.toDevice.push({
      type: "m.room.encrypted",
      sender: BRIDGE_USER,
      content: { algorithm: "m.olm.v1.curve25519-aes-sha2", sender_key: bridgeKeys.curve25519, ciphertext: { [ourCurve]: enc } },
    });
    sharedWith.add(`${server.deviceId}|${currentMegolm.session_id()}`);
  }

  // A libolm device receives to-device messages from our Worker.
  function deliverToDevice(dev, sender, content) {
    const ct = content.ciphertext?.[dev.keys.curve25519];
    if (!ct) throw new Error(`to-device for ${dev.deviceId} not encrypted for it`);
    let plaintext = null;
    for (const x of dev.sessions) {
      if (x.theirKey !== content.sender_key) continue;
      if (ct.type === 0 && !x.session.matches_inbound(ct.body)) continue;
      try {
        plaintext = x.session.decrypt(ct.type, ct.body);
        dev.sessions.splice(dev.sessions.indexOf(x), 1);
        dev.sessions.unshift(x);
        break;
      } catch {}
    }
    if (plaintext === null) {
      if (ct.type !== 0) throw new Error(`${dev.deviceId}: Olm message for unknown session`);
      const s = new Olm.Session();
      s.create_inbound_from(dev.acc, content.sender_key, ct.body);
      dev.acc.remove_one_time_keys(s);
      plaintext = s.decrypt(0, ct.body);
      dev.sessions.unshift({ theirKey: content.sender_key, session: s });
    }
    const payload = JSON.parse(plaintext);
    if (payload.recipient !== dev.userId || payload.recipient_keys.ed25519 !== dev.keys.ed25519) throw new Error("payload not for this device");
    if (payload.sender !== sender || payload.keys.ed25519 !== server.deviceKeys.keys[`ed25519:${server.deviceId}`]) throw new Error("payload sender mismatch");
    if (payload.type === "m.room_key") {
      const igs = new Olm.InboundGroupSession();
      igs.create(payload.content.session_key);
      if (igs.session_id() !== payload.content.session_id) throw new Error("session id mismatch");
      dev.groups[payload.content.session_id] = igs;
    }
    dev.received.push(payload);
  }

  const seenIndexes = new Set();
  function decryptAs(dev, room, ev) {
    const igs = dev.groups[ev.content.session_id];
    if (!igs) return null;
    const d = igs.decrypt(ev.content.ciphertext);
    // Like real clients: one message index used twice looks like a replay.
    if (dev === bridge) {
      const k = `${ev.content.session_id}|${d.message_index}`;
      if (seenIndexes.has(k)) throw new Error("megolm message index reused");
      seenIndexes.add(k);
    }
    const p = JSON.parse(d.plaintext);
    if (p.room_id !== room) throw new Error("room mismatch");
    return p;
  }

  const media = {};
  const roomMembers = { [WX_ROOM]: [USER, BRIDGE_USER, GHOST], [WA_ROOM]: [USER, "@whatsapp_bob:beeper.local"] };
  const encryptedRooms = new Set([WX_ROOM]);
  const unread = { [WX_ROOM]: 0, [WA_ROOM]: 0 };
  let mediaCount = 0;

  // Like Beeper's server: no unread counts in /sync, only read receipts.
  // The owner has read everything that was there before the test starts.
  const receipts = {};
  const roomAccountData = {};
  const pendingRoomData = new Set();
  const roomDataEvents = (id) => Object.entries(roomAccountData[id] || {}).map(([type, content]) => ({ type, content }));
  const pendingReceipts = new Set();
  for (const [id, r] of Object.entries(rooms)) {
    const last = r.timeline.at(-1);
    if (last) receipts[id] = { eventId: last.event_id, ts: last.origin_server_ts + 1 };
  }
  const receiptEvent = (id) => ({
    type: "m.receipt",
    content: { [receipts[id].eventId]: { "m.read": { [USER]: { ts: receipts[id].ts } } } },
  });

  const world = {
    recoveryKey,
    server,
    devices: { bridge, phone, oldPc },
    bridged: [], // what the bridge passed on to the other network: { room, type, content }
    phoneRead: [], // what the owner's phone could read of the Worker's messages
    redactions: [],
    readMarkers: [],
    media,
    // The owner reads the chat in another Beeper app: only a read receipt comes down /sync.
    readElsewhere(room) {
      const last = rooms[room].timeline.at(-1);
      receipts[room] = { eventId: last.event_id, ts: nextTs() };
      pendingReceipts.add(room);
    },
    // The owner taps "mark as unread" in a Beeper app.
    markUnreadElsewhere(room) {
      roomAccountData[room] ||= {};
      roomAccountData[room]["m.marked_unread"] = { unread: true };
      pendingRoomData.add(room);
    },
    roomAccountData,
    // The bridge bot posts a notice (for example "reactions aren't supported").
    botNotice(text) {
      if (!currentMegolm) world.bridgeRotates();
      shareKeyIfAllowed();
      return megolmEncrypt(WX_ROOM, currentMegolm, BRIDGE_USER, { msgtype: "m.notice", body: text });
    },
    // The owner answers from his phone (double puppet: the event's sender is the owner).
    ownerSendsFromPhone(body) {
      if (!currentMegolm) world.bridgeRotates();
      shareKeyIfAllowed();
      return megolmEncrypt(WX_ROOM, currentMegolm, USER, body);
    },
    // The bridge starts a new room key and shares it over its existing Olm session.
    bridgeRotates() {
      currentMegolm = new Olm.OutboundGroupSession();
      currentMegolm.create();
    },
    // The WeChat contact sends a picture through the bridge.
    async bridgeSendsImage(bytes) {
      if (!currentMegolm) world.bridgeRotates();
      shareKeyIfAllowed();
      const enc = await encryptAttachment(bytes);
      const id = `img${++mediaCount}`;
      media[id] = enc.ciphertext;
      enc.file.url = `mxc://beeper.com/${id}`;
      unread[WX_ROOM]++;
      return megolmEncrypt(WX_ROOM, currentMegolm, GHOST, { msgtype: "m.image", body: "photo.png", file: enc.file, info: { mimetype: "image/png", size: bytes.length } });
    },
    // The WeChat contact sends a file through the bridge. `version` sets the
    // attachment encryption version string (null leaves it out).
    async bridgeSendsFile(bytes, { msgtype = "m.file", body = "file.bin", mimetype = "application/octet-stream", version = "v2", size = bytes.length, extra = {} } = {}) {
      if (!currentMegolm) world.bridgeRotates();
      shareKeyIfAllowed();
      const enc = version === "com.beeper.floe.v1" ? await floeEncryptAttachment(bytes) : await encryptAttachment(bytes);
      const id = `file${++mediaCount}`;
      media[id] = enc.ciphertext;
      enc.file.url = `mxc://beeper.com/${id}`;
      if (version === null) delete enc.file.v;
      else enc.file.v = version;
      unread[WX_ROOM]++;
      return megolmEncrypt(WX_ROOM, currentMegolm, GHOST, { msgtype, body, filename: body, file: enc.file, info: { mimetype, size, ...extra } });
    },
    // The WeChat contact sends a new message through the bridge.
    bridgeSends(body) {
      if (!currentMegolm) {
        currentMegolm = new Olm.OutboundGroupSession();
        currentMegolm.create();
      }
      shareKeyIfAllowed();
      unread[WX_ROOM]++;
      return megolmEncrypt(WX_ROOM, currentMegolm, GHOST, body);
    },
  };

  // --- HTTP ---------------------------------------------------------------
  const send = (res, status, body) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };

  async function handle(req, res) {
    const url = new URL(req.url, "http://x");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks);
    const ctype = req.headers["content-type"] || "";
    const isJson = !ctype || ctype.includes("json");
    const body = chunks.length && isJson ? JSON.parse(rawBody.toString()) : undefined;
    const p = url.pathname;
    const auth = req.headers.authorization || "";

    // Beeper login API
    if (p.startsWith("/user/login")) {
      if (auth !== "Bearer BEEPER-PRIVATE-API-PLEASE-DONT-USE") return send(res, 401, { error: "bad auth" });
      if (p === "/user/login") {
        const r = `req${Object.keys(server.loginRequests).length + 1}`;
        server.loginRequests[r] = { email: null };
        return send(res, 200, { request: r, type: ["email"], expires: new Date(Date.now() + 6e5).toISOString() });
      }
      if (p === "/user/login/email") {
        if (!server.loginRequests[body.request] || body.email !== EMAIL) return send(res, 400, { error: "bad request" });
        server.loginRequests[body.request].email = body.email;
        return send(res, 200, {});
      }
      if (p === "/user/login/response") {
        if (!server.loginRequests[body.request]?.email || body.response !== LOGIN_CODE) return send(res, 403, { error: "invalid code" });
        return send(res, 200, { token: "jwt-for-owner" });
      }
    }

    // A host that only serves browsers, like many image sites behind bot protection.
    if (p === "/public/picky.png") {
      server.pickyUserAgent = req.headers["user-agent"] || "";
      if (!/Mozilla/.test(server.pickyUserAgent)) return send(res, 403, { error: "forbidden" });
      res.writeHead(200, { "Content-Type": "image/png" });
      return res.end(Buffer.from(PNG));
    }
    if (p === "/public/locked.png") return send(res, 403, { error: "forbidden" });
    if (p === "/public/page.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end("<html>a page</html>");
    }
    if (p === "/public/cat.png") {
      res.writeHead(200, { "Content-Type": "image/png" });
      return res.end(Buffer.from(PNG));
    }
    const mx = p.replace(/^\/_matrix\/client\/v3/, "");
    // Count requests per endpoint kind, for tests that check what a call needed.
    const kind = `${req.method} ${mx.replace(/\/rooms\/[^/]+/, "/rooms/R").replace(/\/(send|sendToDevice)\/([^/]+)\/[^/]+$/, "/$1/$2/T")}`;
    server.paths[kind] = (server.paths[kind] || 0) + 1;
    if (mx === "/login" && req.method === "POST") {
      if (body.type !== "org.matrix.login.jwt" || body.token !== "jwt-for-owner") return send(res, 403, { errcode: "M_FORBIDDEN" });
      server.token = `tok${Math.random().toString(36).slice(2)}`;
      server.deviceId = "MCPDEVICE";
      server.deviceKeys = null;
      server.otks = {};
      server.deviceSignatureVerified = false;
      return send(res, 200, { user_id: USER, access_token: server.token, device_id: server.deviceId });
    }
    if (auth !== `Bearer ${server.token}`) return send(res, 401, { errcode: "M_UNKNOWN_TOKEN" });

    let mm;
    let m;
    if (p === "/_matrix/media/v3/upload" && req.method === "POST") {
      const id = `up${++mediaCount}`;
      media[id] = new Uint8Array(rawBody);
      return send(res, 200, { content_uri: `mxc://beeper.com/${id}` });
    }
    if ((mm = p.match(/^\/_matrix\/client\/v1\/media\/download\/beeper\.com\/([^/]+)$/))) {
      const bytes = media[mm[1]];
      if (!bytes) return send(res, 404, { errcode: "M_NOT_FOUND" });
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": bytes.length });
      return res.end(Buffer.from(bytes));
    }
    if (mx === "/logout") {
      server.token = null;
      server.loggedOut = true;
      return send(res, 200, {});
    }
    if (mx === "/keys/upload") {
      if (body.device_keys) {
        const dk = body.device_keys;
        const { signatures, ...unsigned } = dk;
        util.ed25519_verify(dk.keys[`ed25519:${server.deviceId}`], canonicalJson(unsigned), signatures[USER][`ed25519:${server.deviceId}`]);
        server.deviceKeys = dk;
      }
      Object.assign(server.otks, body.one_time_keys || {});
      Object.assign(server.fallback, body.fallback_keys || {});
      return send(res, 200, { one_time_key_counts: { signed_curve25519: Object.keys(server.otks).length } });
    }
    if (mx === "/keys/query") {
      const out = {};
      for (const u of Object.keys(body.device_keys || {})) {
        out[u] = {};
        if (u === USER && server.deviceKeys) out[u][server.deviceId] = server.deviceKeys;
        for (const d of devices) if (d.userId === u) out[u][d.deviceId] = d.dk;
      }
      return send(res, 200, {
        device_keys: out,
        self_signing_keys: { [USER]: { user_id: USER, usage: ["self_signing"], keys: { [`ed25519:${sskPub}`]: sskPub } } },
      });
    }
    if (mx === "/keys/claim") {
      const out = {};
      for (const [u, devs] of Object.entries(body.one_time_keys || {})) {
        for (const devId of Object.keys(devs)) {
          const d = devices.find((x) => x.userId === u && x.deviceId === devId);
          const [kid] = Object.keys(d?.otks || {});
          if (!kid) continue;
          (out[u] ||= {})[devId] = { [kid]: d.otks[kid] };
          delete d.otks[kid];
          server.claims = (server.claims || 0) + 1;
        }
      }
      return send(res, 200, { one_time_keys: out, failures: {} });
    }
    if ((m = mx.match(/^\/sendToDevice\/m\.room\.encrypted\/[^/]+$/)) && req.method === "PUT") {
      for (const [u, devs] of Object.entries(body.messages || {})) {
        for (const [devId, content] of Object.entries(devs)) {
          const d = devices.find((x) => x.userId === u && x.deviceId === devId);
          if (d) deliverToDevice(d, USER, content);
        }
      }
      return send(res, 200, {});
    }
    if (mx === "/keys/signatures/upload") {
      const signed = body[USER][server.deviceId];
      const { signatures, unsigned: _u, ...obj } = signed;
      util.ed25519_verify(sskPub, canonicalJson(obj), signatures[USER][`ed25519:${sskPub}`]);
      server.deviceSignatureVerified = true;
      return send(res, 200, { failures: {} });
    }
    if ((m = mx.match(/^\/user\/([^/]+)\/rooms\/([^/]+)\/account_data\/(.+)$/)) && req.method === "PUT") {
      const roomId = decodeURIComponent(m[2]);
      const type = decodeURIComponent(m[3]);
      roomAccountData[roomId] ||= {};
      roomAccountData[roomId][type] = body;
      pendingRoomData.add(roomId);
      return send(res, 200, {});
    }
    if ((m = mx.match(/^\/user\/([^/]+)\/account_data\/(.+)$/))) {
      const type = decodeURIComponent(m[2]);
      return accountData[type] ? send(res, 200, accountData[type]) : send(res, 404, { errcode: "M_NOT_FOUND" });
    }
    if (mx === "/room_keys/version") {
      return send(res, 200, { algorithm: "m.megolm_backup.v1.curve25519-aes-sha2", auth_data: { public_key: backupPub }, version: "1", count: 1, etag: "1" });
    }
    if ((m = mx.match(/^\/room_keys\/keys\/([^/]+)\/([^/]+)$/))) {
      const k = backupKeys[`${decodeURIComponent(m[1])}|${decodeURIComponent(m[2])}`];
      return k ? send(res, 200, k) : send(res, 404, { errcode: "M_NOT_FOUND" });
    }
    if (mx === "/sync") {
      const since = url.searchParams.get("since");
      const sinceSeq = since ? parseInt(since.slice(1), 10) : 0;
      const timeout = Number(url.searchParams.get("timeout") || 0);
      const nothingNew = () =>
        !timelineLog.some(([n]) => n > sinceSeq) && !pendingReceipts.size && !pendingRoomData.size && !server.toDevice.length;
      if (since && timeout > 0) {
        server.longPolls++;
        const until = Date.now() + Math.min(timeout, server.maxLongPollMs || 3000);
        while (nothingNew() && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
      }
      server.syncCount++;
      const join = {};
      for (const [id, r] of Object.entries(rooms)) {
        if (!since) join[id] = { state: { events: r.state }, timeline: { events: r.timeline.slice(-5) } };
      }
      if (since) {
        for (const [n, id, ev] of timelineLog) {
          if (n <= sinceSeq) continue;
          join[id] ||= { state: { events: [] }, timeline: { events: [] } };
          join[id].timeline.events.push(ev);
        }
        for (const id of pendingRoomData) {
          join[id] ||= { state: { events: [] }, timeline: { events: [] } };
          join[id].account_data = { events: roomDataEvents(id) };
        }
        for (const id of pendingReceipts) {
          join[id] ||= { state: { events: [] }, timeline: { events: [] } };
          join[id].ephemeral = { events: [receiptEvent(id)] };
        }
      } else {
        for (const id of Object.keys(receipts)) if (join[id]) join[id].ephemeral = { events: [receiptEvent(id)] };
      }
      pendingReceipts.clear();
      pendingRoomData.clear();
      const toDevice = server.toDevice.splice(0);
      const changed = server.deviceListsChanged.splice(0);
      return send(res, 200, {
        ...(changed.length ? { device_lists: { changed } } : {}),
        next_batch: `s${timelineLog.length}_${server.syncCount}`,
        to_device: { events: toDevice },
        device_one_time_keys_count: { signed_curve25519: Object.keys(server.otks).length },
        device_unused_fallback_key_types: Object.keys(server.fallback).length ? ["signed_curve25519"] : [],
        rooms: { join },
      });
    }
    if ((m = mx.match(/^\/rooms\/([^/]+)\/(.*)$/))) {
      const roomId = decodeURIComponent(m[1]);
      const r = rooms[roomId];
      if (!r) return send(res, 404, { errcode: "M_NOT_FOUND" });
      const rest = m[2];
      let k;
      if (rest === "messages") {
        server.messagesCalls = (server.messagesCalls || 0) + 1;
        const limit = Number(url.searchParams.get("limit") || 10);
        const from = url.searchParams.get("from");
        const pos = from ? Number(from.slice(1)) : r.timeline.length;
        const startPos = Math.max(0, pos - limit);
        const chunk = r.timeline.slice(startPos, pos).reverse();
        const members = r.state.filter((e) => e.type === "m.room.member");
        return send(res, 200, { chunk, state: members, start: `t${pos}`, ...(startPos > 0 ? { end: `t${startPos}` } : {}) });
      }
      if (rest === "joined_members") {
        return send(res, 200, { joined: Object.fromEntries(roomMembers[roomId].map((u) => [u, {}])) });
      }
      if (rest === "state/m.room.encryption/" || rest === "state/m.room.encryption") {
        return encryptedRooms.has(roomId) ? send(res, 200, { algorithm: "m.megolm.v1.aes-sha2" }) : send(res, 404, { errcode: "M_NOT_FOUND" });
      }
      if ((k = rest.match(/^event\/([^/]+)$/))) {
        const ev = r.timeline.find((e) => e.event_id === decodeURIComponent(k[1]));
        return ev ? send(res, 200, ev) : send(res, 404, { errcode: "M_NOT_FOUND" });
      }
      if ((k = rest.match(/^send\/([^/]+)\/[^/]+$/)) && req.method === "PUT") {
        const type = decodeURIComponent(k[1]);
        if (encryptedRooms.has(roomId) && type !== "m.room.encrypted") return send(res, 400, { error: "plain event in encrypted room" });
        const ev = { type, sender: USER, event_id: `$me${Math.random().toString(36).slice(2)}`, origin_server_ts: nextTs(), content: body };
        if (type === "m.room.encrypted") {
          // The bridge decrypts it with the key the Worker shared, then passes it on.
          const p2 = decryptAs(bridge, roomId, ev);
          if (!p2) return send(res, 200, { event_id: ev.event_id, note: "bridge could not decrypt" });
          world.bridged.push({ room: roomId, type: p2.type, content: p2.content });
          const ph = decryptAs(phone, roomId, ev);
          world.phoneRead.push(ph ? ph.content : null);
          if (decryptAs(oldPc, roomId, ev)) throw new Error("unverified device got the key");
        } else world.bridged.push({ room: roomId, type, content: body });
        r.timeline.push(ev);
        timelineLog.push([timelineLog.length + 1, roomId, ev]);
        return send(res, 200, { event_id: ev.event_id });
      }
      if ((k = rest.match(/^redact\/([^/]+)\/[^/]+$/)) && req.method === "PUT") {
        const ev = r.timeline.find((e) => e.event_id === decodeURIComponent(k[1]));
        if (!ev) return send(res, 404, { errcode: "M_NOT_FOUND" });
        ev.content = {};
        ev.unsigned = { redacted_because: { sender: USER } };
        world.redactions.push(ev.event_id);
        return send(res, 200, { event_id: `$red${Math.random()}` });
      }
      if (rest === "read_markers" && req.method === "POST") {
        world.readMarkers.push({ room: roomId, ...body });
        unread[roomId] = 0;
        receipts[roomId] = { eventId: body["m.read"], ts: nextTs() };
        pendingReceipts.add(roomId);
        return send(res, 200, {});
      }
    }
    return send(res, 404, { errcode: "M_UNRECOGNIZED", path: p });
  }

  world.serverCpuMicros = 0; // CPU spent inside this fake server (for CPU measurements)
  const httpServer = http.createServer((req, res) => {
    const t0 = process.cpuUsage();
    handle(req, res)
      .catch((err) => send(res, 500, { error: String(err.stack || err) }))
      .finally(() => {
        const d = process.cpuUsage(t0);
        world.serverCpuMicros += d.user + d.system;
      });
  });
  await new Promise((r) => httpServer.listen(0, "127.0.0.1", r));
  world.url = `http://127.0.0.1:${httpServer.address().port}`;
  world.close = () => new Promise((r) => httpServer.close(r));
  return world;
}

function exportOutbound(Olm, outbound) {
  // Convert an outbound session to the "export" format a key backup stores.
  const igs = new Olm.InboundGroupSession();
  igs.create(outbound.session_key());
  const exported = igs.export_session(igs.first_known_index());
  igs.free();
  return exported;
}

export class MemoryStorage {
  constructor() {
    this.map = new Map();
  }
  async get(k) {
    const v = this.map.get(k);
    return v === undefined ? undefined : structuredClone(v);
  }
  async put(k, v) {
    this.map.set(k, structuredClone(v));
  }
  async delete(k) {
    return this.map.delete(k);
  }
  async list({ prefix = "" } = {}) {
    return new Map([...this.map].filter(([k]) => k.startsWith(prefix)));
  }
  getRaw(k) {
    const v = this.map.get(k);
    return v === undefined ? undefined : JSON.stringify(v);
  }
  putRaw(k, raw) {
    this.map.set(k, JSON.parse(raw));
  }
  async getManyRaw(keys) {
    this.manyCalls = (this.manyCalls || 0) + 1;
    return new Map(keys.filter((k) => this.map.has(k)).map((k) => [k, JSON.stringify(this.map.get(k))]));
  }
  async putIfRaw(k, raw, expectedRaw) {
    if (this.getRaw(k) !== expectedRaw) return false;
    this.map.set(k, JSON.parse(raw));
    return true;
  }
  // Like D1Storage's lease lock: one holder at a time.
  async withLock(fn) {
    const prev = this._lock || Promise.resolve();
    let release;
    this._lock = new Promise((r) => (release = r));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
