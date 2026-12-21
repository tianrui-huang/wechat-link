// Build a simple but valid PDF for tests: `pages` pages, each with a grey
// picture of about `imageBytes` bytes (so the file has real size) and the
// text "PAGE-n", all pages sharing one font.
import { deflateSync } from "node:zlib";

// With scan: true each page is only an RGB picture (Flate, no text), like a scanned page.
export function makePdf(pages, imageBytes, seed = 1, { scan = false } = {}) {
  const enc = new TextEncoder();
  const chunks = [];
  let offset = 0;
  const offsets = [];
  const push = (b) => {
    const u = typeof b === "string" ? enc.encode(b) : b;
    chunks.push(u);
    offset += u.length;
  };
  const obj = (n, body, stream) => {
    offsets[n] = offset;
    push(`${n} 0 obj\n${body}\n`);
    if (stream) {
      push("stream\n");
      push(stream);
      push("\nendstream\n");
    }
    push("endobj\n");
  };
  push("%PDF-1.4\n");
  const side = Math.max(1, Math.floor(Math.sqrt(imageBytes)));
  const font = 3;
  const kids = [];
  let n = 4;
  const pageObjs = [];
  for (let p = 0; p < pages; p++) {
    const img = new Uint8Array(side * side);
    let x = (seed * 7919 + p * 104729) >>> 0;
    if (scan) for (let i = 0; i < img.length; i += 65536) crypto.getRandomValues(img.subarray(i, i + 65536));
    else for (let i = 0; i < img.length; i += 64) {
      x = (x * 1103515245 + 12345) >>> 0;
      img[i] = x >>> 24;
    }
    const content = enc.encode(scan ? "q 595 0 0 842 0 0 cm /Im0 Do Q" : `q 200 0 0 200 50 300 cm /Im0 Do Q BT /F1 24 Tf 50 100 Td (PAGE-${p + 1}) Tj ET`);
    pageObjs.push({ page: n, contents: n + 1, image: n + 2, img: scan ? new Uint8Array(deflateSync(img)) : img, content });
    kids.push(`${n} 0 R`);
    n += 3;
  }
  obj(1, "<</Type /Catalog /Pages 2 0 R>>");
  obj(2, `<</Type /Pages /Kids [${kids.join(" ")}] /Count ${pages} /MediaBox [0 0 595 842]>>`);
  obj(font, "<</Type /Font /Subtype /Type1 /BaseFont /Helvetica>>");
  for (const o of pageObjs) {
    obj(o.page, `<</Type /Page /Parent 2 0 R /Resources <<${scan ? "" : `/Font <</F1 ${font} 0 R>> `}/XObject <</Im0 ${o.image} 0 R>>>> /Contents ${o.contents} 0 R>>`);
    obj(o.contents, `<</Length ${o.content.length}>>`, o.content);
    obj(o.image, `<</Type /XObject /Subtype /Image /Width ${side} /Height ${side} /ColorSpace /DeviceGray /BitsPerComponent 8${scan ? " /Filter /FlateDecode" : ""} /Length ${o.img.length}>>`, o.img);
  }
  const xrefAt = offset;
  let xref = `xref\n0 ${n}\n0000000000 65535 f\r\n`;
  for (let i = 1; i < n; i++) xref += `${String(offsets[i]).padStart(10, "0")} 00000 n\r\n`;
  push(`${xref}trailer\n<</Size ${n} /Root 1 0 R>>\nstartxref\n${xrefAt}\n%%EOF\n`);
  const out = new Uint8Array(offset);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}
