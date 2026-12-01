// markdown_cms_kernel_gc.ts — AssemblyScript (--runtime incremental) managed-GC
// compute core for text.markdown-cms.v1.
//
// Same ABI and oracle as markdown_cms_kernel.ts / markdown_cms_kernel.c:
//   - Parses each of the 500 framed documents from FIXTURE_OFFSET into a
//     managed AST object graph (`DocAst` + `Array<AstNode>` of 2,997 `AstNode`
//     objects total).
//   - Transforms each `DocAst`: builds a managed `toc: Array<AstNode>`,
//     allocates managed `Uint8Array` slugs for headings, and applies the URL
//     and raw-HTML allowlist sanitizers.
//   - Renders each document's canonical TOC-first HTML into a per-document
//     managed `ByteBuilder` (`Uint8Array`, ~11.06 MB total rendered output
//     churn across the 500 documents), folds each document's rendered bytes
//     into the running FNV-1a digest (0xe5a7f519), and drops the per-document
//     AST and output buffer so ITCMS reclaims them incrementally throughout
//     the loop, followed by a final `__collect()`.
//
// Memory layout contract (compiled with --memoryBase 28377088 --initialMemory 512):
//   - [3145728 .. 14123796):  adapter copies fixture.bin here (FIXTURE_OFFSET)
//   - [28311552 .. 28311592): kernel writes 10 u32 counters/digest (RES_OFFSET)
//   - [28377088 .. ):         AS static data + shadow stack + TLSF/ITCMS GC heap
//   - 512 pages = 32 MiB (~4.94 MiB of managed heap above memoryBase).

const FIXTURE_OFFSET: usize = 3145728;
const RES_OFFSET: usize = 28311552;
const FIXTURE_MAGIC: u32 = 0x3146434d;
const DOCUMENTS: u32 = 500;
const MAX_RECORDS: u32 = 4096;
const MAX_INPUT: u32 = 40960;

const T_H1: u32 = 1;
const T_H2: u32 = 2;
const T_PARAGRAPH: u32 = 3;
const T_LINK: u32 = 4;
const T_FIGURE: u32 = 5;
const T_RAW: u32 = 6;

class AstNode {
  type: u32;
  textOff: u32;
  textLen: u32;
  urlOff: u32;
  urlLen: u32;
  allowed: bool = false;
  slug: Uint8Array | null = null;

  constructor(
    type: u32,
    textOff: u32,
    textLen: u32,
    urlOff: u32,
    urlLen: u32,
  ) {
    this.type = type;
    this.textOff = textOff;
    this.textLen = textLen;
    this.urlOff = urlOff;
    this.urlLen = urlLen;
  }
}

class DocAst {
  nodes: Array<AstNode> = new Array<AstNode>();
  toc: Array<AstNode> = new Array<AstNode>();
  headings: u32 = 0;
  links: u32 = 0;
  figures: u32 = 0;
  transforms: u32 = 0;
  sanitizer: u32 = 0;
  rejected: u32 = 0;
}

class ByteBuilder {
  buf: Uint8Array;
  len: u32 = 0;

  constructor(initialCap: u32) {
    const cap: i32 = initialCap < 16 ? 16 : <i32>initialCap;
    this.buf = new Uint8Array(cap);
  }

  @inline
  ensure(extra: u32): void {
    const needed: u32 = this.len + extra;
    const curCap: u32 = <u32>this.buf.length;
    if (needed <= curCap) return;
    let nextCap: u32 = curCap << 1;
    if (nextCap < needed) nextCap = needed + 256;
    const next = new Uint8Array(<i32>nextCap);
    memory.copy(next.dataStart, this.buf.dataStart, <usize>this.len);
    this.buf = next;
  }

  @inline
  pushByte(b: u8): void {
    this.ensure(1);
    unchecked(this.buf[<i32>this.len] = b);
    this.len++;
  }

  pushAscii(s: string): void {
    const n: u32 = <u32>s.length;
    this.ensure(n);
    const dst = this.buf;
    let pos: i32 = <i32>this.len;
    for (let i: i32 = 0; i < <i32>n; i++) {
      unchecked(dst[pos + i] = <u8>s.charCodeAt(i));
    }
    this.len += n;
  }

  pushBytes(src: Uint8Array): void {
    const n: u32 = <u32>src.length;
    if (n == 0) return;
    this.ensure(n);
    memory.copy(this.buf.dataStart + <usize>this.len, src.dataStart, <usize>n);
    this.len += n;
  }

  pushFixtureRange(off: u32, n: u32): void {
    if (n == 0) return;
    this.ensure(n);
    memory.copy(
      this.buf.dataStart + <usize>this.len,
      FIXTURE_OFFSET + <usize>off,
      <usize>n,
    );
    this.len += n;
  }

  pushEscaped(off: u32, n: u32): void {
    // Worst-case expansion is 6x ("&quot;"), reserve generously once if small,
    // or ensure per byte/entity.
    this.ensure(n);
    for (let i: u32 = 0; i < n; i++) {
      const c = fixtureAt(off + i);
      if (c == 38) this.pushAscii("&amp;");
      else if (c == 60) this.pushAscii("&lt;");
      else if (c == 62) this.pushAscii("&gt;");
      else if (c == 34) this.pushAscii("&quot;");
      else this.pushByte(c);
    }
  }

  toUint8Array(): Uint8Array {
    const exact = new Uint8Array(<i32>this.len);
    if (this.len > 0) {
      memory.copy(exact.dataStart, this.buf.dataStart, <usize>this.len);
    }
    return exact;
  }
}

@inline
function fixtureAt(off: u32): u8 {
  return load<u8>(FIXTURE_OFFSET + (<usize>off));
}

@inline
function readU32Le(off: u32): u32 {
  return (<u32>fixtureAt(off)) |
    ((<u32>fixtureAt(off + 1)) << 8) |
    ((<u32>fixtureAt(off + 2)) << 16) |
    ((<u32>fixtureAt(off + 3)) << 24);
}

@inline
function isAlnumAscii(c: u8): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
}

@inline
function toLowerAscii(c: u8): u8 {
  return (c >= 65 && c <= 90) ? <u8>(c + 32) : c;
}

@inline
function utf8Len(c: u8): u32 {
  if (c < 0x80) return 1;
  if ((c & 0xe0) == 0xc0) return 2;
  if ((c & 0xf0) == 0xe0) return 3;
  if ((c & 0xf8) == 0xf0) return 4;
  return 1;
}

function buildSlug(off: u32, n: u32): Uint8Array {
  const sb = new ByteBuilder(n + 8);
  let dash: bool = false;
  let i: u32 = 0;
  while (i < n) {
    const c = fixtureAt(off + i);
    if (c < 0x80) {
      if (isAlnumAscii(c)) {
        sb.pushByte(toLowerAscii(c));
        dash = false;
      } else if (sb.len > 0 && !dash) {
        sb.pushByte(45);
        dash = true;
      }
      i++;
    } else {
      if (sb.len > 0 && !dash) {
        sb.pushByte(45);
        dash = true;
      }
      i += utf8Len(c);
    }
  }
  if (sb.len > 0 && unchecked(sb.buf[<i32>(sb.len - 1)]) == 45) {
    sb.len--;
  }
  if (sb.len == 0) {
    sb.pushAscii("section");
  }
  return sb.toUint8Array();
}

function allowedRaw(off: u32, n: u32): bool {
  if (
    n >= 9 &&
    fixtureAt(off) == 60 && fixtureAt(off + 1) == 101 &&
    fixtureAt(off + 2) == 109 && fixtureAt(off + 3) == 62 &&
    fixtureAt(off + n - 5) == 60 && fixtureAt(off + n - 4) == 47 &&
    fixtureAt(off + n - 3) == 101 && fixtureAt(off + n - 2) == 109 &&
    fixtureAt(off + n - 1) == 62
  ) {
    let i: u32 = 4;
    while (i < n - 5) {
      const c = fixtureAt(off + i);
      if (c == 60 || c == 62) return false;
      i++;
    }
    return true;
  }
  if (
    n >= 17 &&
    fixtureAt(off) == 60 && fixtureAt(off + 1) == 115 &&
    fixtureAt(off + 2) == 116 && fixtureAt(off + 3) == 114 &&
    fixtureAt(off + 4) == 111 && fixtureAt(off + 5) == 110 &&
    fixtureAt(off + 6) == 103 && fixtureAt(off + 7) == 62 &&
    fixtureAt(off + n - 9) == 60 && fixtureAt(off + n - 8) == 47 &&
    fixtureAt(off + n - 7) == 115 && fixtureAt(off + n - 6) == 116 &&
    fixtureAt(off + n - 5) == 114 && fixtureAt(off + n - 4) == 111 &&
    fixtureAt(off + n - 3) == 110 && fixtureAt(off + n - 2) == 103 &&
    fixtureAt(off + n - 1) == 62
  ) {
    let i: u32 = 8;
    while (i < n - 9) {
      const c = fixtureAt(off + i);
      if (c == 60 || c == 62) return false;
      i++;
    }
    return true;
  }
  return false;
}

function prefixMatch(off: u32, n: u32, prefix: string): bool {
  if (n < <u32>prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (fixtureAt(off + <u32>i) != <u8>prefix.charCodeAt(i)) return false;
  }
  return true;
}

function safeUrl(off: u32, n: u32, image: bool): bool {
  for (let i: u32 = 0; i < n; i++) {
    const c = fixtureAt(off + i);
    if (
      c <= 32 || c >= 127 || c == 34 || c == 39 || c == 60 || c == 62 ||
      c == 92
    ) {
      return false;
    }
  }
  if (image) {
    return prefixMatch(off, n, "https://images.example.test/");
  }
  return prefixMatch(off, n, "https://example.test/") ||
    prefixMatch(off, n, "https://docs.example.test/");
}

function parseMarkdown(docOff: u32, docLen: u32): DocAst | null {
  if (docLen > MAX_INPUT) return null;
  const doc = new DocAst();
  let nonEmpty: u32 = 0;
  let start: u32 = 0;
  let end: u32 = 0;
  while (end <= docLen) {
    if (end != docLen && fixtureAt(docOff + end) != 10) {
      end++;
      continue;
    }
    if (end == start) {
      start = end + 1;
      end++;
      continue;
    }
    nonEmpty++;
    if (nonEmpty > MAX_RECORDS) return null;
    let rType: u32 = T_PARAGRAPH;
    let textStart = start;
    let textLength = end - start;
    let urlStart: u32 = 0;
    let urlLength: u32 = 0;
    const s0 = fixtureAt(docOff + start);
    const s1: u8 = start + 1 < end ? fixtureAt(docOff + start + 1) : 0;
    const s2: u8 = start + 2 < end ? fixtureAt(docOff + start + 2) : 0;
    if (textLength >= 3 && s0 == 35 && s1 == 32) {
      rType = T_H1;
      textStart = start + 2;
      textLength -= 2;
    } else if (textLength >= 4 && s0 == 35 && s1 == 35 && s2 == 32) {
      rType = T_H2;
      textStart = start + 3;
      textLength -= 3;
    } else if (s0 == 60) {
      rType = T_RAW;
    } else if (s0 == 91 || (textLength >= 5 && s0 == 33 && s1 == 91)) {
      const image: bool = s0 == 33;
      let cursor: u32 = start + (image ? 1 : 0);
      const candidateTextStart = cursor + 1;
      let close: u32 = 0;
      while (cursor + 2 < end) {
        if (
          fixtureAt(docOff + cursor) == 93 &&
          fixtureAt(docOff + cursor + 1) == 40
        ) {
          close = cursor;
          break;
        }
        cursor++;
      }
      if (close != 0 && fixtureAt(docOff + end - 1) == 41) {
        rType = image ? T_FIGURE : T_LINK;
        textStart = candidateTextStart;
        textLength = close - candidateTextStart;
        urlStart = close + 2;
        urlLength = end - urlStart - 1;
      }
    }
    doc.nodes.push(
      new AstNode(
        rType,
        docOff + textStart,
        textLength,
        urlStart != 0 ? docOff + urlStart : 0,
        urlLength,
      ),
    );
    start = end + 1;
    end++;
  }
  return doc;
}

function transformAst(doc: DocAst): void {
  const nodes = doc.nodes;
  const count = nodes.length;
  for (let i: i32 = 0; i < count; i++) {
    const node = unchecked(nodes[i]);
    const t = node.type;
    if (t == T_H1 || t == T_H2) {
      doc.headings++;
      doc.transforms++;
      node.allowed = true;
      node.slug = buildSlug(node.textOff, node.textLen);
      doc.toc.push(node);
    } else if (t == T_LINK || t == T_FIGURE) {
      if (t == T_LINK) doc.links++;
      else doc.figures++;
      doc.transforms++;
      doc.sanitizer++;
      const ok = safeUrl(node.urlOff, node.urlLen, t == T_FIGURE);
      node.allowed = ok;
      if (!ok) doc.rejected++;
    } else if (t == T_RAW) {
      doc.sanitizer++;
      const ok = allowedRaw(node.textOff, node.textLen);
      node.allowed = ok;
      if (!ok) doc.rejected++;
    } else {
      node.allowed = true;
    }
  }
}

function renderAst(doc: DocAst, docLen: u32): ByteBuilder {
  const out = new ByteBuilder(docLen + 512);
  if (doc.headings != 0) {
    out.pushAscii('<nav aria-label="Table of contents"><ol>');
    const toc = doc.toc;
    for (let i: i32 = 0; i < toc.length; i++) {
      const h = unchecked(toc[i]);
      out.pushAscii('<li><a href="#');
      out.pushBytes(changetype<Uint8Array>(h.slug));
      out.pushAscii('">');
      out.pushEscaped(h.textOff, h.textLen);
      out.pushAscii("</a></li>");
    }
    out.pushAscii("</ol></nav>");
  }
  const nodes = doc.nodes;
  for (let i: i32 = 0; i < nodes.length; i++) {
    const node = unchecked(nodes[i]);
    const t = node.type;
    if (t == T_H1) {
      out.pushAscii('<h1 id="');
      out.pushBytes(changetype<Uint8Array>(node.slug));
      out.pushAscii('">');
      out.pushEscaped(node.textOff, node.textLen);
      out.pushAscii("</h1>");
    } else if (t == T_H2) {
      out.pushAscii('<h2 id="');
      out.pushBytes(changetype<Uint8Array>(node.slug));
      out.pushAscii('">');
      out.pushEscaped(node.textOff, node.textLen);
      out.pushAscii("</h2>");
    } else if (t == T_PARAGRAPH) {
      out.pushAscii("<p>");
      out.pushEscaped(node.textOff, node.textLen);
      out.pushAscii("</p>");
    } else if (t == T_LINK && node.allowed) {
      out.pushAscii('<p><a href="');
      out.pushEscaped(node.urlOff, node.urlLen);
      out.pushAscii('">');
      out.pushEscaped(node.textOff, node.textLen);
      out.pushAscii("</a></p>");
    } else if (t == T_FIGURE && node.allowed) {
      out.pushAscii('<figure><img src="');
      out.pushEscaped(node.urlOff, node.urlLen);
      out.pushAscii('" alt="');
      out.pushEscaped(node.textOff, node.textLen);
      out.pushAscii('"></figure>');
    } else if (t == T_RAW && node.allowed) {
      out.pushFixtureRange(node.textOff, node.textLen);
    }
  }
  return out;
}

function runPipeline(fixture_len: u32): i32 {
  if (fixture_len < 8) return -1;
  if (readU32Le(0) != FIXTURE_MAGIC) return -2;
  if (readU32Le(4) != DOCUMENTS) return -3;

  let cur: u32 = 8;
  let cDocs: u32 = 0;
  let cInputBytes: u32 = 0;
  let cTokens: u32 = 0;
  let cAstNodes: u32 = 0;
  let cTransforms: u32 = 0;
  let cSanitizer: u32 = 0;
  let cOutputBytes: u32 = 0;
  let cRejected: u32 = 0;
  let fnv: u32 = 0x811c9dc5;

  for (let d: u32 = 0; d < DOCUMENTS; d++) {
    if (cur + 4 > fixture_len) return -4;
    const docLen = readU32Le(cur);
    cur += 4;
    if (cur + docLen > fixture_len) return -5;

    const doc = parseMarkdown(cur, docLen);
    if (doc === null) return -6;
    transformAst(doc);
    const rendered = renderAst(doc, docLen);

    const outBuf = rendered.buf;
    const outLen = rendered.len;
    for (let i: u32 = 0; i < outLen; i++) {
      fnv = ((fnv ^ (<u32>unchecked(outBuf[<i32>i]))) * 0x01000193) >>> 0;
    }

    const nc: u32 = <u32>doc.nodes.length;
    cDocs++;
    cInputBytes += docLen;
    cTokens += nc;
    cAstNodes += nc + doc.headings * 2 + (doc.headings != 0 ? 2 : 0) + doc.links + doc.figures;
    cTransforms += doc.transforms;
    cSanitizer += doc.sanitizer;
    cOutputBytes += outLen;
    cRejected += doc.rejected;
    cur += docLen;
  }
  if (cur != fixture_len) return -7;

  store<u32>(RES_OFFSET, cDocs);
  store<u32>(RES_OFFSET + 4, cInputBytes);
  store<u32>(RES_OFFSET + 8, cTokens);
  store<u32>(RES_OFFSET + 12, cAstNodes);
  store<u32>(RES_OFFSET + 16, cTransforms);
  store<u32>(RES_OFFSET + 20, cSanitizer);
  store<u32>(RES_OFFSET + 24, cOutputBytes);
  store<u32>(RES_OFFSET + 28, cRejected);
  store<u32>(RES_OFFSET + 32, fnv);
  store<u32>(RES_OFFSET + 36, 0);
  return 0;
}

export function markdown_cms_render(fixture_len: u32): i32 {
  const status = runPipeline(fixture_len);
  __collect();
  return status;
}
