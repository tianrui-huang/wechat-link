// One-time setup page served by the Worker itself. Everything typed here goes
// straight to the user's own Worker; nothing is shown back.
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export function setupPage({ status, message, error, claimed = true, claimReady = true, claimCode = "", connectorUrl }) {
  const st = status || {};
  const row = (ok, label) => `<li>${ok ? "✅" : "⬜"} ${esc(label)}</li>`;
  const pw = `<label>设置密码<input name="setup_password" type="password" autocomplete="current-password" required></label>`;
  if (!claimed) {
    return page(`<h1>微信 MCP 插件：第一次设置</h1>
${error ? `<p class="err">${esc(error)}</p>` : ""}
${claimReady ? "" : `<p class="err">这个 Worker 还没有设置认领码。请在 Cloudflare 后台打开这个 Worker → Settings → Variables and Secrets，加一个类型为 Secret、名字叫 CLAIM_CODE 的值（至少 12 位字母或数字），保存后刷新本页。</p>`}
<form method="post"><input type="hidden" name="action" value="claim">
<p>先给这个插件设一个只有你知道的设置密码（至少 10 位）。以后每一步都要用它。</p>
<label>认领码（部署时设置的 CLAIM_CODE）<input name="claim" type="password" autocomplete="off" value="${esc(claimCode)}" required></label>
<label>新的设置密码<input name="new_password" type="password" autocomplete="new-password" minlength="10" required></label>
<label>再输一次<input name="new_password2" type="password" autocomplete="new-password" minlength="10" required></label>
<button>设好密码</button></form>`);
  }
  return page(`${message ? `<p class="msg">${esc(message)}</p>` : ""}${error ? `<p class="err">${esc(error)}</p>` : ""}
${connectorUrl ? `<div class="msg"><p>把下面这个地址填到 AI 助手的自定义 MCP 连接器里（Claude、ChatGPT 的填法见 README，不用填 OAuth）。它就是读写你聊天的钥匙，不要发给别人：</p><p><code>${esc(connectorUrl)}</code></p></div>` : ""}
${FORMS(st, pw, row)}`);
}

function page(body) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>微信 MCP 插件设置</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;max-width:640px;margin:2rem auto;padding:0 1rem;color:#222}
form{border:1px solid #ddd;border-radius:10px;padding:1rem;margin:1rem 0}
label{display:block;margin:.5rem 0}input{display:block;width:100%;padding:.5rem;margin-top:.25rem;box-sizing:border-box}
button{padding:.5rem 1rem;margin-top:.5rem}.msg{background:#eef8ee;padding:.75rem;border-radius:8px}.err{background:#fdecec;padding:.75rem;border-radius:8px}
label.row{display:flex;gap:.5rem;align-items:center}label.row input{display:inline;width:auto;margin:0}small{color:#666}code{word-break:break-all;user-select:all;background:#fff;padding:.25rem}
</style></head><body>
${body}
</body></html>`;
}

const NET_NAMES = { wechat: "微信", whatsapp: "WhatsApp", telegram: "Telegram", signal: "Signal", imessage: "iMessage", instagram: "Instagram", facebook: "Messenger", gmessages: "Google Messages", discord: "Discord", slack: "Slack", linkedin: "LinkedIn", twitter: "X", beeper: "Beeper 自带聊天" };
export const netLabel = (n) => NET_NAMES[n] || n;

function settingsForm(st, pw) {
  const allowed = st.allowedNetworks || ["wechat"];
  const all = allowed.includes("*");
  const seen = (st.networksSeen || []).map((n) => n.network);
  const nets = [...new Set(["wechat", ...seen, ...allowed.filter((n) => n !== "*")])];
  const boxes = nets
    .map((n) => {
      const count = (st.networksSeen || []).find((x) => x.network === n)?.chats ?? 0;
      return `<label class="row"><input type="checkbox" name="network" value="${esc(n)}"${all || allowed.includes(n) ? " checked" : ""}> ${esc(netLabel(n))}（${esc(count)} 个聊天）</label>`;
    })
    .join("\n");
  return `<form method="post"><input type="hidden" name="action" value="settings">
<h2>第 5 步：选网络，决定能不能发送</h2>${pw}
<p>助手能看到哪些网络的聊天：</p>
${boxes}
<label class="row"><input type="checkbox" name="network" value="*"${all ? " checked" : ""}> 全部网络（包括以后新加的）</label>
${st.writeAvailable ? `<label class="row"><input type="checkbox" name="allow_send" value="1"${st.sendingEnabled ? " checked" : ""}> 允许助手用你的名义发消息、发图片、加表情回应、撤回和标已读</label>` : "<p>只读部署：写操作已在服务器端禁用。</p>"}
<label class="row"><input type="checkbox" name="event_text" value="1"${st.eventText !== false ? " checked" : ""}> 新消息通知里直接带上发信人和消息内容（助手不用再读一遍聊天，回复更快）</label>
<label class="row">通知里附带前面几句：<select name="event_context">${[0, 3, 5, 10]
    .map((n) => `<option value="${n}"${(st.eventContext ?? 5) === n ? " selected" : ""}>${n} 句</option>`)
    .join("")}</select></label>
<button>保存</button></form>`;
}

function FORMS(st, pw, row) {
  return `<h1>Beeper 聊天插件设置（微信等）</h1>
<h2>当前状态</h2><ul>
${row(st.loggedIn, `已登录 Beeper${st.userId ? "：" + st.userId : ""}`)}
${row(st.deviceCrossSigned, "这台设备已用恢复码验证")}
${row(st.keyBackupConnected, "已连上密钥备份（能读以前的消息）")}
<li>已知聊天：${esc(st.knownChats ?? 0)}，其中微信：${esc(st.knownWechatChats ?? 0)}</li>
<li>助手能用的网络：${esc((st.allowedNetworks || ["wechat"]).map((n) => (n === "*" ? "全部" : netLabel(n))).join("、"))}</li>
${row(st.sendingEnabled, st.sendingEnabled ? "已允许发送（发消息、回应、撤回、标已读）" : "还没允许发送（现在只能读）")}
<li>新消息通知：${(st.eventSubscriptions || []).length ? esc(st.eventSubscriptions.map((x) => x.host + "（" + x.name + "）").join("、")) + `，待发 ${esc(st.eventsWaiting ?? 0)} 条` : "没有助手订阅"}；${st.realtimeListener ? "即时通知已开（几秒内发出）" : "即时通知没开（每分钟发一次）"}</li>
</ul>

<form method="post"><input type="hidden" name="action" value="email">
<h2>第 1 步：发登录验证码</h2>${pw}
<label>Beeper 账号邮箱<input name="email" type="email" autocomplete="email" required></label>
<button>发送验证码到邮箱</button></form>

<form method="post"><input type="hidden" name="action" value="code">
<h2>第 2 步：填验证码</h2>${pw}
<label>邮件里的验证码<input name="code" inputmode="numeric" autocomplete="one-time-code" required></label>
<button>登录</button>
<small>登录后 Beeper 会多出一个名为“wechat-link (Cloudflare Worker)”的设备。</small></form>

<form method="post"><input type="hidden" name="action" value="recovery">
<h2>第 3 步：用恢复码验证这台设备</h2>${pw}
<label>Beeper 恢复码（Recovery Code）<input name="recovery" type="password" autocomplete="off" required></label>
<button>验证设备并连上密钥备份</button>
<small>恢复码只在这一步用来解开签名密钥和备份密钥，不会被保存。</small></form>

<form method="post"><input type="hidden" name="action" value="connector">
<h2>第 4 步：拿插件地址</h2>${pw}<button>显示插件地址</button></form>

${settingsForm(st, pw)}

<form method="post"><input type="hidden" name="action" value="rooms">
<h2>对话权限白名单（默认拒绝）</h2>${pw}
<p>先登录并同步一次，再点击查看对话清单。仅选中的对话可用于 MCP 查询、附件和消息推送。</p>
<button>查看并选择对话</button></form>
${Array.isArray(st.ownerRooms) ? `<form method="post"><input type="hidden" name="action" value="room_access">${pw}
<h3>授权对话</h3>
${st.ownerRooms.map(r => `<label class="row"><input type="checkbox" name="chat_id" value="${esc(r.id)}"${(st.allowedChats || []).includes(r.id) ? " checked" : ""}> ${esc(r.name)} (${esc(netLabel(r.network))}) <small>${esc(r.id)}</small></label>`).join("")}
<button>保存白名单</button></form>` : ""}

<form method="post"><input type="hidden" name="action" value="sync">
<h2>测试：同步一次</h2>${pw}<button>同步</button></form>

<form method="post"><input type="hidden" name="action" value="logout">
<h2>退出并清空</h2>${pw}<button>退出登录并删除这台设备的密钥</button></form>`;
}
