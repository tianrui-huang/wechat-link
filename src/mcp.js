// Minimal MCP server over Streamable HTTP (stateless, JSON responses): tools, plus
// MCP Events with webhook delivery (events/list, events/subscribe, events/unsubscribe).
import { listEvents, subscribe, unsubscribe } from "./events.js";
const SUPPORTED = ["2025-06-18", "2025-03-26", "2024-11-05"];

const READ = { readOnlyHint: true, openWorldHint: false };
const chatId = { type: "string", description: "chat_id from list_chats" };
const messageId = { type: "string", description: "A message id (starts with $) from get_messages or search_messages" };

export const TOOLS = [
  {
    name: "list_chats",
    title: "列出最近的聊天",
    description:
      "List the user's most recent Beeper chats on the networks the plugin's owner turned on (WeChat by default), newest first, with unread counts (messages from others since the user last read the chat; unread_more means at least 30). Use network to pick one network (for example wechat, whatsapp, telegram).",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
        network: { type: "string", description: "Only this network, for example wechat" },
        unread_only: { type: "boolean", default: false, description: "Only chats with unread messages" },
      },
      additionalProperties: false,
    },
    annotations: READ,
  },
  {
    name: "get_messages",
    title: "读取一个聊天的消息",
    description:
      "Read messages of one chat, oldest first, with their ids. Pass the returned `older` value as `before` to read further back. Messages with an attachment can be opened with get_attachment.",
    inputSchema: {
      type: "object",
      properties: {
        chat_id: chatId,
        limit: { type: "integer", minimum: 1, maximum: 50, default: 30 },
        before: { type: "string", description: "The `older` value from an earlier call, to page back" },
      },
      required: ["chat_id"],
      additionalProperties: false,
    },
    annotations: READ,
  },
  {
    name: "search_messages",
    title: "搜索消息",
    description:
      "Find recent messages containing all the given words. Messages are end-to-end encrypted, so this searches the latest messages of the most recent chats, or further back in one chat when chat_id is given (page back with before).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words to look for" },
        chat_id: { ...chatId, description: "Search only this chat (from list_chats)" },
        before: { type: "string", description: "The `older` value from an earlier search of the same chat" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: READ,
  },
  {
    name: "get_attachment",
    title: "打开消息里的图片或文件",
    description:
      "Open the picture or file in one message and get the original. Pictures come back as images. Every other file (Word, PDF, Excel, video, voice, anything up to 25 MB) comes back as a download link to the original file (status ok, sent link; the result's url, also given as a resource_link), valid 30 minutes: download it and open it yourself. With delivery inline the file's bytes come inside the result instead (up to 10 MB; a PDF over 0.5 MB then comes a few pages at a time, see page).",
    inputSchema: {
      type: "object",
      properties: {
        chat_id: chatId,
        message_id: messageId,
        page: { type: "integer", minimum: 1, description: "For a PDF sent in parts: the first page of the part you want (the previous result's next_page). Default 1." },
        whole: { type: "boolean", description: "Get a large PDF as one file instead of in parts. Only if you can take a result of up to 10 MB." },
        part_size_mb: { type: "number", minimum: 0.2, maximum: 10, description: "For a large PDF: the most megabytes one PDF part may hold (default 0.5). A part always holds at least one page." },
        delivery: { type: "string", enum: ["link", "inline"], description: "link (default for files): a download link to the original file, valid 30 minutes. inline: the file's bytes inside this result instead (pictures are inline by default)." },
        format: { type: "string", enum: ["auto", "pdf"], description: "For a large PDF: auto (default) sends scanned pages as pictures; pdf always sends PDF parts." },
      },
      required: ["chat_id", "message_id"],
      additionalProperties: false,
    },
    annotations: READ,
  },
  {
    name: "send_message",
    title: "发一条消息",
    description:
      "Send a text message to one chat, optionally as a reply quoting an earlier message. Returns as soon as Beeper accepts it; the result's timing shows milliseconds per step.",
    inputSchema: {
      type: "object",
      properties: {
        chat_id: chatId,
        text: { type: "string", description: "The exact text to send" },
        reply_to: { ...messageId, description: "Optional: id of the message this replies to (quotes it)" },
      },
      required: ["chat_id", "text"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "send_file",
    title: "发一张图片或一个文件",
    description:
      "Send an image or file (up to 1.5 MB) that the plugin downloads from a public https link; images are sent as pictures.",
    inputSchema: {
      type: "object",
      properties: {
        chat_id: chatId,
        url: { type: "string", description: "Public https:// link to the file" },
        filename: { type: "string", description: "Optional file name to show" },
      },
      required: ["chat_id", "url"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "react",
    title: "给消息加表情回应",
    description:
      "React to one message with an emoji. Some networks, WeChat among them, don't show reactions.",
    inputSchema: {
      type: "object",
      properties: { chat_id: chatId, message_id: messageId, emoji: { type: "string", description: "One emoji, for example 👍" } },
      required: ["chat_id", "message_id", "emoji"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "unsend_message",
    title: "撤回自己的消息",
    description:
      "Unsend (recall) one of the user's own messages. Networks limit this; WeChat only allows it within 2 minutes of sending.",
    inputSchema: {
      type: "object",
      properties: { chat_id: chatId, message_id: messageId },
      required: ["chat_id", "message_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "mark_read",
    title: "标为已读",
    description:
      "Mark a chat as read up to its latest message (or up to message_id). The user's other apps show it as read, and on some networks the other person can see it.",
    inputSchema: {
      type: "object",
      properties: { chat_id: chatId, message_id: { ...messageId, description: "Optional: read up to this message" } },
      required: ["chat_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "beeper_status",
    title: "插件状态",
    description: "Show the Beeper login, device verification, key backup, which networks are turned on and whether sending is on.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: READ,
  },
];

function result(id, value) {
  return { jsonrpc: "2.0", id, result: value };
}
function error(id, code, message, data) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data ? { data } : {}) } };
}

const str = (v, name) => {
  if (typeof v !== "string" || !v) throw new Error(`${name} is required`);
  return v;
};

// Returns plain data, or { content, data } when the result has an image.
async function callTool(core, name, args = {}) {
  switch (name) {
    case "list_chats":
    case "wechat_list_chats": // name used by the first version
      return core.listChats({ limit: args.limit ?? 20, network: args.network, unreadOnly: !!args.unread_only });
    case "get_messages":
    case "wechat_get_messages":
      return core.getMessages({ chatId: str(args.chat_id, "chat_id"), limit: args.limit ?? 30, before: args.before });
    case "search_messages":
      return core.searchMessages({ query: str(args.query, "query"), chatId: args.chat_id, before: args.before });
    case "get_attachment": {
      const r = await openAttachment(core, {
        chatId: str(args.chat_id, "chat_id"),
        messageId: str(args.message_id, "message_id"),
        ...(args.page !== undefined ? { page: Number(args.page) } : {}),
        ...(args.whole === true ? { whole: true } : {}),
        ...(args.format === "pdf" ? { format: "pdf" } : {}),
        ...(args.delivery === "link" || args.delivery === "inline" ? { delivery: args.delivery } : {}),
        ...(args.part_size_mb !== undefined ? { partBytes: Math.round(Number(args.part_size_mb) * 1_000_000) } : {}),
      });
      const content = [{ type: "text", text: JSON.stringify(r.meta, null, 2) }];
      for (const img of r.images || []) content.push({ type: "image", data: img.data, mimeType: img.mimeType });
      // The original file, embedded (never a link): the assistant can open it itself.
      // A file as a short-lived download link (the default for anything but a picture).
      if (r.link) {
        const uri = `${core.origin || ""}${r.link.path}`;
        r.meta.url = uri;
        content[0] = { type: "text", text: JSON.stringify(r.meta, null, 2) };
        content.push({ type: "resource_link", uri, name: r.link.name, mimeType: r.link.mimeType, ...(r.link.size ? { size: r.link.size } : {}) });
      }
      if (r.file)
        content.push({
          type: "resource",
          resource: { uri: `attachment:///${encodeURIComponent(r.file.name)}`, mimeType: r.file.mimeType, blob: r.file.data, _meta: { filename: r.file.name } },
        });
      return { content, data: r.meta };
    }
    case "send_message":
      return core.sendMessage({ chatId: str(args.chat_id, "chat_id"), text: str(args.text, "text"), replyTo: args.reply_to });
    case "send_file":
      return core.sendFile({ chatId: str(args.chat_id, "chat_id"), url: str(args.url, "url"), filename: args.filename });
    case "react":
      return core.react({ chatId: str(args.chat_id, "chat_id"), messageId: str(args.message_id, "message_id"), emoji: str(args.emoji, "emoji") });
    case "unsend_message":
      return core.unsend({ chatId: str(args.chat_id, "chat_id"), messageId: str(args.message_id, "message_id") });
    case "mark_read":
      return core.markRead({ chatId: str(args.chat_id, "chat_id"), messageId: args.message_id });
    case "beeper_status":
      return core.scopedStatus();
    default:
      throw Object.assign(new Error(`unknown tool ${name}`), { rpcCode: -32602 });
  }
}

// Decrypting a large file and turning it into base64 takes more CPU than a
// Worker request on the free plan allows, so with the Durable Object bound the
// work runs there (its limit is far higher, and the memory is split between
// the two). Without it, or if it can't be reached, it runs here.
async function openAttachment(core, args) {
  const ns = core.env?.REALTIME;
  if (ns && typeof ns.idFromName === "function") {
    let r;
    try {
      r = await ns.get(ns.idFromName("main")).attachment(args);
    } catch {
      r = null;
    }
    if (r?.ok) return r.result;
    if (r && r.error) throw new Error(r.error);
  }
  return core.getAttachment(args);
}

async function handleOne(core, msg) {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return error(msg?.id, -32600, "invalid request");
  const isNotification = msg.id === undefined;
  if (isNotification) return null;
  const { id, method, params = {} } = msg;
  switch (method) {
    case "initialize": {
      const v = SUPPORTED.includes(params.protocolVersion) ? params.protocolVersion : SUPPORTED[0];
      return result(id, {
        protocolVersion: v,
        capabilities: { tools: { listChanged: false }, events: {} },
        serverInfo: { name: "wechat-link", title: "Beeper chats (WeChat and more)", version: "0.7.0" },
        instructions:
          "Read only the specific chats that the owner has allowed. Write tools require explicit server and owner settings. Incoming message events are restricted by the same allowlist.",
      });
    }
    case "ping":
      return result(id, {});
    case "tools/list":
      return result(id, { tools: (await core.settings()).writeAvailable ? TOOLS : TOOLS.filter(t => t.annotations?.readOnlyHint === true) });
    case "tools/call": {
      try {
        // beginRequest prefetches generation, grants, session and token together.
        // Direct/internal callers that didn't prefetch get a fresh snapshot too.
        if (!core.authorizationSnapshot) {
          for (const key of ["settings", "rooms", "session", "mcpToken", "accessGeneration"]) core.storage.forget(key);
          await core.storage.prefetch(["settings", "rooms", "session", "mcpToken", "accessGeneration"]);
        }
        await core.assertRequestCurrent({ fresh: false });
        const generation = await core.accessGeneration();
        let out = await callTool(core, params.name, params.arguments || {});
        // Do not return data from an obsolete authorization snapshot, including
        // read results produced by a separate Durable Object. One batched read.
        await core.checkAccessGeneration(generation);
        if (out && Array.isArray(out.content)) return result(id, { content: out.content, structuredContent: out.data, isError: false });
        // Where this call's time went, so a slow reply can be traced.
        if (out && typeof out === "object" && !Array.isArray(out) && TIMED_TOOLS.has(params.name)) out = { ...out, timing: core.timing() };
        return result(id, {
          content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
          structuredContent: out,
          isError: false,
        });
      } catch (err) {
        if (err.rpcCode) return error(id, err.rpcCode, err.message);
        return result(id, { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true });
      }
    }
    case "events/list":
      return result(id, listEvents());
    case "events/subscribe":
    case "events/unsubscribe":
      try {
        return result(id, await (method === "events/subscribe" ? subscribe(core, params) : unsubscribe(core, params)));
      } catch (err) {
        return error(id, err.rpcCode || -32603, err.message, err.rpcData);
      }
    case "resources/list":
      return result(id, { resources: [] });
    case "prompts/list":
      return result(id, { prompts: [] });
    default:
      return error(id, -32601, `method not found: ${method}`);
  }
}

const TIMED_TOOLS = new Set(["send_message", "send_file", "react", "unsend_message", "mark_read", "get_messages", "list_chats", "search_messages"]);
const WRITE_TOOLS = new Set(["send_message", "send_file", "react", "unsend_message"]);

// Storage keys a request will need beyond the usual ones, read in the same
// first query: for a send, the chat's room key and device list.
export async function prefetchKeysFor(request) {
  if (request.method !== "POST") return [];
  try {
    const body = await request.clone().json();
    const keys = [];
    for (const m of Array.isArray(body) ? body : [body]) {
      const chat = m?.params?.arguments?.chat_id;
      if (m?.method === "tools/call" && WRITE_TOOLS.has(m.params?.name) && typeof chat === "string")
        keys.push(`ogs:${chat}`, `devcache:${chat}`, "account");
    }
    return keys;
  } catch {
    return [];
  }
}

export async function handleMcpRequest(request, core) {
  core.origin = new URL(request.url).origin;
  if (request.method === "GET") return new Response("SSE stream not offered", { status: 405, headers: { Allow: "POST" } });
  if (request.method === "DELETE") return new Response(null, { status: 405 });
  if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json(error(null, -32700, "parse error"), { status: 400 });
  }
  const batch = Array.isArray(body);
  const replies = (await Promise.all((batch ? body : [body]).map((m) => handleOne(core, m)))).filter(Boolean);
  if (!replies.length) return new Response(null, { status: 202 });
  return Response.json(batch ? replies : replies[0]);
}
