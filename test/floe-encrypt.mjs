// Test helper: FLOE encryption the way Beeper (mautrix-go) does it for
// "com.beeper.floe.v1" attachments, to build files the plugin must decrypt.
import { b64encode } from "../src/util.js";

const enc = new TextEncoder();
const cat = (...p) => {
  const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0));
  let i = 0;
  for (const x of p) (o.set(x, i), (i += x.length));
  return o;
};
const u32 = (n) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n);
  return b;
};
const u64 = (n) => cat(u32(Math.floor(n / 2 ** 32)), u32(n >>> 0));
async function expand(prk, info, length) {
  const key = await crypto.subtle.importKey("raw", prk, { name: "HMAC", hash: "SHA-384" }, false, ["sign"]);
  let t = new Uint8Array(0);
  let out = new Uint8Array(0);
  for (let i = 1; out.length < length; i++) out = cat(out, (t = new Uint8Array(await crypto.subtle.sign("HMAC", key, cat(t, info, new Uint8Array([i]))))));
  return out.subarray(0, length);
}

export async function floeEncryptAttachment(plain, segLen = 4096) {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(32));
  const params = cat(new Uint8Array([0, 0]), u32(segLen), u32(32));
  const kdf = (prk, purpose, n) => expand(prk, cat(params, iv, typeof purpose === "string" ? enc.encode(purpose) : purpose), n);
  const header = cat(params, iv, await kdf(key, "HEADER_TAG:", 32));
  const messageKey = await kdf(key, "MESSAGE_KEY:", 48);
  const dek = await crypto.subtle.importKey("raw", await kdf(messageKey, cat(enc.encode("DEK:"), u64(0)), 32), "AES-GCM", false, ["encrypt"]);
  const ptLen = segLen - 32;
  const segs = [];
  for (let i = 0, off = 0; ; i++, off += ptLen) {
    const last = plain.length - off <= ptLen; // a full final segment counts as last, like mautrix's stream
    const chunk = plain.subarray(off, last ? plain.length : off + ptLen);
    const gcmIv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: gcmIv, additionalData: cat(u64(i), new Uint8Array([last ? 1 : 0])) }, dek, chunk));
    const segLength = 4 + 12 + ct.length;
    segs.push(cat(last ? u32(segLength) : u32(0xffffffff), gcmIv, ct));
    if (last) break;
  }
  const ciphertext = cat(...segs);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", ciphertext));
  return {
    ciphertext,
    file: { v: "com.beeper.floe.v1", floe_key: b64encode(key), floe_header: b64encode(header), hashes: { sha256: b64encode(hash) } },
  };
}
