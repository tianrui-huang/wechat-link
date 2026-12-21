// Split a PDF into smaller PDFs of whole pages, without changing any page.
//
// An assistant's connection can drop a tool result that is too big (ChatGPT
// closes it somewhere above 4 MB of file), so a large PDF is handed over in
// parts: each part is a complete, valid PDF holding some of the pages, with
// every object those pages use copied byte for byte. Nothing is re-encoded.
// Objects that sat inside object streams are written out again as plain
// objects. Locked (encrypted) PDFs are not split.

// Bytes to a string with one character per byte. The decoder is native (fast)
// but follows windows-1252, so 27 bytes in 0x80-0x9f come out as other
// characters; byteOf() turns them back where exact bytes matter (string text).
const LATIN = new TextDecoder("latin1");
export const binString = (bytes) => LATIN.decode(bytes);
const BACK = new Map();
for (let i = 0x80; i < 0xa0; i++) BACK.set(LATIN.decode(new Uint8Array([i])).charCodeAt(0), i);
const exactBytes = (s) => (/[^\x00-\xff]/.test(s) ? s.replace(/[^\x00-\xff]/g, (c) => String.fromCharCode(BACK.get(c.charCodeAt(0)) ?? 63)) : s);


const MAX_INFLATE = 64 * 1024 * 1024; // guard against zip bombs

// Inflate zlib ("deflate") or raw ("deflate-raw") data. A damaged stream keeps
// whatever came out before the damage.
export async function inflate(bytes, format, max = MAX_INFLATE) {
  const ds = new DecompressionStream(format);
  const writer = ds.writable.getWriter();
  writer.write(bytes).catch(() => {});
  writer.close().catch(() => {});
  const reader = ds.readable.getReader();
  const parts = [];
  let n = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      n += value.length;
      if (n > max) {
        reader.cancel().catch(() => {});
        throw Object.assign(new Error("compressed data expands too far"), { bomb: true });
      }
    }
  } catch (err) {
    if (err.bomb || !n) throw err;
  }
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}


// ---- PDF objects ---------------------------------------------------------------------

class Name {
  constructor(v) {
    this.v = v;
  }
}
class Ref {
  constructor(n, g = 0) {
    this.n = n;
    this.g = g;
  }
}
class PStr {
  constructor(b) {
    this.b = b; // one char per byte
  }
}
class Op {
  constructor(v) {
    this.v = v;
  }
}

// One token at a time, with a sticky regular expression doing the scanning.
const TOKEN =
  /(?:[\0\t\n\f\r ]|%[^\r\n]*)*(?:(\/[^\0\t\n\f\r ()<>[\]{}\/%]*)|([+-]?(?:\d+\.?\d*|\.\d+))(?![^\0\t\n\f\r ()<>[\]{}\/%])|(<<|>>|[[\]{}])|(\()|<([0-9a-fA-F\0\t\n\f\r ]*)>?|([^\0\t\n\f\r ()<>[\]{}\/%]+)|([\s\S]))?/y;
const OPS = new Map();
const opOf = (v) => {
  let o = OPS.get(v);
  if (!o) OPS.set(v, (o = new Op(v)));
  return o;
};
const ESC = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" };

// A tokenizer and object parser over a one-char-per-byte string.
class Lexer {
  constructor(s, pos = 0) {
    this.s = s;
    this.p = pos;
  }
  // Next token: numbers, Name, PStr, Op, or the markers "<<", ">>", "[", "]", "{", "}". null at the end.
  token() {
    TOKEN.lastIndex = this.p;
    const m = TOKEN.exec(this.s);
    this.p = TOKEN.lastIndex;
    if (!m || m[0] === "" || this.p > this.s.length) return null;
    if (m[1] !== undefined) return new Name(m[1].length > 1 && m[1].includes("#") ? m[1].slice(1).replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))) : m[1].slice(1));
    if (m[2] !== undefined) return Number(m[2]);
    if (m[3] !== undefined) return m[3];
    if (m[4] !== undefined) return this.literal();
    if (m[5] !== undefined) {
      const hex = m[5].replace(/[^0-9a-fA-F]/g, "");
      let b = "";
      for (let i = 0; i < hex.length; i += 2) b += String.fromCharCode(parseInt(hex[i] + (hex[i + 1] || "0"), 16));
      return new PStr(b);
    }
    if (m[6] !== undefined) return opOf(m[6]);
    if (m[7] !== undefined) return opOf(m[7]);
    return null;
  }
  literal() {
    const s = this.s;
    const special = /[()\\]/g;
    let depth = 0;
    let out = "";
    let i = this.p;
    for (;;) {
      special.lastIndex = i;
      const m = special.exec(s);
      if (!m) {
        out += s.slice(i);
        i = s.length;
        break;
      }
      out += s.slice(i, m.index);
      i = m.index + 1;
      const ch = m[0];
      if (ch === "(") {
        depth++;
        out += ch;
      } else if (ch === ")") {
        if (depth === 0) break;
        depth--;
        out += ch;
      } else {
        const e = s[i++];
        if (e === undefined) break;
        if (e in ESC) out += ESC[e];
        else if (e === "\r") {
          if (s[i] === "\n") i++;
        } else if (e === "\n") {
        } else if (e >= "0" && e <= "7") {
          let oct = e;
          while (oct.length < 3 && s[i] >= "0" && s[i] <= "7") oct += s[i++];
          out += String.fromCharCode(parseInt(oct, 8) & 0xff);
        } else out += e;
      }
    }
    this.p = i;
    return new PStr(exactBytes(out));
  }
  // A whole object: dict (a null-prototype object), array, Ref, Name, PStr, number, or Op.
  object(tok = this.token()) {
    if (tok === "<<") {
      const d = Object.create(null);
      for (;;) {
        const k = this.token();
        if (k === ">>" || k === null) return d;
        if (!(k instanceof Name)) continue;
        d[k.v] = this.object();
      }
    }
    if (tok === "[") {
      const a = [];
      for (;;) {
        const t = this.token();
        if (t === "]" || t === null) return a;
        a.push(this.object(t));
      }
    }
    if (typeof tok === "number" && Number.isInteger(tok) && tok >= 0) {
      // "n g R" is a reference
      const save = this.p;
      const g = this.token();
      if (typeof g === "number" && Number.isInteger(g)) {
        const r = this.token();
        if (r instanceof Op && r.v === "R") return new Ref(tok, g);
      }
      this.p = save;
    }
    return tok;
  }
}

const isName = (v, n) => v instanceof Name && (n === undefined || v.v === n);
const asArray = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
const isDict = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === null;


// ---- reading ---------------------------------------------------------------------

const exactString = (bytes) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return s;
};

class Pdf {
  constructor(bytes) {
    this.bytes = bytes;
    this.s = binString(bytes);
    this.objs = new Map(); // num -> { at, gen, value, raw: [start, end] | stm: true }
    this.scan();
  }

  // Every "n g obj" in the file; later definitions (incremental updates) win.
  scan() {
    const s = this.s;
    const re = /(\d+)\s+(\d+)\s+obj\b/g;
    let m;
    this.stms = [];
    while ((m = re.exec(s))) {
      const num = Number(m[1]);
      const lx = new Lexer(s, re.lastIndex);
      let value;
      try {
        value = lx.object();
      } catch {
        continue;
      }
      const entry = { at: m.index, gen: Number(m[2]), value };
      const save = lx.p;
      const kw = lx.token();
      let after;
      if (isDict(value) && kw instanceof Op && kw.v === "stream") {
        let start = lx.p;
        if (s[start] === "\r") start++;
        if (s[start] === "\n") start++;
        let end = -1;
        const len = value.Length;
        if (typeof len === "number" && len >= 0 && /^\s*endstream/.test(s.slice(start + len, start + len + 32))) end = start + len;
        if (end < 0) {
          end = s.indexOf("endstream", start);
          if (end < 0) end = s.length;
          if (s[end - 1] === "\n") end--;
          if (s[end - 1] === "\r") end--;
        }
        entry.stream = [start, end];
        after = end;
        if (isName(value.Type, "ObjStm")) this.stms.push(entry);
      } else {
        lx.p = save;
        after = lx.p;
      }
      const eo = s.indexOf("endobj", after);
      const next = s.slice(after, eo < 0 ? after : eo);
      // "endobj" must follow closely, or the object is damaged and we skip it.
      if (eo < 0 || (!entry.stream && /\S/.test(next)) || (entry.stream && !/^\s*endstream\s*$/.test(next))) {
        re.lastIndex = Math.max(re.lastIndex, after);
        continue;
      }
      entry.raw = [m.index, eo + 6];
      re.lastIndex = eo + 6;
      const old = this.objs.get(num);
      if (!old || old.at <= entry.at) this.objs.set(num, entry);
    }
    this.trailers = [];
    const tr = /trailer\s*<</g;
    while ((m = tr.exec(s))) {
      try {
        this.trailers.push(new Lexer(s, m.index + m[0].length - 2).object());
      } catch {}
    }
    for (const e of this.objs.values()) if (isDict(e.value) && isName(e.value.Type, "XRef")) this.trailers.push(e.value);
    this.encrypted = this.trailers.some((t) => t.Encrypt !== undefined);
  }

  async loadObjectStreams() {
    for (const entry of this.stms) {
      let data;
      try {
        data = exactString(await this.streamBytes(entry));
      } catch {
        continue;
      }
      const n = entry.value.N;
      const first = entry.value.First;
      if (typeof n !== "number" || typeof first !== "number") continue;
      const head = new Lexer(data);
      for (let i = 0; i < n; i++) {
        const num = head.token();
        const off = head.token();
        if (typeof num !== "number" || typeof off !== "number") break;
        const old = this.objs.get(num);
        if (old && old.at > entry.at) continue;
        try {
          this.objs.set(num, { at: entry.at + 1e-6 * (i + 1), gen: 0, value: new Lexer(data, first + off).object(), stm: true });
        } catch {}
      }
    }
  }

  get(v) {
    for (let i = 0; i < 20 && v instanceof Ref; i++) v = this.objs.get(v.n)?.value;
    return v instanceof Ref ? undefined : v;
  }

  async streamBytes(entry) {
    const filters = asArray(this.get(entry.value.Filter)).map((f) => this.get(f));
    let data = this.bytes.subarray(entry.stream[0], entry.stream[1]);
    for (const f of filters) {
      if (!isName(f, "FlateDecode") && !isName(f, "Fl")) throw new Error(`unsupported filter ${f?.v}`);
      try {
        data = await inflate(data, "deflate");
      } catch (err) {
        if (err.bomb) throw err;
        data = await inflate(data.subarray(2), "deflate-raw");
      }
    }
    return data;
  }

  root() {
    let root;
    for (const t of this.trailers) if (t.Root) root = this.get(t.Root);
    if (!isDict(root)) for (const e of this.objs.values()) if (isDict(e.value) && isName(e.value.Type, "Catalog")) root = e.value;
    return root;
  }

  // Pages in reading order: their object number and the attributes they inherit.
  pages() {
    const out = [];
    const seen = new Set();
    const INHERIT = ["Resources", "MediaBox", "CropBox", "Rotate"];
    const walk = (node, inherited, depth) => {
      if (!(node instanceof Ref) || seen.has(node.n) || depth > 50) return;
      seen.add(node.n);
      const d = this.get(node);
      if (!isDict(d)) return;
      if (d.Kids !== undefined && !isName(d.Type, "Page")) {
        const inh = { ...inherited };
        for (const k of INHERIT) if (d[k] !== undefined) inh[k] = d[k];
        this.treeNodes.add(node.n);
        for (const k of asArray(this.get(d.Kids))) walk(k, inh, depth + 1);
      } else out.push({ num: node.n, inherited });
    };
    this.treeNodes = new Set();
    walk(this.root()?.Pages, {}, 0);
    return out;
  }
}

// ---- writing ---------------------------------------------------------------------

const byteOf = (c) => {
  const x = c.charCodeAt(0);
  return x < 256 ? x : BACK.get(x) ?? 63;
};
const hex2 = (b) => b.toString(16).padStart(2, "0");

function serialize(v) {
  if (v === null || v === undefined) return "null";
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(Number(v.toFixed(6)));
  if (v instanceof Ref) return `${v.n} ${v.g} R`;
  if (v instanceof Name) {
    let out = "/";
    for (const c of v.v) {
      const b = byteOf(c);
      out += b > 0x20 && b < 0x7f && !"()<>[]{}/%#".includes(c) ? c : `#${hex2(b)}`;
    }
    return out;
  }
  if (v instanceof PStr) {
    let out = "<";
    for (const c of v.b) out += hex2(byteOf(c));
    return out + ">";
  }
  if (v instanceof Op) return v.v;
  if (Array.isArray(v)) return `[${v.map(serialize).join(" ")}]`;
  if (isDict(v)) return `<<${Object.keys(v).map((k) => `${serialize(new Name(k))} ${serialize(v[k])}`).join(" ")}>>`;
  return "null";
}

function refsIn(v, out) {
  if (v instanceof Ref) out.push(v.n);
  else if (Array.isArray(v)) for (const x of v) refsIn(x, out);
  else if (isDict(v)) for (const k in v) refsIn(v[k], out);
  return out;
}

const enc = new TextEncoder();

// Split `bytes` into PDFs of whole pages, each at most `maxBytes` where pages
// allow. Returns { pageCount, parts: [{ first, last, bytes }] } for the part
// that starts at page `firstPage` only (parts are made one at a time), or
// throws { unsplittable } for a PDF this can't handle.
export class PdfSplitter {
  static async open(bytes) {
    const head = binString(bytes.subarray(0, 1024));
    if (!head.includes("%PDF-")) throw Object.assign(new Error("not a PDF file"), { unsplittable: true });
    const pdf = new Pdf(bytes);
    if (pdf.encrypted) throw Object.assign(new Error("the PDF is locked (encrypted)"), { unsplittable: true });
    await pdf.loadObjectStreams();
    const pages = pdf.pages();
    if (!pages.length) throw Object.assign(new Error("no pages found"), { unsplittable: true });
    return new PdfSplitter(pdf, pages);
  }

  constructor(pdf, pages) {
    this.pdf = pdf;
    this.pages = pages;
    this.pageNums = new Set(pages.map((p) => p.num));
    this.sizes = new Map();
    this.closures = new Map();
  }

  get pageCount() {
    return this.pages.length;
  }

  // The objects one page needs (itself included), not following links to the
  // page tree or to other pages.
  closure(i) {
    if (this.closures.has(i)) return this.closures.get(i);
    const { pdf } = this;
    const start = this.pages[i].num;
    const seen = new Set([start]);
    const page = pdf.objs.get(start)?.value || {};
    const todo = [];
    for (const k in page) if (k !== "Parent") refsIn(page[k], todo);
    for (const v of Object.values(this.pages[i].inherited)) refsIn(v, todo);
    while (todo.length) {
      const n = todo.pop();
      if (seen.has(n) || this.pageNums.has(n) || pdf.treeNodes.has(n)) continue;
      const e = pdf.objs.get(n);
      if (!e) continue;
      if (isDict(e.value) && (isName(e.value.Type, "Catalog") || isName(e.value.Type, "Pages"))) continue;
      seen.add(n);
      refsIn(e.value, todo);
    }
    this.closures.set(i, seen);
    return seen;
  }

  sizeOf(n) {
    if (!this.sizes.has(n)) {
      const e = this.pdf.objs.get(n);
      this.sizes.set(n, this.pageNums.has(n) || !e.raw ? serialize(e.value).length + 400 : e.raw[1] - e.raw[0] + 22);
    }
    return this.sizes.get(n);
  }

  // The part that starts at page `first` (1-based): as many pages as fit in
  // maxBytes, and always at least one.
  part(first, maxBytes) {
    const from = first - 1;
    const objs = new Set();
    let size = 600;
    let to = from;
    for (let i = from; i < this.pages.length; i++) {
      const add = [...this.closure(i)].filter((n) => !objs.has(n));
      const extra = add.reduce((t, n) => t + this.sizeOf(n), 0) + 40;
      if (i > from && size + extra > maxBytes) break;
      for (const n of add) objs.add(n);
      size += extra;
      to = i;
    }
    return { first, last: to + 1, bytes: this.write(from, to, objs) };
  }

  write(from, to, objs) {
    const { pdf } = this;
    let max = 0;
    for (const n of pdf.objs.keys()) max = Math.max(max, n);
    const pagesNum = max + 1;
    const rootNum = max + 2;
    const chunks = [];
    let offset = 0;
    const offsets = new Map();
    const push = (b) => {
      chunks.push(b);
      offset += b.length;
    };
    push(enc.encode("%PDF-1.7\n"));
    push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
    const pageSet = new Set(this.pages.slice(from, to + 1).map((p) => p.num));
    for (const n of [...objs].sort((a, b) => a - b)) {
      const e = pdf.objs.get(n);
      offsets.set(n, [offset, e.gen]);
      if (pageSet.has(n)) {
        const page = this.pages.find((p) => p.num === n);
        const d = Object.assign(Object.create(null), e.value);
        for (const [k, v] of Object.entries(page.inherited)) if (d[k] === undefined) d[k] = v;
        d.Parent = new Ref(pagesNum);
        push(enc.encode(`${n} ${e.gen} obj\n${serialize(d)}\nendobj\n`));
      } else if (e.raw) {
        push(pdf.bytes.subarray(e.raw[0], e.raw[1]));
        push(enc.encode("\n"));
      } else push(enc.encode(`${n} ${e.gen} obj\n${serialize(e.value)}\nendobj\n`));
    }
    const kids = this.pages.slice(from, to + 1).map((p) => `${p.num} ${pdf.objs.get(p.num).gen} R`);
    offsets.set(pagesNum, [offset, 0]);
    push(enc.encode(`${pagesNum} 0 obj\n<</Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length}>>\nendobj\n`));
    offsets.set(rootNum, [offset, 0]);
    push(enc.encode(`${rootNum} 0 obj\n<</Type /Catalog /Pages ${pagesNum} 0 R>>\nendobj\n`));
    const xrefAt = offset;
    let xref = `xref\n0 ${rootNum + 1}\n0000000000 65535 f\r\n`;
    for (let n = 1; n <= rootNum; n++) {
      const o = offsets.get(n);
      xref += o ? `${String(o[0]).padStart(10, "0")} ${String(o[1]).padStart(5, "0")} n\r\n` : "0000000000 00000 f\r\n";
    }
    push(enc.encode(`${xref}trailer\n<</Size ${rootNum + 1} /Root ${rootNum} 0 R>>\nstartxref\n${xrefAt}\n%%EOF\n`));
    const out = new Uint8Array(offset);
    let o = 0;
    for (const c of chunks) {
      out.set(c, o);
      o += c.length;
    }
    return out;
  }
}

// ---- scanned pages as pictures ---------------------------------------------------------------
//
// Some assistants (ChatGPT) take pictures far larger than files: a file's
// bytes count against the model's context, a picture's do not. A scanned
// page is one picture and nothing else, so it can be handed over as that
// picture: a JPEG as it is, a Flate picture rewrapped as a PNG (pixels unchanged).

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(parts) {
  let c = 0xffffffff;
  for (const p of parts) for (let i = 0; i < p.length; i++) c = CRC_TABLE[(c ^ p[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const head = new Uint8Array(8);
  const dv = new DataView(head.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) head[4 + i] = type.charCodeAt(i);
  const tail = new Uint8Array(4);
  new DataView(tail.buffer).setUint32(0, crc32([head.subarray(4), data]));
  return [head, data, tail];
}
async function deflate(bytes) {
  const cs = new CompressionStream("deflate");
  const w = cs.writable.getWriter();
  w.write(bytes).catch(() => {});
  w.close().catch(() => {});
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
}
const concat = (parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

Object.assign(PdfSplitter.prototype, {
  // The one picture a scanned page is made of: { num } of its image object, or null.
  scanImage(i) {
    const { pdf } = this;
    const page = pdf.objs.get(this.pages[i].num)?.value;
    if (!isDict(page)) return null;
    const res = pdf.get(page.Resources ?? this.pages[i].inherited.Resources);
    const xobjs = isDict(res) ? pdf.get(res.XObject) : null;
    if (!isDict(xobjs)) return null;
    const names = Object.keys(xobjs);
    if (names.length !== 1) return null;
    const ref = xobjs[names[0]];
    if (!(ref instanceof Ref)) return null;
    const img = pdf.objs.get(ref.n);
    if (!img?.stream || !isDict(img.value) || !isName(img.value.Subtype, "Image")) return null;
    if (isDict(res) && (res.Font !== undefined && Object.keys(pdf.get(res.Font) || {}).length)) return null;
    return { num: ref.n, entry: img, contents: asArray(page.Contents) };
  },

  // The page's text drawing, to tell a scan from a page with text on it.
  async hasText(found) {
    for (const c of found.contents) {
      const e = c instanceof Ref ? this.pdf.objs.get(c.n) : null;
      if (!e?.stream) continue;
      let s;
      try {
        s = binString(await this.pdf.streamBytes(e));
      } catch {
        return true;
      }
      if (/(^|[\s)\]>])(Tj|TJ|'|")(?=[\s]|$)/.test(s) || (s.match(/\bDo\b/g) || []).length !== 1) return true;
    }
    return false;
  },

  // The scanned page i as { mimeType, bytes, width, height }, or null when it isn't one we can pass on as is.
  async pageImage(i) {
    const found = this.scanImage(i);
    if (!found || (await this.hasText(found))) return null;
    const { pdf } = this;
    const d = found.entry.value;
    const raw = pdf.bytes.subarray(found.entry.stream[0], found.entry.stream[1]);
    const filters = asArray(pdf.get(d.Filter)).map((f) => pdf.get(f)?.v);
    const w = pdf.get(d.Width);
    const h = pdf.get(d.Height);
    if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) return null;
    if (filters.length === 1 && (filters[0] === "DCTDecode" || filters[0] === "DCT")) {
      if (raw[0] !== 0xff || raw[1] !== 0xd8) return null;
      const cs = pdf.get(d.ColorSpace);
      if (isName(cs, "DeviceCMYK")) return null;
      return { mimeType: "image/jpeg", bytes: raw, width: w, height: h };
    }
    if (filters.length !== 1 || (filters[0] !== "FlateDecode" && filters[0] !== "Fl")) return null;
    if (d.SMask !== undefined || d.Mask !== undefined || d.Decode !== undefined) return null;
    // Colours: grey or RGB, directly or through an ICC profile.
    let cs = pdf.get(d.ColorSpace);
    let colors = 0;
    if (isName(cs, "DeviceGray") || isName(cs, "G")) colors = 1;
    else if (isName(cs, "DeviceRGB") || isName(cs, "RGB")) colors = 3;
    else if (Array.isArray(cs) && isName(pdf.get(cs[0]), "ICCBased")) {
      const icc = cs[1] instanceof Ref ? pdf.objs.get(cs[1].n)?.value : null;
      const n = isDict(icc) ? pdf.get(icc.N) : 0;
      if (n === 1 || n === 3) colors = n;
    }
    const bpc = pdf.get(d.BitsPerComponent);
    if (!colors || (bpc !== 8 && !(bpc === 1 && colors === 1))) return null;
    const rowBytes = Math.ceil((w * colors * bpc) / 8);
    const parms = pdf.get(asArray(pdf.get(d.DecodeParms))[0]);
    const predictor = isDict(parms) ? pdf.get(parms.Predictor) || 1 : 1;
    let idat;
    if (predictor >= 10) {
      // Already PNG-filtered rows: the stream is a PNG's picture data as it stands.
      if ((pdf.get(parms.Colors) || 1) !== colors || (pdf.get(parms.Columns) || 1) !== w || (pdf.get(parms.BitsPerComponent) || 8) !== bpc) return null;
      idat = raw;
    } else if (predictor === 1) {
      const pixels = await inflate(raw, "deflate");
      if (pixels.length < rowBytes * h) return null;
      const rows = new Uint8Array((rowBytes + 1) * h);
      for (let y = 0; y < h; y++) rows.set(pixels.subarray(y * rowBytes, (y + 1) * rowBytes), y * (rowBytes + 1) + 1);
      idat = await deflate(rows);
    } else return null;
    const ihdr = new Uint8Array(13);
    const dv = new DataView(ihdr.buffer);
    dv.setUint32(0, w);
    dv.setUint32(4, h);
    ihdr[8] = bpc;
    ihdr[9] = colors === 3 ? 2 : 0;
    const png = concat([PNG_SIG, ...chunk("IHDR", ihdr), ...chunk("IDAT", idat), ...chunk("IEND", new Uint8Array(0))]);
    return { mimeType: "image/png", bytes: png, width: w, height: h };
  },
});
