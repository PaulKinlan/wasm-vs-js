// Track B JavaScript optimization for server.ssr-template.v1:
// Eliminates per-field DataView and TextEncoder/TextDecoder allocations by using
// pre-encoded static template byte slices, a reusable 4 MiB Uint8Array output
// scratch buffer, pure byte-level RFC 3629 fatal UTF-8 validation, 256-entry
// typed lookup tables for HTML text/attribute escaping and RFC 3986 percent
// encoding, and allocation-free decimal/date/price formatting with a 2-digit LUT.
// Equivalence class: bit-identical (426,192 bytes, FNV-1a 0x7c5fa247).

export const RECORDS = 1_000;
export const FIXTURE_MAGIC = 0x31465353; // SSF1, little endian.
export const OUTPUT_MAGIC = 0x314f5353; // SSO1, little endian.
export const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
export const TOKEN_COUNT_PER_RESPONSE = 23;

const encoder = new TextEncoder();

// Pre-encoded static template fragments.
const T0 = encoder.encode('<!doctype html><html lang="en"><body><article data-product="');
const T1 = encoder.encode('"><h1>');
const T2 = encoder.encode('</h1><p data-user="');
const T3 = encoder.encode('" aria-label="Catalog for ');
const T4 = encoder.encode('">Hello, ');
const T5 = encoder.encode('.</p><p class="price" data-cents="');
const T6 = encoder.encode('">USD ');
const T7 = encoder.encode('</p><a href="/catalog/');
const T8 = encoder.encode("?for=");
const T9 = encoder.encode('">Open</a><time datetime="');
const T10 = encoder.encode('">');
const T11 = encoder.encode("</time></article></body></html>");

// 256-entry escape classification LUTs.
// 0 = raw byte, 1 = &amp;, 2 = &lt;, 3 = &gt;, 4 = &quot;, 5 = &#39;
const TEXT_ESC = new Uint8Array(256);
TEXT_ESC[38] = 1;
TEXT_ESC[60] = 2;
TEXT_ESC[62] = 3;

const ATTR_ESC = new Uint8Array(256);
ATTR_ESC[38] = 1;
ATTR_ESC[60] = 2;
ATTR_ESC[62] = 3;
ATTR_ESC[34] = 4;
ATTR_ESC[39] = 5;

// 256-entry URL unreserved LUT + precomputed percent-encoding hex nibbles.
const URL_UNRESERVED = new Uint8Array(256);
const HEX_HI = new Uint8Array(256);
const HEX_LO = new Uint8Array(256);
const HEX_CHARS = [48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 65, 66, 67, 68, 69, 70];
for (let b = 0; b < 256; b++) {
  if (
    (b >= 65 && b <= 90) ||
    (b >= 97 && b <= 122) ||
    (b >= 48 && b <= 57) ||
    b === 45 || b === 46 || b === 95 || b === 126
  ) {
    URL_UNRESERVED[b] = 1;
  }
  HEX_HI[b] = HEX_CHARS[b >>> 4];
  HEX_LO[b] = HEX_CHARS[b & 15];
}

// 2-digit ASCII table for fast integer/date/price emission.
const DIG2_HI = new Uint8Array(100);
const DIG2_LO = new Uint8Array(100);
for (let i = 0; i < 100; i++) {
  DIG2_HI[i] = 48 + ((i / 10) | 0);
  DIG2_LO[i] = 48 + (i % 10);
}

// Reusable scratch output buffer and 10-byte decimal scratch.
const scratchOut = new Uint8Array(MAX_OUTPUT_BYTES);
const decScratch = new Uint8Array(12);

// Exact RFC 3629 fatal UTF-8 validation without string allocation.
function validateUtf8(bytes, start, end) {
  let i = start;
  while (i < end) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      i++;
      continue;
    }
    if (b0 < 0xc2) throw new TypeError("invalid UTF-8 lead byte");
    if (b0 <= 0xdf) {
      if (i + 1 >= end || (bytes[i + 1] & 0xc0) !== 0x80) {
        throw new TypeError("invalid 2-byte UTF-8 sequence");
      }
      i += 2;
    } else if (b0 <= 0xef) {
      if (i + 2 >= end) throw new TypeError("truncated 3-byte UTF-8 sequence");
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      if ((b2 & 0xc0) !== 0x80) throw new TypeError("invalid 3-byte UTF-8 continuation");
      if (b0 === 0xe0) {
        if (b1 < 0xa0 || b1 > 0xbf) throw new TypeError("overlong 3-byte UTF-8");
      } else if (b0 === 0xed) {
        if (b1 < 0x80 || b1 > 0x9f) throw new TypeError("UTF-16 surrogate in UTF-8");
      } else if ((b1 & 0xc0) !== 0x80) {
        throw new TypeError("invalid 3-byte UTF-8 continuation");
      }
      i += 3;
    } else if (b0 <= 0xf4) {
      if (i + 3 >= end) throw new TypeError("truncated 4-byte UTF-8 sequence");
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      const b3 = bytes[i + 3];
      if (((b2 & 0xc0) !== 0x80) || ((b3 & 0xc0) !== 0x80)) {
        throw new TypeError("invalid 4-byte UTF-8 continuation");
      }
      if (b0 === 0xf0) {
        if (b1 < 0x90 || b1 > 0xbf) throw new TypeError("overlong 4-byte UTF-8");
      } else if (b0 === 0xf4) {
        if (b1 < 0x80 || b1 > 0x8f) throw new TypeError("UTF-8 code point > U+10FFFF");
      } else if ((b1 & 0xc0) !== 0x80) {
        throw new TypeError("invalid 4-byte UTF-8 continuation");
      }
      i += 4;
    } else {
      throw new TypeError("invalid UTF-8 lead byte");
    }
  }
}

function writeU32(out, p, value) {
  out[p] = value & 0xff;
  out[p + 1] = (value >>> 8) & 0xff;
  out[p + 2] = (value >>> 16) & 0xff;
  out[p + 3] = (value >>> 24) & 0xff;
}

function writeUint(out, p, value) {
  if (value < 100) {
    if (value < 10) {
      out[p] = 48 + value;
      return p + 1;
    }
    out[p] = DIG2_HI[value];
    out[p + 1] = DIG2_LO[value];
    return p + 2;
  }
  let n = 0;
  let v = value;
  while (v >= 100) {
    const q = Math.floor(v / 100);
    const r = v - q * 100;
    decScratch[n++] = DIG2_LO[r];
    decScratch[n++] = DIG2_HI[r];
    v = q;
  }
  if (v < 10) {
    out[p++] = 48 + v;
  } else {
    out[p++] = DIG2_HI[v];
    out[p++] = DIG2_LO[v];
  }
  while (n > 0) out[p++] = decScratch[--n];
  return p;
}

function writeEscaped(out, p, src, start, end, lut) {
  for (let i = start; i < end; i++) {
    const b = src[i];
    const kind = lut[b];
    if (kind === 0) {
      out[p++] = b;
    } else if (kind === 1) {
      out[p] = 38; out[p + 1] = 97; out[p + 2] = 109; out[p + 3] = 112; out[p + 4] = 59;
      p += 5;
    } else if (kind === 2) {
      out[p] = 38; out[p + 1] = 108; out[p + 2] = 116; out[p + 3] = 59;
      p += 4;
    } else if (kind === 3) {
      out[p] = 38; out[p + 1] = 103; out[p + 2] = 116; out[p + 3] = 59;
      p += 4;
    } else if (kind === 4) {
      out[p] = 38; out[p + 1] = 113; out[p + 2] = 117; out[p + 3] = 111; out[p + 4] = 116; out[p + 5] = 59;
      p += 6;
    } else {
      out[p] = 38; out[p + 1] = 35; out[p + 2] = 51; out[p + 3] = 57; out[p + 4] = 59;
      p += 5;
    }
  }
  return p;
}

function writeUrlComponent(out, p, src, start, end) {
  for (let i = start; i < end; i++) {
    const b = src[i];
    if (URL_UNRESERVED[b]) {
      out[p++] = b;
    } else {
      out[p] = 37;
      out[p + 1] = HEX_HI[b];
      out[p + 2] = HEX_LO[b];
      p += 3;
    }
  }
  return p;
}

export function renderSsrOpt(fixture) {
  if (!(fixture instanceof Uint8Array)) throw new TypeError("fixture must be Uint8Array");
  const fixLen = fixture.length;
  if (fixLen < 8) throw new Error("truncated u32 field");
  const magic = (fixture[0] | (fixture[1] << 8) | (fixture[2] << 16) | (fixture[3] << 24)) >>> 0;
  const count = (fixture[4] | (fixture[5] << 8) | (fixture[6] << 16) | (fixture[7] << 24)) >>> 0;
  if (magic !== FIXTURE_MAGIC) throw new Error("fixture magic mismatch");
  if (count !== RECORDS) throw new Error("fixture record count mismatch");

  const out = scratchOut;
  writeU32(out, 0, OUTPUT_MAGIC);
  writeU32(out, 4, RECORDS);
  let op = 8;
  let ip = 8;

  const t0Len = T0.length;
  const t1Len = T1.length;
  const t2Len = T2.length;
  const t3Len = T3.length;
  const t4Len = T4.length;
  const t5Len = T5.length;
  const t6Len = T6.length;
  const t7Len = T7.length;
  const t8Len = T8.length;
  const t9Len = T9.length;
  const t10Len = T10.length;
  const t11Len = T11.length;

  for (let index = 0; index < RECORDS; index++) {
    if (ip + 20 > fixLen) throw new Error("truncated u32 field");
    const productId = (fixture[ip] | (fixture[ip + 1] << 8) | (fixture[ip + 2] << 16) | (fixture[ip + 3] << 24)) >>> 0;
    const userId = (fixture[ip + 4] | (fixture[ip + 5] << 8) | (fixture[ip + 6] << 16) | (fixture[ip + 7] << 24)) >>> 0;
    const priceCents = (fixture[ip + 8] | (fixture[ip + 9] << 8) | (fixture[ip + 10] << 16) | (fixture[ip + 11] << 24)) >>> 0;
    const dateYmd = (fixture[ip + 12] | (fixture[ip + 13] << 8) | (fixture[ip + 14] << 16) | (fixture[ip + 15] << 24)) >>> 0;
    const prodLen = (fixture[ip + 16] | (fixture[ip + 17] << 8) | (fixture[ip + 18] << 16) | (fixture[ip + 19] << 24)) >>> 0;
    ip += 20;
    if (prodLen > 65_536 || ip + prodLen + 4 > fixLen) throw new Error("truncated or oversized string field");
    const prodStart = ip;
    const prodEnd = ip + prodLen;
    validateUtf8(fixture, prodStart, prodEnd);
    ip = prodEnd;

    const userLen = (fixture[ip] | (fixture[ip + 1] << 8) | (fixture[ip + 2] << 16) | (fixture[ip + 3] << 24)) >>> 0;
    ip += 4;
    if (userLen > 65_536 || ip + userLen + 4 > fixLen) throw new Error("truncated or oversized string field");
    const userStart = ip;
    const userEnd = ip + userLen;
    validateUtf8(fixture, userStart, userEnd);
    ip = userEnd;

    const slugLen = (fixture[ip] | (fixture[ip + 1] << 8) | (fixture[ip + 2] << 16) | (fixture[ip + 3] << 24)) >>> 0;
    ip += 4;
    if (slugLen > 65_536 || ip + slugLen > fixLen) throw new Error("truncated or oversized string field");
    const slugStart = ip;
    const slugEnd = ip + slugLen;
    validateUtf8(fixture, slugStart, slugEnd);
    ip = slugEnd;

    const year = Math.floor(dateYmd / 10_000);
    const month = Math.floor(dateYmd / 100) % 100;
    const day = dateYmd % 100;
    if (year < 2026 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 28) {
      throw new Error("date outside frozen Gregorian subset");
    }

    // Worst-case response size check once per record (max expansion is 6x attr + 5x text + 3x url + fixed overhead)
    const maxNeed = 320 + prodLen * 5 + userLen * 14 + slugLen * 3;
    if (op + maxNeed > MAX_OUTPUT_BYTES) {
      throw new Error("output capacity exceeded");
    }

    const lengthOffset = op;
    op += 4;
    const bodyStart = op;

    out.set(T0, op); op += t0Len;
    op = writeUint(out, op, productId);
    out.set(T1, op); op += t1Len;
    op = writeEscaped(out, op, fixture, prodStart, prodEnd, TEXT_ESC);
    out.set(T2, op); op += t2Len;
    op = writeUint(out, op, userId);
    out.set(T3, op); op += t3Len;
    op = writeEscaped(out, op, fixture, userStart, userEnd, ATTR_ESC);
    out.set(T4, op); op += t4Len;
    op = writeEscaped(out, op, fixture, userStart, userEnd, TEXT_ESC);
    out.set(T5, op); op += t5Len;
    op = writeUint(out, op, priceCents);
    out.set(T6, op); op += t6Len;
    const dollars = Math.floor(priceCents / 100);
    const centsRem = priceCents - dollars * 100;
    op = writeUint(out, op, dollars);
    out[op++] = 46;
    out[op++] = DIG2_HI[centsRem];
    out[op++] = DIG2_LO[centsRem];
    out.set(T7, op); op += t7Len;
    op = writeUrlComponent(out, op, fixture, slugStart, slugEnd);
    out.set(T8, op); op += t8Len;
    op = writeUrlComponent(out, op, fixture, userStart, userEnd);
    out.set(T9, op); op += t9Len;

    // Emit YYYY-MM-DD directly using 2-digit LUT, then reuse for the element body.
    const yrHi = (year / 100) | 0;
    const yrLo = year - yrHi * 100;
    const d0 = DIG2_HI[yrHi], d1 = DIG2_LO[yrHi];
    const d2 = DIG2_HI[yrLo], d3 = DIG2_LO[yrLo];
    const d5 = DIG2_HI[month], d6 = DIG2_LO[month];
    const d8 = DIG2_HI[day], d9 = DIG2_LO[day];

    out[op] = d0; out[op + 1] = d1; out[op + 2] = d2; out[op + 3] = d3;
    out[op + 4] = 45;
    out[op + 5] = d5; out[op + 6] = d6;
    out[op + 7] = 45;
    out[op + 8] = d8; out[op + 9] = d9;
    op += 10;

    out.set(T10, op); op += t10Len;

    out[op] = d0; out[op + 1] = d1; out[op + 2] = d2; out[op + 3] = d3;
    out[op + 4] = 45;
    out[op + 5] = d5; out[op + 6] = d6;
    out[op + 7] = 45;
    out[op + 8] = d8; out[op + 9] = d9;
    op += 10;

    out.set(T11, op); op += t11Len;

    writeU32(out, lengthOffset, op - bodyStart);
  }

  if (ip !== fixLen) throw new Error("fixture has trailing bytes");
  const output = out.slice(0, op);
  return {
    output,
    counters: {
      responses: RECORDS,
      "parsed-fields": RECORDS * 7,
      "template-tokens": RECORDS * TOKEN_COUNT_PER_RESPONSE,
      "text-escapes": RECORDS * 2,
      "attribute-escapes": RECORDS,
      "url-escapes": RECORDS * 2,
      "integer-formats": RECORDS * 4,
      "date-formats": RECORDS * 2,
      "input-bytes": fixLen,
      "output-bytes": output.length,
      allocations: 1,
      "boundary-crossings": 0,
    },
  };
}
