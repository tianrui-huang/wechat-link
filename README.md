# wechat-link

把 Beeper 里的微信（以及 WhatsApp、Telegram 等其他聊天）接给 Claude、ChatGPT 等 AI 助手。插件是一个远程 MCP 服务器，跑在你自己的 Cloudflare Workers 免费账号上：不用租服务器，也不用电脑一直开着。

> **单群权限隔离版（room-allowlist）**：本版默认禁止所有聊天读取及所有写操作。请部署本分支，不要使用原项目的一键部署链接或原版发布包。以下保留原项目的说明作为参考，权限以本节为准。
>
> 1. 使用本分支的代码运行 `npm run setup`，完成原有 Beeper 登录、验证及同步。
> 2. 在 `/setup` 输入管理密码，点“查看并选择对话”，只勾选你愿意授权的群，再输入管理密码保存。未选任何对话时没有聊天访问权限。
> 3. 选择的网络和对话白名单必须同时满足；聊天列表、读取、搜索、附件下载、事件推送（包括重试）都受限制。无需靠提示词维持隔离。
> 4. 本版默认不暴露或执行写操作；只有 Worker 所有者主动设置 `ALLOW_MCP_WRITE=1` 且在设置页开启发送时才允许（此方案无需开启）。
>
> **边界：**Beeper Cloud 及 Worker 仍作为整个账号的设备，同步账号元数据与加密密钥；白名单限制的是 MCP 能读取的内容，不是 Beeper 上游账号级授权。已传出的信息无法撤回。请先在测试账号验证，不要直接接入主账号。

English: [README.en.md](README.en.md) · 许可证：[MIT](LICENSE)

> 这是个人开源项目，和 Beeper、腾讯、Anthropic、OpenAI 都没有关系。它通过非官方方式登录 Beeper，请先读完“使用前请了解的风险”。

## 能做什么

接上以后，助手可以：

- **读：**列出最近的聊天和未读数，读某个聊天的消息并往前翻页，在最近的消息里搜关键词，打开图片、表情和小文件。
- **写**（要在设置页里打开“允许发送”）：发文字（可以引用回复）、发图片或文件、加表情回应、撤回自己的消息、标为已读。
- **收新消息通知：**支持 MCP Events 的助手可以订阅新消息。有人给你发消息时，插件按 Standard Webhooks 签名推给助手，通知里带发信人、正文和前几句上下文，助手可以直接回复。
- **即时通知：**用命令行或一键按钮部署时，会额外启用一个常驻的监听器，新消息几秒内就推出去；只在网页上粘贴代码部署时，每分钟推一次。

默认只开微信。设置页里可以勾选 Beeper 已经接上的其他网络。

## 工作原理

```mermaid
flowchart LR
  WX[微信] <--> Bridge[Beeper 的微信桥]
  Bridge <--> BC[Beeper Cloud<br/>Matrix 服务器，端到端加密]
  BC <--> W[你的 Cloudflare Worker<br/>本插件：MCP + 加解密]
  W --- D1[(D1 数据库<br/>登录状态、密钥、设置)]
  W --- RT[RealtimeSync<br/>即时通知监听器]
  W <-->|MCP| AI[Claude / ChatGPT / 其他助手]
  W -->|新消息 webhook| AI
```

- 微信和 Beeper 之间的连接由 Beeper 负责，插件不直接连微信。
- 插件以“一台新设备”的身份登录你的 Beeper 账号，用你的恢复码验证自己，然后像 Beeper 客户端一样收发端到端加密的消息。
- 加解密用 Cloudflare 自带的 WebCrypto，加上一份自己写的 Olm/Megolm 实现，这样才能放进免费版每次请求约 10 毫秒的 CPU 限额。
- 所有状态存在你自己 Cloudflare 账号里的 D1 数据库中。

## 使用前请了解的风险

- **非官方用法：**登录用的是 Beeper 开源命令行工具 `bbctl` 同款的邮箱验证码接口，没有公开文档，Beeper 随时可能改动，到时插件会失效。
- **账号风险：**消息经 Beeper 转发，和你在 Beeper 里手动发一样。但短时间大量发送、让助手自动回复陌生人，都可能触发微信风控，严重时账号会被限制。**建议用一个不重要的备用微信号。**
- **钥匙在你的 Cloudflare 里：**Beeper 登录令牌、这台设备的加密密钥和密钥备份的解密钥匙都存在 D1 里。能登录你 Cloudflare 账号的人就能读你的消息，请给 Cloudflare 账号开两步验证。
- **插件地址就是钥匙：**连接地址里带着一串 64 位随机口令，谁拿到谁就能读你的消息；开了发送后还能用你的名义发。不要截图发给别人，也不要贴进公开的地方。泄露后立即在设置页选择「更换 MCP 密钥」，旧地址、订阅、回调授权与下载链接将失效；不用退出 Beeper。退出登录也会轮换密钥。已经送出的数据或已发起的网络请求无法撤回。
- **别人的隐私：**群聊和私聊里是别人写的内容。接入 AI 助手、开启自动回复前，想一想对方是否愿意；不要把别人的消息用于他们不知道的用途。
- **原型代码：**加密部分在测试里逐项对照了 Matrix 官方的 libolm，但没有经过第三方安全审计。

## 准备

1. **Beeper 账号，并已在 Beeper 里接上微信。**在 Beeper 应用里能正常收发微信消息再继续。
2. **Beeper 恢复码（Recovery Code）。**设置 Beeper 时让你保存过；找不到的话，可以在 Beeper 的安全设置里重新生成。
3. **Cloudflare 免费账号。**到 dash.cloudflare.com 注册，没有的话部署时再注册也行。
4. 用命令行部署时，还需要 **Node.js 20 或更新版本**（只在部署时用）和 git（或者直接下载仓库的 zip）。

## 部署（三选一）

### 交给本地 AI 助手部署（最省事）

把下面这段提示词整段复制给电脑上能运行命令的 AI 助手（如 Codex、Claude Code）。它会照方法二帮你部署；Cloudflare 登录和授权由你在浏览器里完成。

```text
请帮我在这台电脑上部署开源项目 wechat-link 的单群权限隔离分支（room-allowlist）：https://github.com/tianrui-huang/wechat-link （分支：room-allowlist）。先读仓库 README 的「部署」一节，按「方法二：命令行脚本」做；务必确认已切换到 room-allowlist 分支再部署，不要使用上游 main。README 没写到的情况你自己判断，做不了再问我。

1. 检查 Node.js（20 或更新）和 git，没有就帮我装。把仓库克隆到一个新文件夹，进入文件夹后切换到 room-allowlist 分支（git switch room-allowlist），再运行 npm install。
2. 部署前先查我的 Cloudflare 账号里有没有叫 wechat-link 的 Worker。如果还没授权，先按第 3 步的登录说明完成授权，再回来检查。有同名 Worker 的话停下问我：更新它，还是换个名字（npm run setup -- <Worker 名> <数据库名>）。
3. 确认部署目标后，运行 npm run setup（换名时带上两个名字）。登录 Cloudflare 时：
   - 我没有账号，就打开 https://dash.cloudflare.com/sign-up 让我自己注册，我说好了再继续。
   - 浏览器打开授权页时，提醒我点 Allow。
   - 终端如果显示一个设备授权码和 https://dash.cloudflare.com/oauth2/device/verify 地址，把码和地址告诉我，等我在浏览器里输入并批准后再继续。
   - 账号密码和邮箱验证码由我在浏览器里输入，不要向我要，也不要替我输入。
4. 部署成功后，把终端最后打印的、带 ?claim= 参数的完整设置页链接给我，并在浏览器里打开。之后 Beeper 登录、验证码和恢复码都由我在设置页上填，你的任务到此结束。
5. 出错时告诉我报错原文和你试过的办法。在中国大陆连不上 Cloudflare 或 npm 时，先问我有没有代理，再让终端走代理。

设置页链接、认领码和之后的插件地址不要发到任何别的地方，也不要提交或上传文件。
```

三种方式部署出来的插件功能一样，区别在要装什么、有没有即时通知、以后怎么更新：

| | 方法一：一键按钮 | 方法二：命令行脚本 | 方法三：只用浏览器 |
| --- | --- | --- | --- |
| 适合谁 | 只想用、不想装东西 | 想改代码、或已用方法三想升级 | 没有 GitHub 账号，或只想先试试 |
| 需要准备 | Cloudflare 账号 + GitHub（或 GitLab）账号 | Cloudflare 账号 + 电脑上的 Node.js 20+ | 只要 Cloudflare 账号（另需一个 `worker.js` 文件） |
| 即时通知（几秒内） | 有 | 有 | 没有，每分钟一次 |
| 数据库和认领码 | 自动建库；认领码在部署页面上填 | 自动建库；认领码自动生成 | 都要在网页后台手动加 |
| 以后怎么更新 | 在你 GitHub 上那份仓库里同步本仓库的新版本，Cloudflare 自动重新部署 | `git pull` 后再运行 `npm run setup` | 在网页编辑器里换成新的 `worker.js` |
| 大约用时 | 5 分钟 | 5～10 分钟 | 10～15 分钟 |

- **方法一**把本仓库复制一份到你自己的 GitHub，并让 Cloudflare 和它关联：以后你那份仓库一有改动，Cloudflare 就自动重新部署。全程在浏览器里完成。
- **方法二**在你自己的电脑上用 Cloudflare 官方工具 wrangler 部署，脚本把建库、部署、生成认领码串成一条命令。改了代码再跑一次就更新了。
- **方法三**把整个插件打成一个文件，粘贴到 Cloudflare 网页编辑器里。网页编辑器加不了即时通知需要的 Durable Object，所以只能靠每分钟一次的定时任务；以后想升级到即时通知，跑一次方法二即可，登录状态不丢。

### 方法一：Deploy to Cloudflare 按钮（最省事）

1. 点上面的 **Deploy to Cloudflare** 按钮，用 Cloudflare 账号登录。
2. 它会让你连 GitHub 或 GitLab，把仓库复制一份到你的账号下，再自动创建 Worker、D1 数据库和即时通知监听器。
3. 页面会让你填 **CLAIM_CODE**（认领码）：自己想一串至少 12 位、只含字母数字的随机字符，记下来。
4. 等部署完成，记下 Worker 的地址（形如 `https://wechat-link.<你的子域名>.workers.dev`），去“第一次设置”。

### 方法二：命令行一键脚本（适合想自己改代码的人）

```bash
git clone https://github.com/tianrui-huang/wechat-link.git
cd wechat-link
git switch room-allowlist
npm install
npm run setup
```

脚本会：

1. 打开浏览器让你登录 Cloudflare（点 Allow）。有的环境不会自动打开浏览器，而是在终端显示一个设备授权码，这时打开 [Cloudflare 设备授权页](https://dash.cloudflare.com/oauth2/device/verify)，输入这个码并批准；
2. 找到或新建名为 `wechat-link` 的 D1 数据库；
3. 部署 Worker（含即时通知）；
4. 生成一个随机认领码，设成 Worker 的密钥；
5. 打印一个带认领码的设置页地址，直接打开就能进入第一次设置。

已经部署过（包括用方法三在网页上粘贴过代码）也可以运行，它会沿用原来的数据库，登录状态不丢。已经有旧部署的话，不要用新的默认名覆盖目标：`npm run setup -- <Worker 名> <数据库名>`。

想手动来也行：`npx wrangler login`，`npx wrangler deploy`（第一次部署会自动创建 D1 数据库），再 `npx wrangler secret put CLAIM_CODE` 填认领码。

### 方法三：只用浏览器（不装任何东西，但没有即时通知）

1. 拿到本分支构建的单文件版 `worker.js`：在装了 Node 的电脑上克隆本仓库并切换到 `room-allowlist` 分支后，运行 `npm install && npm run build:worker`，得到 `dist/worker.js`（**不要**下载上游仓库的 Releases，上游发布包不含单群白名单）。
2. 登录 dash.cloudflare.com，**建数据库：**Storage & databases → D1 → Create，名字填 `wechat-link`。
3. **建 Worker：**Workers & Pages → Create → Hello World 模板，名字填 `wechat-link`，点 Deploy。
4. **换代码：**在 Worker 页面点 Edit code，把左边 `worker.js` 的内容整个换成第 1 步的文件，点 Deploy。
5. **绑数据库：**Settings → Bindings → Add → D1 database，变量名必须是 `DB`，选第 2 步的数据库。
6. **加认领码：**Settings → Variables and Secrets → Add，类型选 Secret，名字 `CLAIM_CODE`，值是你自己想的至少 12 位随机字母数字。
7. **定时同步：**Settings → Trigger events → Add → Cron triggers，填 `* * * * *`（每分钟一次）。

以后想要即时通知，在电脑上跑一次方法二的 `npm run setup` 即可，数据不丢。

## 第一次设置（在你自己的 Worker 页面上完成）

打开 `https://<你的 Worker 地址>/setup`（方法二打印的链接已经带上认领码）。

先**认领**：填认领码，再设一个至少 10 位的设置密码。设好后认领码就作废了，所以部署完请尽快做这一步。之后页面上的每一步都要填设置密码。

1. **发登录验证码：**填 Beeper 账号邮箱，Beeper 会发一封登录验证码邮件。
2. **填验证码：**登录成功后，Beeper 的设备列表里会多一台 “wechat-link (Cloudflare Worker)”。
3. **用恢复码验证这台设备：**用来验证这台新设备（这样微信桥才会把新消息的密钥发给它），并连上密钥备份（这样能读以前的消息）。恢复码用完即丢，不会保存。
4. **拿插件地址：**复制形如 `https://<你的地址>/mcp/<64 位随机字符>` 的地址。
5. **选网络，决定能不能发送：**默认只开微信、只能读。想让助手发消息，勾“允许发送”；还可以设置新消息通知里带不带正文、带前面几句。

验证码、恢复码和密码都只在这个页面里填，不要发到任何聊天里。

## 接到 AI 助手

### Claude

在 Claude 里打开 **Customize → Connectors**，点 **+ Add → Add custom connector**，填第 4 步的插件地址，认证选无（不用 OAuth）。免费版可以加一个自定义连接器。加好后问“看看最近的微信消息”试试。

### ChatGPT

打开 ChatGPT 的插件页面，点加号，选 **Add custom MCP server**，Server URL 填插件地址，认证选 **No authentication**，确认风险提示后创建并安装。具体菜单名称以 ChatGPT 当前界面为准；有的账号要先在设置里打开开发者模式。ChatGPT 默认会在每次“写”操作（如发消息）前让你确认。

### 其他助手

任何支持远程 MCP（Streamable HTTP）的客户端都能用同一个地址。支持自定义请求头的客户端，也可以用 `https://<你的地址>/mcp` 加 `Authorization: Bearer <口令>`。

## 让助手订阅新消息

接入插件并确认能读取微信消息后，把下面这段发给助手。首次订阅的完整回调地址默认不被信任：插件不会向其发送验证请求。输入管理密码在 /setup 的「查看回调授权」核实待审批地址确实属于你的助手，批准该完整地址后让助手重试订阅。不要盲批未知回调。若平台换了地址，需要再次授权。旧版已有订阅也需要重新批准和订阅。撤销回调会同时取消它的订阅。当前客户端和会话需要支持 [MCP Events](https://developers.openai.com/plugins/build/mcp-events)；能调用 `get_messages` 并不代表能订阅。

```text
请使用你所在平台的原生 MCP Events 机制，订阅 wechat-link MCP 插件的 wechat.message.received 事件（events/subscribe）。用平台生成的 Webhook 回调地址和签名密钥，不要自行填写，也不要用轮询代替。订阅默认 7 天到期；以接口返回的 refreshBefore 为准，在平台支持的情况下于到期前自动续订。如果当前会话不支持订阅或续订，请说明限制；订阅成功后告诉我有效期。
收到通知时，如果 text_status 是 "ok"，直接用通知里的 text、sender 和 context 理解对话并按我的规则处理，不要再调用 get_messages。
只有 text_status 是 "undecryptable" 或 "omitted" 时，才用 get_messages 读取对应聊天，按通知里的 message_id 找到这条消息。
如果我的规则允许发送回复，且需要引用对方那条消息，把通知里的 message_id 作为 reply_to。
```

### 新消息通知


- 插件提供两个事件：`message.received`（所有开启的网络，可按 `network` 或 `chat_id` 过滤）和 `wechat.message.received`（只有微信）。
- 助手调用 `events/subscribe`，交给插件一个回调地址和以 `whsec_` 开头的签名密钥。在所有者批准完整地址后，插件才发验证请求，随后签名推送。失败会按 1、2、4… 分钟重试最多 8 次；返回 410 表示助手不要了，插件就删除订阅。订阅默认 7 天到期，助手应在到期前续订。当前同步和队列存在上限，断线期间或突发大量消息时可能遗漏通知，不是保证无遗漏的消息归档服务。
- 通知内容：`chat_id`、`chat_name`、`message_id`、`network`、`timestamp`、`sender`、`sender_id`、`text`、`text_status`、`context`（前几句，最多 10 句）。
- 你自己发的消息、表情回应、编辑和桥机器人的提示不会触发通知。

## 即时通知和免费额度

方法一、方法二会部署一个 `RealtimeSync` Durable Object（免费版可用的 SQLite 类型）。有助手订阅时，它一直挂着一个 Beeper 长轮询，新消息一到就签名发出，插件这边一般不到 1 秒；没有订阅时它自己停下。每分钟的定时任务是看门狗：监听器活着就只补发失败的通知，没活着就重启它并自己同步一次。

有订阅时一天的大致用量（免费版上限）：

| 项目 | 大约用量 | 免费上限 |
| --- | --- | --- |
| Durable Object 时长 | 约 10,800 GB-s | 13,000 GB-s |
| Worker 请求 | 约 5,000～8,000 次 | 10 万次 |
| D1 写入 / 读取 | 约 1 万 / 5 万行 | 10 万 / 500 万行 |

如果哪天 Durable Object 时长用完，监听器会停到 UTC 零点，期间自动退回每分钟一次。

## 速度

插件尽量减少和数据库、Beeper 之间的来回：每次请求开头一次性读出常用状态；常见情况下发消息不加锁、不重查群成员和设备（设备列表缓存 30 分钟，有人换设备或进出群时自动作废）；监听器在跑时，读消息不再先同步。发送和读取类工具的结果里带 `timing` 字段（总耗时、各步骤耗时、存储查询次数、等锁时间、对 Beeper 的请求次数），方便看时间花在哪。

## 工具列表

| 工具 | 作用 |
| --- | --- |
| `list_chats` | 最近的聊天，带未读数，可只看未读或某个网络 |
| `get_messages` | 读一个聊天，可往前翻页；每条带 id |
| `search_messages` | 在最近的消息里搜关键词（加密消息只能边解密边找） |
| `get_attachment` | 返回消息里的图片或文件。图片直接返回；其他附件提供有效期 30 分钟的下载链接，并附文件名和类型。请勿分享下载链接。 |
| `send_message` | 发文字，可引用回复 |
| `send_file` | 从公开 https 链接下载并发送图片或文件（最大 1.5 MB） |
| `react` | 加表情回应（微信不显示，其他网络会显示） |
| `unsend_message` | 撤回自己的消息（微信只能撤回 2 分钟内的） |
| `mark_read` | 标为已读 |
| `beeper_status` | 登录、设备验证、密钥备份、网络、发送开关和通知状态 |

工具说明里只写功能，发送前要不要确认、怎么对待聊天内容，由各个助手按自己的设置决定。

## 常见问题

- **在中国大陆，`wrangler login` 或 `npm run setup` 卡住、报 `fetch failed`：**命令行连不上 Cloudflare。打开代理软件，并让终端也走代理：Windows PowerShell 里先运行 `$env:HTTPS_PROXY="http://127.0.0.1:7890"`（端口换成你代理软件的 HTTP 端口），macOS/Linux 用 `export HTTPS_PROXY=http://127.0.0.1:7890`，再重新运行。
- **打不开 `*.workers.dev` 的设置页：**这个域名在中国大陆经常访问不了，开代理再打开即可。AI 助手的服务器在海外，访问不受影响。也可以给 Worker 绑一个自己的域名。
- **Windows 上报 `EBUSY: resource busy or locked`（npx 缓存）：**关掉其他终端和编辑器，删除 `%LOCALAPPDATA%\npm-cache\_npx` 文件夹，再运行一次。在仓库里先 `npm install` 再用 `npm run setup`，用的是本地的 wrangler，一般不会遇到。
- **设置页说“还没有设置认领码”：**Worker 上缺少 `CLAIM_CODE` 密钥，或者它太短、还是示例里的 `change-me`。按方法三第 6 步加上，或运行 `npx wrangler secret put CLAIM_CODE`。
- **打开地址显示 `Setup incomplete`：**D1 数据库没有以 `DB` 这个名字绑定到 Worker。
- **恢复码提示和账号不匹配：**确认填的是 Beeper 的恢复码（不是邮箱验证码），并且是当前账号最新的那个；重新生成过恢复码的话，旧的就失效了。
- **聊天列表是空的：**Beeper 给微信聊天打的网络标记可能不叫 wechat。在设置页看看列出了哪些网络，勾上对应的，或先勾“全部网络”。
- **消息显示“无法解密”：**新设备要等微信桥下一次发消息时才拿到密钥，更早的消息靠密钥备份。如果设置页状态里“已连上密钥备份”没打勾，旧消息读不了，新消息不受影响。
- **发送报 “Sending is turned off”：**在设置页勾选“允许发送”并保存。
- **报错 1102（超出资源限制）：**某次请求超过了免费版的 CPU 限额，常见于聊天特别多时的首次同步，再点一次同步通常就好。
- **回复慢：**看 `send_message` 结果里的 `timing`。如果 `storage_ms` 很大，可能是 D1 数据库离 Worker 太远；可以删库重建时用 `npx wrangler d1 create wechat-link --location wnam` 指定位置（这会清掉登录状态，需要重新设置）。
- **更新版本：**拉取新代码后再运行 `npm run setup`，或在网页编辑器里换成新的 `worker.js`。数据和登录都保留。
- **停用：**在设置页点“退出登录并删除这台设备的密钥”，再在 Cloudflare 后台删除 Worker 和 D1 数据库。

## 开发

```bash
npm install
npm test        # 单元测试 + 在真实 Workers 运行时（workerd）里跑两种部署方式的端到端测试
npm run dev     # 本地运行
```

测试对着 `test/mock-world.mjs` 里模拟的 Beeper（登录接口、Matrix 服务器、一个用 libolm 真加密的微信桥）走完整流程，不连接任何真实账号。

| 文件 | 内容 |
| --- | --- |
| `src/worker.js` | Worker 入口：路由、定时任务、启动监听器 |
| `src/core.js` | 登录、恢复码、同步、读写消息、附件、搜索、设置（不依赖 Cloudflare，可在 Node 里测试） |
| `src/floe.js` | 读取已授权的 Beeper 分段加密附件 |
| `src/pdfsplit.js` | PDF 页处理辅助模块 |
| `src/olm.js` | 基于 WebCrypto 的 Olm/Megolm 和密钥备份解密 |
| `src/e2ee.js` | 设备密钥、一次性密钥、交叉签名、给设备分发房间密钥 |
| `src/ssss.js` | Matrix 秘密存储（恢复码） |
| `src/events.js` | MCP Events：订阅、回调验证、签名、排队重试 |
| `src/realtime.js` | 即时通知监听器 `RealtimeSync` |
| `src/mcp.js` | 最小的 MCP Streamable HTTP 实现和工具定义 |
| `src/setup.js`、`src/http.js` | 设置页和 HTTP 路由 |
| `src/d1-storage.js`、`src/cached-storage.js` | D1 存储和每次请求的缓存 |
| `scripts/deploy.mjs` | `npm run setup` 一键部署脚本 |
| `scripts/build-worker.mjs` | 打包网页部署用的单文件 `dist/worker.js` |

欢迎提 Issue 和 PR。提问时请不要贴出插件地址、恢复码或任何聊天内容。

## 许可证

[MIT](LICENSE)。Beeper、微信、Claude、ChatGPT 是各自所有者的商标。
