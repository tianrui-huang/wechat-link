// Worker entry. State lives in a D1 database bound as DB; crypto uses WebCrypto.
// With the Durable Object bound as REALTIME (see wrangler.toml), new-message
// events go out within seconds; without it (a file pasted into the dashboard),
// the minute timer sends them.
//
// The setup page is claimed once with the CLAIM_CODE secret, or with a code
// baked in by `npm run build:worker -- <code>`.
import { getCore } from "./d1-core.js";
import { route } from "./http.js";
import { deliverEvents } from "./events.js";
import { RealtimeSync, kickRealtime } from "./realtime.js";

export { RealtimeSync };

// Replaced by the build script only when a claim code is passed to it.
const BUILD_CLAIM_CODE = "__CLAIM_CODE__";

const claimCode = (env) => env.CLAIM_CODE || (BUILD_CLAIM_CODE.startsWith("__") ? undefined : BUILD_CLAIM_CODE);

export default {
  async fetch(request, env, ctx) {
    let core;
    try {
      core = await getCore(env);
    } catch (err) {
      return new Response(`Setup incomplete: ${err.message}`, { status: 503 });
    }
    core.waitUntil = (p) => ctx.waitUntil(p);
    const response = await route(request, env, core, { claimCode: claimCode(env) });
    // A subscription or a login may have just changed: (re)start the listener.
    const path = new URL(request.url).pathname;
    if (env.REALTIME && (path.startsWith("/mcp") || (path === "/setup" && request.method === "POST")))
      ctx.waitUntil(kickRealtime(env).catch(() => {}));
    return response;
  },
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        const core = await getCore(env);
        let healthy = false;
        try {
          healthy = !!(await kickRealtime(env))?.healthy;
        } catch {
          // Listener unavailable (not bound, or over today's free allowance).
        }
        // The listener keeps things synced; here only send what waits for a retry.
        if (healthy) await deliverEvents(core);
        else await core.cronTick();
      })().catch(() => {}),
    );
  },
};
