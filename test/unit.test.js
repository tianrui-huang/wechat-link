import test from "node:test";
import assert from "node:assert/strict";
import { decodeRecoveryKey, encodeRecoveryKey, encryptSecret, decryptSecret, checkKey } from "../src/ssss.js";
import { canonicalJson } from "../src/util.js";
import { BeeperCore, renderMessage, decryptAttachment } from "../src/core.js";
import { createWorld, MemoryStorage, EMAIL, LOGIN_CODE, WX_ROOM, WA_ROOM, PNG } from "./mock-world.mjs";

test("recovery key round trip and typo detection", () => {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const rk = encodeRecoveryKey(key);
  assert.match(rk, /^(\S{4} )+\S{1,4}$/);
  assert.deepEqual(decodeRecoveryKey(rk), key);
  assert.deepEqual(decodeRecoveryKey(rk.replace(/ /g, "")), key);
  const typo = rk.slice(0, 5) + (rk[5] === "A" ? "B" : "A") + rk.slice(6);
  assert.throws(() => decodeRecoveryKey(typo));
});

test("secret storage encrypt/decrypt and key check", async () => {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const enc = await encryptSecret(key, "m.megolm_backup.v1", "hello");
  assert.equal(await decryptSecret(key, "m.megolm_backup.v1", enc), "hello");
  await assert.rejects(decryptSecret(key, "other.name", enc), /MAC mismatch/);
  const check = await encryptSecret(key, "", "\0".repeat(32));
  assert.equal(await checkKey(key, { algorithm: "m.secret_storage.v1.aes-hmac-sha2", ...check }), true);
  // An IV with bit 63 set (as Beeper's mautrix-go client makes them) must be used as is.
  const iv = new Uint8Array(16).fill(0xff);
  const raw = await crypto.subtle.importKey("raw", key, "HKDF", false, ["deriveBits"]);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: new Uint8Array(0) }, raw, 512));
  const aes = await crypto.subtle.importKey("raw", bits.slice(0, 32), "AES-CTR", false, ["encrypt"]);
  const zeros = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CTR", counter: iv, length: 128 }, aes, new Uint8Array(32)));
  const macKey = await crypto.subtle.importKey("raw", bits.slice(32), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const goMac = new Uint8Array(await crypto.subtle.sign("HMAC", macKey, zeros));
  const { b64encode: enc64 } = await import("../src/util.js");
  assert.equal(await checkKey(key, { algorithm: "m.secret_storage.v1.aes-hmac-sha2", iv: enc64(iv), mac: enc64(goMac) }), true);
  const iv32 = new Uint8Array(32).fill(0xff);
  assert.equal(await checkKey(key, { algorithm: "m.secret_storage.v1.aes-hmac-sha2", iv: enc64(iv32), mac: enc64(goMac) }), true);
  const other = crypto.getRandomValues(new Uint8Array(32));
  assert.equal(await checkKey(other, { algorithm: "m.secret_storage.v1.aes-hmac-sha2", ...check }), false);
});

test("canonical json", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [1, "x"], c: null } }), '{"a":{"c":null,"d":[1,"x"]},"b":1}');
});

test("render message types", () => {
  assert.equal(renderMessage("m.room.message", { msgtype: "m.text", body: "hi" }), "hi");
  assert.equal(renderMessage("m.room.message", { msgtype: "m.image", body: "a.jpg" }), "[图片] a.jpg");
  assert.equal(renderMessage("m.room.member", {}), null);
});

test("full flow against a fake Beeper: login, verify, decrypt old (backup) and new (to-device) messages", async () => {
  const world = await createWorld();
  try {
    const env = { BEEPER_API_URL: world.url, HOMESERVER_URL: world.url, NETWORK: "wechat" };
    const core = new BeeperCore({ storage: new MemoryStorage(), env });

    await assert.rejects(core.loginCode("000000"), /start with your email/);
    await core.loginStart(EMAIL);
    await assert.rejects(core.loginCode("999999"), /403/);
    const who = await core.loginCode(LOGIN_CODE);
    assert.equal(who.userId, "@alice:beeper.com");
    assert.ok(world.server.deviceKeys, "device keys uploaded");
    assert.equal(Object.keys(world.server.otks).length, 5, "one-time keys uploaded");
    assert.equal(Object.keys(world.server.fallback).length, 1, "fallback key uploaded");

    await core.saveSettings({ allowedChats: [WX_ROOM, WA_ROOM] });
    // Before the recovery code: list works, old message cannot be decrypted.
    const { chats } = await core.listChats();
    assert.deepEqual(chats.map((c) => c.chat_id), [WX_ROOM], "only WeChat chats are listed");
    assert.equal(chats[0].name, "张三");
    assert.equal(chats[0].network, "wechat");
    let msgs = await core.getMessages({ chatId: WX_ROOM });
    assert.equal(msgs.undecryptable, 1);

    // WhatsApp chats are refused even by id (without leaking network membership).
    await assert.rejects(core.getMessages({ chatId: WA_ROOM }), /not allowed/);

    // Wrong recovery code is rejected.
    const bogus = (await import("../src/ssss.js")).encodeRecoveryKey(crypto.getRandomValues(new Uint8Array(32)));
    await assert.rejects(core.useRecoveryCode(bogus), /打不开/);

    const rc = await core.useRecoveryCode(world.recoveryKey);
    assert.deepEqual(rc, { crossSigned: true, keyBackup: true });
    assert.ok(world.server.deviceSignatureVerified, "server verified the cross-signing signature");

    // The bridge now shares its key with our (cross-signed) device and sends a message.
    world.bridgeSends("你好，这是新消息");
    world.bridgeSends("第二条");
    msgs = await core.getMessages({ chatId: WX_ROOM, limit: 10 });
    assert.equal(msgs.undecryptable, 0, JSON.stringify(msgs));
    assert.deepEqual(
      msgs.messages.map((m) => [m.sender, m.text]),
      [
        ["张三", "这是设置前的旧消息"],
        ["张三", "你好，这是新消息"],
        ["张三", "第二条"],
      ],
    );

    // A fresh core on the same storage (simulates the Durable Object restarting) still decrypts.
    const core2 = new BeeperCore({ storage: core.storage, env });
    world.bridgeSends("重启后的消息");
    msgs = await core2.getMessages({ chatId: WX_ROOM, limit: 10 });
    assert.equal(msgs.messages.at(-1).text, "重启后的消息");

    const status = await core2.status();
    assert.equal(status.deviceCrossSigned, true);
    assert.equal(status.knownWechatChats, 1);

    await core2.logout();
    assert.equal((await core2.status()).loggedIn, false);
    assert.equal(world.server.loggedOut, true);
  } finally {
    await world.close();
  }
});

test("recovery code still works when the key check value doesn't verify", async () => {
  const world = await createWorld({ keyCheck: "bad" });
  try {
    const env = { BEEPER_API_URL: world.url, HOMESERVER_URL: world.url, NETWORK: "wechat" };
    const core = new BeeperCore({ storage: new MemoryStorage(), env });
    await core.loginStart(EMAIL);
    await core.loginCode(LOGIN_CODE);
    const bogus = (await import("../src/ssss.js")).encodeRecoveryKey(crypto.getRandomValues(new Uint8Array(32)));
    await assert.rejects(core.useRecoveryCode(bogus), /打不开/);
    // Dashes and lower spacing variants are accepted too.
    const rc = await core.useRecoveryCode(world.recoveryKey.replace(/ /g, "-"));
    assert.deepEqual(rc, { crossSigned: true, keyBackup: true });
  } finally {
    await world.close();
  }
});

test("unread counts come from read receipts, also for state saved by the older version", async () => {
  const world = await createWorld();
  try {
    const core = await readyCore(world);
    await core.listChats();
    // Make the stored state look like the version before this fix.
    const rooms = await core.storage.get("rooms");
    for (const r of Object.values(rooms)) {
      delete r.readTs;
      delete r.readEvent;
      delete r.ownTs;
      delete r.unread;
      delete r.unreadKey;
    }
    await core.storage.put("rooms", rooms);
    await core.storage.delete("syncSchema");

    for (const t of ["一", "二", "三"]) world.bridgeSends(t);
    let wx = (await core.listChats()).chats.find((c) => c.chat_id === WX_ROOM);
    assert.equal(wx.unread, 3);
    assert.equal(wx.unread_more, undefined);

    const calls = world.server.messagesCalls;
    wx = (await core.listChats()).chats.find((c) => c.chat_id === WX_ROOM);
    assert.equal(wx.unread, 3);
    assert.equal(world.server.messagesCalls, calls, "no new lookups while nothing changed");

    world.readElsewhere(WX_ROOM);
    wx = (await core.listChats()).chats.find((c) => c.chat_id === WX_ROOM);
    assert.equal(wx.unread, 0);
    assert.equal(world.server.messagesCalls, calls, "a newer read receipt needs no lookup");

    world.bridgeSends("四");
    world.bridgeSends("五");
    world.ownerSendsFromPhone("我回了");
    world.bridgeSends("六");
    assert.equal((await core.listChats()).chats.find((c) => c.chat_id === WX_ROOM).unread, 1);

    for (let i = 0; i < 35; i++) world.bridgeSends(`m${i}`);
    wx = (await core.listChats()).chats.find((c) => c.chat_id === WX_ROOM);
    assert.equal(wx.unread, 30);
    assert.equal(wx.unread_more, true);
    const unreadOnly = (await core.listChats({ unreadOnly: true })).chats;
    assert.deepEqual(unreadOnly.map((c) => c.chat_id), [WX_ROOM]);

    await core.saveSettings({ networks: ["wechat"], allowSend: true });
    await core.markRead({ chatId: WX_ROOM });
    wx = (await core.listChats()).chats.find((c) => c.chat_id === WX_ROOM);
    assert.equal(wx.unread, 0);
    assert.equal(wx.unread_more, undefined);
  } finally {
    await world.close();
  }
});

test("mark_read clears the count even after a reaction, an unsend, a bot notice or a 'mark as unread'", async () => {
  const world = await createWorld();
  try {
    const core = await readyCore(world);
    await core.saveSettings({ networks: ["wechat"], allowSend: true });
    const unread = async () => (await core.listChats()).chats.find((c) => c.chat_id === WX_ROOM);

    const incoming = world.bridgeSends("你好");
    assert.equal((await unread()).unread, 1);
    // Our own send counts as reading the chat.
    const mine = await core.sendMessage({ chatId: WX_ROOM, text: "收到" });
    assert.equal((await unread()).unread, 0);

    world.bridgeSends("再问一下");
    await core.react({ chatId: WX_ROOM, messageId: incoming.event_id, emoji: "👍" });
    await core.unsend({ chatId: WX_ROOM, messageId: mine.message_id });
    world.botNotice("WeChat doesn't support reactions");
    world.markUnreadElsewhere(WX_ROOM);
    let wx = await unread();
    assert.equal(wx.unread, 1, "the bot's notice isn't counted");
    assert.equal(wx.marked_unread, true);

    await core.markRead({ chatId: WX_ROOM });
    assert.equal(world.readMarkers.at(-1)["m.read"], world.readMarkers.at(-1)["m.fully_read"]);
    assert.deepEqual(world.roomAccountData[WX_ROOM]["m.marked_unread"], { unread: false });
    wx = await unread();
    assert.equal(wx.unread, 0);
    assert.equal(wx.marked_unread, undefined);
    // ...and it stays cleared after the next sync brings the receipt and the account data back.
    wx = await unread();
    assert.equal(wx.unread, 0);
    assert.equal(wx.marked_unread, undefined);
    assert.deepEqual((await core.listChats({ unreadOnly: true })).chats, []);
  } finally {
    await world.close();
  }
});

test("send_file looks like a browser to the file host and explains refusals", async () => {
  const world = await createWorld();
  try {
    const core = await readyCore(world);
    await core.saveSettings({ networks: ["wechat"], allowSend: true });
    await core.listChats();
    const f = await core.sendFile({ chatId: WX_ROOM, url: `${world.url}/public/picky.png` });
    assert.equal(f.kind, "image");
    assert.match(world.server.pickyUserAgent, /Mozilla/);
    await assert.rejects(core.sendFile({ chatId: WX_ROOM, url: `${world.url}/public/locked.png` }), /refused the download \(HTTP 403\).*换一个/);
    await assert.rejects(core.sendFile({ chatId: WX_ROOM, url: `${world.url}/public/page.html` }), /web page/);
  } finally {
    await world.close();
  }
});

async function readyCore(world, extraEnv = {}) {
  const env = { BEEPER_API_URL: world.url, HOMESERVER_URL: world.url, NETWORK: "wechat", ALLOW_MCP_WRITE: "1", ALLOW_HTTP_FETCH: "1", ...extraEnv };
  const core = new BeeperCore({ storage: new MemoryStorage(), env });
  await core.loginStart(EMAIL);
  await core.loginCode(LOGIN_CODE);
  await core.useRecoveryCode(world.recoveryKey);
  await core.saveSettings({ allowedChats: [WX_ROOM, WA_ROOM] });
  return core;
}

test("sending: off by default, then text, reply, reaction, unsend, mark read, file; the bridge and the phone can read them", async () => {
  const world = await createWorld();
  try {
    const core = await readyCore(world);
    world.bridgeSends("在吗？");
    let msgs = await core.getMessages({ chatId: WX_ROOM, limit: 10 });
    const incoming = msgs.messages.at(-1);
    assert.equal(incoming.text, "在吗？");
    assert.match(incoming.id, /^\$/);
    let chats = (await core.listChats()).chats;
    assert.equal(chats[0].unread, 1);
    assert.equal((await core.listChats({ unreadOnly: true })).chats.length, 1);

    await assert.rejects(core.sendMessage({ chatId: WX_ROOM, text: "hi" }), /turned off/);
    await core.saveSettings({ networks: ["wechat"], allowSend: true });

    // 1) a reply: answers on the bridge's Olm session, claims a one-time key only for the phone, never the unverified laptop
    const r1 = await core.sendMessage({ chatId: WX_ROOM, text: "在的，怎么了？", replyTo: incoming.id });
    assert.match(r1.message_id, /^\$/);
    assert.equal(world.bridged.at(-1).content.body, "在的，怎么了？");
    assert.equal(world.bridged.at(-1).content["m.relates_to"]["m.in_reply_to"].event_id, incoming.id);
    assert.equal(world.phoneRead.at(-1).body, "在的，怎么了？");
    assert.equal(world.devices.oldPc.received.length, 0);
    assert.equal(world.server.claims, 1);
    assert.ok(r1.warnings.some((w) => /unverified/.test(w)));

    // 2) a second message reuses the same room key and Olm sessions
    await core.sendMessage({ chatId: WX_ROOM, text: "第二条" });
    assert.equal(world.bridged.at(-1).content.body, "第二条");
    assert.equal(world.server.claims, 1, "no new one-time keys needed");
    assert.equal(world.devices.bridge.received.length, 1, "room key shared once");

    // 3) the bridge shares a new key on the Olm session we answered on (a ratchet step)
    world.bridgeRotates();
    world.bridgeSends("新密钥的消息");
    msgs = await core.getMessages({ chatId: WX_ROOM, limit: 10 });
    assert.equal(msgs.undecryptable, 0, JSON.stringify(msgs.messages));
    assert.deepEqual(msgs.messages.slice(-3).map((m) => [m.sender, m.text]), [["我", "在的，怎么了？"], ["我", "第二条"], ["张三", "新密钥的消息"]]);
    assert.equal(msgs.messages.at(-3).reply_to, incoming.id);

    // A fresh core on the same storage (Worker restart) keeps sending on the same sessions.
    const core2 = new BeeperCore({ storage: core.storage, env: core.env });
    await core2.sendMessage({ chatId: WX_ROOM, text: "重启后发的" });
    assert.equal(world.bridged.at(-1).content.body, "重启后发的");
    assert.equal(world.server.claims, 1);

    // 4) reaction, unsend, mark read
    const re = await core2.react({ chatId: WX_ROOM, messageId: incoming.id, emoji: "👍" });
    assert.equal(world.bridged.at(-1).type, "m.reaction");
    assert.equal(world.bridged.at(-1).content["m.relates_to"].key, "👍");
    assert.ok(re.reaction_id);
    await assert.rejects(core2.unsend({ chatId: WX_ROOM, messageId: incoming.id }), /own messages/);
    await core2.unsend({ chatId: WX_ROOM, messageId: r1.message_id });
    assert.deepEqual(world.redactions, [r1.message_id]);
    msgs = await core2.getMessages({ chatId: WX_ROOM, limit: 10 });
    assert.ok(msgs.messages.some((m) => m.id === r1.message_id && m.text === "[已撤回]"));
    await core2.markRead({ chatId: WX_ROOM });
    assert.equal(world.readMarkers.length, 1);
    assert.equal((await core2.listChats()).chats[0].unread, 0);

    // 5) a picture from a link, encrypted for the room
    const f = await core2.sendFile({ chatId: WX_ROOM, url: `${world.url}/public/cat.png` });
    assert.equal(f.kind, "image");
    const sent = world.bridged.at(-1).content;
    assert.equal(sent.msgtype, "m.image");
    assert.deepEqual([sent.info.w, sent.info.h], [1, 1]);
    const id = sent.file.url.split("/").pop();
    assert.deepEqual(await decryptAttachment(sent.file, world.media[id]), PNG);
    await assert.rejects(core2.sendFile({ chatId: WX_ROOM, url: "ftp://x/y" }), /https/);

    // 6) open a picture the contact sent
    const imgEv = await world.bridgeSendsImage(PNG);
    msgs = await core2.getMessages({ chatId: WX_ROOM, limit: 3 });
    assert.equal(msgs.messages.at(-1).attachment.kind, "image");
    const att = await core2.getAttachment({ chatId: WX_ROOM, messageId: imgEv.event_id });
    assert.equal(att.images[0].mimeType, "image/png");
    assert.deepEqual(Uint8Array.from(atob(att.images[0].data), (c) => c.charCodeAt(0)), PNG);

    // 7) search and paging
    const found = await core2.searchMessages({ query: "新密钥" });
    assert.deepEqual(found.matches.map((m) => m.text), ["新密钥的消息"]);
    const page1 = await core2.getMessages({ chatId: WX_ROOM, limit: 3 });
    assert.ok(page1.older);
    const page2 = await core2.getMessages({ chatId: WX_ROOM, limit: 3, before: page1.older });
    assert.ok(page2.messages.length > 0);
    assert.ok(new Date(page2.messages.at(-1).time) < new Date(page1.messages[0].time));

    // 8) other networks only when turned on; the WhatsApp chat is unencrypted
    await assert.rejects(core2.sendMessage({ chatId: WA_ROOM, text: "hi" }), /not allowed/);
    await core2.saveSettings({ networks: ["wechat", "whatsapp"], allowSend: true });
    assert.deepEqual((await core2.listChats()).chats.map((c) => c.network).sort(), ["wechat", "whatsapp"]);
    await core2.sendMessage({ chatId: WA_ROOM, text: "plain hello" });
    assert.deepEqual(world.bridged.at(-1), { room: WA_ROOM, type: "m.room.message", content: { msgtype: "m.text", body: "plain hello" } });
    const status = await core2.status();
    assert.equal(status.sendingEnabled, true);
    assert.deepEqual(status.allowedNetworks, ["wechat", "whatsapp"]);
  } finally {
    await world.close();
  }
});

test("Olm records saved by the read-only version keep working after the update", async () => {
  const world = await createWorld();
  try {
    const core = await readyCore(world);
    world.bridgeSends("升级前");
    await core.getMessages({ chatId: WX_ROOM });
    // Rewrite the stored Olm sessions into the old record format.
    for (const [k, list] of await core.storage.list({ prefix: "olmsess:" })) {
      await core.storage.put(
        k,
        list.map((x) => ({ theirIdentity: x.theirIdentity, baseKey: x.baseKey, ratchetKey: x.receivers[0].ratchetKey, chainKey: x.receivers[0].chainKey, counter: x.receivers[0].index, skipped: [] })),
      );
    }
    world.bridgeRotates();
    world.bridgeSends("升级后");
    const msgs = await core.getMessages({ chatId: WX_ROOM });
    assert.equal(msgs.messages.at(-1).text, "升级后");
    await core.saveSettings({ networks: ["wechat"], allowSend: true });
    await core.sendMessage({ chatId: WX_ROOM, text: "升级后发" });
    assert.equal(world.bridged.at(-1).content.body, "升级后发");
  } finally {
    await world.close();
  }
});

test("claim code: a missing, short or placeholder CLAIM_CODE can't claim the Worker", async () => {
  const { setupPage } = await import("../src/setup.js");
  const core = new BeeperCore({ storage: new MemoryStorage(), env: {} });
  await assert.rejects(core.claim("x", undefined, "a-long-password"), /CLAIM_CODE/);
  await assert.rejects(core.claim("change-me", "change-me", "a-long-password"), /CLAIM_CODE/);
  await assert.rejects(core.claim("wrong-code-123456", "right-code-123456", "a-long-password"), /认领码不对/);
  assert.equal(await core.claim(" right-code-123456 ", "right-code-123456", "a-long-password"), true);
  assert.match(setupPage({ claimed: false, claimReady: false }), /CLAIM_CODE/);
  assert.match(setupPage({ claimed: false, claimReady: true, claimCode: "abc" }), /name="claim" type="password" autocomplete="off" value="abc"/);
});

test("owner room allowlist is fail-closed and gates all same-network reads and old download tokens", async () => {
  const world = await createWorld();
  try {
    const core = new BeeperCore({ storage: new MemoryStorage(), env: { BEEPER_API_URL: world.url, HOMESERVER_URL: world.url, NETWORK: "wechat" } });
    // New installation (no saved grants).
    await core.storage.delete("settings");
    await core.loginStart(EMAIL);
    await core.loginCode(LOGIN_CODE);
    await core.useRecoveryCode(world.recoveryKey);
    assert.deepEqual((await core.listChats()).chats, []);
    await assert.rejects(core.getMessages({ chatId: WX_ROOM }), /not allowed/);
    const rooms = await core.storage.get("rooms");
    rooms[WA_ROOM].network = "wechat"; // a second same-network room, not just a network check
    await core.storage.put("rooms", rooms);
    await core.saveSettings({ networks: ["wechat"], allowedChats: [WX_ROOM], allowSend: false });
    assert.deepEqual((await core.listChats()).chats.map(c => c.chat_id), [WX_ROOM]);
    assert.ok((await core.getMessages({ chatId: WX_ROOM })).messages.length);
    await assert.rejects(core.getMessages({ chatId: WA_ROOM }), /not allowed/);
    await assert.rejects(core.searchMessages({ chatId: WA_ROOM, query: "anything" }), /not allowed/);
    await assert.rejects(core.getAttachment({ chatId: WA_ROOM, messageId: "any" }), /not allowed/);
    assert.ok((await core.searchMessages({ query: "消息" })).matches.every(m => m.chat_id === WX_ROOM));
    await assert.rejects(core.markRead({ chatId: WX_ROOM }), /turned off/);
    await core.storage.put("downloads", { stale: { chatId: WA_ROOM, messageId: "not-a-real-id", exp: Date.now()+60000 } });
    assert.deepEqual(await core.download("stale"), { status: 404 });
    await core.saveSettings({ networks: ["wechat"], allowedChats: [] });
    assert.deepEqual((await core.listChats()).chats, []);
  } finally { await world.close(); }
});
