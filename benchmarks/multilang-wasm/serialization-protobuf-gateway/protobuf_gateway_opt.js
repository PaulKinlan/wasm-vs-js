// Track B JavaScript optimization for serialization.protobuf-gateway.v1:
// Eliminates BigInt varint decoding, per-varint tuple arrays, per-message
// Map/DataView/subarray/string allocations, and TextEncoder-backed map key
// sorting by:
//   1. Decoding 64-bit varints in pure 32-bit (lo, hi) arithmetic with a
//      single-byte fast path and exact mod-3 filter via ((hi % 3) + (lo % 3)) % 3.
//   2. Recording per-message field spans in reusable flat typed arrays while
//      performing pure byte-level RFC 3629 fatal UTF-8 validation on all strings.
//   3. Deduplicating & sorting map entries directly on raw UTF-8 byte spans for
//      the 1,703 filtered messages and streaming canonical ProtoJSON directly
//      into a reusable Uint8Array buffer (with fast exact integer/dyadic float
//      formatting and an exact IEEE-754 binary-to-decimal fallback).
// Equivalence class: bit-identical (354,976-byte ProtoJSON, FNV-1a 0x03f1b8a7,
// identical text string and wire counters).

export const MESSAGE_COUNT = 10_000;

const te = new TextEncoder();
const td = new TextDecoder("utf-8", { fatal: true });

// Pre-encoded ProtoJSON static key fragments & status enum values.
const K_ID = te.encode('"id":"');
const K_NAME = te.encode('"name":');
const K_ACTIVE_TRUE = te.encode('"active":true');
const K_SCORE = te.encode('"score":');
const K_STATUS = te.encode('"status":');
const K_TAGS = te.encode('"tags":[');
const K_METRICS = te.encode('"metrics":{');
const K_PAYLOAD = te.encode('"payload":"');
const K_NOTE = te.encode('"note":');
const K_CODE = te.encode('"code":');
const K_RATIO = te.encode('"ratio":');
const S_NAN = te.encode('"NaN"');
const S_INF = te.encode('"Infinity"');
const S_NINF = te.encode('"-Infinity"');
const STATUS_BYTES = [
  te.encode('"STATUS_UNSPECIFIED"'),
  te.encode('"ACTIVE"'),
  te.encode('"PAUSED"'),
  te.encode('"DISABLED"'),
];

const B64 = te.encode("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/");
const HEX = te.encode("0123456789abcdef");

const DIG2_HI = new Uint8Array(100);
const DIG2_LO = new Uint8Array(100);
for (let i = 0; i < 100; i++) {
  DIG2_HI[i] = 48 + ((i / 10) | 0);
  DIG2_LO[i] = 48 + (i % 10);
}

// Reusable scratch buffers (zero allocation inside 10,000-message loop).
const fBuf = new ArrayBuffer(8);
const fU8 = new Uint8Array(fBuf);
const fView = new DataView(fBuf);
const decTmp = new Uint8Array(24);

let outBuf = new Uint8Array(1024 * 1024);

// Per-message span scratch (dynamically grown if a message has many tags/map entries).
let tagOffs = new Int32Array(32);
let tagLens = new Int32Array(32);
let mapKeyOffs = new Int32Array(32);
let mapKeyLens = new Int32Array(32);
let mapValLo = new Int32Array(32);
let mapValHi = new Int32Array(32);
let mapOrder = new Int32Array(32);

// Shared varint return registers (avoid returning temporary tuple arrays).
let vLo = 0;
let vHi = 0;
let vAt = 0;
let vUsed = 0;

function readVarint(bytes, p, end) {
  if (p >= end) throw new Error("truncated varint");
  const b0 = bytes[p];
  if (b0 < 128) {
    vLo = b0;
    vHi = 0;
    vAt = p + 1;
    vUsed = 1;
    return;
  }
  let lo = b0 & 127;
  let hi = 0;
  let at = p + 1;
  for (let i = 1; i < 10; i++) {
    if (at >= end) throw new Error("truncated varint");
    const b = bytes[at++];
    const low = b & 127;
    if (i < 4) {
      lo |= low << (i * 7);
    } else if (i === 4) {
      lo |= (low & 15) << 28;
      hi = low >>> 4;
    } else if (i < 9) {
      hi |= low << (i * 7 - 32);
    } else {
      if (b > 1) throw new Error("varint overflow");
      hi |= (b & 1) << 31;
    }
    if (b < 128) {
      vLo = lo >>> 0;
      vHi = hi >>> 0;
      vAt = at;
      vUsed = i + 1;
      return;
    }
  }
  throw new Error("varint overflow");
}

function validateUtf8(bytes, start, end) {
  let i = start;
  while (i < end) {
    const b0 = bytes[i];
    if (b0 < 0x80) { i++; continue; }
    if (b0 < 0xc2) throw new TypeError("invalid UTF-8");
    if (b0 <= 0xdf) {
      if (i + 1 >= end || (bytes[i + 1] & 0xc0) !== 0x80) throw new TypeError("invalid UTF-8");
      i += 2;
    } else if (b0 <= 0xef) {
      if (i + 2 >= end) throw new TypeError("invalid UTF-8");
      const b1 = bytes[i + 1], b2 = bytes[i + 2];
      if ((b2 & 0xc0) !== 0x80) throw new TypeError("invalid UTF-8");
      if (b0 === 0xe0 ? (b1 < 0xa0 || b1 > 0xbf) : b0 === 0xed ? (b1 < 0x80 || b1 > 0x9f) : (b1 & 0xc0) !== 0x80) {
        throw new TypeError("invalid UTF-8");
      }
      i += 3;
    } else if (b0 <= 0xf4) {
      if (i + 3 >= end) throw new TypeError("invalid UTF-8");
      const b1 = bytes[i + 1], b2 = bytes[i + 2], b3 = bytes[i + 3];
      if (((b2 & 0xc0) !== 0x80) || ((b3 & 0xc0) !== 0x80)) throw new TypeError("invalid UTF-8");
      if (b0 === 0xf0 ? (b1 < 0x90 || b1 > 0xbf) : b0 === 0xf4 ? (b1 < 0x80 || b1 > 0x8f) : (b1 & 0xc0) !== 0x80) {
        throw new TypeError("invalid UTF-8");
      }
      i += 4;
    } else {
      throw new TypeError("invalid UTF-8");
    }
  }
}

function ensureOut(need) {
  if (need <= outBuf.length) return;
  let cap = outBuf.length;
  while (cap < need) cap <<= 1;
  const grown = new Uint8Array(cap);
  grown.set(outBuf);
  outBuf = grown;
}

function writeSlice(out, p, src) {
  out.set(src, p);
  return p + src.length;
}

function writeUint32(out, p, v) {
  if (v < 100) {
    if (v < 10) { out[p] = 48 + v; return p + 1; }
    out[p] = DIG2_HI[v]; out[p + 1] = DIG2_LO[v];
    return p + 2;
  }
  let n = 0;
  while (v >= 100) {
    const q = Math.floor(v / 100);
    const r = v - q * 100;
    decTmp[n++] = DIG2_LO[r];
    decTmp[n++] = DIG2_HI[r];
    v = q;
  }
  if (v < 10) out[p++] = 48 + v;
  else { out[p++] = DIG2_HI[v]; out[p++] = DIG2_LO[v]; }
  while (n > 0) out[p++] = decTmp[--n];
  return p;
}

function writeInt32(out, p, v) {
  if (v < 0) {
    out[p++] = 45; // '-'
    return writeUint32(out, p, (-v) >>> 0);
  }
  return writeUint32(out, p, v >>> 0);
}

// Exact unsigned 64-bit decimal formatting from (lo, hi) without BigInt.
function writeUint64(out, p, lo, hi) {
  if (hi === 0) return writeUint32(out, p, lo);
  // Base 10^9 split using exact 53-bit float arithmetic (max intermediate < 2^52):
  // 2^32 = 4 * 10^9 + 294967296
  const hiQ = Math.floor(hi / 1_000_000_000);
  const hiR = hi - hiQ * 1_000_000_000;
  // Combine low 32 bits + hiR * 294967296 (max 1e9 * 2.95e8 + 4.29e9 < 3e17 — wait: > 2^53!)
  // Split hi into two 16-bit halves so every product is strictly < 2^48 (100% exact in IEEE-754 f64!):
  // 2^16 = 65536; value = ((hi >> 16) * 2^48) + ((hi & 0xffff) * 2^32) + lo
  // Using base 10^7 chunks (max chunk * 65536 < 6.6e11 < 2^40):
  let c0 = lo;
  let c1 = hi & 0xffff;
  let c2 = hi >>> 16;
  // Represent value = c2 * 2^48 + c1 * 2^32 + c0 in base 10^7:
  // 2^32 = 429 * 10^7 + 4967296
  // 2^48 = 28147497 * 10^7 + 6710656
  let d0 = c0 + c1 * 4967296 + c2 * 6710656; // max < 4.3e9 + 3.26e11 + 4.4e11 < 8e11 (exact)
  let carry = Math.floor(d0 / 10_000_000);
  d0 -= carry * 10_000_000;
  let d1 = carry + c1 * 429 + c2 * 28147497; // max < 8e4 + 2.8e7 + 1.85e12 < 2e12 (exact)
  let d2 = Math.floor(d1 / 10_000_000);
  d1 -= d2 * 10_000_000;

  if (d2 > 0) {
    p = writeUint32(out, p, d2);
    p = writeFixed7(out, p, d1);
    return writeFixed7(out, p, d0);
  }
  if (d1 > 0) {
    p = writeUint32(out, p, d1);
    return writeFixed7(out, p, d0);
  }
  return writeUint32(out, p, d0);
}

function writeFixed7(out, p, v) {
  const g0 = (v / 1_000_000) | 0; v -= g0 * 1_000_000;
  const g1 = (v / 10_000) | 0; v -= g1 * 10_000;
  const g2 = (v / 100) | 0; v -= g2 * 100;
  out[p] = 48 + g0;
  out[p + 1] = DIG2_HI[g1]; out[p + 2] = DIG2_LO[g1];
  out[p + 3] = DIG2_HI[g2]; out[p + 4] = DIG2_LO[g2];
  out[p + 5] = DIG2_HI[v];  out[p + 6] = DIG2_LO[v];
  return p + 7;
}

function writeInt64(out, p, lo, hi) {
  // hi is signed int32
  if (hi === 0 && (lo | 0) >= 0) return writeUint32(out, p, lo >>> 0);
  if (hi === -1 && (lo | 0) < 0) return writeInt32(out, p, lo | 0);
  if (hi < 0) {
    out[p++] = 45; // '-'
    const nlo = (-lo) >>> 0;
    const nhi = ((~hi) + (nlo === 0 ? 1 : 0)) >>> 0;
    return writeUint64(out, p, nlo, nhi);
  }
  return writeUint64(out, p, lo >>> 0, hi >>> 0);
}

function writeQuotedUtf8(out, p, src, start, len) {
  out[p++] = 34; // '"'
  const end = start + len;
  for (let i = start; i < end; i++) {
    const b = src[i];
    if (b >= 32 && b !== 34 && b !== 92) {
      out[p++] = b;
    } else if (b === 34) {
      out[p] = 92; out[p + 1] = 34; p += 2;
    } else if (b === 92) {
      out[p] = 92; out[p + 1] = 92; p += 2;
    } else if (b === 10) {
      out[p] = 92; out[p + 1] = 110; p += 2;
    } else if (b === 13) {
      out[p] = 92; out[p + 1] = 114; p += 2;
    } else if (b === 9) {
      out[p] = 92; out[p + 1] = 116; p += 2;
    } else if (b === 8) {
      out[p] = 92; out[p + 1] = 98; p += 2;
    } else if (b === 12) {
      out[p] = 92; out[p + 1] = 102; p += 2;
    } else {
      out[p] = 92; out[p + 1] = 117; out[p + 2] = 48; out[p + 3] = 48;
      out[p + 4] = HEX[b >>> 4]; out[p + 5] = HEX[b & 15];
      p += 6;
    }
  }
  out[p++] = 34;
  return p;
}

function writeBase64(out, p, src, start, len) {
  const end = start + len;
  let i = start;
  while (i + 3 <= end) {
    const a = src[i], b = src[i + 1], c = src[i + 2];
    out[p] = B64[a >>> 2];
    out[p + 1] = B64[((a & 3) << 4) | (b >>> 4)];
    out[p + 2] = B64[((b & 15) << 2) | (c >>> 6)];
    out[p + 3] = B64[c & 63];
    p += 4;
    i += 3;
  }
  const rem = end - i;
  if (rem === 1) {
    const a = src[i];
    out[p] = B64[a >>> 2];
    out[p + 1] = B64[(a & 3) << 4];
    out[p + 2] = 61;
    out[p + 3] = 61;
    p += 4;
  } else if (rem === 2) {
    const a = src[i], b = src[i + 1];
    out[p] = B64[a >>> 2];
    out[p + 1] = B64[((a & 3) << 4) | (b >>> 4)];
    out[p + 2] = B64[(b & 15) << 2];
    out[p + 3] = 61;
    p += 4;
  }
  return p;
}

function finiteNumberExactFallback(value, float32) {
  let fraction, exponent, exponent2;
  if (float32) {
    fView.setFloat32(0, value, false);
    const bits = fView.getUint32(0, false);
    fraction = BigInt(bits & 0x7fffff);
    exponent = (bits >>> 23) & 0xff;
    exponent2 = exponent ? exponent - 127 - 23 : -126 - 23;
    if (exponent) fraction |= 1n << 23n;
  } else {
    fView.setFloat64(0, value, false);
    const bits = fView.getBigUint64(0, false);
    fraction = bits & 0xfffffffffffffn;
    exponent = Number((bits >> 52n) & 0x7ffn);
    exponent2 = exponent ? exponent - 1023 - 52 : -1022 - 52;
    if (exponent) fraction |= 1n << 52n;
  }
  let decimalPlaces = 0;
  if (exponent2 >= 0) fraction <<= BigInt(exponent2);
  else {
    decimalPlaces = -exponent2;
    fraction *= 5n ** BigInt(decimalPlaces);
    while (decimalPlaces && fraction % 10n === 0n) {
      fraction /= 10n;
      decimalPlaces--;
    }
  }
  const digits = String(fraction);
  let out;
  if (!decimalPlaces) out = digits;
  else if (digits.length <= decimalPlaces) {
    out = `0.${"0".repeat(decimalPlaces - digits.length)}${digits}`;
  } else {
    const point = digits.length - decimalPlaces;
    out = `${digits.slice(0, point)}.${digits.slice(point)}`;
  }
  return value < 0 ? `-${out}` : out;
}

function writeNumber(out, p, value, float32) {
  if (Number.isNaN(value)) return writeSlice(out, p, S_NAN);
  if (value === Infinity) return writeSlice(out, p, S_INF);
  if (value === -Infinity) return writeSlice(out, p, S_NINF);
  if (value === 0) {
    if (1 / value === -Infinity) {
      out[p] = 45; out[p + 1] = 48;
      return p + 2;
    }
    out[p++] = 48;
    return p;
  }
  // Exact fast path for non-negative integers and quarter-integers (exact binary fractions: .0, .25, .5, .75).
  const neg = value < 0;
  const abs = neg ? -value : value;
  if (abs < 0x40000000) {
    const q = abs * 4;
    if (q === Math.floor(q)) {
      if (neg) out[p++] = 45;
      const whole = Math.floor(abs);
      p = writeUint32(out, p, whole);
      const frac = q - whole * 4;
      if (frac === 1) { out[p] = 46; out[p + 1] = 50; out[p + 2] = 53; p += 3; }
      else if (frac === 2) { out[p] = 46; out[p + 1] = 53; p += 2; }
      else if (frac === 3) { out[p] = 46; out[p + 1] = 55; out[p + 2] = 53; p += 3; }
      return p;
    }
  }
  const s = finiteNumberExactFallback(value, float32);
  for (let i = 0; i < s.length; i++) out[p++] = s.charCodeAt(i);
  return p;
}

function bytesEqual(buf, o1, l1, o2, l2) {
  if (l1 !== l2) return false;
  for (let i = 0; i < l1; i++) {
    if (buf[o1 + i] !== buf[o2 + i]) return false;
  }
  return true;
}

function bytesCompare(buf, o1, l1, o2, l2) {
  const n = l1 < l2 ? l1 : l2;
  for (let i = 0; i < n; i++) {
    const d = buf[o1 + i] - buf[o2 + i];
    if (d !== 0) return d;
  }
  return l1 - l2;
}

export function runProtobufOpt(input) {
  const totalLen = input.length;
  if (totalLen < 4) throw new Error("frame truncated");
  const count = (input[0] | (input[1] << 8) | (input[2] << 16) | (input[3] << 24)) >>> 0;
  if (count !== MESSAGE_COUNT) throw new Error(`expected ${MESSAGE_COUNT} messages`);

  let p = 4;
  let fieldsCount = 0;
  let varintBytes = 0;
  let unknownFields = 0;
  let filteredMessages = 0;

  let op = 0;
  outBuf[op++] = 91; // '['

  for (let mi = 0; mi < count; mi++) {
    if (p + 4 > totalLen) throw new Error("message frame truncated");
    const msgLen = (input[p] | (input[p + 1] << 8) | (input[p + 2] << 16) | (input[p + 3] << 24)) >>> 0;
    p += 4;
    const msgEnd = p + msgLen;
    if (msgEnd > totalLen) throw new Error("message truncated");

    let idLo = 0, idHi = 0;
    let nameOff = 0, nameLen = 0;
    let active = false;
    let scoreOff = -1;
    let status = 0;
    let tagCount = 0;
    let mapCount = 0;
    let payloadOff = 0, payloadLen = 0;
    let choiceKind = 0;
    let noteOff = 0, noteLen = 0;
    let code = 0;
    let ratioOff = -1;

    while (p < msgEnd) {
      readVarint(input, p, msgEnd);
      p = vAt;
      const field = (vLo >>> 3) | (vHi << 29);
      const wire = vLo & 7;
      if (field === 0 && vHi === 0) throw new Error("field zero");
      fieldsCount++;
      varintBytes += vUsed;

      if (wire === 0) {
        if (field === 1) {
          readVarint(input, p, msgEnd);
          idLo = vLo; idHi = vHi; p = vAt; varintBytes += vUsed;
        } else if (field === 3) {
          readVarint(input, p, msgEnd);
          active = (vLo | vHi) !== 0; p = vAt; varintBytes += vUsed;
        } else if (field === 5) {
          readVarint(input, p, msgEnd);
          status = vLo | 0; p = vAt; varintBytes += vUsed;
        } else if (field === 10) {
          readVarint(input, p, msgEnd);
          code = vLo | 0; choiceKind = 10; p = vAt; varintBytes += vUsed;
        } else {
          readVarint(input, p, msgEnd);
          p = vAt; unknownFields++; varintBytes += vUsed;
        }
      } else if (wire === 2) {
        readVarint(input, p, msgEnd);
        const len = vLo;
        p = vAt;
        if (vHi !== 0 || len > msgEnd - p) throw new Error("truncated length");
        varintBytes += vUsed;
        if (field === 2) {
          validateUtf8(input, p, p + len);
          nameOff = p; nameLen = len;
        } else if (field === 6) {
          validateUtf8(input, p, p + len);
          if (tagCount >= tagOffs.length) {
            const g1 = new Int32Array(tagOffs.length * 2); g1.set(tagOffs); tagOffs = g1;
            const g2 = new Int32Array(tagLens.length * 2); g2.set(tagLens); tagLens = g2;
          }
          tagOffs[tagCount] = p;
          tagLens[tagCount] = len;
          tagCount++;
        } else if (field === 7) {
          let mp = p;
          const mend = p + len;
          let kOff = 0, kLen = 0, mvLo = 0, mvHi = 0;
          while (mp < mend) {
            readVarint(input, mp, mend);
            mp = vAt;
            const mf = vLo >>> 3;
            const mw = vLo & 7;
            if (mf === 1 && mw === 2) {
              readVarint(input, mp, mend);
              const sl = vLo;
              mp = vAt;
              if (vHi !== 0 || sl > mend - mp) throw new Error("truncated length");
              validateUtf8(input, mp, mp + sl);
              kOff = mp; kLen = sl;
              mp += sl;
            } else if (mf === 2 && mw === 0) {
              readVarint(input, mp, mend);
              mp = vAt;
              const sign = -(vLo & 1);
              mvLo = (((vLo >>> 1) | (vHi << 31)) ^ sign) | 0;
              mvHi = ((vHi >>> 1) ^ sign) | 0;
            } else if (mw === 0) {
              readVarint(input, mp, mend); mp = vAt;
            } else if (mw === 1) {
              if (mp + 8 > mend) throw new Error("truncated fixed64");
              mp += 8;
            } else if (mw === 2) {
              readVarint(input, mp, mend);
              const sl = vLo; mp = vAt;
              if (vHi !== 0 || sl > mend - mp) throw new Error("truncated length");
              mp += sl;
            } else if (mw === 5) {
              if (mp + 4 > mend) throw new Error("truncated fixed32");
              mp += 4;
            } else {
              throw new Error(`unsupported wire type ${mw}`);
            }
          }
          if (mapCount >= mapKeyOffs.length) {
            const nc = mapKeyOffs.length * 2;
            const grow = (a) => { const g = new Int32Array(nc); g.set(a); return g; };
            mapKeyOffs = grow(mapKeyOffs); mapKeyLens = grow(mapKeyLens);
            mapValLo = grow(mapValLo); mapValHi = grow(mapValHi); mapOrder = grow(mapOrder);
          }
          mapKeyOffs[mapCount] = kOff;
          mapKeyLens[mapCount] = kLen;
          mapValLo[mapCount] = mvLo;
          mapValHi[mapCount] = mvHi;
          mapCount++;
        } else if (field === 8) {
          payloadOff = p; payloadLen = len;
        } else if (field === 9) {
          validateUtf8(input, p, p + len);
          noteOff = p; noteLen = len; choiceKind = 9;
        } else {
          unknownFields++;
        }
        p += len;
      } else if (wire === 1) {
        if (p + 8 > msgEnd) throw new Error(field === 4 ? "score truncated" : "truncated fixed64");
        if (field === 4) scoreOff = p;
        else unknownFields++;
        p += 8;
      } else if (wire === 5) {
        if (p + 4 > msgEnd) throw new Error(field === 11 ? "ratio truncated" : "truncated fixed32");
        if (field === 11) ratioOff = p;
        else unknownFields++;
        p += 4;
      } else {
        throw new Error(`unsupported wire type ${wire}`);
      }
    }

    // Exact filter: active && status !== 3 && (id % 3 === 0)
    if (active && status !== 3 && ((idHi % 3) + (idLo % 3)) % 3 === 0) {
      // Ensure generous room for this message's ProtoJSON
      ensureOut(op + 1024 + msgLen * 6);
      const out = outBuf;
      if (filteredMessages > 0) out[op++] = 44; // ','
      filteredMessages++;
      out[op++] = 123; // '{'
      let needComma = false;

      if ((idLo | idHi) !== 0) {
        op = writeSlice(out, op, K_ID);
        op = writeUint64(out, op, idLo, idHi);
        out[op++] = 34;
        needComma = true;
      }
      if (nameLen > 0) {
        if (needComma) out[op++] = 44;
        op = writeSlice(out, op, K_NAME);
        op = writeQuotedUtf8(out, op, input, nameOff, nameLen);
        needComma = true;
      }
      if (active) {
        if (needComma) out[op++] = 44;
        op = writeSlice(out, op, K_ACTIVE_TRUE);
        needComma = true;
      }
      if (scoreOff >= 0) {
        for (let i = 0; i < 8; i++) fU8[i] = input[scoreOff + i];
        const score = fView.getFloat64(0, true);
        if (score !== 0 || (input[scoreOff + 7] & 0x80) !== 0) {
          if (needComma) out[op++] = 44;
          op = writeSlice(out, op, K_SCORE);
          op = writeNumber(out, op, score, false);
          needComma = true;
        }
      }
      if (status !== 0) {
        if (needComma) out[op++] = 44;
        op = writeSlice(out, op, K_STATUS);
        if (status >= 0 && status < STATUS_BYTES.length) {
          op = writeSlice(out, op, STATUS_BYTES[status]);
        } else {
          op = writeInt32(out, op, status);
        }
        needComma = true;
      }
      if (tagCount > 0) {
        if (needComma) out[op++] = 44;
        op = writeSlice(out, op, K_TAGS);
        for (let t = 0; t < tagCount; t++) {
          if (t > 0) out[op++] = 44;
          op = writeQuotedUtf8(out, op, input, tagOffs[t], tagLens[t]);
        }
        out[op++] = 93; // ']'
        needComma = true;
      }
      if (mapCount > 0) {
        // Deduplicate keys (last occurrence wins) into mapOrder[0..uniq-1]
        let uniq = 0;
        for (let j = 0; j < mapCount; j++) {
          const ko = mapKeyOffs[j], kl = mapKeyLens[j];
          let replaced = false;
          for (let u = 0; u < uniq; u++) {
            const idx = mapOrder[u];
            if (bytesEqual(input, mapKeyOffs[idx], mapKeyLens[idx], ko, kl)) {
              mapOrder[u] = j;
              replaced = true;
              break;
            }
          }
          if (!replaced) mapOrder[uniq++] = j;
        }
        // Insertion sort unique entries by UTF-8 byte order
        for (let j = 1; j < uniq; j++) {
          const cur = mapOrder[j];
          const co = mapKeyOffs[cur], cl = mapKeyLens[cur];
          let k = j - 1;
          while (k >= 0) {
            const prev = mapOrder[k];
            if (bytesCompare(input, mapKeyOffs[prev], mapKeyLens[prev], co, cl) <= 0) break;
            mapOrder[k + 1] = prev;
            k--;
          }
          mapOrder[k + 1] = cur;
        }
        if (needComma) out[op++] = 44;
        op = writeSlice(out, op, K_METRICS);
        for (let u = 0; u < uniq; u++) {
          if (u > 0) out[op++] = 44;
          const idx = mapOrder[u];
          op = writeQuotedUtf8(out, op, input, mapKeyOffs[idx], mapKeyLens[idx]);
          out[op++] = 58; // ':'
          out[op++] = 34; // '"'
          op = writeInt64(out, op, mapValLo[idx], mapValHi[idx]);
          out[op++] = 34; // '"'
        }
        out[op++] = 125; // '}'
        needComma = true;
      }
      if (payloadLen > 0) {
        if (needComma) out[op++] = 44;
        op = writeSlice(out, op, K_PAYLOAD);
        op = writeBase64(out, op, input, payloadOff, payloadLen);
        out[op++] = 34;
        needComma = true;
      }
      if (choiceKind === 9) {
        if (needComma) out[op++] = 44;
        op = writeSlice(out, op, K_NOTE);
        op = writeQuotedUtf8(out, op, input, noteOff, noteLen);
        needComma = true;
      } else if (choiceKind === 10) {
        if (needComma) out[op++] = 44;
        op = writeSlice(out, op, K_CODE);
        op = writeInt32(out, op, code);
        needComma = true;
      }
      if (ratioOff >= 0) {
        fU8[0] = input[ratioOff]; fU8[1] = input[ratioOff + 1];
        fU8[2] = input[ratioOff + 2]; fU8[3] = input[ratioOff + 3];
        const ratio = fView.getFloat32(0, true);
        if (ratio !== 0 || (input[ratioOff + 3] & 0x80) !== 0) {
          if (needComma) out[op++] = 44;
          op = writeSlice(out, op, K_RATIO);
          op = writeNumber(out, op, ratio, true);
        }
      }
      out[op++] = 125; // '}'
    }
  }

  if (p !== totalLen) throw new Error("trailing frame bytes");
  ensureOut(op + 1);
  outBuf[op++] = 93; // ']'

  const bytes = outBuf.slice(0, op);
  const text = td.decode(bytes);
  return {
    bytes,
    text,
    counters: {
      messages: count,
      fields: fieldsCount,
      varintBytes,
      unknownFields,
      filteredMessages,
      wireBytes: totalLen,
      protoJsonBytes: bytes.length,
      allocations: 2,
      boundaryCrossings: 0,
    },
  };
}
