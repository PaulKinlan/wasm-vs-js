// Deterministic multi-format binary image decode batch engine (JS + Wasm).
//
// Builds a pinned 25-image binary batch packed into one contiguous buffer:
//   - 10 valid PNG images (96x96 RGBA): IHDR/IDAT/IEND chunks with CRC-32,
//     zlib header + Adler-32, mixed fixed-Huffman LZ77 and stored DEFLATE
//     blocks, and all 5 PNG scanline filters (None, Sub, Up, Average, Paeth).
//   - 8 valid QOI images (96x96 RGBA): qoif header, 64-entry running index,
//     OP_RUN, OP_INDEX, OP_DIFF, OP_LUMA, OP_RGB, OP_RGBA, and end marker.
//   - 7 JPEG-core 8x8 block images (96x96): DPCM DC + ZigZag RLE AC streams,
//     Annex K dequantization, separable Q12 integer 2D IDCT, and BT.601
//     YCbCr-to-RGBA conversion.
//
// Pure integer arithmetic throughout so JavaScript, C, C++, and Rust produce
// 100% bit-identical decoded RGBA FNV-1a digests.

export const BATCH_MAGIC = 0x31474d49; // "IMG1" LE
export const BATCH_COUNT = 25;
export const IMG_WIDTH = 96;
export const IMG_HEIGHT = 96;
export const FORMAT_PNG = 1;
export const FORMAT_QOI = 2;
export const FORMAT_JBLK = 3;

export const DEFAULT_WASM_URL =
  "/artifacts/multilang-wasm-benchmark/image_decode_batch_c.wasm";

// IEEE 802.3 CRC-32 table (polynomial 0xEDB88320)
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

// RFC 1951 length and distance tables
const LEN_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
]);
const LEN_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
]);
const DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289,
  16385, 24577,
]);
const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);

// Standard JPEG 8x8 ZigZag scan order
const ZIGZAG = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10,
  17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34,
  27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63,
]);

// Q12 exact integer 8-point orthonormal cosine matrix:
// round(4096 * alpha(u) * cos((2*x + 1) * u * pi / 16))
const COS_Q12 = new Int32Array([
  1448, 1448, 1448, 1448, 1448, 1448, 1448, 1448,
  2009, 1703, 1138, 400, -400, -1138, -1703, -2009,
  1892, 784, -784, -1892, -1892, -784, 784, 1892,
  1703, -400, -2009, -1138, 1138, 2009, 400, -1703,
  1448, -1448, -1448, 1448, 1448, -1448, -1448, 1448,
  1138, -2009, 400, 1703, -1703, -400, 2009, -1138,
  784, -1892, 1892, -784, -784, 1892, -1892, 784,
  400, -1138, 1703, -2009, 2009, -1703, 1138, -400,
]);

// Standard JPEG Annex K quantization tables (scaled mildly for crisp detail)
const QTABLE_Y = new Uint8Array([
  8, 6, 5, 8, 12, 20, 26, 31,
  6, 6, 7, 10, 13, 29, 30, 28,
  7, 7, 8, 12, 20, 29, 35, 28,
  7, 9, 11, 15, 26, 44, 40, 31,
  9, 11, 19, 28, 34, 55, 52, 39,
  12, 18, 28, 32, 41, 52, 57, 46,
  25, 32, 39, 44, 52, 61, 60, 51,
  36, 46, 48, 49, 56, 50, 52, 50,
]);

const QTABLE_C = new Uint8Array([
  9, 9, 12, 24, 50, 50, 50, 50,
  9, 11, 13, 33, 50, 50, 50, 50,
  12, 13, 28, 50, 50, 50, 50, 50,
  24, 33, 50, 50, 50, 50, 50, 50,
  50, 50, 50, 50, 50, 50, 50, 50,
  50, 50, 50, 50, 50, 50, 50, 50,
  50, 50, 50, 50, 50, 50, 50, 50,
  50, 50, 50, 50, 50, 50, 50, 50,
]);

function crc32(bytes, start, length) {
  let crc = 0xffffffff;
  const end = start + length;
  for (let i = start; i < end; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function adler32(bytes, start, length) {
  let s1 = 1;
  let s2 = 0;
  const end = start + length;
  let i = start;
  while (i < end) {
    let chunkEnd = i + 5552;
    if (chunkEnd > end) chunkEnd = end;
    while (i < chunkEnd) {
      s1 += bytes[i++];
      s2 += s1;
    }
    s1 %= 65521;
    s2 %= 65521;
  }
  return (((s2 << 16) | s1) >>> 0);
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  let pa = p - a;
  if (pa < 0) pa = -pa;
  let pb = p - b;
  if (pb < 0) pb = -pb;
  let pc = p - c;
  if (pc < 0) pc = -pc;
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function clamp255(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

// ---------------------------------------------------------------------------
// Deterministic synthetic image generator & encoders (used in generateFixture)
// ---------------------------------------------------------------------------

function makeSyntheticRgba(imgIdx, w, h) {
  const rgba = new Uint8Array(w * h * 4);
  let seed = (0x9e3779b9 ^ Math.imul(imgIdx + 1, 0x85ebca6b)) >>> 0;
  const nextRand = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  };
  const palette = new Uint8Array(64);
  for (let i = 0; i < 64; i++) palette[i] = nextRand() & 0xff;

  const mode = imgIdx % 5;
  const cx = (w >> 1) + ((imgIdx * 7) % 19) - 9;
  const cy = (h >> 1) + ((imgIdx * 11) % 19) - 9;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 255;

      if (mode === 0) {
        // Smooth gradient with geometric card blocks (exercises RUN, DIFF, Sub/Up)
        if (x >= 16 && x < 48 && y >= 16 && y < 48) {
          r = 40 + imgIdx * 7;
          g = 120;
          b = 200;
        } else if (x >= 52 && x < 84 && y >= 48 && y < 80) {
          r = 220;
          g = 90 + imgIdx * 5;
          b = 60;
          a = 210;
        } else {
          r = ((x * 255) / w) | 0;
          g = ((y * 255) / h) | 0;
          b = (((x + y + imgIdx * 13) * 127) / (w + h)) | 0;
        }
      } else if (mode === 1) {
        // Palette tiles + diagonal stripes (exercises INDEX, LUMA, Paeth)
        const tx = x >> 3;
        const ty = y >> 3;
        if (((tx + ty) & 1) === 0) {
          const pi = ((tx * 3 + ty * 5 + imgIdx) & 15) * 4;
          r = palette[pi];
          g = palette[pi + 1];
          b = palette[pi + 2];
        } else {
          const d = (x + y * 2 + imgIdx * 9) & 31;
          r = (d * 8) & 255;
          g = (255 - d * 6) & 255;
          b = (80 + d * 4) & 255;
        }
      } else if (mode === 2) {
        // Concentric integer rings + crisp crossbars (exercises Average, DIFF, RGB)
        const dx = x - cx;
        const dy = y - cy;
        const dist2 = dx * dx + dy * dy;
        const band = (dist2 >> 5) & 7;
        r = (band * 35 + imgIdx * 11) & 255;
        g = (220 - band * 24) & 255;
        b = (50 + ((x ^ y) & 63) * 2) & 255;
        if (dx === 0 || dy === 0) {
          r = 250;
          g = 245;
          b = 230;
        }
      } else if (mode === 3) {
        // Semi-transparent overlapping shapes (exercises OP_RGBA and alpha filtering)
        r = ((x * 3 + imgIdx * 17) & 255);
        g = ((y * 3 + imgIdx * 23) & 255);
        b = 140;
        a = 255;
        if (x >= 12 && x < 72 && y >= 20 && y < 76) {
          const dx = x - 42;
          const dy = y - 48;
          if (dx * dx + dy * dy < 625) {
            r = 240;
            g = 180;
            b = 30;
            a = 128 + ((x + y) & 63);
          }
        }
      } else {
        // High-frequency textured patch + flat border (exercises RGB, LZ77, Paeth)
        if (x < 12 || x >= w - 12 || y < 12 || y >= h - 12) {
          r = 28;
          g = 34;
          b = 46;
        } else {
          const n = nextRand();
          r = ((x * 5 + (n & 31)) & 255);
          g = ((y * 5 + ((n >>> 8) & 31)) & 255);
          b = (((x + y) * 3 + ((n >>> 16) & 63)) & 255);
        }
      }

      rgba[p] = r & 0xff;
      rgba[p + 1] = g & 0xff;
      rgba[p + 2] = b & 0xff;
      rgba[p + 3] = a & 0xff;
    }
  }
  return rgba;
}

class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity);
    this.pos = 0;
    this.bitbuf = 0;
    this.bitcnt = 0;
  }
  writeBits(val, count) {
    this.bitbuf |= (val & ((1 << count) - 1)) << this.bitcnt;
    this.bitcnt += count;
    while (this.bitcnt >= 8) {
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  writeBitsRev(val, count) {
    let rev = 0;
    for (let i = 0; i < count; i++) {
      rev = (rev << 1) | ((val >>> i) & 1);
    }
    this.writeBits(rev, count);
  }
  writeFixedLitLen(sym) {
    if (sym <= 143) {
      this.writeBitsRev(48 + sym, 8);
    } else if (sym <= 255) {
      this.writeBitsRev(400 + (sym - 144), 9);
    } else if (sym <= 279) {
      this.writeBitsRev(sym - 256, 7);
    } else {
      this.writeBitsRev(192 + (sym - 280), 8);
    }
  }
  alignByte() {
    if (this.bitcnt > 0) {
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf = 0;
      this.bitcnt = 0;
    }
  }
  writeByte(b) {
    this.buf[this.pos++] = b & 0xff;
  }
  toUint8Array() {
    this.alignByte();
    return this.buf.slice(0, this.pos);
  }
}

function encodeDeflateFixedLz77(raw) {
  const n = raw.length;
  const bw = new BitWriter(n * 2 + 64);
  // BFINAL = 1, BTYPE = 01 (fixed Huffman)
  bw.writeBits(1, 1);
  bw.writeBits(1, 2);

  // Simple deterministic hash table for 3-byte LZ77 matches
  const head = new Int32Array(4096);
  head.fill(-1);
  const prev = new Int32Array(n);
  prev.fill(-1);

  const hash3 = (p) => (((raw[p] << 4) ^ (raw[p + 1] << 2) ^ raw[p + 2]) & 4095);

  let pos = 0;
  while (pos < n) {
    let bestLen = 0;
    let bestDist = 0;
    if (pos + 2 < n) {
      const h = hash3(pos);
      let cand = head[h];
      prev[pos] = cand;
      head[h] = pos;
      let steps = 0;
      while (cand >= 0 && steps < 24) {
        const dist = pos - cand;
        if (dist > 32768) break;
        if (raw[cand] === raw[pos] && raw[cand + 1] === raw[pos + 1] && raw[cand + 2] === raw[pos + 2]) {
          let maxL = n - pos;
          if (maxL > 258) maxL = 258;
          let l = 3;
          while (l < maxL && raw[cand + l] === raw[pos + l]) l++;
          if (l > bestLen) {
            bestLen = l;
            bestDist = dist;
            if (l === 258) break;
          }
        }
        cand = prev[cand];
        steps++;
      }
    }

    if (bestLen >= 3) {
      // Find length code 257..285
      let lc = 28;
      for (let i = 0; i < 29; i++) {
        const base = LEN_BASE[i];
        const extra = LEN_EXTRA[i];
        if (bestLen >= base && bestLen < base + (1 << extra)) {
          lc = i;
          break;
        }
      }
      bw.writeFixedLitLen(257 + lc);
      if (LEN_EXTRA[lc] > 0) {
        bw.writeBits(bestLen - LEN_BASE[lc], LEN_EXTRA[lc]);
      }
      // Find distance code 0..29
      let dc = 29;
      for (let i = 0; i < 30; i++) {
        const base = DIST_BASE[i];
        const extra = DIST_EXTRA[i];
        if (bestDist >= base && bestDist < base + (1 << extra)) {
          dc = i;
          break;
        }
      }
      bw.writeBitsRev(dc, 5);
      if (DIST_EXTRA[dc] > 0) {
        bw.writeBits(bestDist - DIST_BASE[dc], DIST_EXTRA[dc]);
      }
      // Insert skipped positions into hash chain
      for (let k = 1; k < bestLen; k++) {
        if (pos + k + 2 < n) {
          const hk = hash3(pos + k);
          prev[pos + k] = head[hk];
          head[hk] = pos + k;
        }
      }
      pos += bestLen;
    } else {
      bw.writeFixedLitLen(raw[pos]);
      pos++;
    }
  }
  // End-of-block symbol 256
  bw.writeFixedLitLen(256);
  return bw.toUint8Array();
}

function encodeDeflateStored(raw) {
  const n = raw.length;
  const maxBlock = 12288;
  const blocks = Math.max(1, Math.ceil(n / maxBlock));
  const out = new Uint8Array(n + blocks * 5);
  let outPos = 0;
  let inPos = 0;
  for (let b = 0; b < blocks; b++) {
    const isFinal = b === blocks - 1 ? 1 : 0;
    const len = Math.min(maxBlock, n - inPos);
    const nlen = (~len) & 0xffff;
    out[outPos++] = isFinal; // BFINAL | (BTYPE=00 << 1)
    out[outPos++] = len & 0xff;
    out[outPos++] = (len >>> 8) & 0xff;
    out[outPos++] = nlen & 0xff;
    out[outPos++] = (nlen >>> 8) & 0xff;
    out.set(raw.subarray(inPos, inPos + len), outPos);
    outPos += len;
    inPos += len;
  }
  return out.subarray(0, outPos);
}

function writeU32BE(buf, offset, value) {
  buf[offset] = (value >>> 24) & 0xff;
  buf[offset + 1] = (value >>> 16) & 0xff;
  buf[offset + 2] = (value >>> 8) & 0xff;
  buf[offset + 3] = value & 0xff;
}

function makePngChunk(typeStr, data) {
  const chunk = new Uint8Array(12 + data.length);
  writeU32BE(chunk, 0, data.length);
  for (let i = 0; i < 4; i++) chunk[4 + i] = typeStr.charCodeAt(i);
  chunk.set(data, 8);
  const c = crc32(chunk, 4, 4 + data.length);
  writeU32BE(chunk, 8 + data.length, c);
  return chunk;
}

function encodePng(rgba, w, h, imgIdx, useLz77) {
  const stride = w * 4;
  const filtered = new Uint8Array(h * (1 + stride));

  for (let y = 0; y < h; y++) {
    const filterType = (imgIdx + y) % 5;
    const dstRow = y * (1 + stride);
    const srcRow = y * stride;
    const prevRow = (y - 1) * stride;
    filtered[dstRow] = filterType;

    for (let x = 0; x < stride; x++) {
      const cur = rgba[srcRow + x];
      const a = x >= 4 ? rgba[srcRow + x - 4] : 0;
      const b = y > 0 ? rgba[prevRow + x] : 0;
      const c = (x >= 4 && y > 0) ? rgba[prevRow + x - 4] : 0;
      let val = cur;
      if (filterType === 1) val = (cur - a) & 0xff;
      else if (filterType === 2) val = (cur - b) & 0xff;
      else if (filterType === 3) val = (cur - ((a + b) >> 1)) & 0xff;
      else if (filterType === 4) val = (cur - paethPredictor(a, b, c)) & 0xff;
      filtered[dstRow + 1 + x] = val;
    }
  }

  const deflated = useLz77 ? encodeDeflateFixedLz77(filtered) : encodeDeflateStored(filtered);
  const zlib = new Uint8Array(2 + deflated.length + 4);
  zlib[0] = 0x78;
  zlib[1] = 0x01;
  zlib.set(deflated, 2);
  writeU32BE(zlib, 2 + deflated.length, adler32(filtered, 0, filtered.length));

  const ihdrData = new Uint8Array(13);
  writeU32BE(ihdrData, 0, w);
  writeU32BE(ihdrData, 4, h);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 6; // RGBA
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = makePngChunk("IHDR", ihdrData);
  const idat = makePngChunk("IDAT", zlib);
  const iend = makePngChunk("IEND", new Uint8Array(0));

  const out = new Uint8Array(sig.length + ihdr.length + idat.length + iend.length);
  let o = 0;
  out.set(sig, o);
  o += sig.length;
  out.set(ihdr, o);
  o += ihdr.length;
  out.set(idat, o);
  o += idat.length;
  out.set(iend, o);
  return out;
}

function encodeQoi(rgba, w, h) {
  const pixelCount = w * h;
  const out = new Uint8Array(14 + pixelCount * 5 + 8);
  // Header: "qoif" + w BE + h BE + channels=4 + colorspace=0
  out[0] = 0x71;
  out[1] = 0x6f;
  out[2] = 0x69;
  out[3] = 0x66;
  writeU32BE(out, 4, w);
  writeU32BE(out, 8, h);
  out[12] = 4;
  out[13] = 0;
  let pos = 14;

  const indexR = new Uint8Array(64);
  const indexG = new Uint8Array(64);
  const indexB = new Uint8Array(64);
  const indexA = new Uint8Array(64);

  let pr = 0;
  let pg = 0;
  let pb = 0;
  let pa = 255;
  let run = 0;

  for (let i = 0; i < pixelCount; i++) {
    const off = i * 4;
    const r = rgba[off];
    const g = rgba[off + 1];
    const b = rgba[off + 2];
    const a = rgba[off + 3];

    if (r === pr && g === pg && b === pb && a === pa) {
      run++;
      if (run === 62 || i === pixelCount - 1) {
        out[pos++] = 0xc0 | (run - 1);
        run = 0;
      }
    } else {
      if (run > 0) {
        out[pos++] = 0xc0 | (run - 1);
        run = 0;
      }
      const idx = (r * 3 + g * 5 + b * 7 + a * 11) & 63;
      if (indexR[idx] === r && indexG[idx] === g && indexB[idx] === b && indexA[idx] === a) {
        out[pos++] = idx;
      } else {
        indexR[idx] = r;
        indexG[idx] = g;
        indexB[idx] = b;
        indexA[idx] = a;
        if (a === pa) {
          const vr = ((r - pr) << 24) >> 24;
          const vg = ((g - pg) << 24) >> 24;
          const vb = ((b - pb) << 24) >> 24;
          const vgR = ((vr - vg) << 24) >> 24;
          const vgB = ((vb - vg) << 24) >> 24;
          if (vr >= -2 && vr <= 1 && vg >= -2 && vg <= 1 && vb >= -2 && vb <= 1) {
            out[pos++] = 0x40 | ((vr + 2) << 4) | ((vg + 2) << 2) | (vb + 2);
          } else if (vg >= -32 && vg <= 31 && vgR >= -8 && vgR <= 7 && vgB >= -8 && vgB <= 7) {
            out[pos++] = 0x80 | (vg + 32);
            out[pos++] = ((vgR + 8) << 4) | (vgB + 8);
          } else {
            out[pos++] = 0xfe;
            out[pos++] = r;
            out[pos++] = g;
            out[pos++] = b;
          }
        } else {
          out[pos++] = 0xff;
          out[pos++] = r;
          out[pos++] = g;
          out[pos++] = b;
          out[pos++] = a;
        }
      }
      pr = r;
      pg = g;
      pb = b;
      pa = a;
    }
  }

  for (let i = 0; i < 7; i++) out[pos++] = 0;
  out[pos++] = 1;
  return out.subarray(0, pos);
}

function encodeJblk(rgba, w, h) {
  const bw = w >> 3;
  const bh = h >> 3;
  // Worst-case size: header (136) + blocks * 3 * (2 + 63*3)
  const out = new Uint8Array(136 + bw * bh * 3 * 200);
  // Magic "JBLK"
  out[0] = 0x4a;
  out[1] = 0x42;
  out[2] = 0x4c;
  out[3] = 0x4b;
  out[4] = w & 0xff;
  out[5] = (w >>> 8) & 0xff;
  out[6] = h & 0xff;
  out[7] = (h >>> 8) & 0xff;
  out.set(QTABLE_Y, 8);
  out.set(QTABLE_C, 72);
  let pos = 136;

  const yPlane = new Int32Array(w * h);
  const cbPlane = new Int32Array(w * h);
  const crPlane = new Int32Array(w * h);

  // RGB -> YCbCr (level-shifted by -128 for DCT)
  for (let i = 0; i < w * h; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const yv = (306 * r + 601 * g + 117 * b + 512) >> 10;
    const cb = ((-173 * r - 339 * g + 512 * b + 512) >> 10) + 128;
    const cr = ((512 * r - 429 * g - 83 * b + 512) >> 10) + 128;
    yPlane[i] = clamp255(yv) - 128;
    cbPlane[i] = clamp255(cb) - 128;
    crPlane[i] = clamp255(cr) - 128;
  }

  const planes = [yPlane, cbPlane, crPlane];
  const qTables = [QTABLE_Y, QTABLE_C, QTABLE_C];
  const prevDc = new Int32Array(3);
  const tmp = new Int32Array(64);
  const dct = new Int32Array(64);
  const zz = new Int32Array(64);

  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      for (let p = 0; p < 3; p++) {
        const plane = planes[p];
        const qt = qTables[p];
        // Forward 2D DCT (separable Q12 integer cosine transform)
        for (let r = 0; r < 8; r++) {
          const rowOff = (by * 8 + r) * w + bx * 8;
          for (let u = 0; u < 8; u++) {
            let sum = 0;
            const cOff = u * 8;
            for (let x = 0; x < 8; x++) {
              sum += Math.imul(plane[rowOff + x], COS_Q12[cOff + x]);
            }
            tmp[r * 8 + u] = (sum + 2048) >> 12;
          }
        }
        for (let u = 0; u < 8; u++) {
          for (let v = 0; v < 8; v++) {
            let sum = 0;
            const cOff = v * 8;
            for (let y = 0; y < 8; y++) {
              sum += Math.imul(tmp[y * 8 + u], COS_Q12[cOff + y]);
            }
            dct[v * 8 + u] = (sum + 2048) >> 12;
          }
        }
        // Quantize in ZigZag order
        for (let k = 0; k < 64; k++) {
          const idx = ZIGZAG[k];
          const q = qt[idx];
          const val = dct[idx];
          zz[k] = val >= 0 ? Math.trunc((val + (q >> 1)) / q) : -Math.trunc((-val + (q >> 1)) / q);
        }
        // DPCM DC delta (int16 LE)
        const dcDelta = zz[0] - prevDc[p];
        prevDc[p] = zz[0];
        out[pos++] = dcDelta & 0xff;
        out[pos++] = (dcDelta >> 8) & 0xff;

        // ZigZag RLE AC coefficients
        let zeroRun = 0;
        for (let k = 1; k < 64; k++) {
          const v = zz[k];
          if (v === 0) {
            zeroRun++;
          } else {
            while (zeroRun >= 16) {
              out[pos++] = 0xf0; // ZRL (16 zeros)
              zeroRun -= 16;
            }
            if (v >= -128 && v <= 127) {
              out[pos++] = (zeroRun << 4) | 1;
              out[pos++] = v & 0xff;
            } else {
              out[pos++] = (zeroRun << 4) | 2;
              out[pos++] = v & 0xff;
              out[pos++] = (v >> 8) & 0xff;
            }
            zeroRun = 0;
          }
        }
        if (zeroRun > 0) {
          out[pos++] = 0x00; // EOB
        }
      }
    }
  }
  return out.subarray(0, pos);
}

export function generateFixture() {
  const payloads = [];
  const entries = [];

  for (let i = 0; i < BATCH_COUNT; i++) {
    const rgba = makeSyntheticRgba(i, IMG_WIDTH, IMG_HEIGHT);
    let formatId;
    let payload;
    if (i < 10) {
      formatId = FORMAT_PNG;
      const useLz77 = (i % 2 === 0) || i === 9;
      payload = encodePng(rgba, IMG_WIDTH, IMG_HEIGHT, i, useLz77);
    } else if (i < 18) {
      formatId = FORMAT_QOI;
      payload = encodeQoi(rgba, IMG_WIDTH, IMG_HEIGHT);
    } else {
      formatId = FORMAT_JBLK;
      payload = encodeJblk(rgba, IMG_WIDTH, IMG_HEIGHT);
    }
    payloads.push(payload);
    entries.push({ formatId, byteLen: payload.length, width: IMG_WIDTH, height: IMG_HEIGHT });
  }

  const headerSize = 8 + BATCH_COUNT * 20;
  let totalSize = headerSize;
  const offsets = new Uint32Array(BATCH_COUNT);
  for (let i = 0; i < BATCH_COUNT; i++) {
    // 4-byte align every payload
    totalSize = (totalSize + 3) & ~3;
    offsets[i] = totalSize;
    totalSize += payloads[i].length;
  }

  const fixture = new Uint8Array(totalSize);
  const view = new DataView(fixture.buffer);
  view.setUint32(0, BATCH_MAGIC, true);
  view.setUint32(4, BATCH_COUNT, true);
  for (let i = 0; i < BATCH_COUNT; i++) {
    const base = 8 + i * 20;
    view.setUint32(base, entries[i].formatId, true);
    view.setUint32(base + 4, offsets[i], true);
    view.setUint32(base + 8, entries[i].byteLen, true);
    view.setUint32(base + 12, entries[i].width, true);
    view.setUint32(base + 16, entries[i].height, true);
    fixture.set(payloads[i], offsets[i]);
  }
  return fixture;
}

// ---------------------------------------------------------------------------
// Reference JavaScript Decoder (exact mirror of C / C++ / Rust kernels)
// ---------------------------------------------------------------------------

function readU32BE(buf, off) {
  return (
    ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0
  );
}

function readU32LE(buf, off) {
  return (
    (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)) >>> 0
  );
}

// Reusable scratch buffers for JS steady-state decoding (allocated once, zero GC churn)
const JS_IDAT_BUF = new Uint8Array(73728);
const JS_INFLATE_BUF = new Uint8Array(73728);
const JS_RGBA_BUF = new Uint8Array(128 * 128 * 4);
const JS_QOI_R = new Uint8Array(64);
const JS_QOI_G = new Uint8Array(64);
const JS_QOI_B = new Uint8Array(64);
const JS_QOI_A = new Uint8Array(64);
const JS_BLOCK = new Int32Array(64);
const JS_TMP = new Int32Array(64);
const JS_PLANE_Y = new Uint8Array(64);
const JS_PLANE_CB = new Uint8Array(64);
const JS_PLANE_CR = new Uint8Array(64);

function decodePngJs(src, baseOff, byteLen, expectedW, expectedH, outRgba) {
  if (byteLen < 33) return -1;
  // Verify 8-byte PNG signature
  if (
    src[baseOff] !== 137 || src[baseOff + 1] !== 80 || src[baseOff + 2] !== 78 ||
    src[baseOff + 3] !== 71 || src[baseOff + 4] !== 13 || src[baseOff + 5] !== 10 ||
    src[baseOff + 6] !== 26 || src[baseOff + 7] !== 10
  ) {
    return -2;
  }

  let cursor = baseOff + 8;
  const end = baseOff + byteLen;
  let idatLen = 0;
  let width = 0;
  let height = 0;
  let seenIhdr = false;
  let seenIend = false;

  while (cursor + 12 <= end) {
    const chunkLen = readU32BE(src, cursor);
    const type = readU32BE(src, cursor + 4);
    const dataOff = cursor + 8;
    if (dataOff + chunkLen + 4 > end) return -3;

    const expectedCrc = readU32BE(src, dataOff + chunkLen);
    const actualCrc = crc32(src, cursor + 4, 4 + chunkLen);
    if (actualCrc !== expectedCrc) return -4;

    if (type === 0x49484452) {
      // IHDR
      if (chunkLen !== 13) return -5;
      width = readU32BE(src, dataOff);
      height = readU32BE(src, dataOff + 4);
      if (
        width !== expectedW || height !== expectedH ||
        src[dataOff + 8] !== 8 || src[dataOff + 9] !== 6
      ) {
        return -6;
      }
      seenIhdr = true;
    } else if (type === 0x49444154) {
      // IDAT
      if (idatLen + chunkLen > JS_IDAT_BUF.length) return -7;
      JS_IDAT_BUF.set(src.subarray(dataOff, dataOff + chunkLen), idatLen);
      idatLen += chunkLen;
    } else if (type === 0x49454e44) {
      // IEND
      seenIend = true;
      break;
    }
    cursor = dataOff + chunkLen + 4;
  }

  if (!seenIhdr || !seenIend || idatLen < 6) return -8;

  // Verify zlib header
  const cmf = JS_IDAT_BUF[0];
  const flg = JS_IDAT_BUF[1];
  if ((cmf & 0x0f) !== 8 || ((cmf * 256 + flg) % 31) !== 0) return -9;

  // Inflate DEFLATE stream (BTYPE=00 stored and BTYPE=01 fixed Huffman LZ77)
  let pos = 2;
  const zEnd = idatLen - 4;
  let bitbuf = 0;
  let bitcnt = 0;
  let outPos = 0;
  const expectedRaw = height * (1 + width * 4);

  const readBits = (n) => {
    while (bitcnt < n) {
      bitbuf |= JS_IDAT_BUF[pos++] << bitcnt;
      bitcnt += 8;
    }
    const v = bitbuf & ((1 << n) - 1);
    bitbuf >>>= n;
    bitcnt -= n;
    return v;
  };

  const readBit = () => {
    if (bitcnt === 0) {
      bitbuf = JS_IDAT_BUF[pos++];
      bitcnt = 8;
    }
    const b = bitbuf & 1;
    bitbuf >>>= 1;
    bitcnt--;
    return b;
  };

  let bfinal = 0;
  while (!bfinal) {
    bfinal = readBits(1);
    const btype = readBits(2);
    if (btype === 0) {
      // Stored block
      pos -= bitcnt >> 3;
      bitbuf = 0;
      bitcnt = 0;
      if (pos + 4 > zEnd) return -10;
      const len = JS_IDAT_BUF[pos] | (JS_IDAT_BUF[pos + 1] << 8);
      const nlen = JS_IDAT_BUF[pos + 2] | (JS_IDAT_BUF[pos + 3] << 8);
      pos += 4;
      if (((len ^ nlen) & 0xffff) !== 0xffff) return -11;
      if (pos + len > zEnd || outPos + len > JS_INFLATE_BUF.length) return -12;
      for (let k = 0; k < len; k++) JS_INFLATE_BUF[outPos++] = JS_IDAT_BUF[pos++];
    } else if (btype === 1) {
      // Fixed Huffman LZ77 block
      for (;;) {
        let v = 0;
        for (let b = 0; b < 7; b++) v = (v << 1) | readBit();
        let sym;
        if (v <= 23) {
          sym = 256 + v;
        } else {
          v = (v << 1) | readBit();
          if (v <= 191) {
            sym = v - 48;
          } else if (v <= 199) {
            sym = 280 + (v - 192);
          } else {
            v = (v << 1) | readBit();
            sym = 144 + (v - 400);
          }
        }
        if (sym < 256) {
          JS_INFLATE_BUF[outPos++] = sym;
        } else if (sym === 256) {
          break;
        } else {
          const lc = sym - 257;
          const length = LEN_BASE[lc] + (LEN_EXTRA[lc] > 0 ? readBits(LEN_EXTRA[lc]) : 0);
          let dc = 0;
          for (let b = 0; b < 5; b++) dc = (dc << 1) | readBit();
          const dist = DIST_BASE[dc] + (DIST_EXTRA[dc] > 0 ? readBits(DIST_EXTRA[dc]) : 0);
          for (let k = 0; k < length; k++) {
            JS_INFLATE_BUF[outPos] = JS_INFLATE_BUF[outPos - dist];
            outPos++;
          }
        }
      }
    } else {
      return -13;
    }
  }

  if (outPos !== expectedRaw) return -14;
  const expectedAdler = readU32BE(JS_IDAT_BUF, idatLen - 4);
  if (adler32(JS_INFLATE_BUF, 0, outPos) !== expectedAdler) return -15;

  // PNG scanline unfiltering -> RGBA
  const stride = width * 4;
  for (let y = 0; y < height; y++) {
    const rawRow = y * (1 + stride);
    const filterType = JS_INFLATE_BUF[rawRow];
    const outRow = y * stride;
    const prevRow = (y - 1) * stride;

    if (filterType === 0) {
      for (let x = 0; x < stride; x++) {
        outRgba[outRow + x] = JS_INFLATE_BUF[rawRow + 1 + x];
      }
    } else if (filterType === 1) {
      for (let x = 0; x < stride; x++) {
        const a = x >= 4 ? outRgba[outRow + x - 4] : 0;
        outRgba[outRow + x] = (JS_INFLATE_BUF[rawRow + 1 + x] + a) & 0xff;
      }
    } else if (filterType === 2) {
      for (let x = 0; x < stride; x++) {
        const b = y > 0 ? outRgba[prevRow + x] : 0;
        outRgba[outRow + x] = (JS_INFLATE_BUF[rawRow + 1 + x] + b) & 0xff;
      }
    } else if (filterType === 3) {
      for (let x = 0; x < stride; x++) {
        const a = x >= 4 ? outRgba[outRow + x - 4] : 0;
        const b = y > 0 ? outRgba[prevRow + x] : 0;
        outRgba[outRow + x] = (JS_INFLATE_BUF[rawRow + 1 + x] + ((a + b) >> 1)) & 0xff;
      }
    } else if (filterType === 4) {
      for (let x = 0; x < stride; x++) {
        const a = x >= 4 ? outRgba[outRow + x - 4] : 0;
        const b = y > 0 ? outRgba[prevRow + x] : 0;
        const c = (x >= 4 && y > 0) ? outRgba[prevRow + x - 4] : 0;
        outRgba[outRow + x] = (JS_INFLATE_BUF[rawRow + 1 + x] + paethPredictor(a, b, c)) & 0xff;
      }
    } else {
      return -16;
    }
  }
  return 0;
}

function decodeQoiJs(src, baseOff, byteLen, expectedW, expectedH, outRgba) {
  if (byteLen < 22) return -1;
  if (
    src[baseOff] !== 0x71 || src[baseOff + 1] !== 0x6f ||
    src[baseOff + 2] !== 0x69 || src[baseOff + 3] !== 0x66
  ) {
    return -2;
  }
  const width = readU32BE(src, baseOff + 4);
  const height = readU32BE(src, baseOff + 8);
  if (width !== expectedW || height !== expectedH) return -3;

  JS_QOI_R.fill(0);
  JS_QOI_G.fill(0);
  JS_QOI_B.fill(0);
  JS_QOI_A.fill(0);

  let r = 0;
  let g = 0;
  let b = 0;
  let a = 255;
  let run = 0;
  let p = baseOff + 14;
  const end = baseOff + byteLen - 8;
  const pixelCount = width * height;

  for (let i = 0; i < pixelCount; i++) {
    if (run > 0) {
      run--;
    } else if (p < end) {
      const b1 = src[p++];
      if (b1 === 0xfe) {
        r = src[p++];
        g = src[p++];
        b = src[p++];
      } else if (b1 === 0xff) {
        r = src[p++];
        g = src[p++];
        b = src[p++];
        a = src[p++];
      } else {
        const tag = b1 & 0xc0;
        if (tag === 0x00) {
          r = JS_QOI_R[b1];
          g = JS_QOI_G[b1];
          b = JS_QOI_B[b1];
          a = JS_QOI_A[b1];
        } else if (tag === 0x40) {
          r = (r + ((b1 >> 4) & 3) - 2) & 0xff;
          g = (g + ((b1 >> 2) & 3) - 2) & 0xff;
          b = (b + (b1 & 3) - 2) & 0xff;
        } else if (tag === 0x80) {
          const b2 = src[p++];
          const vg = (b1 & 0x3f) - 32;
          r = (r + vg - 8 + ((b2 >> 4) & 0x0f)) & 0xff;
          g = (g + vg) & 0xff;
          b = (b + vg - 8 + (b2 & 0x0f)) & 0xff;
        } else {
          run = b1 & 0x3f;
        }
      }
      const idx = (r * 3 + g * 5 + b * 7 + a * 11) & 63;
      JS_QOI_R[idx] = r;
      JS_QOI_G[idx] = g;
      JS_QOI_B[idx] = b;
      JS_QOI_A[idx] = a;
    }
    const off = i * 4;
    outRgba[off] = r;
    outRgba[off + 1] = g;
    outRgba[off + 2] = b;
    outRgba[off + 3] = a;
  }
  return 0;
}

function idct8x8ToPlaneJs(block, outPlane) {
  // Pass 1: 1D IDCT along rows
  for (let y = 0; y < 8; y++) {
    const rOff = y * 8;
    for (let x = 0; x < 8; x++) {
      let sum = 0;
      for (let u = 0; u < 8; u++) {
        sum += Math.imul(block[rOff + u], COS_Q12[u * 8 + x]);
      }
      JS_TMP[rOff + x] = (sum + 2048) >> 12;
    }
  }
  // Pass 2: 1D IDCT along columns + level shift (+128) and clamp [0, 255]
  for (let x = 0; x < 8; x++) {
    for (let y = 0; y < 8; y++) {
      let sum = 0;
      for (let v = 0; v < 8; v++) {
        sum += Math.imul(JS_TMP[v * 8 + x], COS_Q12[v * 8 + y]);
      }
      const val = ((sum + 2048) >> 12) + 128;
      outPlane[y * 8 + x] = val < 0 ? 0 : val > 255 ? 255 : val;
    }
  }
}

function decodeJblkJs(src, baseOff, byteLen, expectedW, expectedH, outRgba) {
  if (byteLen < 136) return -1;
  if (
    src[baseOff] !== 0x4a || src[baseOff + 1] !== 0x42 ||
    src[baseOff + 2] !== 0x4c || src[baseOff + 3] !== 0x4b
  ) {
    return -2;
  }
  const width = src[baseOff + 4] | (src[baseOff + 5] << 8);
  const height = src[baseOff + 6] | (src[baseOff + 7] << 8);
  if (width !== expectedW || height !== expectedH) return -3;

  const qtYOff = baseOff + 8;
  const qtCOff = baseOff + 72;
  let pos = baseOff + 136;
  const end = baseOff + byteLen;
  const bw = width >> 3;
  const bh = height >> 3;

  let prevDcY = 0;
  let prevDcCb = 0;
  let prevDcCr = 0;
  const outPlanes = [JS_PLANE_Y, JS_PLANE_CB, JS_PLANE_CR];

  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      for (let p = 0; p < 3; p++) {
        JS_BLOCK.fill(0);
        if (pos + 2 > end) return -4;
        const dcRaw = src[pos] | (src[pos + 1] << 8);
        const dcDelta = (dcRaw << 16) >> 16;
        pos += 2;

        let dc;
        if (p === 0) {
          prevDcY += dcDelta;
          dc = prevDcY;
        } else if (p === 1) {
          prevDcCb += dcDelta;
          dc = prevDcCb;
        } else {
          prevDcCr += dcDelta;
          dc = prevDcCr;
        }

        const qtOff = p === 0 ? qtYOff : qtCOff;
        JS_BLOCK[0] = Math.imul(dc, src[qtOff]);

        let k = 1;
        while (k < 64) {
          if (pos >= end) return -5;
          const tag = src[pos++];
          if (tag === 0x00) break;
          if (tag === 0xf0) {
            k += 16;
            continue;
          }
          const run = (tag >> 4) & 0x0f;
          const vlen = tag & 0x0f;
          k += run;
          if (k >= 64) return -6;
          let coeff;
          if (vlen === 1) {
            coeff = (src[pos++] << 24) >> 24;
          } else {
            const raw = src[pos] | (src[pos + 1] << 8);
            coeff = (raw << 16) >> 16;
            pos += 2;
          }
          const idx = ZIGZAG[k];
          JS_BLOCK[idx] = Math.imul(coeff, src[qtOff + idx]);
          k++;
        }

        idct8x8ToPlaneJs(JS_BLOCK, outPlanes[p]);
      }

      // YCbCr -> RGBA (BT.601 fixed-point Q10)
      for (let y = 0; y < 8; y++) {
        const dstRow = ((by * 8 + y) * width + bx * 8) * 4;
        const pRow = y * 8;
        for (let x = 0; x < 8; x++) {
          const yv = JS_PLANE_Y[pRow + x];
          const cb = JS_PLANE_CB[pRow + x] - 128;
          const cr = JS_PLANE_CR[pRow + x] - 128;
          const r = yv + ((Math.imul(1436, cr) + 512) >> 10);
          const g = yv - ((Math.imul(352, cb) + Math.imul(731, cr) + 512) >> 10);
          const b = yv + ((Math.imul(1815, cb) + 512) >> 10);
          const o = dstRow + x * 4;
          outRgba[o] = r < 0 ? 0 : r > 255 ? 255 : r;
          outRgba[o + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
          outRgba[o + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
          outRgba[o + 3] = 255;
        }
      }
    }
  }
  return 0;
}

export function runJs(fixtureBytes) {
  if (fixtureBytes.byteLength < 8) {
    throw new Error("Fixture buffer too small");
  }
  const magic = readU32LE(fixtureBytes, 0);
  if (magic !== BATCH_MAGIC) {
    throw new Error(`Invalid batch magic: 0x${magic.toString(16)}`);
  }
  const count = readU32LE(fixtureBytes, 4);
  if (8 + count * 20 > fixtureBytes.byteLength) {
    throw new Error("Truncated batch header table");
  }

  let imagesDecoded = 0;
  let totalPixels = 0;
  let rgbaHash = 0x811c9dc5 >>> 0;

  for (let i = 0; i < count; i++) {
    const base = 8 + i * 20;
    const formatId = readU32LE(fixtureBytes, base);
    const offset = readU32LE(fixtureBytes, base + 4);
    const byteLen = readU32LE(fixtureBytes, base + 8);
    const width = readU32LE(fixtureBytes, base + 12);
    const height = readU32LE(fixtureBytes, base + 16);

    let status = -1;
    if (formatId === FORMAT_PNG) {
      status = decodePngJs(fixtureBytes, offset, byteLen, width, height, JS_RGBA_BUF);
    } else if (formatId === FORMAT_QOI) {
      status = decodeQoiJs(fixtureBytes, offset, byteLen, width, height, JS_RGBA_BUF);
    } else if (formatId === FORMAT_JBLK) {
      status = decodeJblkJs(fixtureBytes, offset, byteLen, width, height, JS_RGBA_BUF);
    }
    if (status !== 0) {
      throw new Error(`Decode failed for image ${i} (format ${formatId}): ${status}`);
    }

    const rgbaBytes = width * height * 4;
    for (let k = 0; k < rgbaBytes; k++) {
      rgbaHash = Math.imul(rgbaHash ^ JS_RGBA_BUF[k], 0x01000193) >>> 0;
    }
    imagesDecoded++;
    totalPixels += width * height;
  }

  return {
    imagesDecoded,
    totalPixels,
    rgbaHash,
    digest: `0x${(rgbaHash >>> 0).toString(16).padStart(8, "0")}`,
  };
}

export async function instantiateWasm(wasmBytesOrUrl = DEFAULT_WASM_URL) {
  let bytes;
  if (typeof wasmBytesOrUrl === "string") {
    const response = await fetch(wasmBytesOrUrl, { cache: "no-store" });
    if (!response.ok) {
      throw new Error(`Failed to fetch ${wasmBytesOrUrl}: HTTP ${response.status}`);
    }
    bytes = await response.arrayBuffer();
  } else if (wasmBytesOrUrl instanceof ArrayBuffer) {
    bytes = wasmBytesOrUrl;
  } else if (ArrayBuffer.isView(wasmBytesOrUrl)) {
    bytes = wasmBytesOrUrl.buffer.slice(
      wasmBytesOrUrl.byteOffset,
      wasmBytesOrUrl.byteOffset + wasmBytesOrUrl.byteLength,
    );
  } else {
    throw new Error("instantiateWasm expects a URL string, ArrayBuffer, or TypedArray");
  }
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return instance;
}

export function runWasm(fixtureBytes, instance) {
  const inputPtr = instance.exports.get_input_ptr() >>> 0;
  const mem = new Uint8Array(instance.exports.memory.buffer);
  mem.set(fixtureBytes, inputPtr);

  const hashRet = instance.exports.image_decode_batch(fixtureBytes.byteLength) >>> 0;

  const resPtr = instance.exports.get_result_ptr() >>> 0;
  const res = new Uint32Array(instance.exports.memory.buffer, resPtr, 3);
  const imagesDecoded = res[0] >>> 0;
  const totalPixels = res[1] >>> 0;
  const rgbaHash = res[2] >>> 0;

  if (imagesDecoded !== BATCH_COUNT || rgbaHash !== hashRet) {
    throw new Error(
      `Wasm decode mismatch: images=${imagesDecoded}, hashRet=0x${hashRet.toString(16)}, resHash=0x${rgbaHash.toString(16)}`,
    );
  }

  return {
    imagesDecoded,
    totalPixels,
    rgbaHash,
    digest: `0x${rgbaHash.toString(16).padStart(8, "0")}`,
  };
}
