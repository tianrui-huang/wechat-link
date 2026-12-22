import test from "node:test";
import assert from "node:assert/strict";
import { BeeperCore } from "../src/core.js";
import { enqueueMessages, deliverEvents } from "../src/events.js";
import { route } from "../src/http.js";
const A = "!class:example.org", B = "!private:example.org";
function fixture() {
  const map = new Map([["rooms", {
    [A]: { id:A, network:"wechat", name:"Class" }, [B]: { id:B, network:"wechat", name:"Private" }
  }]]);
  const storage = {
    async get(k) { return structuredClone(map.get(k)); },
    async put(k,v) { map.set(k,structuredClone(v)); },
    async delete(k) { map.delete(k); },
    async list({prefix=""}={}) { return new Map([...map].filter(([k])=>k.startsWith(prefix))); }
  };
  return new BeeperCore({ storage, env:{} });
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
test("unapproved event data cannot enter queue or survive retry", async () => {
 const c = fixture();
 await c.saveSettings({networks:["wechat"],allowedChats:[A]});
 await c.storage.put("eventSubs",{s:{id:"s",name:"wechat.message.received",arguments:{},expiresAt:Date.now()+60000,url:"https://example.org"}});
 const event = chat_id => ({chat_id,network:"wechat",message_id:"event-"+chat_id,text:"body"});
 assert.equal(await enqueueMessages(c,[event(A),event(B)]),1);
 assert.deepEqual((await c.storage.get("eventQueue")).map(q=>q.data.chat_id),[A]);
 await c.saveSettings({networks:["wechat"],allowedChats:[]});
 // Inject a stale pre-revocation item as if a sender had already claimed it.
 await c.storage.put("eventQueue",[{eventId:"stale",subId:"s",name:"wechat.message.received",data:event(A),attempts:0,nextAt:0}]);
 const result=await deliverEvents(c);
 assert.equal(result.delivered,0);
 assert.deepEqual(await c.storage.get("eventQueue"),[]);
});
test("owner room selector never leaks room names on unauthenticated GET", async () => {
 const c=fixture();
 await c.claim("test-claim-code","test-claim-code","long-test-password");
 const get = await route(new Request("https://example.org/setup"),{},c);
 const html = await get.text();
 assert.ok(!html.includes("Private"));
 assert.ok(!html.includes(B));
 const post = await route(new Request("https://example.org/setup",{method:"POST",body:new URLSearchParams({action:"rooms",setup_password:"long-test-password"})}),{},c);
 assert.equal(post.status,200);
 assert.ok((await post.text()).includes("Private"));
});

test("MCP endpoint does not advertise writes or permit changing a grant", async () => {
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
 const write=await rpc("tools/call",{name:"mark_read",arguments:{chat_id:A}});
 assert.equal(write.result.isError,true);
 const unauthorized=await rpc("events/subscribe",{name:"wechat.message.received",arguments:{chat_id:B},delivery:{mode:"webhook",url:"https://example.org/hook",secret:"whsec_"+Buffer.alloc(32,1).toString("base64")}});
 assert.equal(unauthorized.error.code,-32602);
 const attempt=await route(new Request("https://example.org/setup",{method:"POST",body:new URLSearchParams({action:"room_access",chat_id:B,setup_password:tok})}),{},c);
 assert.equal(attempt.status,403);
 assert.deepEqual((await c.settings()).allowedChats,[A]);
});
