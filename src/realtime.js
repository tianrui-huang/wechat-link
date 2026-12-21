// Near-real-time listener: one Durable Object (SQLite-backed, on the free
// plan) that keeps a Matrix /sync long-poll going while an assistant is
// subscribed to new-message events, and sends each event as soon as it lands.
//
// Each long-poll is one alarm run, so no single run does much CPU work. The
// state itself stays in D1 (shared with the Worker), so tool calls and the
// minute timer still work exactly as before; the D1 lock plus a check that
// the sync point hasn't moved keeps the two from handling the same news twice.
//
// The minute timer is the watchdog: it asks the object whether the loop is
// alive and restarts it, and does a normal sync itself when it isn't.
import { DurableObject } from "cloudflare:workers";
import { getCore } from "./d1-core.js";

const SAFETY_MS = 90000; // if a run dies, the next one starts after this
const HEALTHY_MS = 120000; // a loop that polled within this is alive

export class RealtimeSync extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.failures = 0;
    this.lastPollAt = 0;
  }

  core() {
    return getCore(this.env);
  }

  // Called by the Worker (minute timer, MCP and setup requests): start the
  // loop if it should run and isn't, and say whether it is alive.
  async kick() {
    const core = await this.core();
    const wanted = await core.realtimeWanted();
    if (!wanted) {
      await this.ctx.storage.deleteAlarm();
      return { wanted: false, healthy: false };
    }
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > Date.now() + SAFETY_MS) await this.ctx.storage.setAlarm(Date.now());
    return { wanted: true, healthy: alarm !== null && Date.now() - this.lastPollAt < HEALTHY_MS };
  }

  // Open a message's attachment here, where a request may use more CPU than a
  // Worker request on the free plan (decrypting a large file).
  async attachment(args) {
    try {
      const core = await this.core();
      await core.beginRequest();
      return { ok: true, result: await core.getAttachment(args) };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  // Serve a download link's file from here (decrypting a large file).
  async download(token) {
    try {
      const core = await this.core();
      await core.beginRequest();
      return { ok: true, result: await core.download(token) };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async alarm() {
    // Keep a later alarm in place while this run waits, so a run that is cut
    // off still restarts the loop.
    await this.ctx.storage.setAlarm(Date.now() + SAFETY_MS);
    let next = 0;
    try {
      const core = await this.core();
      const r = await core.pollOnce();
      if (r.stop) return void (await this.ctx.storage.deleteAlarm());
      this.lastPollAt = Date.now();
      this.failures = 0;
    } catch {
      // Beeper unreachable, lock busy...: back off 5 s, 10 s, ... up to 5 min.
      this.failures++;
      next = Math.min(300000, 5000 * 2 ** (this.failures - 1));
    }
    await this.ctx.storage.setAlarm(Date.now() + next);
  }
}

export async function kickRealtime(env) {
  if (!env.REALTIME) return null;
  const stub = env.REALTIME.get(env.REALTIME.idFromName("main"));
  return stub.kick();
}
