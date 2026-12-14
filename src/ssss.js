// Matrix secret storage (SSSS, m.secret_storage.v1.aes-hmac-sha2) and recovery key handling.
import { b64decode, b64encode, base58Decode, base58Encode, utf8, fromUtf8 } from "./util.js";

const RECOVERY_PREFIX = [0x8b, 0x01];

// Decode a Matrix recovery key ("EsTc 1234 ...") into its 32 raw key bytes.
export function decodeRecoveryKey(input) {
  const cleaned = String(input).replace(/[\s\-_]+/g, "");
  const bytes = base58Decode(cleaned);
  let parity = 0;
  for (const b of bytes) parity ^= b;
  if (parity !== 0) throw new Error("恢复码校验没通过，可能有字抄错了");
  if (bytes[0] !== RECOVERY_PREFIX[0] || bytes[1] !== RECOVERY_PREFIX[1])
    throw new Error("这不像 Beeper/Matrix 的恢复码（开头不对）");
  if (bytes.length !== RECOVERY_PREFIX.length + 32 + 1) throw new Error("恢复码长度不对");
  return bytes.slice(2, 34);
}

export function encodeRecoveryKey(key32) {
  const buf = new Uint8Array(35);
  buf.set(RECOVERY_PREFIX, 0);
  buf.set(key32, 2);
  let parity = 0;
  for (let i = 0; i < 34; i++) parity ^= buf[i];
  buf[34] = parity;
  return base58Encode(buf).replace(/(.{4})/g, "$1 ").trim();
}

async function deriveKeys(key, name) {
  const ikm = await crypto.subtle.importKey("raw", key, "HKDF", false, ["deriveBits"]);
  const bits = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: utf8(name) },
      ikm,
      512,
    ),
  );
  const aesKey = await crypto.subtle.importKey("raw", bits.slice(0, 32), "AES-CTR", false, ["encrypt", "decrypt"]);
  const hmacKey = await crypto.subtle.importKey(
    "raw",
    bits.slice(32),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  return { aesKey, hmacKey };
}

export async function encryptSecret(key, name, plaintext, ivBytes) {
  const { aesKey, hmacKey } = await deriveKeys(key, name);
  let iv;
  if (ivBytes) {
    // Use a stored IV exactly as stored. Beeper's own client (mautrix-go) makes
    // random IVs without clearing bit 63, and some clients made 32-byte IVs of
    // which only the first 16 bytes count.
    iv = new Uint8Array(ivBytes).slice(0, 16);
  } else {
    iv = crypto.getRandomValues(new Uint8Array(16));
    iv[8] &= 0x7f; // spec: clear bit 63 of the counter for new IVs
  }
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-CTR", counter: iv, length: 128 }, aesKey, utf8(plaintext)),
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, ct));
  return { iv: b64encode(iv, { pad: true }), ciphertext: b64encode(ct, { pad: true }), mac: b64encode(mac, { pad: true }) };
}

export async function decryptSecret(key, name, { iv, ciphertext, mac }) {
  const { aesKey, hmacKey } = await deriveKeys(key, name);
  const ct = b64decode(ciphertext);
  const ok = await crypto.subtle.verify("HMAC", hmacKey, b64decode(mac), ct);
  if (!ok) throw new Error(`secret ${name || "(check)"}: MAC mismatch — wrong recovery code?`);
  const pt = await crypto.subtle.decrypt({ name: "AES-CTR", counter: b64decode(iv).slice(0, 16), length: 128 }, aesKey, ct);
  return fromUtf8(new Uint8Array(pt));
}

// Check the key against the key description stored in account data.
export async function checkKey(key, keyInfo) {
  if (keyInfo.algorithm !== "m.secret_storage.v1.aes-hmac-sha2")
    throw new Error(`unsupported secret storage algorithm ${keyInfo.algorithm}`);
  if (!keyInfo.iv || !keyInfo.mac) return true; // older keys have no check value
  const enc = await encryptSecret(key, "", "\0".repeat(32), b64decode(keyInfo.iv));
  return enc.mac.replace(/=+$/, "") === String(keyInfo.mac).replace(/=+$/, "");
}

// Decrypt the secret stored in account data `secretEvent` (content of e.g. m.megolm_backup.v1).
export async function readSecret(key, keyId, name, secretEvent) {
  const enc = secretEvent?.encrypted?.[keyId];
  if (!enc) throw new Error(`secret ${name} is not stored under key ${keyId}`);
  return decryptSecret(key, name, enc);
}

// Which key id can decrypt this secret with `key`? Returns the id or null.
// Used when the key check value in the key description doesn't match, since
// some clients compute that check value differently or the account has more
// than one secret storage key.
export async function findWorkingKeyId(key, name, secretEvent) {
  for (const [keyId, enc] of Object.entries(secretEvent?.encrypted || {})) {
    try {
      await decryptSecret(key, name, enc);
      return keyId;
    } catch {
      // not this key
    }
  }
  return null;
}
