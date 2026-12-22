import test from "node:test";
import assert from "node:assert/strict";
import { BeeperCore } from "../src/core.js";
import { enqueueMessages, deliverEvents } from "../src/events.js";
import { route } from "../src/http.js";
const A = "!class:example.org", B = "!private:example.org", C = "!whatsapp:example.org", MISSING = "!does-not-exist:example.org";
function fixture(env = {}) {
  const map = new Map([
    ["session", { userId: "@owner:beeper.com", deviceId: "DEV123", accessToken: "tok" }],
    ["rooms", {
      [A]: { id: A, network: "wechat", name: "Class", lastTs: 2000 },
      [B]: { id: B, network: "wechat", name: "Private", lastTs: 3000 },
      [C]: { id: C, network: "whatsapp", name: "WA Secret", lastTs: 1000 },
    }],
  ]);
  const storage = {
    async get(k) { return structuredClone(map.get(k)); },
    async put(k,v) { map.set(k,structuredClone(v)); },
    async delete(k) { map.delete(k); },
    async list({prefix=""}={}) { return new Map([...map].filter(([k])=>k.startsWith(prefix))); }
  };
  return new BeeperCore({ storage, env: { HOMESERVER_URL: "http://127.0.0.1:1", BEEPER_API_URL: "http://127.0.0.1:1", ...env } });
}
test("room access is denied by default and owner grants one exact room", async () => {
 const c = fixture();
 await assert.rejects(c.chat(A), /not allowed/);
 await c.saveSettings({networks:["wechat"],allowedChats:[A],allowSend:true});
 assert.equal((await c.chat(A)).room.id,A);
 await assert.rejects(c.chat(B), /not allowed/);
 await assert.rejects(c.chat(A,{write:true}), /turned off/);
 await c.saveSettings({networks:["wechat"],allowedChats:[]});
 await assert.rejects(c.chat(A), /not allowed/);
});
test("chat() returns uniform errors without leaking room existence, network, or prototype keys", async () => {
 const c = fixture();
 await c.saveSettings({ networks: ["wechat"], allowedChats: [A] });
 const errors = [];
 for (const id of [B, C, MISSING, "toString", "constructor"]) {
   await assert.rejects(
     async () => { await c.chat(id); },
     (err) => { errors.push(err.message); return true; },
   );
 }
 assert.equal(new Set(errors).size, 1, `expected uniform error, got: ${JSON.stringify(errors)}`);
 assert.match(errors[0], /not allowed/);
});
test("unapproved event data cannot enter queue or survive retry, and revocation prunes eventSubs", async () => {
 const c = fixture();
 await c.saveSettings({networks:["wechat"],allowedChats:[A, B]});
 await c.storage.put("eventSubs",{
   subAll: {id:"subAll",name:"wechat.message.received",arguments:{},expiresAt:Date.now()+60000,url:"https://example.org"},
   subA: {id:"subA",name:"wechat.message.received",arguments:{chat_id:A},expiresAt:Date.now()+60000,url:"https://example.org"},
 });
 assert.equal(await c.realtimeWanted(), true);
 // Revoke A while keeping B: targeted subA is removed, unscoped subAll remains for B.
 await c.saveSettings({networks:["wechat"],allowedChats:[B]});
 assert.deepEqual(Object.keys(await c.storage.get("eventSubs")), ["subAll"]);
 // Inject a stale pre-revocation item for A while subAll is still active.
 const event = chat_id => ({chat_id,network:"wechat",message_id:"event-"+chat_id,text:"body"});
 assert.equal(await enqueueMessages(c,[event(A),event(B)]),1);
 assert.deepEqual((await c.storage.get("eventQueue")).map(q=>q.data.chat_id),[B]);
 await c.storage.put("eventQueue",[{eventId:"stale",subId:"subAll",name:"wechat.message.received",data:event(A),attempts:0,nextAt:0}]);
 const result=await deliverEvents(c);
 assert.equal(result.delivered,0);
 assert.deepEqual(await c.storage.get("eventQueue"),[]);
 // Clearing all allowed chats also clears remaining unscoped subscriptions and stops realtime polling.
 await c.saveSettings({networks:["wechat"],allowedChats:[]});
 assert.deepEqual(await c.storage.get("eventSubs"), {});
 assert.equal(await c.realtimeWanted(), false);
});
test("owner room selector never leaks metadata on unauthenticated GET or wrong password, and sorts by activity", async () => {
 const c=fixture();
 await c.claim("test-claim-code","test-claim-code","long-test-password");
 for (const res of [
   await route(new Request("https://example.org/setup"),{},c),
   await route(new Request("https://example.org/setup",{method:"POST",body:new URLSearchParams({action:"rooms",setup_password:"wrong-password"})}),{},c),
 ]) {
   const html = await res.text();
   assert.ok(!html.includes("Private"));
   assert.ok(!html.includes("WA Secret"));
   assert.ok(!html.includes(B));
   assert.ok(!html.includes("@owner:beeper.com"));
   assert.ok(!html.includes("WhatsApp（1 个聊天）"));
 }
 const post = await route(new Request("https://example.org/setup",{method:"POST",body:new URLSearchParams({action:"rooms",setup_password:"long-test-password"})}),{},c);
 assert.equal(post.status,200);
 const html = await post.text();
 assert.ok(html.includes("Private"));
 assert.ok(html.includes("已授权给 AI 的对话：0 个"));
 assert.ok(html.includes("该网络当前未启用"));
 assert.ok(html.indexOf("Private") < html.indexOf("Class") && html.indexOf("Class") < html.indexOf("WA Secret"), "rooms sorted by lastTs desc");
});

test("setup clear_subs and logout revoke subscriptions, grants, and cached plaintext", async () => {
 const c = fixture();
 await c.claim("test-claim-code","test-claim-code","long-test-password");
 await c.saveSettings({networks:["wechat"],allowedChats:[A]});
 await c.storage.put("eventSubs",{s:{id:"s",name:"wechat.message.received",arguments:{},expiresAt:Date.now()+60000,url:"https://example.org"}});
 await c.storage.put("eventQueue",[{eventId:"e1",subId:"s",name:"wechat.message.received",data:{chat_id:A},attempts:0,nextAt:0}]);
 await c.storage.put(`recent:${A}`,[{id:"$1",sender:"x",text:"secret"}]);
 const clearRes = await route(new Request("https://example.org/setup",{method:"POST",body:new URLSearchParams({action:"clear_subs",setup_password:"long-test-password"})}),{},c);
 assert.equal(clearRes.status, 200);
 assert.equal(await c.storage.get("eventSubs"), undefined);
 assert.equal(await c.storage.get("eventQueue"), undefined);
 assert.equal(await c.storage.get(`recent:${A}`), undefined);
 assert.deepEqual((await c.settings()).allowedChats, [A]);

 await c.storage.put("downloads", { tok: { chatId: A, messageId: "$1", exp: Date.now() + 60000 } });
 await c.logout();
 assert.deepEqual((await c.settings()).allowedChats, []);
 assert.equal((await c.settings()).allowSend, false);
 assert.equal(await c.storage.get("downloads"), undefined);
});

test("MCP endpoint hides writes, blocks all 5 write tools, sanitizes status, and blocks grant changes", async () => {
 const c=fixture();
 await c.claim("test-claim-code","test-claim-code","long-test-password");
 await c.saveSettings({networks:["wechat"],allowedChats:[A],allowSend:true});
 const tok=await c.mcpToken();
 const rpc=async(method,params={})=>{
   const res=await route(new Request("https://example.org/mcp/"+tok,{method:"POST",body:JSON.stringify({jsonrpc:"2.0",id:1,method,params})}),{},c);
   assert.equal(res.status,200);return await res.json();
 };
 const tools=(await rpc("tools/list")).result.tools.map(t=>t.name);
 assert.deepEqual(tools,["list_chats","get_messages","search_messages","get_attachment","beeper_status"]);

 // beeper_status must never expose account identity or unauthorized chat/network counts.
 const st = (await rpc("tools/call",{name:"beeper_status",arguments:{}})).result.structuredContent;
 assert.deepEqual(Object.keys(st).sort(), [
   "allowedChats", "allowedNetworks", "deviceCrossSigned", "keyBackupConnected", "loggedIn", "realtimeListener", "sendingEnabled",
 ]);
 assert.equal(st.allowedChats, 1);

 // All 5 write tools are refused even for an allowed room.
 for (const [name, args] of [
   ["send_message", { chat_id: A, text: "hi" }],
   ["send_file", { chat_id: A, url: "https://example.org/a.png" }],
   ["react", { chat_id: A, message_id: "$1", emoji: "👍" }],
   ["unsend_message", { chat_id: A, message_id: "$1" }],
   ["mark_read", { chat_id: A }],
 ]) {
   const write = await rpc("tools/call", { name, arguments: args });
   assert.equal(write.result.isError, true, `${name} must fail`);
   assert.match(write.result.content[0].text, /turned off/, `${name} error message`);
 }

 // Legacy read alias also enforces room allowlist without existence oracle.
 await c.storage.put("listenerAt", Date.now());
 const legacyB = await rpc("tools/call", { name: "wechat_get_messages", arguments: { chat_id: B } });
 const legacyC = await rpc("tools/call", { name: "wechat_get_messages", arguments: { chat_id: C } });
 const legacyMissing = await rpc("tools/call", { name: "wechat_get_messages", arguments: { chat_id: MISSING } });
 assert.equal(legacyB.result.isError, true);
 assert.equal(legacyB.result.content[0].text, legacyC.result.content[0].text);
 assert.equal(legacyB.result.content[0].text, legacyMissing.result.content[0].text);

 const unauthorized=await rpc("events/subscribe",{name:"wechat.message.received",arguments:{chat_id:B},delivery:{mode:"webhook",url:"https://example.org/hook",secret:"whsec_"+Buffer.alloc(32,1).toString("base64")}});
 assert.equal(unauthorized.error.code,-32602);
 const attempt=await route(new Request("https://example.org/setup",{method:"POST",body:new URLSearchParams({action:"room_access",chat_id:B,setup_password:tok})}),{},c);
 assert.equal(attempt.status,403);
 assert.deepEqual((await c.settings()).allowedChats,[A]);
});
