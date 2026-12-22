import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHmac, randomBytes } from "node:crypto";
import { BeeperCore } from "../src/core.js";
import { handleMcpRequest } from "../src/mcp.js";
import { createWorld, MemoryStorage, EMAIL, LOGIN_CODE, WX_ROOM, WA_ROOM } from "./mock-world.mjs";

// A subscriber like ChatGPT: checks the Standard Webhooks signature independently.
function startReceiver(secret) {
  const key = Buffer.from(secret.slice(6), "base64");
  const rx = { got: [], verifications: 0, status: 200, echo: true };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const id = req.headers["webhook-id"];
      const ts = req.headers["webhook-timestamp"];
      const expected = "v1," + createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64");
      const signed = req.headers["webhook-signature"].split(" ").includes(expected);
      const fresh = Math.abs(Date.now() / 1000 - Number(ts)) < 300;
      const json = JSON.parse(body);
      if (json.type === "verification") {
        rx.verifications++;
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ challenge: rx.echo && signed ? json.challenge : "nope" }));
      }
      rx.got.push({ headers: req.headers, json, signed, fresh, status: rx.status });
      res.writeHead(rx.status);
      res.end();
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      rx.url = `http://127.0.0.1:${server.address().port}/hook`;
      rx.close = () => new Promise((r) => server.close(r));
      resolve(rx);
    }),
  );
}

async function readyCore(world) {
  const env = { BEEPER_API_URL: world.url, HOMESERVER_URL: world.url, NETWORK: "wechat", ALLOW_HTTP_FETCH: "1" };
  const core = new BeeperCore({ storage: new MemoryStorage(), env });
  await core.loginStart(EMAIL);
  await core.loginCode(LOGIN_CODE);
  await core.useRecoveryCode(world.recoveryKey);
  await core.saveSettings({ allowedChats: [WX_ROOM] });
  await core.listChats();
  return core;
}

async function rpc(core, method, params) {
  const req = new Request("https://w/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return (await handleMcpRequest(req, core)).json();
}

test("MCP events: subscribe, signed delivery of new incoming messages only, retries, 410, unsubscribe", async () => {
  const world = await createWorld();
  const secret = "whsec_" + randomBytes(32).toString("base64");
  const rx = await startReceiver(secret);
  try {
    const core = await readyCore(world);
    await core.approveCallback(rx.url);

    const init = await rpc(core, "initialize", { protocolVersion: "2025-06-18" });
    assert.ok(init.result.capabilities.events);
    const list = await rpc(core, "events/list", {});
    assert.deepEqual(list.result.events.map((e) => e.name), ["message.received", "wechat.message.received"]);

    // Bad requests
    let r = await rpc(core, "events/subscribe", { name: "wechat.message.received", arguments: {}, delivery: { mode: "webhook", url: rx.url, secret: "abc" } });
    assert.equal(r.error.code, -32602);
    r = await rpc(core, "events/subscribe", { name: "nope", arguments: {}, delivery: { mode: "webhook", url: rx.url, secret } });
    assert.equal(r.error.code, -32602);
    rx.echo = false;
    r = await rpc(core, "events/subscribe", { name: "wechat.message.received", arguments: {}, delivery: { mode: "webhook", url: rx.url, secret } });
    assert.equal(r.error.code, -32015);
    assert.equal(r.error.data.reason, "challenge_failed");
    rx.echo = true;

    const params = { name: "wechat.message.received", arguments: {}, delivery: { mode: "webhook", url: rx.url, secret }, cursor: null, ttlMs: 3600 * 1000 * 24 };
    r = await rpc(core, "events/subscribe", params);
    assert.match(r.result.id, /^sub_/);
    assert.equal(r.result.cursor, null);
    assert.ok(Date.parse(r.result.refreshBefore) > Date.now() + 23 * 3600 * 1000);
    const subId = r.result.id;
    const again = await rpc(core, "events/subscribe", { ...params, arguments: {} });
    assert.equal(again.result.id, subId, "same subscriber, same id");
    assert.equal(rx.verifications, 2, "a verified callback isn't challenged again");

    // New messages: two from the contact, one the owner sent from his phone, one bridge notice.
    const m1 = world.bridgeSends("第一条");
    world.ownerSendsFromPhone("我自己发的");
    world.botNotice("bridge notice");
    const m2 = world.bridgeSends("第二条");
    let tick = await core.cronTick();
    assert.equal(tick.events.delivered, 2);
    assert.deepEqual(new Set(rx.got.map((g) => g.json.data.message_id)), new Set([m1.event_id, m2.event_id]));
    // The text is in the event, and the second carries the earlier lines as context.
    const second = rx.got.find((g) => g.json.data.message_id === m2.event_id).json.data;
    assert.equal(second.text, "第二条");
    assert.deepEqual(second.context.map((c) => c.text), ["第一条", "我自己发的"]);
    assert.equal(second.context[1].sender, "我");
    for (const g of rx.got) {
      assert.ok(g.signed && g.fresh);
      assert.equal(g.headers["x-mcp-subscription-id"], subId);
      assert.equal(g.headers["webhook-id"], g.json.eventId);
      assert.equal(g.json.name, "wechat.message.received");
      assert.equal(g.json.cursor, null);
      assert.deepEqual(Object.keys(g.json.data).sort(), ["chat_id", "chat_name", "context", "message_id", "network", "sender", "sender_id", "text", "text_status", "timestamp"]);
      assert.equal(g.json.data.text_status, "ok");
      assert.equal(g.json.data.sender, "张三");
      assert.equal(g.json.data.chat_id, WX_ROOM);
      assert.equal(g.json.data.network, "wechat");
    }
    // Messages read by tools still produce events (the sync found them first).
    world.bridgeSends("第三条");
    await core.getMessages({ chatId: WX_ROOM, limit: 5 });
    tick = await core.cronTick();
    assert.equal(tick.events.delivered, 1);

    // A failing callback: kept, retried later with the same event id.
    rx.status = 500;
    world.bridgeSends("第四条");
    tick = await core.cronTick();
    assert.equal(tick.events.delivered, 0);
    assert.equal((await core.status()).eventsWaiting, 1);
    const firstTry = rx.got.at(-1).json.eventId;
    tick = await core.cronTick();
    assert.equal(rx.got.at(-1).json.eventId, firstTry);
    assert.equal(rx.got.length, 4, "not retried before its backoff time");
    const q = await core.storage.get("eventQueue");
    q[0].nextAt = 0;
    await core.storage.put("eventQueue", q);
    rx.status = 202;
    tick = await core.cronTick();
    assert.equal(tick.events.delivered, 1);
    assert.equal(rx.got.at(-1).json.eventId, firstTry);
    assert.equal((await core.status()).eventsWaiting, 0);

    // A chat filter on another chat gets nothing from this chat.
    const waOnly = await rpc(core, "events/subscribe", { name: "message.received", arguments: { chat_id: WA_ROOM }, delivery: { mode: "webhook", url: rx.url, secret } });
    assert.equal(waOnly.error.code, -32602);
    const before = rx.got.length;
    world.bridgeSends("第五条");
    await core.cronTick();
    assert.equal(rx.got.length, before + 1);
    assert.equal(rx.got.at(-1).json.name, "wechat.message.received");

    // Unsubscribe the chat-filtered one; 410 from the other ends it too.
    assert.deepEqual((await rpc(core, "events/unsubscribe", { name: "message.received", arguments: { chat_id: WA_ROOM }, delivery: { mode: "webhook", url: rx.url } })).result, {});
    rx.status = 410;
    world.bridgeSends("第六条");
    await core.cronTick();
    assert.deepEqual((await core.status()).eventSubscriptions, []);
    const n = rx.got.length;
    world.bridgeSends("第七条");
    await core.cronTick();
    assert.equal(rx.got.length, n, "nothing is sent after the subscription ended");
  } finally {
    await rx.close();
    await world.close();
  }
});

test("realtime listener: long-poll delivers within a second, and never twice when a tool or the timer syncs at the same time", async () => {
  const world = await createWorld();
  const secret = "whsec_" + randomBytes(32).toString("base64");
  const rx = await startReceiver(secret);
  try {
    const core = await readyCore(world);
    await core.approveCallback(rx.url);
    assert.equal(await core.realtimeWanted(), false);
    assert.deepEqual(await core.pollOnce(), { stop: "idle" }, "no subscriber: the listener stays off");
    const r = await rpc(core, "events/subscribe", { name: "wechat.message.received", arguments: {}, delivery: { mode: "webhook", url: rx.url, secret } });
    assert.ok(r.result.id);
    assert.equal(await core.realtimeWanted(), true);

    // Latency: a message arriving while the poll waits is sent right away.
    const polling = core.pollOnce({ timeoutMs: 3000 });
    await new Promise((res) => setTimeout(res, 150));
    const sentAt = Date.now();
    const m1 = world.bridgeSends("实时第一条");
    const p1 = await polling;
    assert.equal(p1.applied, true);
    assert.equal(p1.events.delivered, 1);
    const latency = Date.now() - sentAt;
    assert.ok(latency < 1000, `delivered in ${latency} ms`);
    assert.equal(rx.got.at(-1).json.data.message_id, m1.event_id);

    // An empty poll (timed out) writes nothing but keeps going.
    const before = await core.storage.get("rooms");
    const p2 = await core.pollOnce({ timeoutMs: 100 });
    assert.equal(p2.applied, true);
    assert.equal(p2.newMessages, 0);
    assert.deepEqual(await core.storage.get("rooms"), before);

    // Race 1: a tool call syncs while the poll waits, then a message comes.
    // Both saw the same starting point; only one may handle the news.
    const racing = core.pollOnce({ timeoutMs: 3000 });
    await new Promise((res) => setTimeout(res, 100));
    await core.sync(); // the minute timer moves the sync point on
    const m2 = world.bridgeSends("实时第二条");
    const p3 = await racing;
    assert.equal(p3.applied, false, "the stale copy is dropped");
    const p4 = await core.pollOnce({ timeoutMs: 1000 });
    assert.equal(p4.events.delivered, 1);
    assert.equal(rx.got.filter((g) => g.json.data.message_id === m2.event_id).length, 1);

    // Race 2: poll, minute timer and a tool call all at once around one message.
    const m3 = world.bridgeSends("实时第三条");
    await Promise.all([core.pollOnce({ timeoutMs: 1000 }), core.cronTick(), core.listChats(), core.pollOnce({ timeoutMs: 500 })]);
    await core.cronTick();
    await core.pollOnce({ timeoutMs: 100 });
    assert.equal(rx.got.filter((g) => g.json.data.message_id === m3.event_id).length, 1, "sent exactly once");
    assert.equal((await core.status()).eventsWaiting, 0);

    // Every incoming message reached the subscriber exactly once.
    const ids = rx.got.map((g) => g.json.data.message_id);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(world.server.longPolls >= 4);
  } finally {
    await rx.close();
    await world.close();
  }
});

test("MCP events: with message text turned off, the event carries ids and sender only", async () => {
  const world = await createWorld();
  const secret = "whsec_" + randomBytes(32).toString("base64");
  const rx = await startReceiver(secret);
  try {
    const core = await readyCore(world);
    await core.approveCallback(rx.url);
    await core.saveSettings({ eventText: false });
    const st = await core.status();
    assert.equal(st.eventText, false);
    const r = await rpc(core, "events/subscribe", { name: "wechat.message.received", arguments: {}, delivery: { mode: "webhook", url: rx.url, secret }, cursor: null });
    assert.match(r.result.id, /^sub_/);
    world.bridgeSends("机密内容");
    const tick = await core.cronTick();
    assert.equal(tick.events.delivered, 1);
    const data = rx.got[0].json.data;
    assert.equal(data.text, null);
    assert.equal(data.text_status, "omitted");
    assert.deepEqual(data.context, []);
    assert.ok(!JSON.stringify(data).includes("机密内容"));
    // Turning it back on keeps the other settings.
    await core.saveSettings({ eventText: true, eventContext: "3" });
    const s = await core.settings();
    assert.equal(s.eventText, true);
    assert.equal(s.eventContext, 3);
  } finally {
    await rx.close();
    await world.close();
  }
});
