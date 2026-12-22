// End-to-end test inside the real Workers runtime (workerd via `wrangler dev`),
// against the fake Beeper from mock-world.mjs. No real account is used.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createWorld, EMAIL, LOGIN_CODE, WX_ROOM, WA_ROOM, PNG } from "./mock-world.mjs";
import { makePdf } from "./make-pdf.mjs";

// MODE=src  : the repository's wrangler.toml (src/worker.js, D1, realtime listener),
//              as `wrangler deploy` and the Deploy to Cloudflare button run it
// MODE=dist : dist/worker.js with D1 only, as pasted into the Cloudflare dashboard
// Both are claimed on the setup page with CLAIM_CODE (a secret in real life).
const MODE = process.env.MODE || "src";
const D1_MODE = true;
const PORT = { src: 8795, dist: 8797 }[MODE];
const CLAIM_CODE = "testclaimcode123";
const SETUP_PASSWORD = "test-setup-password-123";
let MCP_TOKEN = "test-mcp-token-0123456789abcdef";
const base = `http://127.0.0.1:${PORT}`;

const world = await createWorld();
const persist = mkdtempSync(path.join(tmpdir(), "wrangler-state-"));
const proc = spawn(
  "npx",
  [
    "wrangler", "dev", "--port", String(PORT), "--ip", "127.0.0.1", "--persist-to", persist, "--test-scheduled",
    "--var", `HOMESERVER_URL:${world.url}`, "--var", `BEEPER_API_URL:${world.url}`, "--var", "ALLOW_HTTP_FETCH:1", "--var", "ALLOW_MCP_WRITE:1",
    "--var", `CLAIM_CODE:${CLAIM_CODE}`,
    "-c", MODE === "src" ? "wrangler.toml" : "test/wrangler.dist.toml",
  ],
  { env: { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true" }, stdio: ["ignore", "pipe", "pipe"], detached: true },
);
let log = "";
proc.stdout.on("data", (d) => (log += d));
proc.stderr.on("data", (d) => (log += d));

async function waitReady() {
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(base + "/");
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("wrangler dev did not start:\n" + log);
}

async function setup(fields, { raw = false } = {}) {
  const params = new URLSearchParams(raw ? {} : { setup_password: SETUP_PASSWORD });
  for (const [k, v] of Object.entries(fields)) for (const x of [].concat(v)) params.append(k, x);
  const r = await fetch(base + "/setup", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params,
  });
  const html = await r.text();
  const url = html.match(/<code>(https?:\/\/[^<]+\/mcp\/[0-9a-f]{64})<\/code>/)?.[1];
  if (url) return { status: r.status, connectorUrl: url };
  const msg = html.match(/<p class="(msg|err)">([^<]*)<\/p>/);
  return { status: r.status, kind: msg?.[1], text: msg?.[2] };
}

let rpcId = 0;
async function mcp(method, params, { token = MCP_TOKEN, viaHeader = false } = {}) {
  const r = await fetch(viaHeader ? `${base}/mcp` : `${base}/mcp/${token}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(viaHeader ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  return { status: r.status, body: r.status === 200 ? await r.json() : await r.text() };
}
const tool = async (name, args = {}) => {
  const r = await mcp("tools/call", { name, arguments: args });
  assert.equal(r.status, 200);
  assert.equal(r.body.result.isError, false, JSON.stringify(r.body));
  return r.body.result.structuredContent;
};

let s;
try {
  await waitReady();
  console.log(`workerd is up (mode ${MODE})`);

  if (D1_MODE) {
    // Before claiming, MCP is closed and the setup page asks for a new password.
    assert.equal((await fetch(`${base}/mcp/anything`, { method: "POST", body: "{}" })).status, 503);
    const page = await (await fetch(`${base}/setup?claim=${CLAIM_CODE}`)).text();
    assert.ok(page.includes("第一次设置"));
    let c = await setup({ action: "claim", claim: "wrong", new_password: SETUP_PASSWORD, new_password2: SETUP_PASSWORD }, { raw: true });
    assert.equal(c.status, 400);
    c = await setup({ action: "claim", claim: CLAIM_CODE, new_password: SETUP_PASSWORD, new_password2: SETUP_PASSWORD }, { raw: true });
    assert.equal(c.kind, "msg", c.text);
    c = await setup({ action: "claim", claim: CLAIM_CODE, new_password: "attacker-password", new_password2: "attacker-password" }, { raw: true });
    assert.equal(c.status, 403, "a second claim must not work");
    const conn = await setup({ action: "connector" });
    assert.match(conn.connectorUrl, new RegExp(`^${base}/mcp/[0-9a-f]{64}$`));
    MCP_TOKEN = conn.connectorUrl.split("/").pop();
    console.log("claimed; connector URL shown only after password");
  }

  // auth
  assert.equal((await mcp("tools/list", {}, { token: "wrong-token-wrong-token-wrong" })).status, 401);
  const wrongPw = await fetch(base + "/setup", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ setup_password: "nope", action: "sync" }),
  });
  assert.equal(wrongPw.status, 403);
  console.log("auth checks ok");

  // MCP handshake works with both URL token and Bearer header
  const init = await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  assert.equal(init.body.result.protocolVersion, "2025-06-18");
  const list = await mcp("tools/list", {}, { viaHeader: true });
  assert.deepEqual(list.body.result.tools.map((t) => t.name), [
    "list_chats", "get_messages", "search_messages", "get_attachment", "send_message", "send_file", "react", "unsend_message", "mark_read", "beeper_status",
  ]);
  console.log("mcp handshake ok");

  // setup flow
  s = await setup({ action: "email", email: EMAIL });
  assert.equal(s.kind, "msg", s.text);
  s = await setup({ action: "code", code: LOGIN_CODE });
  assert.equal(s.kind, "msg", s.text);
  console.log("login:", s.text);
  s = await setup({ action: "recovery", recovery: world.recoveryKey });
  assert.equal(s.kind, "msg", s.text);
  console.log("recovery:", s.text);
  assert.ok(world.server.deviceSignatureVerified);

  assert.deepEqual((await tool("list_chats")).chats, [], "no grants by default");
  s = await setup({ action: "room_access", chat_id: [WX_ROOM] });
  assert.equal(s.kind, "msg", s.text);
  world.bridgeSends("来自 Workers 的测试消息");
  const chats = await tool("list_chats");
  assert.deepEqual(chats.chats.map((c) => c.chat_id), [WX_ROOM]);
  assert.deepEqual((await tool("wechat_list_chats")).chats.length, 1, "old tool name still answers");
  const msgs = await tool("get_messages", { chat_id: WX_ROOM, limit: 10 });
  assert.deepEqual(msgs.messages.map((m) => m.text), ["这是设置前的旧消息", "来自 Workers 的测试消息"]);
  assert.equal(msgs.undecryptable, 0);
  const wa = await mcp("tools/call", { name: "get_messages", arguments: { chat_id: WA_ROOM } });
  assert.equal(wa.body.result.isError, true);
  console.log("messages read inside workerd:", msgs.messages.map((m) => `${m.sender}: ${m.text}`).join(" | "));

  // Sending is off until the owner turns it on at step 5.
  const off = await mcp("tools/call", { name: "send_message", arguments: { chat_id: WX_ROOM, text: "hi" } });
  assert.equal(off.body.result.isError, true);
  assert.match(off.body.result.content[0].text, /turned off/);
  s = await setup({ action: "settings", network: ["wechat"], allow_send: "1" });
  assert.equal(s.kind, "msg", s.text);
  console.log("settings:", s.text);
  const roomPage = await setup({ action: "rooms" });
  assert.ok(roomPage.text.includes("请勾选"));

  const incoming = msgs.messages.at(-1);
  const sent = await tool("send_message", { chat_id: WX_ROOM, text: "Worker 发出的回复", reply_to: incoming.id });
  assert.equal(world.bridged.at(-1).content.body, "Worker 发出的回复");
  assert.equal(world.phoneRead.at(-1).body, "Worker 发出的回复");
  await tool("react", { chat_id: WX_ROOM, message_id: incoming.id, emoji: "👍" });
  assert.equal(world.bridged.at(-1).type, "m.reaction");
  await tool("send_file", { chat_id: WX_ROOM, url: `${world.url}/public/cat.png` });
  assert.equal(world.bridged.at(-1).content.msgtype, "m.image");
  const img = await world.bridgeSendsImage(PNG);
  const att = await mcp("tools/call", { name: "get_attachment", arguments: { chat_id: WX_ROOM, message_id: img.event_id } });
  assert.equal(att.body.result.isError, false, JSON.stringify(att.body));
  assert.equal(att.body.result.content[1].type, "image");
  // Files come back whole, as an embedded resource with name and type.
  const docBytes = new Uint8Array(39_063).map((_, i) => (i * 31) & 255);
  const word = await world.bridgeSendsFile(docBytes, { body: "台词.docx", mimetype: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", version: "v1" });
  await tool("get_messages", { chat_id: WX_ROOM, limit: 3 });
  // By default a file comes as a short-lived download link to the original.
  const wl = await mcp("tools/call", { name: "get_attachment", arguments: { chat_id: WX_ROOM, message_id: word.event_id } });
  assert.equal(wl.body.result.structuredContent.sent, "link", JSON.stringify(wl.body).slice(0, 500));
  const linkBlock = wl.body.result.content.find((c) => c.type === "resource_link");
  assert.equal(linkBlock.name, "台词.docx");
  assert.ok(linkBlock.uri.startsWith(base + "/files/"), linkBlock.uri);
  assert.equal(wl.body.result.structuredContent.url, linkBlock.uri);
  assert.ok(!wl.body.result.content.some((c) => c.type === "resource"), "no bytes inside the result");
  const dl = await fetch(linkBlock.uri);
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get("content-disposition"), /attachment; filename\*=UTF-8''%E5%8F%B0%E8%AF%8D\.docx/);
  assert.equal(dl.headers.get("cache-control"), "no-store");
  assert.deepEqual(new Uint8Array(await dl.arrayBuffer()), docBytes);
  assert.equal((await fetch(base + "/files/notavalidtokenatallxxxxxxxx/x")).status, 404);
  const pdfLinkEv = await world.bridgeSendsFile(makePdf(8, 1_100_000), { body: "大试卷.pdf", mimetype: "application/pdf", version: "com.beeper.floe.v1" });
  const pl = await mcp("tools/call", { name: "get_attachment", arguments: { chat_id: WX_ROOM, message_id: pdfLinkEv.event_id } });
  const pdfDl = await fetch(pl.body.result.structuredContent.url);
  assert.equal(pdfDl.status, 200);
  assert.ok((await pdfDl.arrayBuffer()).byteLength > 8_000_000);
  console.log("download links inside workerd ok: docx and 9 MB FLOE-encrypted pdf");
  const w = await mcp("tools/call", { name: "get_attachment", arguments: { chat_id: WX_ROOM, message_id: word.event_id, delivery: "inline" } });
  assert.equal(w.body.result.isError, false, JSON.stringify(w.body).slice(0, 500));
  const res = w.body.result.content.find((c) => c.type === "resource");
  assert.equal(res.resource.mimeType, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  assert.equal(res.resource.blob, Buffer.from(docBytes).toString("base64"));
  assert.equal(res.resource._meta.filename, "台词.docx");
  assert.equal(w.body.result.structuredContent.status, "ok");
  assert.ok(!JSON.stringify(w.body.result.structuredContent).includes(res.resource.blob.slice(0, 40)), "blob not repeated in structuredContent");
  const pdfEv = await world.bridgeSendsFile(makePdf(8, 1_100_000), { body: "试卷.pdf", mimetype: "application/pdf", version: "com.beeper.floe.v1" });
  const pdfAtt = await mcp("tools/call", { name: "get_attachment", arguments: { chat_id: WX_ROOM, message_id: pdfEv.event_id, page: 3, delivery: "inline" } });
  assert.equal(pdfAtt.body.result.isError, false, JSON.stringify(pdfAtt.body).slice(0, 500));
  assert.equal(pdfAtt.body.result.structuredContent.sent, "file_part");
  assert.equal(pdfAtt.body.result.structuredContent.part.first_page, 3);
  assert.ok(pdfAtt.body.result.content.find((c) => c.type === "resource").resource.blob.length <= 4_000_000);
  const pdf5 = await mcp("tools/call", { name: "get_attachment", arguments: { chat_id: WX_ROOM, message_id: pdfEv.event_id, part_size_mb: 5, delivery: "inline" } });
  assert.equal(pdf5.body.result.structuredContent.part.last_page, 4, JSON.stringify(pdf5.body).slice(0, 300));
  const scanEv = await world.bridgeSendsFile(makePdf(4, 2_000_000, 7, { scan: true }), { body: "扫描.pdf", mimetype: "application/pdf", version: "com.beeper.floe.v1" });
  const scanAtt = await mcp("tools/call", { name: "get_attachment", arguments: { chat_id: WX_ROOM, message_id: scanEv.event_id, delivery: "inline" } });
  assert.equal(scanAtt.body.result.structuredContent.sent, "page_images", JSON.stringify(scanAtt.body).slice(0, 300));
  assert.equal(scanAtt.body.result.content.find((c) => c.type === "image").mimeType, "image/png");
  const pdfWhole = await mcp("tools/call", { name: "get_attachment", arguments: { chat_id: WX_ROOM, message_id: pdfEv.event_id, whole: true, delivery: "inline" } });
  assert.ok(pdfWhole.body.result.content.find((c) => c.type === "resource").resource.blob.length > 11_000_000);
  // A picture just under the 10 MB guard goes out whole (through the listener when bound).
  const bigPng = new Uint8Array(9_900_000);
  bigPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const bigEv = await world.bridgeSendsImage(bigPng);
  const bigAtt = await mcp("tools/call", { name: "get_attachment", arguments: { chat_id: WX_ROOM, message_id: bigEv.event_id } });
  assert.equal(bigAtt.body.result.isError, false, JSON.stringify(bigAtt.body).slice(0, 500));
  assert.equal(bigAtt.body.result.content.find((c) => c.type === "image").data.length, Math.ceil(9_900_000 / 3) * 4);
  console.log("attachments inside workerd ok: docx, 9 MB FLOE-encrypted pdf in page parts and whole, 9.9 MB picture");
  const found = await tool("search_messages", { query: "Worker 回复" });
  assert.equal(found.matches.length, 1);
  await tool("unsend_message", { chat_id: WX_ROOM, message_id: sent.message_id });
  assert.deepEqual(world.redactions, [sent.message_id]);
  await tool("mark_read", { chat_id: WX_ROOM });
  assert.equal(world.readMarkers.length, 1);
  console.log("sending inside workerd ok:", world.bridged.map((b) => b.content.body || b.type).join(" | "));

  // MCP events: subscribe a callback, then the cron run syncs and delivers a signed event.
  const { createServer } = await import("node:http");
  const { createHmac, randomBytes } = await import("node:crypto");
  const secret = "whsec_" + randomBytes(32).toString("base64");
  const hooks = [];
  const hookServer = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const sig = "v1," + createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(`${req.headers["webhook-id"]}.${req.headers["webhook-timestamp"]}.${body}`).digest("base64");
      const j = JSON.parse(body);
      hooks.push({ j, ok: req.headers["webhook-signature"] === sig });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(j.type === "verification" ? JSON.stringify({ challenge: j.challenge }) : "{}");
    });
  });
  await new Promise((r) => hookServer.listen(0, "127.0.0.1", r));
  const hookUrl = `http://127.0.0.1:${hookServer.address().port}/hook`;
  const init2 = await mcp("initialize", { protocolVersion: "2025-06-18" });
  assert.ok(init2.body.result.capabilities.events);
  const denied = await mcp("events/subscribe", { name: "wechat.message.received", arguments: {}, delivery: { mode: "webhook", url: hookUrl, secret } });
  assert.equal(denied.body.error?.data?.reason, "owner_approval_required");
  assert.equal(hooks.length, 0);
  const approved = await setup({action: "approve_callback", callback_url: hookUrl});
  assert.equal(approved.kind, "msg", approved.text);
  const sub = await mcp("events/subscribe", { name: "wechat.message.received", arguments: {}, delivery: { mode: "webhook", url: hookUrl, secret }, cursor: null });
  assert.match(sub.body.result?.id || "", /^sub_/, JSON.stringify(sub.body));
  assert.equal(hooks[0].j.type, "verification");
  assert.ok(hooks[0].ok, "verification is signed");
  if (MODE === "src") {
    // The subscription started the listener: wait until it is long-polling,
    // then a new message must arrive at the hook within seconds, with no timer.
    for (let i = 0; i < 50 && world.server.longPolls < 1; i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(world.server.longPolls >= 1, "listener is long-polling");
    const t0 = Date.now();
    const newMsg = world.bridgeSends("触发助手的消息");
    for (let i = 0; i < 100 && hooks.length < 2; i++) await new Promise((r) => setTimeout(r, 50));
    const ms = Date.now() - t0;
    assert.equal(hooks.length, 2, "one event delivered without the timer");
    assert.ok(ms < 3000, `delivered in ${ms} ms`);
    assert.ok(hooks[1].ok, "event is signed");
    assert.equal(hooks[1].j.data.message_id, newMsg.event_id);
    // The minute timer finds the listener alive and sends nothing twice.
    const second = world.bridgeSends("第二条");
    await fetch(`${base}/cdn-cgi/local/scheduled`);
    await fetch(`${base}/cdn-cgi/local/scheduled`);
    for (let i = 0; i < 60 && hooks.length < 3; i++) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(hooks.length, 3, "second message sent exactly once");
    assert.equal(hooks[2].j.data.message_id, second.event_id);
    assert.equal((await tool("beeper_status")).realtimeListener, true);
    console.log(`realtime listener ok: delivered in ${ms} ms, no duplicates with the timer`);
  } else {
    const newMsg = world.bridgeSends("触发助手的消息");
    // The cron handler syncs and delivers.
    const before = world.server.syncCount;
    const sch = await fetch(`${base}/cdn-cgi/local/scheduled`);
    assert.equal(sch.status, 200, "scheduled route: " + sch.status);
    for (let i = 0; i < 30 && hooks.length < 2; i++) await new Promise((r) => setTimeout(r, 200));
    assert.ok(world.server.syncCount > before, "scheduled handler synced");
    assert.equal(hooks.length, 2, "one event delivered");
    assert.ok(hooks[1].ok, "event is signed");
    assert.equal(hooks[1].j.data.message_id, newMsg.event_id);
    console.log("cron sync and event delivery ok");
  }
  hookServer.close();

  const status = await tool("beeper_status");
  assert.equal(status.deviceCrossSigned, true);
  assert.equal(status.keyBackupConnected, true);
  console.log("E2E PASSED");
} catch (err) {
  console.error("E2E FAILED:", err);
  console.error("--- wrangler log ---\n" + log.split("\n").filter((l) => !/explorer|curl |Useful routes|If the routes|GET http|POST http/.test(l)).join("\n").slice(-5000));
  process.exitCode = 1;
} finally {
  try {
    process.kill(-proc.pid, "SIGTERM"); // stop npx, wrangler and workerd together
  } catch {}
  await world.close();
  rmSync(persist, { recursive: true, force: true });
  setTimeout(() => process.exit(), 1000).unref();
}
