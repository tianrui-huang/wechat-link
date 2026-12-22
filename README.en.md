# wechat-link

Connect your WeChat chats in Beeper (or WhatsApp, Telegram and other bridged chats) to AI assistants like Claude and ChatGPT. This remote MCP server runs on your own free Cloudflare Workers account. No server to rent or computer to leave on.

> **Room-allowlist edition:** fail closed. No chat is accessible until the owner uses the password-protected room selector in /setup and grants exact conversations. Chat listing, reading, search, attachments and event delivery are restricted to allowed rooms AND enabled networks. Writes are hidden/disabled unless the deployment owner explicitly enables the server variable ALLOW_MCP_WRITE=1 and the setup sending switch. Deploy this branch, not the upstream one-click button or release. The underlying Beeper Cloud device still has account-wide keys and metadata; this constrains MCP access, not Beeper itself. Prior disclosures cannot be revoked. The rest of this README describes the upstream project for reference.

中文：[README.md](README.md) · License: [MIT](LICENSE)

> This independent open-source project is not affiliated with Beeper, Tencent, Anthropic or OpenAI. It signs in to Beeper through an unofficial interface. Read “Risks” before using it.

## What it does

Once connected, your assistant can:

- **Read:** list recent chats and unread counts, read and page through messages, search recent messages, and open pictures, stickers and small files.
- **Write** (enable sending on the setup page first): send text or quote a reply, send images and files, react, unsend its own messages, and mark chats as read.
- **Subscribe to new messages:** assistants with MCP Events can receive notifications signed according to Standard Webhooks, with the sender, text and recent context, and reply directly.
- **Get near-real-time notifications:** the CLI and deploy button enable a listener that pushes new messages within seconds. Pasting the single-file build in the dashboard syncs once a minute.

Only WeChat is enabled by default. On the setup page, you can select other networks already connected to Beeper.

## How it works

```mermaid
flowchart LR
  WX[WeChat] <--> Bridge[Beeper WeChat bridge]
  Bridge <--> BC[Beeper Cloud<br/>Matrix server with end-to-end encryption]
  BC <--> W[Your Cloudflare Worker<br/>MCP and encryption]
  W --- D1[(D1 database<br/>Sign-in state, keys and settings)]
  W --- RT[RealtimeSync<br/>Real-time notification listener]
  W <-->|MCP| AI[Claude / ChatGPT / other assistants]
  W -->|new-message webhook| AI
```

- Beeper handles the WeChat bridge. The plugin does not connect to WeChat directly.
- The plugin signs in as a new Beeper device, verifies itself with your recovery code, and sends and receives end-to-end encrypted messages like a Beeper client.
- It uses Cloudflare's WebCrypto and its own Olm/Megolm implementation to fit the free plan's roughly 10 ms CPU limit per request.
- All state is stored in D1 in your own Cloudflare account.

## Risks

- **Unofficial interface:** sign-in uses the same undocumented email-code interface as Beeper's open-source CLI, `bbctl`. Beeper may change it, breaking the plugin.
- **Account restrictions:** messages go through Beeper just as they do when you send them manually in Beeper. Sending in volume or auto-replying to strangers can trigger WeChat restrictions. **Use a spare WeChat account you can afford to lose.**
- **Keys live in your Cloudflare account:** the Beeper token, this device's encryption keys, and the key that decrypts the backup are kept in D1. Anyone who can sign in to your Cloudflare account can read your messages. Enable two-factor authentication.
- **The connector URL is a key:** it contains a random 64-character token. Anyone who gets it can read messages, and can send as you if sending is enabled. Don't share screenshots or post the URL. If it leaks, use Rotate MCP token on the setup page immediately. The previous URL, subscriptions, callback approvals and download links become invalid without signing out of Beeper. Signing out also rotates the token. Data already transmitted or network requests already in flight cannot be recalled.
- **Other people's privacy:** consider whether people in your chats are comfortable with an assistant reading and replying. Don't use their messages for purposes they don't know about.
- **Prototype code:** crypto tests compare the implementation against Matrix's libolm, but it has not had an independent security audit.

## Prepare

1. **A Beeper account with WeChat connected.** Verify you can send and receive WeChat messages in Beeper.
2. **Your Beeper recovery code.** You saved it during Beeper setup. If missing, generate a new code in Beeper's security settings.
3. **A free Cloudflare account.** Sign up at dash.cloudflare.com, or register during deployment.
4. For CLI deployment, **Node.js 20 or newer** (only needed during deployment) and Git, or download the repository as a ZIP.

## Deploy (choose one of three methods)

### Have a local AI assistant deploy it (easiest)

Copy the entire prompt below into an AI assistant that can run commands on your computer, such as Codex or Claude Code. It will follow Method 2 (CLI); you sign in to Cloudflare and approve authorization in your browser.

```text
Please deploy the room-allowlist branch of wechat-link on this computer: https://github.com/tianrui-huang/wechat-link (branch: room-allowlist). Read the Deploy section of the repository README first, then follow Method 2 (CLI script). Make sure you switch to the room-allowlist branch before deploying; do not deploy upstream main. Use your judgment for anything the README does not cover, and only ask me if you can't proceed.

1. Check for Node.js (20 or newer) and Git, and install them if missing. Clone the repository into a new folder, enter it, switch to the room-allowlist branch (git switch room-allowlist), and run npm install.
2. Before deploying, check whether my Cloudflare account already has a Worker named wechat-link. If not yet authorized, follow the sign-in instructions in step 3 first, then return to this check. If the Worker exists, stop and ask whether to update it or use different names (npm run setup -- <Worker name> <database name>).
3. Once the deployment target is confirmed, run npm run setup (pass both names if using different ones). When signing in to Cloudflare:
   - If I don't have an account, open https://dash.cloudflare.com/sign-up so I can register. Wait until I say I'm done.
   - When the browser opens the authorization page, remind me to click Allow.
   - If the terminal shows a device authorization code and https://dash.cloudflare.com/oauth2/device/verify, give me both. Wait for me to enter the code and approve it in my browser before continuing.
   - I'll enter passwords and email verification codes myself in the browser. Don't ask me for them or enter them on my behalf.
4. After deployment succeeds, give me the complete setup URL printed at the end of the terminal output, including its ?claim= parameter, and open it in the browser. I'll handle Beeper sign-in, the verification code, and the recovery code on the setup page. Your task ends there.
5. If anything fails, show me the original error and what you tried. If Cloudflare or npm is unreachable from mainland China, ask whether I have a proxy before configuring the terminal to use it.

Don't share the setup URL, claim code, or eventual connector URL anywhere else. Don't commit or upload any files.
```

All three methods provide the same core features. They differ in prerequisites, notifications and how you update:

| | Method 1: Deploy button | Method 2: CLI script | Method 3: Browser only |
| --- | --- | --- | --- |
| Best for | Getting started without installing tools | Editing the source or upgrading from Method 3 | Trying the plugin without a GitHub account |
| Requires | Cloudflare and GitHub or GitLab | Cloudflare and Node.js 20+ | Cloudflare and a copy of `worker.js` |
| Notifications within seconds | Yes | Yes | No, once per minute |
| Database and claim code | Database created automatically; enter a claim code on the deploy page | Both created automatically | Set up both in the dashboard |
| Updating | Sync your copy of the repository; Cloudflare redeploys | Run `git pull`, then `npm run setup` | Replace `worker.js` in the web editor |
| Approximate time | 5 minutes | 5–10 minutes | 10–15 minutes |

- **Method 1** copies this repository to your own account and connects that copy to Cloudflare. Changes to your copy trigger a redeploy. Everything is done in a browser.
- **Method 2** runs Cloudflare's Wrangler CLI on your computer. One command sets up the database, deploys the Worker and creates a claim code. Run it again after changing the code to update.
- **Method 3** puts the entire plugin in one file for the Cloudflare web editor. The editor can't add the Durable Object necessary for real-time notifications, so it uses a one-minute schedule. To upgrade without losing sign-in state, run Method 2 with the same Worker and database.

### Method 1: Deploy to Cloudflare button (easiest)

1. Click **Deploy to Cloudflare** above and sign in to Cloudflare.
2. Connect GitHub or GitLab. Cloudflare copies this repository to your account and creates the Worker, D1 database and real-time listener.
3. When asked for **CLAIM_CODE**, enter at least 12 random letters or digits and save it somewhere private.
4. Note the Worker URL (for example, `https://wechat-link.<your-subdomain>.workers.dev`) and continue to “First-time setup.”

### Method 2: CLI script (for changing the code)

```bash
git clone https://github.com/tianrui-huang/wechat-link.git
cd wechat-link
git switch room-allowlist
npm install
npm run setup
```

The script will:

1. Open your browser to sign in to Cloudflare. Click **Allow**. If the browser does not open and the terminal shows a device code, open [Cloudflare device authorization](https://dash.cloudflare.com/oauth2/device/verify), enter the code and approve it.
2. Find or create the D1 database named `wechat-link`.
3. Deploy the Worker, including the real-time listener.
4. Generate a random claim code and set it as a Worker secret.
5. Print a setup URL containing the claim code. Open it to start first-time setup.

You can also use this script for an existing deployment, including one created by pasting the build in the dashboard. Reusing the same database preserves sign-in state. For an existing deployment under different names, keep both original names and run `npm run setup -- <Worker name> <database name>`.

For manual deployment, run `npx wrangler login`, `npx wrangler deploy` (the first deployment creates the D1 database), then `npx wrangler secret put CLAIM_CODE` and enter your claim code.

### Method 3: Browser only (nothing to install, no real-time notifications)

1. Build the standalone `worker.js` from this `room-allowlist` branch: clone the fork, switch to `room-allowlist`, and run `npm install && npm run build:worker` on a computer with Node.js to generate `dist/worker.js` (do **not** download upstream Releases, which lack the room allowlist).
2. In the Cloudflare dashboard, go to **Storage & databases → D1 → Create** and name the database `wechat-link`.
3. Under **Workers & Pages → Create**, choose the Hello World template, name the Worker `wechat-link` and deploy.
4. Click **Edit code**. Replace the entire `worker.js` with the file from step 1, then click **Deploy**.
5. Under **Settings → Bindings → Add → D1 database**, bind the database from step 2 as `DB`.
6. Under **Settings → Variables and Secrets → Add**, create a **Secret** named `CLAIM_CODE`, with at least 12 random letters or digits.
7. Under **Settings → Trigger events → Add → Cron triggers**, enter `* * * * *` to sync every minute.

To enable real-time notifications later, run Method 2's `npm run setup` with the same Worker and database to keep your data.

## First-time setup (on your Worker page)

Open `https://<your-worker>/setup`. The link printed by Method 2 already contains the claim code.

**Claim the Worker first:** enter the claim code and choose a setup password of at least 10 characters. The code then stops working, so claim the Worker promptly. Each later setup action requires your setup password.

1. **Request a sign-in code:** enter your Beeper account email. Beeper sends you a verification code.
2. **Enter the code:** after sign-in, a device called “wechat-link (Cloudflare Worker)” appears on your Beeper device list.
3. **Verify the device with your recovery code:** the bridge needs device verification to send new-message keys, and access to the key backup lets you read older messages. The recovery code is discarded after use.
4. **Copy the connector URL:** it looks like `https://<your-address>/mcp/<64 random characters>`.
5. **Choose networks and sending permissions:** WeChat and read-only access are the defaults. Enable sending if you want your assistant to send messages. You can also decide whether notifications include the body and how many earlier messages to include.

Enter passwords, verification codes and recovery codes only on this setup page. Never send them in a chat.

## Connect an AI assistant

### Claude

Open **Customize → Connectors → + Add → Add custom connector**. Paste the URL from step 4 and choose no authentication (no OAuth). The free plan supports one custom connector. Once connected, ask it to show your recent WeChat messages.

### ChatGPT

Open the plugins page, click **+ → Add custom MCP server**, paste the connector address as the **Server URL** and select **No authentication**. Acknowledge the risk and create and install the plugin. Menu names can vary and some accounts must enable developer mode first. ChatGPT asks for confirmation by default for writes such as sending a message.

### Other assistants

Any remote MCP client supporting Streamable HTTP can use the same URL. If it supports custom headers, use `https://<your-address>/mcp` with `Authorization: Bearer <token>`.

## Have your assistant subscribe to new messages

After the assistant can read WeChat messages, give it the prompt below. The first attempted subscription records its exact callback URL as pending, without contacting that endpoint. In /setup, enter the owner password and inspect callback approvals; approve the exact URL only after independently verifying it belongs to your assistant, then ask it to retry. Changed URLs, including old subscriptions from earlier versions, require explicit approval and resubscription. Revoking a callback cancels its subscriptions. Your client and session must support [MCP Events](https://developers.openai.com/plugins/build/mcp-events); working `get_messages` alone does not mean subscriptions are supported.

```text
Use your platform's native MCP Events mechanism to subscribe to the wechat-link MCP plugin's wechat.message.received event (events/subscribe). Use the webhook callback URL and signing secret generated by your platform; do not invent either or replace the subscription with polling. Subscriptions expire after seven days by default. Use the refreshBefore value returned by the interface and renew before it if the platform supports renewal. If this session does not support subscribing or renewing, explain the limitation. If the subscription succeeds, tell me when it expires.
When text_status is "ok", use text, sender and context from the notification to understand the conversation and act according to my rules. Do not call get_messages again.
Only if text_status is "undecryptable" or "omitted", call get_messages for the relevant chat and find the message using message_id from the notification.
If my rules allow a reply and you need to quote that message, use the notification's message_id as reply_to.
```

### New-message notifications

- The two events are `message.received` (all enabled networks; optionally filter by `network` or `chat_id`) and `wechat.message.received` (WeChat only).
- The assistant calls `events/subscribe` with a callback URL and a signing secret starting with `whsec_`. The plugin verifies the callback only after owner approval, then POSTs signed events. Failed deliveries retry after 1, 2, 4, … minutes, up to eight retries. A 410 response removes the subscription. The default expiration is seven days; renew before it expires. Bounded sync and event queues may lose notifications during outages or bursts; this is not a lossless message archive.
- Payload: `chat_id`, `chat_name`, `message_id`, `network`, `timestamp`, `sender`, `sender_id`, `text`, `text_status` and `context` (up to ten earlier messages).
- Your own outgoing messages, reactions, edits and bridge-bot notices don't trigger notifications.

## Real-time notifications and free-plan limits

Methods 1 and 2 deploy a `RealtimeSync` Durable Object, using the SQLite type available on the free plan. While subscriptions are active, it long-polls Beeper and sends signed events, normally in under a second on the plugin side. It stops with no active subscriptions. The one-minute cron acts as a watchdog: if the listener is healthy, it only retries failed events; otherwise it restarts the listener and syncs once itself.

Approximate daily consumption with active subscriptions:

| Resource | Approximate use | Free limit |
| --- | --- | --- |
| Durable Object duration | 10,800 GB-s | 13,000 GB-s |
| Worker requests | 5,000–8,000 | 100,000 |
| D1 rows written / read | 10,000 / 50,000 | 100,000 / 5 million |

If the Durable Object reaches its limit, the listener pauses until midnight UTC and falls back to once-a-minute sync.

## Performance

The plugin loads common state in one batch at the start of a request. Typical sends don't lock or re-fetch group members and devices: the device cache lasts 30 minutes and is invalidated when someone changes devices or joins or leaves a group. Reads skip the initial sync while the listener is active. Read and send tools return `timing`, with totals, per-step times, number of storage queries, lock wait, and request count to Beeper.

## Tools

| Tool | What it does |
| --- | --- |
| `list_chats` | List recent chats and unread counts; filter by unread or network |
| `get_messages` | Read and page back through one chat; each message has an ID |
| `search_messages` | Search recent messages (encrypted messages are decrypted as needed) |
| `get_attachment` | Get an image or file from a message. Images are returned directly; other attachments include a download link valid for 30 minutes, plus their filename and type. Do not share download links. |
| `send_message` | Send text, optionally quoting a message |
| `send_file` | Download an image or file from a public HTTPS URL and send it (up to 1.5 MB) |
| `react` | React with an emoji (shown on other networks, not in WeChat) |
| `unsend_message` | Unsend your own message (within two minutes in WeChat) |
| `mark_read` | Mark as read |
| `beeper_status` | Show sign-in, device verification, key backup, network, sending and notification status |

Tool descriptions explain what each tool does. Your assistant's settings determine whether it asks before sending and how it handles messages.

## Troubleshooting

- **`wrangler login` or `npm run setup` stalls or says `fetch failed` in mainland China:** if Cloudflare is unreachable, configure your terminal to use your proxy. In PowerShell: `$env:HTTPS_PROXY="http://127.0.0.1:7890"`; on macOS/Linux: `export HTTPS_PROXY=http://127.0.0.1:7890`. Use your proxy's actual HTTP port and retry.
- **Can't open the `*.workers.dev` setup page:** if it isn't reachable from mainland China, try your proxy or bind a custom domain. An assistant running on an overseas server isn't affected by your local access.
- **`EBUSY: resource busy or locked` on Windows:** close other terminals and editors, clear the `%LOCALAPPDATA%\npm-cache\_npx` cache, and retry. Running `npm install` first lets setup use the locally installed Wrangler.
- **The setup page says no claim code is configured:** `CLAIM_CODE` is missing, too short or still set to a placeholder such as `change-me`. See Method 3, step 6, or use `npx wrangler secret put CLAIM_CODE`.
- **`Setup incomplete`:** bind the D1 database to the Worker as `DB`.
- **The recovery code doesn't match the account:** use the current Beeper recovery code, not the emailed verification code. Regenerating the recovery code invalidates the old one.
- **No chats appear:** Beeper may label your WeChat chats differently. Check the network labels on the setup page, select the corresponding label, or try all networks.
- **Can't decrypt a message:** the bridge delivers the new-message key when it next sends a message. If the key backup is not connected, older messages will be unreadable; this does not affect new messages.
- **`Sending is turned off`:** enable sending on the setup page and save.
- **Error 1102 (resource limit):** one request exceeded the free-plan CPU limit, often during the first sync for accounts with many chats. Try running sync again.
- **Slow replies:** inspect `timing` from `send_message`. High `storage_ms` can mean D1 is far from the Worker. If intentionally recreating the database, `npx wrangler d1 create wechat-link --location wnam` sets its location. Deleting the old database clears sign-in state and requires setup again.
- **Update:** pull the new code and rerun setup against the same Worker and database, or replace `worker.js` in the web editor. This preserves data and sign-in.
- **Disable:** click “Sign out and delete this device's keys” on the setup page, then delete the Worker and D1 database in Cloudflare.

## Develop

```bash
npm install
npm test        # unit tests and both deployment modes tested in workerd
npm run dev     # run locally
```

Tests use a mock Beeper in `test/mock-world.mjs` for sign-in, Matrix and a libolm-encrypting WeChat bridge. They never connect to a real account.

| File | Purpose |
| --- | --- |
| `src/worker.js` | Worker entry point, routing, scheduled jobs and starting the listener |
| `src/core.js` | Sign-in, recovery, sync, reading, writing, attachments, search and settings; testable in Node without Cloudflare |
| `src/floe.js` | Read authorized Beeper segmented encrypted attachments |
| `src/pdfsplit.js` | PDF page processing helper |
| `src/olm.js` | WebCrypto-based Olm/Megolm and key backup decryption |
| `src/e2ee.js` | Device keys, one-time keys, cross-signing and distributing room keys |
| `src/ssss.js` | Matrix secret storage (recovery code) |
| `src/events.js` | MCP Events: subscriptions, callback verification, signing, queue and retries |
| `src/realtime.js` | `RealtimeSync` notification listener |
| `src/mcp.js` | MCP Streamable HTTP implementation and tool definitions |
| `src/setup.js`, `src/http.js` | Setup page and HTTP routing |
| `src/d1-storage.js`, `src/cached-storage.js` | D1 storage and per-request caching |
| `scripts/deploy.mjs` | Deployment script for `npm run setup` |
| `scripts/build-worker.mjs` | Builds the standalone `dist/worker.js` for web deployment |

Issues and PRs are welcome. Do not include connector URLs, recovery codes or chat content.

## License

[MIT](LICENSE). Beeper, WeChat, Claude and ChatGPT are trademarks of their respective owners.
