// Decrypting FLOE (Fast Lightweight Online Encryption), the segmented AES-GCM
// scheme Beeper uses for some attachments ("v": "com.beeper.floe.v1", with
// floe_key and floe_header in the file object; matrix-spec-proposals #4571).
// Follows the Snowflake FLOE specification and mautrix-go's crypto/floe and
// crypto/attachment/floe.go, with WebCrypto doing the AES-GCM and HMAC work.
//
// Layout: header = params (10 bytes) || FLOE IV (32) || header tag (32), sent
// in the event, not in the file. The file is segments of ENC_SEG_LEN bytes
// (the last may be shorter): 4-byte marker (0xFFFFFFFF, or the segment's own
// length for the last one) || AES-GCM IV (12) || ciphertext || tag (16).
// Keys come from HKDF-Expand (SHA-384) with the FLOE key as the PRK.

const enc = new TextEncoder();
const MAX_PARALLEL = 64;

export const FLOE_BEEPER = { encSegLen: 4096, ivLen: 32, rotationBits: 20 };

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function u32(n) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n);
  return b;
}

function u64(n) {
  const b = new Uint8Array(8);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, Math.floor(n / 2 ** 32));
  dv.setUint32(4, n >>> 0);
  return b;
}

// PARAM_ENCODE: AEAD id (0 = AES-GCM-256), hash id (0 = SHA-384), segment length, IV length.
function encodeParams({ encSegLen, ivLen }) {
  return concat(new Uint8Array([0, 0]), u32(encSegLen), u32(ivLen));
}

// HKDF-Expand with SHA-384 (no extract step, as FLOE uses it).
async function expand(prk, info, length) {
  const key = await crypto.subtle.importKey("raw", prk, { name: "HMAC", hash: "SHA-384" }, false, ["sign"]);
  const out = new Uint8Array(length);
  let t = new Uint8Array(0);
  for (let i = 1, o = 0; o < length; i++) {
    t = new Uint8Array(await crypto.subtle.sign("HMAC", key, concat(t, info, new Uint8Array([i]))));
    out.set(t.subarray(0, Math.min(t.length, length - o)), o);
    o += t.length;
  }
  return out;
}

const kdf = (params, key, iv, aad, purpose, length) =>
  expand(key, concat(encodeParams(params), iv, typeof purpose === "string" ? enc.encode(purpose) : purpose, aad), length);

function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

// Decrypt a whole FLOE ciphertext (the segments, without the header).
export async function floeDecrypt(data, { key, header, aad = new Uint8Array(0), params = FLOE_BEEPER }) {
  if (key.length !== 32) throw new Error("FLOE key must be 32 bytes");
  const encoded = encodeParams(params);
  if (header.length !== encoded.length + params.ivLen + 32) throw new Error("FLOE header has the wrong length");
  if (!equalBytes(header.subarray(0, encoded.length), encoded)) throw new Error("FLOE header has unexpected parameters");
  const iv = header.subarray(encoded.length, encoded.length + params.ivLen);
  const tag = header.subarray(encoded.length + params.ivLen);
  if (!equalBytes(await kdf(params, key, iv, aad, "HEADER_TAG:", 32), tag)) throw new Error("FLOE header tag mismatch (wrong key?)");
  const messageKey = await kdf(params, key, iv, aad, "MESSAGE_KEY:", 48);

  const segLen = params.encSegLen;
  const overhead = 4 + 12 + 16;
  if (!data.length) throw new Error("FLOE ciphertext is empty");
  const count = Math.ceil(data.length / segLen);
  if (data.length < count * overhead) throw new Error("FLOE ciphertext is too short");
  const out = new Uint8Array(data.length - count * overhead);
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);

  // Segment keys change only every 2^rotationBits segments (never, for files under 4 GB).
  const keys = new Map();
  const segmentKey = (i) => {
    const masked = i - (i % 2 ** params.rotationBits);
    if (!keys.has(masked))
      keys.set(
        masked,
        kdf(params, messageKey, iv, aad, concat(enc.encode("DEK:"), u64(masked)), 32).then((k) => crypto.subtle.importKey("raw", k, "AES-GCM", false, ["decrypt"])),
      );
    return keys.get(masked);
  };

  const one = async (i) => {
    const start = i * segLen;
    const last = i === count - 1;
    const seg = data.subarray(start, Math.min(start + segLen, data.length));
    const marker = dv.getUint32(start);
    if (last ? marker !== seg.length || seg.length < overhead : marker !== 0xffffffff || seg.length !== segLen)
      throw new Error(`FLOE segment ${i} is malformed`);
    const aadSeg = concat(u64(i), new Uint8Array([last ? 1 : 0]));
    let plain;
    try {
      plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: seg.subarray(4, 16), additionalData: aadSeg, tagLength: 128 }, await segmentKey(i), seg.subarray(16));
    } catch {
      throw new Error(`FLOE segment ${i} failed to decrypt`);
    }
    out.set(new Uint8Array(plain), i * (segLen - overhead));
  };
  for (let i = 0; i < count; i += MAX_PARALLEL) {
    const batch = [];
    for (let j = i; j < Math.min(count, i + MAX_PARALLEL); j++) batch.push(one(j));
    await Promise.all(batch);
  }
  return out;
}
