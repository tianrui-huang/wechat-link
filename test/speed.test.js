import test from "node:test";
import assert from "node:assert/strict";
import { BeeperCore } from "../src/core.js";
import { handleMcpRequest, prefetchKeysFor } from "../src/mcp.js";
import { createWorld, MemoryStorage, EMAIL, LOGIN_CODE, WX_ROOM } from "./mock-world.mjs";

async function readyCore(world, storage = new MemoryStorage()) {
  const env = { BEEPER_API_URL: world.url, HOMESERVER_URL: world.url, NETWORK: "wechat", ALLOW_MCP_WRITE: "1", ALLOW_HTTP_FETCH: "1" };
  const core = new BeeperCore({ storage, env });
  await core.loginStart(EMAIL);
  await core.loginCode(LOGIN_CODE);
  await core.useRecoveryCode(world.recoveryKey);
  await core.saveSettings({ allowedChats: [WX_ROOM] });
  await core.listChats();
  await core.saveSettings({ networks: ["wechat"], allowSend: true });
  return core;
}

// One MCP request the way the Worker runs it: a fresh core on the shared storage,
// a prefetch, then the call.
async function call(storage, env, name, args) {
  const core = new BeeperCore({ storage, env });
  // As in the Worker: work after the response (ctx.waitUntil) isn't timed.
  const pending = [];
  core.waitUntil = (p) => pending.push(p);
  const req = new Request("https://w/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  await core.beginRequest(await prefetchKeysFor(req));
  const res = await (await handleMcpRequest(req, core)).json();
  await Promise.all(pending);
  if (res.result?.isError) throw new Error(res.result.content[0].text);
  return res.result.structuredContent;
}

const count = (world, kind) => world.server.paths[kind] || 0;
const lookups = (world) => count(world, "GET /rooms/R/joined_members") + count(world, "POST /keys/query") + count(world, "POST /keys/claim");

test("send_message: the second send skips member and device lookups, and reports timing", async () => {
  const world = await createWorld();
  try {
    const core = await readyCore(world);
    const { env } = core;
    const storage = core.storage.base;
    const first = await call(storage, env, "send_message", { chat_id: WX_ROOM, text: "第一条" });
    assert.ok(first.timing && first.timing.steps_ms, "timing present");
    assert.ok(lookups(world) > 0, "the first send looks the devices up");

    const before = lookups(world);
    const second = await call(storage, env, "send_message", { chat_id: WX_ROOM, text: "第二条" });
    assert.equal(lookups(world), before, "no joined_members, keys/query or keys/claim on the second send");
    assert.equal(world.bridged.at(-1).content.body, "第二条");
    assert.equal(world.phoneRead.at(-1).body, "第二条");
    assert.ok("encrypt" in second.timing.steps_ms && !("lock" in second.timing.steps_ms), JSON.stringify(second.timing));
    assert.ok(second.timing.storage_queries <= 5, `few storage queries including final authorization check: ${JSON.stringify(second.timing)}`);
    assert.equal(second.timing.lock_wait_ms || 0, 0, "the fast path takes no lock");
    assert.equal(second.timing.beeper_requests, 1, "one request to Beeper: the send itself");
  } finally {
    await world.close();
  }
});

test("send_message: parallel sends never reuse a room-key index", async () => {
  const world = await createWorld();
  try {
    const core = await readyCore(world);
    const { env } = core;
    const storage = core.storage.base;
    await call(storage, env, "send_message", { chat_id: WX_ROOM, text: "预热" });
    const texts = ["一", "二", "三", "四", "五", "六"];
    const results = await Promise.all(texts.map((t) => call(storage, env, "send_message", { chat_id: WX_ROOM, text: t })));
    assert.equal(new Set(results.map((r) => r.message_id)).size, texts.length);
    assert.deepEqual(new Set(world.bridged.slice(-texts.length).map((b) => b.content.body)), new Set(texts));
    // decryptAs throws on index reuse, so a clean run means every index was fresh.
  } finally {
    await world.close();
  }
});

test("send_message: a device-list change makes the next send look the devices up again", async () => {
  const world = await createWorld();
  try {
    const core = await readyCore(world);
    const { env } = core;
    const storage = core.storage.base;
    await call(storage, env, "send_message", { chat_id: WX_ROOM, text: "一" });
    await call(storage, env, "send_message", { chat_id: WX_ROOM, text: "二" });
    const q = count(world, "POST /keys/query");
    world.server.deviceListsChanged.push("@alice:beeper.com");
    await core.sync();
    assert.equal(await storage.get(`devcache:${WX_ROOM}`), undefined, "cache dropped");
    await call(storage, env, "send_message", { chat_id: WX_ROOM, text: "三" });
    assert.ok(count(world, "POST /keys/query") > q, "looked up again");
    assert.equal(world.bridged.at(-1).content.body, "三");
  } finally {
    await world.close();
  }
});

test("get_messages: no sync while the listener is running, and syncs as before when the listener is stale", async () => {
  const world = await createWorld();
  try {
    const core = await readyCore(world);
    const { env } = core;
    const storage = core.storage.base;
    world.bridgeSends("你好");
    await core.sync();
    await storage.put("listenerAt", Date.now());
    const syncs = count(world, "GET /sync");
    let r = await call(storage, env, "get_messages", { chat_id: WX_ROOM, limit: 5 });
    assert.equal(count(world, "GET /sync"), syncs, "no sync: the listener keeps it fresh");
    assert.equal(r.messages.at(-1).text, "你好");
    assert.ok(r.timing);

    await storage.put("listenerAt", Date.now() - 10 * 60 * 1000);
    r = await call(storage, env, "get_messages", { chat_id: WX_ROOM, limit: 5 });
    assert.ok(count(world, "GET /sync") > syncs, "stale listener: syncs as before");
  } finally {
    await world.close();
  }
});
