// Request routing shared by both deployments (Durable Object and D1).
import { handleMcpRequest, prefetchKeysFor } from "./mcp.js";
import { claimCodeUsable } from "./core.js";
import { setupPage, netLabel } from "./setup.js";
import { timingSafeEqual } from "./util.js";

const HTML_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex",
};

const FILE_HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex", "X-Content-Type-Options": "nosniff" };

async function serveDownload(env, core, token) {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return { status: 404 };
  const ns = env?.REALTIME;
  if (ns && typeof ns.idFromName === "function") {
    let r;
    try {
      r = await ns.get(ns.idFromName("main")).download(token);
    } catch {
      r = null;
    }
    if (r?.ok) return r.result;
  }
  await core.beginRequest();
  return core.download(token);
}

export async function route(request, env, core, { claimCode } = {}) {
  const url = new URL(request.url);
  const parts = url.pathname.split("/").filter(Boolean);

  if (parts[0] === "setup" && parts.length === 1) return handleSetup(request, core, url, claimCode);

  if (parts[0] === "mcp" && parts.length <= 2) {
    await core.beginRequest(await prefetchKeysFor(request));
    const token = await core.mcpToken();
    if (!token) return new Response("Open /setup first.", { status: 503 });
    const header = request.headers.get("Authorization") || "";
    const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
    const ok = timingSafeEqual(bearer, token) || (parts[1] !== undefined && timingSafeEqual(parts[1], token));
    if (!ok) return new Response("unauthorized", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
    core.requestToken = token;
    return handleMcpRequest(request, core);
  }

  // A file behind a short-lived download link from get_attachment.
  if (parts[0] === "files" && parts.length >= 2 && (request.method === "GET" || request.method === "HEAD")) {
    const r = await serveDownload(env, core, parts[1]);
    if (r.status) return new Response(r.status === 404 ? "This link has expired or is unknown." : "This file is too large.", { status: r.status, headers: FILE_HEADERS });
    const headers = {
      ...FILE_HEADERS,
      "Content-Type": r.mimeType || "application/octet-stream",
      "Content-Length": String(r.bytes.length),
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(r.name || "attachment")}`,
    };
    return new Response(request.method === "HEAD" ? null : r.bytes, { headers });
  }

  if (url.pathname === "/internal-sync" && request.headers.get("X-Internal") === "1" && url.hostname === "internal") {
    return Response.json(await core.cronTick());
  }
  if (url.pathname === "/") return new Response("wechat-link is running.", { headers: { "Content-Type": "text/plain" } });
  return new Response("not found", { status: 404 });
}

async function handleSetup(request, core, url, claimCode) {
  const html = (opts, status = 200) => new Response(setupPage(opts), { status, headers: HTML_HEADERS });
  const claimed = await core.isClaimed();

  if (request.method === "GET") {
    if (!claimed) return html({ claimed: false, claimReady: claimCodeUsable(claimCode), claimCode: url.searchParams.get("claim") || "" });
    return html({ status: {}, authenticated: false });
  }
  if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
  const form = await request.formData();

  if (!claimed) {
    try {
      if (form.get("new_password") !== form.get("new_password2")) throw new Error("两次输入的密码不一样");
      await core.claim(form.get("claim"), claimCode, String(form.get("new_password") || ""));
      return html({ status: await core.status(), authenticated: true, message: "设置密码已设好。下面按第 1 到第 5 步走。" });
    } catch (err) {
      return html({ claimed: false, claimReady: claimCodeUsable(claimCode), claimCode: String(form.get("claim") || ""), error: err.message }, 400);
    }
  }

  const gate = await core.setupGate(await core.checkSetupPassword(form.get("setup_password")));
  if (!gate.ok)
    return html({ status: {}, authenticated: false, error: gate.locked ? "密码错误次数太多，已锁定 1 小时。" : "设置密码不对。" }, 403);

  try {
    let message;
    let connectorUrl;
    switch (form.get("action")) {
      case "email":
        await core.loginStart(String(form.get("email") || "").trim());
        message = "验证码已发到你的邮箱，填到第 2 步。";
        break;
      case "code": {
        const r = await core.loginCode(form.get("code"));
        message = `已登录 ${r.userId}，设备 ID ${r.deviceId}。下一步用恢复码验证这台设备。`;
        break;
      }
      case "recovery": {
        const r = await core.useRecoveryCode(String(form.get("recovery") || ""));
        message = `设备验证：${r.crossSigned ? "完成" : "没找到交叉签名密钥"}；密钥备份：${r.keyBackup ? "已连上" : "没找到"}。`;
        break;
      }
      case "connector":
        connectorUrl = `${url.origin}/mcp/${await core.mcpToken()}`;
        break;
      case "rooms":
        message = "请勾选要授权给 AI 的对话（不勾选即拒绝）。";
        break;
      case "room_access": {
        const chosen = form.getAll("chat_id").map(String);
        await core.locked(async () => {
          const known = new Set((await core.ownerRooms()).map(r => r.id));
          if (chosen.some(id => !known.has(id))) throw new Error("包含未知对话，未修改授权");
          await core.saveSettings({ allowedChats: chosen });
        });
        message = `已保存 ${chosen.length} 个对话的白名单。未选择的对话拒绝访问。`;
        break;
      }
      case "rotate_token":
        await core.locked(() => core.rotateMcpToken());
        connectorUrl = `${url.origin}/mcp/${await core.mcpToken()}`;
        message = "已更换 MCP 密钥，旧连接地址、订阅、下载链接及回调授权已撤销。";
        break;
      case "callbacks":
        message = "请确认完整回调地址确实属于你使用的助手，再批准。";
        break;
      case "approve_callback":
        await core.locked(() => core.approveCallback(form.get("callback_url")));
        message = "已授权回调接收方，请在助手中重试订阅。";
        break;
      case "revoke_callback":
        await core.locked(() => core.revokeCallback(form.get("callback_url")));
        message = "已撤销回调接收方及其订阅。";
        break;
      case "clear_subs":
        await core.locked(() => core.clearEventSubscriptions());
        message = "已清空所有新消息订阅和待发队列。";
        break;
      case "settings": {
        const nets = form.getAll("network").map(String);
        if (!nets.length) throw new Error("至少选一个网络");
        const st = await core.locked(() => core.saveSettings({
          networks: nets.includes("*") ? ["*"] : nets,
          allowSend: form.get("allow_send") === "1",
          eventText: form.get("event_text") === "1",
          eventContext: form.get("event_context") ?? undefined,
        }));
        message = `已保存：能用的网络 ${st.networks.includes("*") ? "全部" : st.networks.map(netLabel).join("、")}；发送${st.allowSend ? "已允许" : "未允许（只能读）"}；通知${st.eventText ? `带消息内容和前 ${st.eventContext} 句` : "只带编号"}。`;
        break;
      }
      case "sync": {
        const r = await core.sync();
        message = `同步完成，已知 ${r.rooms} 个聊天，本次收到 ${r.keyEvents.length} 条密钥消息。`;
        break;
      }
      case "logout":
        await core.logout();
        message = "已退出并清空。";
        break;
      default:
        throw new Error("unknown action");
    }
    const status = await core.status();
    if (form.get("action") === "rooms" || form.get("action") === "room_access") {
      status.ownerRooms = await core.ownerRooms();
      status.allowedChats = (await core.settings()).allowedChats;
    }
    if (["callbacks", "approve_callback", "revoke_callback"].includes(form.get("action"))) status.callbacks = await core.ownerCallbacks();
    return html({ status, authenticated: true, message, connectorUrl });
  } catch (err) {
    return html({ status: await core.status(), authenticated: true, error: err.message }, 400);
  }
}
