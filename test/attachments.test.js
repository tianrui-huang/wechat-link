// Opening attachments: originals handed over whole, and the attachment encryption versions.
import test from "node:test";
import assert from "node:assert/strict";
import { BeeperCore, decryptAttachment, encryptAttachment, guessMime } from "../src/core.js";
import { readFileSync } from "node:fs";
import { floeDecrypt } from "../src/floe.js";
import { floeEncryptAttachment } from "./floe-encrypt.mjs";
import { makePdf } from "./make-pdf.mjs";
import { PdfSplitter } from "../src/pdfsplit.js";
import { createWorld, MemoryStorage, EMAIL, LOGIN_CODE, WX_ROOM } from "./mock-world.mjs";

const WORD = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const bytesOf = (n, seed = 1) => {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i += 4096) b[i] = (i / 4096 + seed) & 255;
  return b;
};

test("attachment encryption: v2, v1, v0, no version, upper case; unknown versions are named", async () => {
  const plain = bytesOf(1000);
  const enc = await encryptAttachment(plain);
  for (const v of ["v2", "v1", "V2", undefined]) assert.deepEqual(await decryptAttachment({ ...enc.file, v }, enc.ciphertext), plain, String(v));
  assert.deepEqual(await decryptAttachment({ ...enc.file, v: "v0" }, enc.ciphertext), plain); // no counter overflow here, so the same bytes
  await assert.rejects(decryptAttachment({ ...enc.file, v: "v9" }, enc.ciphertext), /version "v9"/);
  const urlHash = { ...enc.file, hashes: { sha256: enc.file.hashes.sha256.replace(/\+/g, "-").replace(/\//g, "_") } };
  assert.deepEqual(await decryptAttachment(urlHash, enc.ciphertext), plain);
});

test("FLOE: known-answer tests from the specification (Go, Rust, Java, C++ implementations)", async () => {
  const kat = (name) => Uint8Array.from(readFileSync(new URL(`./fixtures/floe-kats/${name}.txt`, import.meta.url), "utf8").trim().match(/../g) || [], (h) => parseInt(h, 16));
  const p = (encSegLen, rotationBits = 20) => ({ encSegLen, ivLen: 32, rotationBits });
  const cases = [
    ["go_GCM256_IV256_4K", p(4096)],
    ["rust_GCM256_IV256_4K", p(4096)],
    ["java_GCM256_IV256_64", p(64)],
    ["cpp_rotation", p(40, 2)],
    ["java_lastSegAligned", p(40)],
    ["java_lastSegEmpty", p(40)],
  ];
  const key = new Uint8Array(32);
  const aad = new TextEncoder().encode("This is AAD");
  for (const [name, params] of cases) {
    const ct = kat(`${name}_ct`);
    const got = await floeDecrypt(ct.subarray(74), { key, header: ct.subarray(0, 74), aad, params });
    assert.deepEqual(got, kat(`${name}_pt`), name);
  }
  // A wrong key or a changed byte is refused.
  const ct = kat("go_GCM256_IV256_4K_ct");
  await assert.rejects(floeDecrypt(ct.subarray(74), { key: new Uint8Array(32).fill(1), header: ct.subarray(0, 74), aad, params: p(4096) }), /header tag/);
  const tampered = ct.slice();
  tampered[200] ^= 1;
  await assert.rejects(floeDecrypt(tampered.subarray(74), { key, header: tampered.subarray(0, 74), aad, params: p(4096) }), /segment 0 failed/);
});

test("Beeper com.beeper.floe.v1 attachments: empty, one segment, exact segments, many segments; hash checked", async () => {
  for (const n of [0, 1, 4064, 4065, 8128, 100_000]) {
    const plain = bytesOf(n, n);
    const f = await floeEncryptAttachment(plain);
    assert.deepEqual(await decryptAttachment(f.file, f.ciphertext), plain, String(n));
  }
  const f = await floeEncryptAttachment(bytesOf(5000));
  const bad = f.ciphertext.slice();
  bad[10] ^= 1;
  await assert.rejects(decryptAttachment(f.file, bad), /hash mismatch/);
  const noHash = { ...f.file, hashes: {} };
  await assert.rejects(decryptAttachment(noHash, bad), /failed to decrypt/);
});

test("a file type from its name when the message gives none", () => {
  assert.equal(guessMime("报告.DOCX"), WORD);
  assert.equal(guessMime("a.pdf"), "application/pdf");
  assert.equal(guessMime("noext"), "application/octet-stream");
});

async function readyCore(world) {
  const env = { BEEPER_API_URL: world.url, HOMESERVER_URL: world.url, NETWORK: "wechat" };
  const core = new BeeperCore({ storage: new MemoryStorage(), env });
  await core.loginStart(EMAIL);
  await core.loginCode(LOGIN_CODE);
  await core.useRecoveryCode(world.recoveryKey);
  await core.saveSettings({ allowedChats: [WX_ROOM] });
  return core;
}

test("get_attachment hands over the original: pictures as images, Word, PDF, video, voice and other files as files", async () => {
  const world = await createWorld();
  try {
    const core = await readyCore(world);
    let lastEv;
    const open = async (bytes, opts, more = {}) => {
      const ev = (lastEv = await world.bridgeSendsFile(bytes, opts));
      await core.getMessages({ chatId: WX_ROOM, limit: 3 });
      return core.getAttachment({ chatId: WX_ROOM, messageId: ev.event_id, delivery: "inline", ...more });
    };

    // A Word file in Beeper's FLOE encryption (the reported error), and one with "v1".
    const v1 = await open(bytesOf(100), { body: "旧.docx", mimetype: WORD, version: "v1" });
    assert.equal(v1.meta.status, "ok");
    const docx = bytesOf(39_063, 2);
    const w = await open(docx, { body: "台词.docx", mimetype: WORD, version: "com.beeper.floe.v1" });
    assert.equal(w.meta.status, "ok");
    assert.equal(w.meta.sent, "file");
    assert.deepEqual(w.file, { data: w.file.data, mimeType: WORD, name: "台词.docx" });
    assert.deepEqual(fromB64(w.file.data), docx);

    // A 9 MB PDF (like the exam Dots tried) in Beeper's FLOE encryption, with no type given:
    // handed over in parts of whole pages, each a complete PDF under 3 MB.
    const pdf = makePdf(8, 1_100_000);
    const p = await open(pdf, { body: "试卷.pdf", mimetype: null, version: "com.beeper.floe.v1" });
    const examEv = lastEv;
    assert.equal(p.meta.status, "ok");
    assert.equal(p.meta.sent, "file_part");
    assert.equal(p.meta.page_count, 8);
    assert.equal(p.file.mimeType, "application/pdf");
    const seen = [];
    let part = p;
    for (let guard = 0; guard < 10; guard++) {
      const bytes = fromB64(part.file.data);
      assert.ok(bytes.length <= 3_000_000, `part is ${bytes.length} bytes`);
      assert.equal(part.meta.part.bytes, bytes.length);
      const sp = await PdfSplitter.open(bytes);
      assert.equal(sp.pageCount, part.meta.part.last_page - part.meta.part.first_page + 1);
      assert.match(part.file.name, new RegExp(`^试卷 \\(pages ${part.meta.part.first_page}-${part.meta.part.last_page} of 8\\)\\.pdf$`));
      for (let i = part.meta.part.first_page; i <= part.meta.part.last_page; i++) seen.push(i);
      if (!part.meta.next_page) break;
      assert.match(part.meta.note, new RegExp(`page: ${part.meta.next_page}`));
      part = await core.getAttachment({ chatId: WX_ROOM, messageId: lastEv.event_id, delivery: "inline", page: part.meta.next_page });
    }
    assert.deepEqual(seen, [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.match(part.meta.note, /last part/);
    // Asked for whole: the original file, unchanged.
    const whole = await core.getAttachment({ chatId: WX_ROOM, messageId: lastEv.event_id, delivery: "inline", whole: true });
    assert.equal(whole.meta.sent, "file");
    assert.deepEqual(fromB64(whole.file.data), pdf);
    // A scanned PDF: its pages come as the page pictures, a few per result, pixels unchanged.
    const scan = makePdf(6, 1_400_000, 5, { scan: true });
    const sc = await open(scan, { body: "扫描.pdf", mimetype: "application/pdf" });
    assert.equal(sc.meta.sent, "page_images");
    assert.equal(sc.meta.page_count, 6);
    assert.ok(sc.images.length >= 1 && sc.images.length <= 2, String(sc.images.length));
    assert.equal(sc.images[0].mimeType, "image/png");
    const scanPng = fromB64(sc.images[0].data);
    assert.deepEqual([...scanPng.subarray(1, 4)], [0x50, 0x4e, 0x47]);
    const side = Math.floor(Math.sqrt(1_400_000));
    assert.equal(new DataView(scanPng.buffer, scanPng.byteOffset).getUint32(16), side);
    const { inflateSync } = await import("node:zlib");
    const idatLen = new DataView(scanPng.buffer, scanPng.byteOffset).getUint32(33);
    const rows = inflateSync(scanPng.subarray(41, 41 + idatLen));
    assert.equal(rows.length, (side + 1) * side);
    assert.equal(sc.meta.next_page, sc.meta.pages.last_page + 1);
    const scLast = await core.getAttachment({ chatId: WX_ROOM, messageId: lastEv.event_id, delivery: "inline", page: 6 });
    assert.equal(scLast.meta.pages.first_page, 6);
    assert.equal(scLast.meta.next_page, null);
    const scPdf = await core.getAttachment({ chatId: WX_ROOM, messageId: lastEv.event_id, delivery: "inline", format: "pdf" });
    assert.equal(scPdf.meta.sent, "file_part");

    // Bigger parts on request: two parts of up to 5 MB.
    const big5 = await core.getAttachment({ chatId: WX_ROOM, messageId: examEv.event_id, delivery: "inline", partBytes: 5_000_000 });
    assert.equal(big5.meta.part.last_page, 4);
    assert.ok(big5.meta.part.bytes <= 5_000_000);
    // A page past the end gives the last part; a small PDF ignores page and comes whole.
    const tail = await core.getAttachment({ chatId: WX_ROOM, messageId: examEv.event_id, delivery: "inline", page: 99 });
    assert.equal(tail.meta.part.last_page, 8);
    const small = makePdf(2, 1000);
    const s1 = await open(small, { body: "小.pdf", mimetype: "application/pdf" }, { page: 2 });
    assert.equal(s1.meta.sent, "file");
    assert.deepEqual(fromB64(s1.file.data), small);
    // A large file named .pdf that isn't one can't be split: too_large, pointing to whole.
    const fake = await open(bytesOf(4_000_000, 3), { body: "坏.pdf", mimetype: "application/pdf" });
    assert.equal(fake.meta.status, "too_large");
    assert.match(fake.meta.note, /whole: true/);

    for (const [msgtype, body, mimetype] of [["m.video", "clip.mp4", "video/mp4"], ["m.audio", "voice.ogg", "audio/ogg"], ["m.file", "a.zip", "application/zip"]]) {
      const f = await open(bytesOf(5000, 4), { msgtype, body, mimetype, extra: { duration: 12_000 } });
      assert.equal(f.meta.status, "ok", body);
      assert.equal(f.file.name, body);
      assert.equal(f.file.mimeType, mimetype);
      assert.equal(f.meta.duration_seconds, 12);
    }

    // Over the 10 MB memory guard: too_large with the limit, nothing downloaded when the size is known.
    const big = await open(bytesOf(10), { body: "大.pdf", mimetype: "application/pdf", size: 10_500_000 });
    assert.equal(big.meta.status, "too_large");
    assert.equal(big.meta.limit_bytes, 10_000_000);
    assert.match(big.meta.note, /10 MB/);
    assert.equal(big.file, undefined);
    const unknownSize = await open(bytesOf(10_200_000), { body: "未知.bin", size: null });
    assert.equal(unknownSize.meta.status, "too_large");

    // Pictures go out whole as images (a 3.2 MB scan, too big before).
    const png = bytesOf(3_200_000);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
    const ev = await world.bridgeSendsImage(png);
    await core.getMessages({ chatId: WX_ROOM, limit: 3 });
    const img = await core.getAttachment({ chatId: WX_ROOM, messageId: ev.event_id });
    assert.equal(img.meta.status, "ok");
    assert.equal(img.meta.sent, "image");
    assert.equal(img.images[0].mimeType, "image/png");
    assert.deepEqual(fromB64(img.images[0].data), png);
    assert.equal(img.file, undefined);
  } finally {
    await world.close();
  }
});

test("PDF parts: object streams and shared fonts are carried into each part", async () => {
  const bytes = new Uint8Array(readFileSync(new URL("./fixtures/text-objstm.pdf", import.meta.url)));
  const sp = await PdfSplitter.open(bytes);
  assert.equal(sp.pageCount, 40);
  const parts = [];
  for (let page = 1; page <= sp.pageCount; ) {
    const part = sp.part(page, 8000);
    parts.push(part);
    page = part.last + 1;
  }
  assert.ok(parts.length > 1);
  for (const part of parts) {
    const again = await PdfSplitter.open(part.bytes);
    assert.equal(again.pageCount, part.last - part.first + 1);
    const text = new TextDecoder("latin1").decode(part.bytes);
    assert.match(text, /\/Helvetica/);
    assert.doesNotMatch(text, /\/ObjStm/);
  }
  await assert.rejects(PdfSplitter.open(new TextEncoder().encode("hello")), /not a PDF/);
});

test("get_attachment: files go as short-lived download links to the original", async () => {
  const world = await createWorld();
  try {
    const core = await readyCore(world);
    const docx = bytesOf(39_063, 2);
    const ev = await world.bridgeSendsFile(docx, { body: "台词.docx", mimetype: WORD, version: "com.beeper.floe.v1" });
    await core.getMessages({ chatId: WX_ROOM, limit: 3 });
    const r = await core.getAttachment({ chatId: WX_ROOM, messageId: ev.event_id });
    assert.equal(r.meta.status, "ok");
    assert.equal(r.meta.sent, "link");
    assert.equal(r.file, undefined);
    assert.match(r.link.path, /^\/files\/[A-Za-z0-9_-]{32}\/%E5%8F%B0%E8%AF%8D\.docx$/);
    assert.equal(r.link.mimeType, WORD);
    const token = r.link.path.split("/")[2];
    const d = await core.download(token);
    assert.deepEqual(d.bytes, docx);
    assert.equal(d.name, "台词.docx");
    assert.equal((await core.download("x".repeat(32))).status, 404);
    // Expired links stop working.
    const links = await core.storage.get("downloads");
    links[token].exp = Date.now() - 1;
    await core.storage.put("downloads", links);
    assert.equal((await core.download(token)).status, 404);
    // Too large for a link: said so, nothing stored.
    const big = await world.bridgeSendsFile(bytesOf(10), { body: "大.zip", mimetype: "application/zip", size: 30_000_000 });
    await core.getMessages({ chatId: WX_ROOM, limit: 3 });
    const tl = await core.getAttachment({ chatId: WX_ROOM, messageId: big.event_id });
    assert.equal(tl.meta.status, "too_large");
  } finally {
    await world.close();
  }
});
