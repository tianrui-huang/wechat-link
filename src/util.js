// Small runtime-agnostic helpers (work in Cloudflare Workers and Node 20+).

export function b64encode(bytes, { pad = false, url = false } = {}) {
  // In pieces of a multiple of 3 bytes, so a big picture never needs one huge
  // intermediate string (memory is tight in a Worker).
  const parts = [];
  for (let i = 0; i < bytes.length; i += 0xc000) {
    const chunk = bytes.subarray(i, i + 0xc000);
    let s = "";
    for (let j = 0; j < chunk.length; j += 0x8000) s += String.fromCharCode.apply(null, chunk.subarray(j, j + 0x8000));
    parts.push(btoa(s));
  }
  let out = parts.join("");
  if (!pad) out = out.replace(/=+$/, "");
  return url ? out.replace(/\+/g, "-").replace(/\//g, "_") : out;
}

export function b64decode(str) {
  let s = str.replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const utf8 = (s) => new TextEncoder().encode(s);
export const fromUtf8 = (b) => new TextDecoder().decode(b);

// Matrix canonical JSON: sorted keys, no whitespace.
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") + "}";
}

export function timingSafeEqual(a, b) {
  const x = utf8(String(a));
  const y = utf8(String(b));
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58Decode(str) {
  const bytes = [0];
  for (const ch of str) {
    const v = B58.indexOf(ch);
    if (v < 0) throw new Error("恢复码里有不该出现的字符（只能是字母和数字，没有 0、O、I、l）");
    let carry = v;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (const ch of str) {
    if (ch === "1") bytes.push(0);
    else break;
  }
  return new Uint8Array(bytes.reverse());
}

export function base58Encode(buf) {
  const digits = [0];
  for (const byte of buf) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) {
      carry += digits[i] << 8;
      digits[i] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = "";
  for (const byte of buf) {
    if (byte === 0) out += "1";
    else break;
  }
  for (let i = digits.length - 1; i >= 0; i--) out += B58[digits[i]];
  return out;
}
