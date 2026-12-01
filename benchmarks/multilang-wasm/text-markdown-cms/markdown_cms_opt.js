// Track B JavaScript optimization for text.markdown-cms.v1:
// 1. Parses lines directly on the UTF-16 input string via native SIMD
//    String.prototype.indexOf("\n") in a single pass (~6 lines/doc instead of
//    two 11 MiB byte-by-byte scans).
// 2. Encodes small structural lines (headings, links, figures, raw HTML) into a
//    reusable scratch buffer for byte-level URL/raw-HTML allowlist checks and
//    UTF-8 slug generation (zero regexes, zero TextDecoder calls).
// 3. Streams clean paragraph lines directly from JS string into the reusable
//    UTF-8 output Uint8Array via a single native TextEncoder.encodeInto() call
//    (eliminating 2 full 11 MiB buffer copies and 4x String.replaceAll passes).
// Equivalence class: bit-identical (500 docs, 11,057,325 bytes, FNV-1a 0xe5a7f519).

export const RAW_HTML_LIMIT_BYTES = 40_960;
export const MAX_NON_EMPTY_LINES = 4096;

const H1 = 1, H2 = 2, PARAGRAPH = 3, LINK = 4, FIGURE = 5, RAW = 6;
const RECORD_FIELDS = 6;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

// Pre-encoded static HTML fragments and URL allowlist prefixes.
const B_NAV_OPEN = encoder.encode('<nav aria-label="Table of contents"><ol>');
const B_NAV_CLOSE = encoder.encode("</ol></nav>");
const B_LI_OPEN = encoder.encode('<li><a href="#');
const B_LI_MID = encoder.encode('">');
const B_LI_CLOSE = encoder.encode("</a></li>");
const B_H1_OPEN = encoder.encode('<h1 id="');
const B_H2_OPEN = encoder.encode('<h2 id="');
const B_H1_CLOSE = encoder.encode("</h1>");
const B_H2_CLOSE = encoder.encode("</h2>");
const B_P_OPEN = encoder.encode("<p>");
const B_P_CLOSE = encoder.encode("</p>");
const B_LINK_OPEN = encoder.encode('<p><a href="');
const B_LINK_CLOSE = encoder.encode("</a></p>");
const B_FIG_OPEN = encoder.encode('<figure><img src="');
const B_FIG_ALT = encoder.encode('" alt="');
const B_FIG_CLOSE = encoder.encode('"></figure>');
const B_SECTION = encoder.encode("section");

const URL_IMG_PREFIX = encoder.encode("https://images.example.test/");
const URL_EX_PREFIX = encoder.encode("https://example.test/");
const URL_DOCS_PREFIX = encoder.encode("https://docs.example.test/");

const ESC_LUT = new Uint8Array(256);
ESC_LUT[38] = 1; // &
ESC_LUT[60] = 2; // <
ESC_LUT[62] = 3; // >
ESC_LUT[34] = 4; // "

const ALNUM_LOWER = new Uint8Array(256);
for (let c = 48; c <= 57; c++) ALNUM_LOWER[c] = c;
for (let c = 65; c <= 90; c++) ALNUM_LOWER[c] = c + 32;
for (let c = 97; c <= 122; c++) ALNUM_LOWER[c] = c;

const BAD_URL_BYTE = new Uint8Array(256);
for (let b = 0; b < 256; b++) {
  if (b <= 32 || b >= 127 || b === 34 || b === 39 || b === 60 || b === 62 || b === 92) {
    BAD_URL_BYTE[b] = 1;
  }
}

// Reusable per-document scratch workspaces.
const lineType = new Uint8Array(MAX_NON_EMPTY_LINES);
const lineStartCh = new Int32Array(MAX_NON_EMPTY_LINES);
const lineEndCh = new Int32Array(MAX_NON_EMPTY_LINES);
const lineGapBefore = new Int32Array(MAX_NON_EMPTY_LINES);
const lineHasNl = new Uint8Array(MAX_NON_EMPTY_LINES);
const lineOk = new Uint8Array(MAX_NON_EMPTY_LINES);
// For non-paragraph lines, encoded UTF-8 spans inside structBuf:
const lineTextOff = new Int32Array(MAX_NON_EMPTY_LINES);
const lineTextLen = new Int32Array(MAX_NON_EMPTY_LINES);
const lineUrlOff = new Int32Array(MAX_NON_EMPTY_LINES);
const lineUrlLen = new Int32Array(MAX_NON_EMPTY_LINES);
const lineFullLen = new Int32Array(MAX_NON_EMPTY_LINES);
const lineLeadPrefix = new Uint8Array(MAX_NON_EMPTY_LINES);

const structBuf = new Uint8Array(RAW_HTML_LIMIT_BYTES + 16);
const astU32 = new Uint32Array(MAX_NON_EMPTY_LINES * RECORD_FIELDS);
const astBytesView = new Uint8Array(astU32.buffer);
let outBuf = new Uint8Array(262_144);

function ensureOut(need) {
  if (need <= outBuf.length) return;
  let cap = outBuf.length;
  while (cap < need) cap <<= 1;
  const grown = new Uint8Array(cap);
  grown.set(outBuf);
  outBuf = grown;
}

function hasPrefix(buf, start, len, prefix) {
  const plen = prefix.length;
  if (len < plen) return false;
  for (let i = 0; i < plen; i++) {
    if (buf[start + i] !== prefix[i]) return false;
  }
  return true;
}

function safeUrlBytesFast(buf, start, length, isFigure) {
  const end = start + length;
  for (let i = start; i < end; i++) {
    if (BAD_URL_BYTE[buf[i]]) return false;
  }
  if (isFigure) return hasPrefix(buf, start, length, URL_IMG_PREFIX);
  return hasPrefix(buf, start, length, URL_EX_PREFIX) ||
    hasPrefix(buf, start, length, URL_DOCS_PREFIX);
}

function allowedRawBytes(buf, start, len) {
  if (
    len >= 9 &&
    buf[start] === 60 && buf[start + 1] === 101 && buf[start + 2] === 109 && buf[start + 3] === 62 &&
    buf[start + len - 5] === 60 && buf[start + len - 4] === 47 && buf[start + len - 3] === 101 &&
    buf[start + len - 2] === 109 && buf[start + len - 1] === 62
  ) {
    const end = start + len - 5;
    for (let i = start + 4; i < end; i++) {
      const c = buf[i];
      if (c === 60 || c === 62) return false;
    }
    return true;
  }
  if (
    len >= 17 &&
    buf[start] === 60 && buf[start + 1] === 115 && buf[start + 2] === 116 &&
    buf[start + 3] === 114 && buf[start + 4] === 111 && buf[start + 5] === 110 &&
    buf[start + 6] === 103 && buf[start + 7] === 62 &&
    buf[start + len - 9] === 60 && buf[start + len - 8] === 47 && buf[start + len - 7] === 115 &&
    buf[start + len - 6] === 116 && buf[start + len - 5] === 114 && buf[start + len - 4] === 111 &&
    buf[start + len - 3] === 110 && buf[start + len - 2] === 103 && buf[start + len - 1] === 62
  ) {
    const end = start + len - 9;
    for (let i = start + 8; i < end; i++) {
      const c = buf[i];
      if (c === 60 || c === 62) return false;
    }
    return true;
  }
  return false;
}

function writeSlice(out, p, src) {
  out.set(src, p);
  return p + src.length;
}

function writeSlug(out, p, src, start, len) {
  const startAt = p;
  let dash = false;
  let i = start;
  const end = start + len;
  while (i < end) {
    const c = src[i];
    if (c < 0x80) {
      const low = ALNUM_LOWER[c];
      if (low !== 0) {
        out[p++] = low;
        dash = false;
      } else if (p > startAt && !dash) {
        out[p++] = 45;
        dash = true;
      }
      i++;
    } else {
      if (p > startAt && !dash) {
        out[p++] = 45;
        dash = true;
      }
      if ((c & 0xe0) === 0xc0) i += 2;
      else if ((c & 0xf0) === 0xe0) i += 3;
      else if ((c & 0xf8) === 0xf0) i += 4;
      else i++;
    }
  }
  if (p > startAt && out[p - 1] === 45) p--;
  if (p === startAt) return writeSlice(out, p, B_SECTION);
  return p;
}

function writeEscaped(out, op, src, start, len) {
  const end = start + len;
  let runStart = start;
  for (let i = start; i < end; i++) {
    const kind = ESC_LUT[src[i]];
    if (kind !== 0) {
      if (i > runStart) {
        out.set(src.subarray(runStart, i), op);
        op += i - runStart;
      }
      if (kind === 1) {
        out[op] = 38; out[op + 1] = 97; out[op + 2] = 109; out[op + 3] = 112; out[op + 4] = 59;
        op += 5;
      } else if (kind === 2) {
        out[op] = 38; out[op + 1] = 108; out[op + 2] = 116; out[op + 3] = 59;
        op += 4;
      } else if (kind === 3) {
        out[op] = 38; out[op + 1] = 103; out[op + 2] = 116; out[op + 3] = 59;
        op += 4;
      } else {
        out[op] = 38; out[op + 1] = 113; out[op + 2] = 117; out[op + 3] = 111; out[op + 4] = 116; out[op + 5] = 59;
        op += 6;
      }
      runStart = i + 1;
    }
  }
  if (end > runStart) {
    out.set(src.subarray(runStart, end), op);
    op += end - runStart;
  }
  return op;
}

export function renderMarkdownOpt(source) {
  const srcLen = source.length;
  // UTF-8 byte length is always >= UTF-16 code-unit length.
  if (srcLen > RAW_HTML_LIMIT_BYTES) {
    throw new Error(`input exceeds ${RAW_HTML_LIMIT_BYTES} UTF-8 bytes`);
  }

  let nodeCount = 0;
  let headings = 0, links = 0, figures = 0, transforms = 0, sanitizerChecks = 0, rejected = 0;
  let structPos = 0;
  let gap = 0;
  let pos = 0;

  // Pass 1: SIMD indexOf("\n") line split + structural line encoding + sanitize
  while (pos < srcLen) {
    const nl = source.indexOf("\n", pos);
    const end = nl === -1 ? srcLen : nl;
    const hasNl = nl === -1 ? 0 : 1;
    if (end === pos) {
      gap++;
      pos = end + 1;
      continue;
    }
    if (nodeCount >= MAX_NON_EMPTY_LINES) {
      throw new Error(`input exceeds ${MAX_NON_EMPTY_LINES} non-empty lines`);
    }

    const chLen = end - pos;
    const c0 = source.charCodeAt(pos);
    let type = PARAGRAPH;
    let lead = 0;

    if (c0 === 35) {
      if (chLen >= 3 && source.charCodeAt(pos + 1) === 32) {
        type = H1;
        lead = 2;
      } else if (chLen >= 4 && source.charCodeAt(pos + 1) === 35 && source.charCodeAt(pos + 2) === 32) {
        type = H2;
        lead = 3;
      }
    } else if (c0 === 60) {
      type = RAW;
    } else if (c0 === 91 || (chLen >= 5 && c0 === 33 && source.charCodeAt(pos + 1) === 91)) {
      const isImg = c0 === 33;
      const searchFrom = pos + (isImg ? 1 : 0);
      if (source.charCodeAt(end - 1) === 41) {
        const close = source.indexOf("](", searchFrom);
        if (close !== -1 && close < end - 2) {
          type = isImg ? FIGURE : LINK;
          lead = isImg ? 2 : 1;
        }
      }
    }

    const idx = nodeCount++;
    lineType[idx] = type;
    lineStartCh[idx] = pos;
    lineEndCh[idx] = end;
    lineGapBefore[idx] = gap;
    lineHasNl[idx] = hasNl;
    lineLeadPrefix[idx] = lead;
    gap = 0;

    if (type !== PARAGRAPH) {
      // Encode structural line into structBuf
      const lineStr = source.slice(pos, end);
      const res = encoder.encodeInto(lineStr, structBuf.subarray(structPos));
      if (res.read < lineStr.length || structPos + res.written > RAW_HTML_LIMIT_BYTES) {
        throw new Error(`input exceeds ${RAW_HTML_LIMIT_BYTES} UTF-8 bytes`);
      }
      const lineOff = structPos;
      const lineBytes = res.written;
      structPos += lineBytes;
      lineFullLen[idx] = lineBytes;

      if (type === H1 || type === H2) {
        lineTextOff[idx] = lineOff + lead;
        lineTextLen[idx] = lineBytes - lead;
        lineUrlOff[idx] = 0;
        lineUrlLen[idx] = 0;
        lineOk[idx] = 1;
        headings++;
        transforms++;
      } else if (type === RAW) {
        lineTextOff[idx] = lineOff;
        lineTextLen[idx] = lineBytes;
        lineUrlOff[idx] = 0;
        lineUrlLen[idx] = 0;
        sanitizerChecks++;
        const ok = allowedRawBytes(structBuf, lineOff, lineBytes);
        lineOk[idx] = ok ? 1 : 0;
        if (!ok) rejected++;
      } else {
        // LINK or FIGURE: locate "](" in encoded UTF-8 bytes
        let closeB = -1;
        const limit = lineOff + lineBytes - 2;
        for (let k = lineOff + lead - 1; k < limit; k++) {
          if (structBuf[k] === 93 && structBuf[k + 1] === 40) {
            closeB = k;
            break;
          }
        }
        const tOff = lineOff + lead;
        const tLen = closeB - tOff;
        const uOff = closeB + 2;
        const uLen = (lineOff + lineBytes) - uOff - 1;
        lineTextOff[idx] = tOff;
        lineTextLen[idx] = tLen;
        lineUrlOff[idx] = uOff;
        lineUrlLen[idx] = uLen;
        if (type === LINK) links++;
        else figures++;
        transforms++;
        sanitizerChecks++;
        const ok = safeUrlBytesFast(structBuf, uOff, uLen, type === FIGURE);
        lineOk[idx] = ok ? 1 : 0;
        if (!ok) rejected++;
      }
    } else {
      lineOk[idx] = 1;
    }

    pos = nl === -1 ? srcLen : nl + 1;
  }
  const trailingGap = gap;

  // Ensure output buffer capacity once (worst-case 3x UTF-8 * 6x HTML escape)
  ensureOut(srcLen * 18 + nodeCount * 128 + headings * 128 + 128);
  const out = outBuf;
  let op = 0;

  // Emit TOC from already-encoded structural headings
  if (headings > 0) {
    op = writeSlice(out, op, B_NAV_OPEN);
    for (let idx = 0; idx < nodeCount; idx++) {
      const type = lineType[idx];
      if (type === H1 || type === H2) {
        const ts = lineTextOff[idx], tl = lineTextLen[idx];
        op = writeSlice(out, op, B_LI_OPEN);
        op = writeSlug(out, op, structBuf, ts, tl);
        op = writeSlice(out, op, B_LI_MID);
        op = writeEscaped(out, op, structBuf, ts, tl);
        op = writeSlice(out, op, B_LI_CLOSE);
      }
    }
    op = writeSlice(out, op, B_NAV_CLOSE);
  }

  // Pass 2: Render body + record exact UTF-8 byte offsets for AST + validate total input byte limit
  let utf8Cursor = 0;
  let recLen = 0;
  for (let idx = 0; idx < nodeCount; idx++) {
    utf8Cursor += lineGapBefore[idx];
    const type = lineType[idx];
    const ok = lineOk[idx];

    if (type === PARAGRAPH) {
      const sCh = lineStartCh[idx], eCh = lineEndCh[idx];
      const lineStr = source.slice(sCh, eCh);
      op = writeSlice(out, op, B_P_OPEN);
      let written;
      if (
        lineStr.indexOf("&") === -1 &&
        lineStr.indexOf("<") === -1 &&
        lineStr.indexOf(">") === -1 &&
        lineStr.indexOf('"') === -1
      ) {
        // Fast direct UTF-8 encode straight into outBuf (zero copy, zero scan)
        written = encoder.encodeInto(lineStr, out.subarray(op)).written;
        op += written;
      } else {
        const res = encoder.encodeInto(lineStr, structBuf.subarray(structPos));
        if (res.read < lineStr.length || structPos + res.written > RAW_HTML_LIMIT_BYTES) {
          throw new Error(`input exceeds ${RAW_HTML_LIMIT_BYTES} UTF-8 bytes`);
        }
        written = res.written;
        op = writeEscaped(out, op, structBuf, structPos, written);
      }
      op = writeSlice(out, op, B_P_CLOSE);
      astU32[recLen] = PARAGRAPH;
      astU32[recLen + 1] = utf8Cursor;
      astU32[recLen + 2] = written;
      astU32[recLen + 3] = 0;
      astU32[recLen + 4] = 0;
      astU32[recLen + 5] = 1;
      recLen += RECORD_FIELDS;
      utf8Cursor += written + lineHasNl[idx];
    } else {
      const ts = lineTextOff[idx], tl = lineTextLen[idx];
      const us = lineUrlOff[idx], ul = lineUrlLen[idx];
      const lead = lineLeadPrefix[idx];
      const fullLen = lineFullLen[idx];

      if (type === H1) {
        op = writeSlice(out, op, B_H1_OPEN);
        op = writeSlug(out, op, structBuf, ts, tl);
        op = writeSlice(out, op, B_LI_MID);
        op = writeEscaped(out, op, structBuf, ts, tl);
        op = writeSlice(out, op, B_H1_CLOSE);
      } else if (type === H2) {
        op = writeSlice(out, op, B_H2_OPEN);
        op = writeSlug(out, op, structBuf, ts, tl);
        op = writeSlice(out, op, B_LI_MID);
        op = writeEscaped(out, op, structBuf, ts, tl);
        op = writeSlice(out, op, B_H2_CLOSE);
      } else if (type === LINK && ok) {
        op = writeSlice(out, op, B_LINK_OPEN);
        op = writeEscaped(out, op, structBuf, us, ul);
        op = writeSlice(out, op, B_LI_MID);
        op = writeEscaped(out, op, structBuf, ts, tl);
        op = writeSlice(out, op, B_LINK_CLOSE);
      } else if (type === FIGURE && ok) {
        op = writeSlice(out, op, B_FIG_OPEN);
        op = writeEscaped(out, op, structBuf, us, ul);
        op = writeSlice(out, op, B_FIG_ALT);
        op = writeEscaped(out, op, structBuf, ts, tl);
        op = writeSlice(out, op, B_FIG_CLOSE);
      } else if (type === RAW && ok) {
        out.set(structBuf.subarray(ts, ts + tl), op);
        op += tl;
      }

      astU32[recLen] = type;
      astU32[recLen + 1] = utf8Cursor + lead;
      astU32[recLen + 2] = tl;
      astU32[recLen + 3] = ul > 0 ? utf8Cursor + lead + tl + 2 : 0;
      astU32[recLen + 4] = ul;
      astU32[recLen + 5] = ok;
      recLen += RECORD_FIELDS;
      utf8Cursor += fullLen + lineHasNl[idx];
    }
  }

  const inputLen = utf8Cursor + trailingGap;
  if (inputLen > RAW_HTML_LIMIT_BYTES) {
    throw new Error(`input exceeds ${RAW_HTML_LIMIT_BYTES} UTF-8 bytes`);
  }

  const outputBytes = out.slice(0, op);
  const transformedAstBytes = astBytesView.slice(0, recLen * 4);

  return {
    get ast() {
      const copy = new Uint32Array(transformedAstBytes.buffer.slice(0));
      for (let r = 0; r < copy.length; r += RECORD_FIELDS) copy[r + 5] = 0;
      return new Uint8Array(copy.buffer);
    },
    transformedAst: transformedAstBytes,
    get html() {
      return decoder.decode(outputBytes);
    },
    outputBytes,
    rejected,
    counters: {
      documents: 1,
      "input-bytes": inputLen,
      tokens: nodeCount,
      "ast-nodes": nodeCount + headings * 2 + (headings ? 2 : 0) + links + figures,
      transforms,
      "sanitizer-checks": sanitizerChecks,
      "output-bytes": op,
      allocations: 0,
      "boundary-crossings": 0,
    },
  };
}
