# beeper-wechat-mcp

A remote MCP server that connects the chats in your Beeper account (WeChat, and also WhatsApp, Telegram and others Beeper bridges) to AI assistants such as Claude and ChatGPT. It runs on your own free Cloudflare Workers account: no server to rent, no computer left on.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/zaidiqiu/beeper-wechat-mcp)

The full guide is in Chinese: [README.md](README.md). License: [MIT](LICENSE). Not affiliated with Beeper, Tencent, Anthropic or OpenAI.

## What it does

- **Read:** list chats with unread counts, read and page through messages, search recent messages, open images and small files.
- **Write** (after you turn on sending on the setup page): send text (optionally as a reply), send an image or file from a public https URL, react, unsend your own messages, mark as read.
- **New-message events:** assistants that support MCP Events can subscribe; each new message is POSTed to them, signed per Standard Webhooks, with the sender, text and a few lines of context.
- **Near real time:** when deployed with wrangler or the button, a `RealtimeSync` Durable Object long-polls Beeper and pushes events within seconds; a dashboard-pasted single file falls back to a one-minute timer.

The Worker logs in to Beeper as a new device, verifies itself with your recovery code and does Olm/Megolm end-to-end encryption itself (WebCrypto plus its own Olm/Megolm code, to fit the free plan's ~10 ms CPU per request). State lives in a D1 database in your Cloudflare account.

## Risks

- Unofficial: login uses the same undocumented email-code API as Beeper's `bbctl`; Beeper may change it at any time.
- Messages go out through Beeper's WeChat bridge. Heavy or automated sending can get a WeChat account restricted; use a spare account.
- Anyone with access to your Cloudflare account can read your messages. Turn on 2FA.
- The connector URL contains a 64-character token: whoever has it can read (and, if enabled, send) your messages. Keep it secret.
- Other people's messages are theirs: think about their privacy before connecting an assistant or auto-replying.
- Prototype crypto, checked against libolm in tests but not audited.

## Prepare

You need a free Cloudflare account. If you don't have one yet, you can sign up during deployment.

## Deploy

### Have a local AI assistant deploy it (easiest)

Copy the entire prompt below into an AI assistant that can run commands on your computer, such as Codex or Claude Code. It will follow Method 2 (CLI); you sign in to Cloudflare and approve authorization in your browser.

```text
Please deploy the open-source project beeper-wechat-mcp on this computer: https://github.com/zaidiqiu/beeper-wechat-mcp . Read the Deploy section of the repository README first, then follow Method 2 (CLI script). Use your judgment for anything the README does not cover, and only ask me if you can't proceed.

1. Check for Node.js (20 or newer) and Git, and install them if missing. Clone the repository into a new folder and run npm install.
2. Before deploying, check whether my Cloudflare account already has a Worker named beeper-wechat-mcp. If not yet authorized, follow the sign-in instructions in step 3 first, then return to this check. If the Worker exists, stop and ask whether to update it or use different names (npm run setup -- <Worker name> <database name>).
3. Once the deployment target is confirmed, run npm run setup (pass both names if using different ones). When signing in to Cloudflare:
   - If I don't have an account, open https://dash.cloudflare.com/sign-up so I can register. Wait until I say I'm done.
   - When the browser opens the authorization page, remind me to click Allow.
   - If the terminal shows a device authorization code and https://dash.cloudflare.com/oauth2/device/verify, give me both. Wait for me to enter the code and approve it in my browser before continuing.
   - I'll enter passwords and email verification codes myself in the browser. Don't ask me for them or enter them on my behalf.
4. After deployment succeeds, give me the complete setup URL printed at the end of the terminal output, including its ?claim= parameter, and open it in the browser. I'll handle Beeper sign-in, the verification code, and the recovery code on the setup page. Your task ends there.
5. If anything fails, show me the original error and what you tried. If Cloudflare or npm is unreachable from mainland China, ask whether I have a proxy before configuring the terminal to use it.

Don't share the setup URL, claim code, or eventual connector URL anywhere else. Don't commit or upload any files.
```

1. **Button:** click Deploy to Cloudflare, enter a `CLAIM_CODE` (12+ random letters/digits) when asked.
2. **CLI:** `git clone https://github.com/zaidiqiu/beeper-wechat-mcp.git`, `npm install`, `npm run setup`. It logs you in, finds or creates the D1 database, deploys, sets a random `CLAIM_CODE` and prints the setup link. Sign in and click **Allow** if a browser window opens. If the terminal shows a device authorization code instead, open [Cloudflare device authorization](https://dash.cloudflare.com/oauth2/device/verify), enter the code, and approve the request.
3. **Dashboard only (no real-time):** build `dist/worker.js` with `npm run build:worker` (or download it from Releases), create a D1 database and a Hello World Worker, paste the file, bind the database as `DB`, add a `CLAIM_CODE` secret and a `* * * * *` cron trigger.

Then open `https://<your-worker>/setup`: claim it with the code and set a setup password, enter your Beeper email and the emailed code, enter your Beeper recovery code, copy the connector URL, and choose networks and whether sending is allowed.

## Connect

- **Claude:** Customize → Connectors → Add custom connector, paste the URL, no OAuth.
- **ChatGPT:** add a custom MCP server with the URL and "No authentication" (developer mode may be required).
- **Others:** any remote MCP (Streamable HTTP) client; `Authorization: Bearer <token>` on `/mcp` also works.

## Develop

`npm test` runs unit tests and end-to-end tests in workerd against a mock Beeper (login API, Matrix server and a libolm-encrypting bridge). No real account is used.
