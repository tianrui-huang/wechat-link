// Cross-checks the WebCrypto Olm/Megolm code in src/olm.js against real libolm.
import { test } from "node:test";
import assert from "node:assert/strict";
import { initOlm } from "./olm-loader.mjs";
import { b64decode, b64encode, utf8 } from "../src/util.js";
import {
  x25519Generate,
  ed25519Generate,
  ed25519Sign,
  ed25519Public,
  x25519Public,
  parsePreKeyMessage,
  olmInboundSession,
  olmDecrypt,
  parseSessionKey,
  megolmDecrypt,
  pkDecrypt,
  olmOutboundSession,
  olmEncrypt,
  upgradeOlmSession,
  megolmOutboundCreate,
  megolmSessionKey,
  megolmEncrypt,
} from "../src/olm.js";

const Olm = await initOlm();

test("ed25519 signatures verify in libolm; public keys derive from seeds", async () => {
  const k = await ed25519Generate();
  const sig = await ed25519Sign(k.priv, utf8("hello"));
  new Olm.Utility().ed25519_verify(b64encode(k.pub), "hello", b64encode(sig)); // throws if bad
  assert.deepEqual(await ed25519Public(k.priv), k.pub);
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const signing = new Olm.PkSigning();
  assert.equal(b64encode(await ed25519Public(seed)), signing.init_with_seed(seed));
  const x = await x25519Generate();
  assert.deepEqual(await x25519Public(x.priv), x.pub);
});

test("Olm: libolm outbound session -> our inbound, several messages, out of order", async () => {
  const bob = { id: await x25519Generate(), otk: await x25519Generate() };
  const alice = new Olm.Account();
  alice.create();
  const s = new Olm.Session();
  s.create_outbound(alice, b64encode(bob.id.pub), b64encode(bob.otk.pub));
  const msgs = ["one", "two", "three", "four"].map((t) => s.encrypt(t));
  assert.ok(msgs.every((m) => m.type === 0), "never replied to, so every message is a pre-key message");

  const pre = parsePreKeyMessage(b64decode(msgs[0].body));
  assert.equal(b64encode(pre.identityKey), JSON.parse(alice.identity_keys()).curve25519);
  let session = await olmInboundSession({ ourIdentityPriv: bob.id.priv, ourOneTimePriv: bob.otk.priv, preKey: pre });
  let r = await olmDecrypt(session, pre.message);
  assert.equal(r.plaintext, "one");
  session = r.session;
  r = await olmDecrypt(session, parsePreKeyMessage(b64decode(msgs[2].body)).message);
  assert.equal(r.plaintext, "three");
  session = r.session;
  r = await olmDecrypt(session, parsePreKeyMessage(b64decode(msgs[1].body)).message);
  assert.equal(r.plaintext, "two");
  session = r.session;
  await assert.rejects(olmDecrypt(session, parsePreKeyMessage(b64decode(msgs[1].body)).message), /already used/);
  r = await olmDecrypt(session, parsePreKeyMessage(b64decode(msgs[3].body)).message);
  assert.equal(r.plaintext, "four");

  // A tampered message fails its MAC.
  const bad = parsePreKeyMessage(b64decode(s.encrypt("five").body)).message.slice();
  bad[bad.length - 12] ^= 1;
  await assert.rejects(olmDecrypt(r.session, bad), /MAC|bad/);
  s.free();
  alice.free();
});

test("Megolm: session keys (v2 and exported), ratchet jumps across part boundaries", async () => {
  const out = new Olm.OutboundGroupSession();
  out.create();
  const key = out.session_key();
  const parsed = await parseSessionKey(key, { exported: false });
  assert.equal(b64encode(parsed.signingKey), out.session_id());
  const first = out.encrypt(JSON.stringify({ n: 0 }));
  assert.equal(JSON.parse((await megolmDecrypt(parsed, first)).plaintext).n, 0);
  for (let i = 1; i < 70000; i++) {
    const ct = out.encrypt("x");
    if (i === 255 || i === 256 || i === 513 || i === 65536 || i === 69999) {
      const { plaintext, messageIndex } = await megolmDecrypt(parsed, ct);
      assert.equal(plaintext, "x");
      assert.equal(messageIndex, i);
    }
  }
  // Exported key starting at a later index (as in key backup / forwarded keys).
  const igs = new Olm.InboundGroupSession();
  igs.create(key);
  const exported = igs.export_session(300);
  const p2 = await parseSessionKey(exported, { exported: true });
  assert.equal(p2.index, 300);
  const ct = out.encrypt("later");
  assert.equal((await megolmDecrypt(p2, ct)).plaintext, "later");
  await assert.rejects(megolmDecrypt(p2, first), (e) => e.code === "MISSING_KEY");
  // Forged signature on the session key is refused.
  const forged = b64decode(key);
  forged[forged.length - 1] ^= 1;
  await assert.rejects(parseSessionKey(b64encode(forged), { exported: false }), /signature/);
  igs.free();
  out.free();
});

test("key backup: libolm PkEncryption -> our pkDecrypt", async () => {
  const priv = crypto.getRandomValues(new Uint8Array(32));
  const dec = new Olm.PkDecryption();
  const pub = dec.init_with_private_key(priv);
  assert.equal(b64encode(await x25519Public(priv)), pub);
  const enc = new Olm.PkEncryption();
  enc.set_recipient_key(pub);
  const msg = enc.encrypt('{"hello":"世界"}');
  assert.equal(await pkDecrypt(priv, msg), '{"hello":"世界"}');
  await assert.rejects(pkDecrypt(priv, { ...msg, mac: b64encode(new Uint8Array(8)) }), /MAC/);
  enc.free();
  dec.free();
});

function libolmAccount() {
  const acc = new Olm.Account();
  acc.create();
  acc.generate_one_time_keys(1);
  const otk = Object.values(JSON.parse(acc.one_time_keys()).curve25519)[0];
  acc.mark_keys_as_published();
  return { acc, id: JSON.parse(acc.identity_keys()), otk };
}

test("Olm: our outbound session -> libolm, both directions, several ratchet steps", async () => {
  const bob = libolmAccount();
  const me = await x25519Generate();
  let session = await olmOutboundSession({
    ourIdentityPriv: me.priv,
    ourIdentityPub: me.pub,
    theirIdentity: b64decode(bob.id.curve25519),
    theirOneTimeKey: b64decode(bob.otk),
  });
  let e = await olmEncrypt(session, "hello 1");
  assert.equal(e.type, 0);
  session = e.session;
  const bs = new Olm.Session();
  bs.create_inbound_from(bob.acc, b64encode(me.pub), e.body);
  bob.acc.remove_one_time_keys(bs);
  assert.equal(bs.decrypt(0, e.body), "hello 1");
  e = await olmEncrypt(session, "hello 2");
  assert.equal(e.type, 0, "still pre-key until they answer");
  session = e.session;
  assert.equal(bs.decrypt(0, e.body), "hello 2");

  for (let round = 0; round < 4; round++) {
    const r1 = bs.encrypt(`reply ${round}a`);
    const r2 = bs.encrypt(`reply ${round}b`);
    assert.equal(r1.type, 1);
    let d = await olmDecrypt(session, b64decode(r2.body));
    assert.equal(d.plaintext, `reply ${round}b`);
    session = d.session;
    d = await olmDecrypt(session, b64decode(r1.body));
    assert.equal(d.plaintext, `reply ${round}a`);
    session = d.session;
    e = await olmEncrypt(session, `mine ${round}`);
    assert.equal(e.type, 1);
    session = JSON.parse(JSON.stringify(e.session)); // survives storage as JSON
    assert.equal(bs.decrypt(1, e.body), `mine ${round}`);
  }
  bs.free();
  bob.acc.free();
});

test("Olm: libolm starts the session, we answer on it", async () => {
  const bob = { id: await x25519Generate(), otk: await x25519Generate() };
  const alice = new Olm.Account();
  alice.create();
  const as = new Olm.Session();
  as.create_outbound(alice, b64encode(bob.id.pub), b64encode(bob.otk.pub));
  const m = as.encrypt("start");
  const pre = parsePreKeyMessage(b64decode(m.body));
  let session = await olmInboundSession({ ourIdentityPriv: bob.id.priv, ourOneTimePriv: bob.otk.priv, preKey: pre });
  let d = await olmDecrypt(session, pre.message);
  session = d.session;
  let e = await olmEncrypt(session, "answer");
  assert.equal(e.type, 1);
  session = e.session;
  assert.equal(as.decrypt(1, e.body), "answer");
  e = await olmEncrypt(session, "answer 2");
  session = e.session;
  assert.equal(as.decrypt(1, e.body), "answer 2");
  const back = as.encrypt("back");
  d = await olmDecrypt(session, b64decode(back.body));
  assert.equal(d.plaintext, "back");
  e = await olmEncrypt(d.session, "again");
  assert.equal(as.decrypt(1, e.body), "again");

  // A record saved by the receive-only version still decrypts after upgrade.
  const as2 = new Olm.Session();
  as2.create_outbound(alice, b64encode(bob.id.pub), b64encode(bob.otk.pub));
  const m1 = parsePreKeyMessage(b64decode(as2.encrypt("x1").body));
  const m2 = parsePreKeyMessage(b64decode(as2.encrypt("x2").body));
  const fresh = await olmInboundSession({ ourIdentityPriv: bob.id.priv, ourOneTimePriv: bob.otk.priv, preKey: m1 });
  const old = { theirIdentity: fresh.theirIdentity, baseKey: fresh.baseKey, ratchetKey: fresh.receivers[0].ratchetKey, chainKey: fresh.receivers[0].chainKey, counter: 0, skipped: [] };
  assert.equal((await olmDecrypt(old, m2.message)).plaintext, "x2");
  assert.equal(upgradeOlmSession(old).root, null);
  as.free();
  as2.free();
  alice.free();
});

test("Megolm: our outbound session decrypts in libolm, across ratchet boundaries", async () => {
  let og = await megolmOutboundCreate();
  const igs = new Olm.InboundGroupSession();
  igs.create(await megolmSessionKey(og));
  assert.equal(igs.session_id(), og.sessionId);
  for (let i = 0; i < 300; i++) {
    const r = await megolmEncrypt(og, `m${i}`);
    og = r.og;
    if (i < 3 || i === 255 || i === 256 || i === 299) {
      const d = igs.decrypt(r.ciphertext);
      assert.equal(d.plaintext, `m${i}`);
      assert.equal(d.message_index, i);
    }
  }
  // A session key taken later starts at the current index.
  const igs2 = new Olm.InboundGroupSession();
  igs2.create(await megolmSessionKey(og));
  assert.equal(igs2.first_known_index(), 300);
  // And our own reader accepts our own key and messages.
  const parsed = await parseSessionKey(await megolmSessionKey(og), { exported: false });
  const r = await megolmEncrypt(og, "self");
  assert.equal((await megolmDecrypt(parsed, r.ciphertext)).plaintext, "self");
  igs.free();
  igs2.free();
});
