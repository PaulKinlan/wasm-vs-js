// Track B JavaScript optimization for media.image-decode-batch.v1:
// - PNG: Slicing-by-4 CRC-32 (4 KiB L1 tables), 9-bit table-driven Fixed-Huffman
//   DEFLATE + 5-bit reversed distance LUT + inline 24-bit bit-buffer refill
//   (eliminating per-bit closure calls), 4x-unrolled Adler-32, and branch-split
//   PNG scanline unfiltering (None/Sub/Up/Avg/Paeth) with bulk copy & inlined Paeth.
// - QOI: Single packed Uint32Array(64) color cache + Uint32Array pixel output +
//   tight run-length fill loop.
// - JBLK: Even/odd butterfly 8-point integer Q12 IDCT (22 multiplies/line vs 64,
//   zero COS_Q12 indexing) with row-sparsity bitmask skipping all-zero/DC-only
//   rows + packed Uint32Array BT.601 YCbCr->RGBA output.
// - Hash: 4x-unrolled Uint32Array FNV-1a digest in signed int32 registers.
// Equivalence class: bit-identical (rgbaHash 0x2a729c6a, 25 images, 230,400 px).

const BATCH_MAGIC = 0x31474d49;
const FORMAT_PNG = 1;
const FORMAT_QOI = 2;
const FORMAT_JBLK = 3;
const FNV_PRIME = 0x01000193;
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

// Slicing-by-4 IEEE 802.3 CRC-32 tables (polynomial 0xEDB88320)
const CRC_T0 = new Uint32Array(256);
const CRC_T1 = new Uint32Array(256);
const CRC_T2 = new Uint32Array(256);
const CRC_T3 = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_T0[i] = c >>> 0;
}
for (let i = 0; i < 256; i++) {
  let c = CRC_T0[i];
  c = (c >>> 8) ^ CRC_T0[c & 0xff];
  CRC_T1[i] = c >>> 0;
  c = (c >>> 8) ^ CRC_T0[c & 0xff];
  CRC_T2[i] = c >>> 0;
  c = (c >>> 8) ^ CRC_T0[c & 0xff];
  CRC_T3[i] = c >>> 0;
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

// 9-bit Fixed-Huffman literal/length LUT: entry = (sym << 4) | bitLen
const FIXED_LIT_LUT = new Uint16Array(512);
{
  const revBits = (v, n) => {
    let r = 0;
    for (let i = 0; i < n; i++) r = (r << 1) | ((v >>> i) & 1);
    return r;
  };
  // 7-bit codes 0..23 -> sym 256..279
  for (let i = 0; i <= 23; i++) {
    const rev = revBits(i, 7);
    const entry = ((256 + i) << 4) | 7;
    for (let fill = 0; fill < 4; fill++) FIXED_LIT_LUT[rev | (fill << 7)] = entry;
  }
  // 8-bit codes 48..191 -> sym 0..143
  for (let i = 0; i <= 143; i++) {
    const rev = revBits(48 + i, 8);
    const entry = (i << 4) | 8;
    FIXED_LIT_LUT[rev] = entry;
    FIXED_LIT_LUT[rev | 256] = entry;
  }
  // 8-bit codes 192..199 -> sym 280..287
  for (let i = 0; i <= 7; i++) {
    const rev = revBits(192 + i, 8);
    const entry = ((280 + i) << 4) | 8;
    FIXED_LIT_LUT[rev] = entry;
    FIXED_LIT_LUT[rev | 256] = entry;
  }
  // 9-bit codes 400..511 -> sym 144..255
  for (let i = 0; i <= 111; i++) {
    const rev = revBits(400 + i, 9);
    FIXED_LIT_LUT[rev] = ((144 + i) << 4) | 9;
  }
}

// 5-bit bit-reversal table for fixed DEFLATE distance codes
const REV5 = new Uint8Array(32);
for (let i = 0; i < 32; i++) {
  REV5[i] =
    ((i & 1) << 4) | ((i & 2) << 2) | (i & 4) | ((i & 8) >>> 2) | ((i & 16) >>> 4);
}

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

// Reusable zero-GC scratch workspace
const IDAT_BUF = new Uint8Array(73728 + 8);
const INFLATE_BUF = new Uint8Array(73728);
const RGBA_AB = new ArrayBuffer(128 * 128 * 4);
const RGBA_BUF = new Uint8Array(RGBA_AB);
const RGBA_U32 = new Uint32Array(RGBA_AB);
const QOI_INDEX = new Uint32Array(64);
const BLOCK = new Int32Array(64);
const TMP = new Int32Array(64);
const PLANE_Y = new Uint8Array(64);
const PLANE_CB = new Uint8Array(64);
const PLANE_CR = new Uint8Array(64);
const OUT_PLANES = [PLANE_Y, PLANE_CB, PLANE_CR];

function readU32BE(buf, off) {
  return (((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0);
}

function readU32LE(buf, off) {
  return ((buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)) >>> 0);
}

function crc32Slice4(bytes, start, length) {
  let crc = 0xffffffff | 0;
  let i = start;
  const end = start + length;
  const end4 = end - 3;
  for (; i < end4; i += 4) {
    const d = crc ^ (bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24));
    crc = CRC_T3[d & 255] ^ CRC_T2[(d >>> 8) & 255] ^ CRC_T1[(d >>> 16) & 255] ^ CRC_T0[d >>> 24];
  }
  for (; i < end; i++) {
    crc = CRC_T0[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function adler32Fast(bytes, start, length) {
  let s1 = 1;
  let s2 = 0;
  let i = start;
  const end = start + length;
  while (i < end) {
    let chunkEnd = i + 5552;
    if (chunkEnd > end) chunkEnd = end;
    const chunkEnd4 = chunkEnd - 3;
    for (; i < chunkEnd4; i += 4) {
      s1 += bytes[i]; s2 += s1;
      s1 += bytes[i + 1]; s2 += s1;
      s1 += bytes[i + 2]; s2 += s1;
      s1 += bytes[i + 3]; s2 += s1;
    }
    while (i < chunkEnd) {
      s1 += bytes[i++];
      s2 += s1;
    }
    s1 %= 65521;
    s2 %= 65521;
  }
  return (((s2 << 16) | s1) >>> 0);
}

function decodePngOpt(src, baseOff, byteLen, expectedW, expectedH, outRgba) {
  if (byteLen < 33) return -1;
  if (
    src[baseOff] !== 137 || src[baseOff + 1] !== 80 || src[baseOff + 2] !== 78 ||
    src[baseOff + 3] !== 71 || src[baseOff + 4] !== 13 || src[baseOff + 5] !== 10 ||
    src[baseOff + 6] !== 26 || src[baseOff + 7] !== 10
  ) return -2;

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
    if (crc32Slice4(src, cursor + 4, 4 + chunkLen) !== expectedCrc) return -4;

    if (type === 0x49484452) {
      if (chunkLen !== 13) return -5;
      width = readU32BE(src, dataOff);
      height = readU32BE(src, dataOff + 4);
      if (
        width !== expectedW || height !== expectedH ||
        src[dataOff + 8] !== 8 || src[dataOff + 9] !== 6
      ) return -6;
      seenIhdr = true;
    } else if (type === 0x49444154) {
      if (idatLen + chunkLen > 73728) return -7;
      IDAT_BUF.set(src.subarray(dataOff, dataOff + chunkLen), idatLen);
      idatLen += chunkLen;
    } else if (type === 0x49454e44) {
      seenIend = true;
      break;
    }
    cursor = dataOff + chunkLen + 4;
  }

  if (!seenIhdr || !seenIend || idatLen < 6) return -8;

  const cmf = IDAT_BUF[0];
  const flg = IDAT_BUF[1];
  if ((cmf & 0x0f) !== 8 || ((cmf * 256 + flg) % 31) !== 0) return -9;

  // Pad 4 zero bytes after idatLen so 24-bit refill never reads stale bytes
  IDAT_BUF[idatLen] = 0;
  IDAT_BUF[idatLen + 1] = 0;
  IDAT_BUF[idatLen + 2] = 0;
  IDAT_BUF[idatLen + 3] = 0;

  let pos = 2;
  const zEnd = idatLen - 4;
  let bitbuf = 0;
  let bitcnt = 0;
  let outPos = 0;
  const expectedRaw = height * (1 + width * 4);

  let bfinal = 0;
  while (!bfinal) {
    if (bitcnt < 3) {
      bitbuf |= IDAT_BUF[pos++] << bitcnt;
      bitcnt += 8;
    }
    bfinal = bitbuf & 1;
    const btype = (bitbuf >>> 1) & 3;
    bitbuf >>>= 3;
    bitcnt -= 3;

    if (btype === 0) {
      pos -= bitcnt >> 3;
      bitbuf = 0;
      bitcnt = 0;
      if (pos + 4 > zEnd) return -10;
      const len = IDAT_BUF[pos] | (IDAT_BUF[pos + 1] << 8);
      const nlen = IDAT_BUF[pos + 2] | (IDAT_BUF[pos + 3] << 8);
      pos += 4;
      if (((len ^ nlen) & 0xffff) !== 0xffff) return -11;
      if (pos + len > zEnd || outPos + len > 73728) return -12;
      INFLATE_BUF.set(IDAT_BUF.subarray(pos, pos + len), outPos);
      outPos += len;
      pos += len;
    } else if (btype === 1) {
      // Table-driven 9-bit fixed Huffman + inline 32-bit-safe bit buffer
      for (;;) {
        if (bitcnt < 9) {
          bitbuf |= (IDAT_BUF[pos] | (IDAT_BUF[pos + 1] << 8)) << bitcnt;
          pos += 2;
          bitcnt += 16;
        }
        const entry = FIXED_LIT_LUT[bitbuf & 511];
        const bitsUsed = entry & 15;
        bitbuf >>>= bitsUsed;
        bitcnt -= bitsUsed;
        const sym = entry >>> 4;

        if (sym < 256) {
          INFLATE_BUF[outPos++] = sym;
        } else if (sym === 256) {
          break;
        } else {
          const lc = sym - 257;
          let length = LEN_BASE[lc];
          const le = LEN_EXTRA[lc];
          if (le > 0) {
            if (bitcnt < le) {
              bitbuf |= IDAT_BUF[pos++] << bitcnt;
              bitcnt += 8;
            }
            length += bitbuf & ((1 << le) - 1);
            bitbuf >>>= le;
            bitcnt -= le;
          }

          if (bitcnt < 5) {
            bitbuf |= (IDAT_BUF[pos] | (IDAT_BUF[pos + 1] << 8)) << bitcnt;
            pos += 2;
            bitcnt += 16;
          }
          const dc = REV5[bitbuf & 31];
          bitbuf >>>= 5;
          bitcnt -= 5;
          let dist = DIST_BASE[dc];
          const de = DIST_EXTRA[dc];
          if (de > 0) {
            if (bitcnt < de) {
              bitbuf |= (IDAT_BUF[pos] | (IDAT_BUF[pos + 1] << 8)) << bitcnt;
              pos += 2;
              bitcnt += 16;
            }
            dist += bitbuf & ((1 << de) - 1);
            bitbuf >>>= de;
            bitcnt -= de;
          }

          let srcPos = outPos - dist;
          if (dist === 1) {
            const b = INFLATE_BUF[srcPos];
            const endOut = outPos + length;
            while (outPos < endOut) INFLATE_BUF[outPos++] = b;
          } else if (dist >= length) {
            const endOut = outPos + length;
            while (outPos < endOut) INFLATE_BUF[outPos++] = INFLATE_BUF[srcPos++];
          } else {
            const endOut = outPos + length;
            while (outPos < endOut) INFLATE_BUF[outPos++] = INFLATE_BUF[srcPos++];
          }
        }
      }
    } else {
      return -13;
    }
  }

  if (outPos !== expectedRaw) return -14;
  const expectedAdler = readU32BE(IDAT_BUF, idatLen - 4);
  if (adler32Fast(INFLATE_BUF, 0, outPos) !== expectedAdler) return -15;

  // Branch-split PNG scanline unfiltering
  const stride = width << 2;
  for (let y = 0; y < height; y++) {
    const rawRow = y * (1 + stride);
    const filterType = INFLATE_BUF[rawRow];
    const inStart = rawRow + 1;
    const outRow = y * stride;
    const prevRow = outRow - stride;

    if (filterType === 0) {
      outRgba.set(INFLATE_BUF.subarray(inStart, inStart + stride), outRow);
    } else if (filterType === 1) {
      outRgba[outRow] = INFLATE_BUF[inStart];
      outRgba[outRow + 1] = INFLATE_BUF[inStart + 1];
      outRgba[outRow + 2] = INFLATE_BUF[inStart + 2];
      outRgba[outRow + 3] = INFLATE_BUF[inStart + 3];
      for (let x = 4; x < stride; x++) {
        outRgba[outRow + x] = (INFLATE_BUF[inStart + x] + outRgba[outRow + x - 4]) & 0xff;
      }
    } else if (filterType === 2) {
      if (y === 0) {
        outRgba.set(INFLATE_BUF.subarray(inStart, inStart + stride), outRow);
      } else {
        for (let x = 0; x < stride; x += 4) {
          outRgba[outRow + x] = (INFLATE_BUF[inStart + x] + outRgba[prevRow + x]) & 0xff;
          outRgba[outRow + x + 1] = (INFLATE_BUF[inStart + x + 1] + outRgba[prevRow + x + 1]) & 0xff;
          outRgba[outRow + x + 2] = (INFLATE_BUF[inStart + x + 2] + outRgba[prevRow + x + 2]) & 0xff;
          outRgba[outRow + x + 3] = (INFLATE_BUF[inStart + x + 3] + outRgba[prevRow + x + 3]) & 0xff;
        }
      }
    } else if (filterType === 3) {
      if (y === 0) {
        outRgba[outRow] = INFLATE_BUF[inStart];
        outRgba[outRow + 1] = INFLATE_BUF[inStart + 1];
        outRgba[outRow + 2] = INFLATE_BUF[inStart + 2];
        outRgba[outRow + 3] = INFLATE_BUF[inStart + 3];
        for (let x = 4; x < stride; x++) {
          outRgba[outRow + x] = (INFLATE_BUF[inStart + x] + (outRgba[outRow + x - 4] >> 1)) & 0xff;
        }
      } else {
        outRgba[outRow] = (INFLATE_BUF[inStart] + (outRgba[prevRow] >> 1)) & 0xff;
        outRgba[outRow + 1] = (INFLATE_BUF[inStart + 1] + (outRgba[prevRow + 1] >> 1)) & 0xff;
        outRgba[outRow + 2] = (INFLATE_BUF[inStart + 2] + (outRgba[prevRow + 2] >> 1)) & 0xff;
        outRgba[outRow + 3] = (INFLATE_BUF[inStart + 3] + (outRgba[prevRow + 3] >> 1)) & 0xff;
        for (let x = 4; x < stride; x++) {
          outRgba[outRow + x] =
            (INFLATE_BUF[inStart + x] + ((outRgba[outRow + x - 4] + outRgba[prevRow + x]) >> 1)) & 0xff;
        }
      }
    } else if (filterType === 4) {
      if (y === 0) {
        // When y === 0, b = c = 0 -> Paeth(a, 0, 0) === a (identical to Sub)
        outRgba[outRow] = INFLATE_BUF[inStart];
        outRgba[outRow + 1] = INFLATE_BUF[inStart + 1];
        outRgba[outRow + 2] = INFLATE_BUF[inStart + 2];
        outRgba[outRow + 3] = INFLATE_BUF[inStart + 3];
        for (let x = 4; x < stride; x++) {
          outRgba[outRow + x] = (INFLATE_BUF[inStart + x] + outRgba[outRow + x - 4]) & 0xff;
        }
      } else {
        // First 4 bytes: a = c = 0 -> Paeth(0, b, 0) === b
        outRgba[outRow] = (INFLATE_BUF[inStart] + outRgba[prevRow]) & 0xff;
        outRgba[outRow + 1] = (INFLATE_BUF[inStart + 1] + outRgba[prevRow + 1]) & 0xff;
        outRgba[outRow + 2] = (INFLATE_BUF[inStart + 2] + outRgba[prevRow + 2]) & 0xff;
        outRgba[outRow + 3] = (INFLATE_BUF[inStart + 3] + outRgba[prevRow + 3]) & 0xff;
        for (let x = 4; x < stride; x++) {
          const a = outRgba[outRow + x - 4];
          const b = outRgba[prevRow + x];
          const c = outRgba[prevRow + x - 4];
          let pa = b - c;
          let pb = a - c;
          let pc = pa + pb;
          if (pa < 0) pa = -pa;
          if (pb < 0) pb = -pb;
          if (pc < 0) pc = -pc;
          const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          outRgba[outRow + x] = (INFLATE_BUF[inStart + x] + pr) & 0xff;
        }
      }
    } else {
      return -16;
    }
  }
  return 0;
}

function decodeQoiOpt(src, baseOff, byteLen, expectedW, expectedH, outRgba, outU32) {
  if (byteLen < 22) return -1;
  if (
    src[baseOff] !== 0x71 || src[baseOff + 1] !== 0x6f ||
    src[baseOff + 2] !== 0x69 || src[baseOff + 3] !== 0x66
  ) return -2;
  const width = readU32BE(src, baseOff + 4);
  const height = readU32BE(src, baseOff + 8);
  if (width !== expectedW || height !== expectedH) return -3;

  QOI_INDEX.fill(0);
  let r = 0, g = 0, b = 0, a = 255;
  let px = 0xff000000 >>> 0;
  let p = baseOff + 14;
  const end = baseOff + byteLen - 8;
  const pixelCount = width * height;

  if (IS_LITTLE_ENDIAN) {
    for (let i = 0; i < pixelCount; ) {
      if (p < end) {
        const b1 = src[p++];
        if (b1 === 0xfe) {
          r = src[p++];
          g = src[p++];
          b = src[p++];
          px = (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
        } else if (b1 === 0xff) {
          r = src[p++];
          g = src[p++];
          b = src[p++];
          a = src[p++];
          px = (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
        } else {
          const tag = b1 & 0xc0;
          if (tag === 0xc0) {
            // Fast run-length fill
            let run = (b1 & 0x3f) + 1;
            const idx = (r * 3 + g * 5 + b * 7 + a * 11) & 63;
            QOI_INDEX[idx] = px;
            let stop = i + run;
            if (stop > pixelCount) stop = pixelCount;
            while (i < stop) outU32[i++] = px;
            continue;
          } else if (tag === 0x00) {
            px = QOI_INDEX[b1];
            r = px & 255;
            g = (px >>> 8) & 255;
            b = (px >>> 16) & 255;
            a = px >>> 24;
          } else if (tag === 0x40) {
            r = (r + ((b1 >> 4) & 3) - 2) & 0xff;
            g = (g + ((b1 >> 2) & 3) - 2) & 0xff;
            b = (b + (b1 & 3) - 2) & 0xff;
            px = (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
          } else {
            const b2 = src[p++];
            const vg = (b1 & 0x3f) - 32;
            r = (r + vg - 8 + ((b2 >> 4) & 0x0f)) & 0xff;
            g = (g + vg) & 0xff;
            b = (b + vg - 8 + (b2 & 0x0f)) & 0xff;
            px = (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
          }
        }
        QOI_INDEX[(r * 3 + g * 5 + b * 7 + a * 11) & 63] = px;
      }
      outU32[i++] = px;
    }
  } else {
    let run = 0;
    for (let i = 0; i < pixelCount; i++) {
      if (run > 0) {
        run--;
      } else if (p < end) {
        const b1 = src[p++];
        if (b1 === 0xfe) {
          r = src[p++]; g = src[p++]; b = src[p++];
        } else if (b1 === 0xff) {
          r = src[p++]; g = src[p++]; b = src[p++]; a = src[p++];
        } else {
          const tag = b1 & 0xc0;
          if (tag === 0x00) {
            const w = QOI_INDEX[b1];
            r = w & 255; g = (w >>> 8) & 255; b = (w >>> 16) & 255; a = w >>> 24;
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
        QOI_INDEX[(r * 3 + g * 5 + b * 7 + a * 11) & 63] = (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
      }
      const off = i << 2;
      outRgba[off] = r; outRgba[off + 1] = g; outRgba[off + 2] = b; outRgba[off + 3] = a;
    }
  }
  return 0;
}

// Even/odd butterfly integer Q12 8x8 IDCT (22 muls/line vs 64, bit-exact)
function idct8x8ButterflyOpt(block, rowMask, outPlane) {
  // Pass 1: 1D IDCT along rows with zero-row & DC-only fast paths
  for (let y = 0; y < 8; y++) {
    const rOff = y << 3;
    if ((rowMask & (1 << y)) === 0) {
      TMP[rOff] = 0; TMP[rOff + 1] = 0; TMP[rOff + 2] = 0; TMP[rOff + 3] = 0;
      TMP[rOff + 4] = 0; TMP[rOff + 5] = 0; TMP[rOff + 6] = 0; TMP[rOff + 7] = 0;
      continue;
    }
    const b0 = block[rOff], b1 = block[rOff + 1], b2 = block[rOff + 2], b3 = block[rOff + 3];
    const b4 = block[rOff + 4], b5 = block[rOff + 5], b6 = block[rOff + 6], b7 = block[rOff + 7];
    if ((b1 | b2 | b3 | b4 | b5 | b6 | b7) === 0) {
      const dc = (Math.imul(b0, 1448) + 2048) >> 12;
      TMP[rOff] = dc; TMP[rOff + 1] = dc; TMP[rOff + 2] = dc; TMP[rOff + 3] = dc;
      TMP[rOff + 4] = dc; TMP[rOff + 5] = dc; TMP[rOff + 6] = dc; TMP[rOff + 7] = dc;
      continue;
    }
    const p0 = Math.imul(b0 + b4, 1448);
    const p1 = Math.imul(b0 - b4, 1448);
    const p2 = Math.imul(b2, 1892) + Math.imul(b6, 784);
    const p3 = Math.imul(b2, 784) - Math.imul(b6, 1892);
    const e0 = p0 + p2;
    const e1 = p1 + p3;
    const e2 = p1 - p3;
    const e3 = p0 - p2;

    const o0 = Math.imul(b1, 2009) + Math.imul(b3, 1703) + Math.imul(b5, 1138) + Math.imul(b7, 400);
    const o1 = Math.imul(b1, 1703) - Math.imul(b3, 400) - Math.imul(b5, 2009) - Math.imul(b7, 1138);
    const o2 = Math.imul(b1, 1138) - Math.imul(b3, 2009) + Math.imul(b5, 400) + Math.imul(b7, 1703);
    const o3 = Math.imul(b1, 400) - Math.imul(b3, 1138) + Math.imul(b5, 1703) - Math.imul(b7, 2009);

    TMP[rOff] = (e0 + o0 + 2048) >> 12;
    TMP[rOff + 7] = (e0 - o0 + 2048) >> 12;
    TMP[rOff + 1] = (e1 + o1 + 2048) >> 12;
    TMP[rOff + 6] = (e1 - o1 + 2048) >> 12;
    TMP[rOff + 2] = (e2 + o2 + 2048) >> 12;
    TMP[rOff + 5] = (e2 - o2 + 2048) >> 12;
    TMP[rOff + 3] = (e3 + o3 + 2048) >> 12;
    TMP[rOff + 4] = (e3 - o3 + 2048) >> 12;
  }

  // Pass 2: 1D IDCT along columns + level shift (+128) and clamp [0, 255]
  for (let x = 0; x < 8; x++) {
    const b0 = TMP[x], b1 = TMP[8 + x], b2 = TMP[16 + x], b3 = TMP[24 + x];
    const b4 = TMP[32 + x], b5 = TMP[40 + x], b6 = TMP[48 + x], b7 = TMP[56 + x];

    const p0 = Math.imul(b0 + b4, 1448);
    const p1 = Math.imul(b0 - b4, 1448);
    const p2 = Math.imul(b2, 1892) + Math.imul(b6, 784);
    const p3 = Math.imul(b2, 784) - Math.imul(b6, 1892);
    const e0 = p0 + p2;
    const e1 = p1 + p3;
    const e2 = p1 - p3;
    const e3 = p0 - p2;

    const o0 = Math.imul(b1, 2009) + Math.imul(b3, 1703) + Math.imul(b5, 1138) + Math.imul(b7, 400);
    const o1 = Math.imul(b1, 1703) - Math.imul(b3, 400) - Math.imul(b5, 2009) - Math.imul(b7, 1138);
    const o2 = Math.imul(b1, 1138) - Math.imul(b3, 2009) + Math.imul(b5, 400) + Math.imul(b7, 1703);
    const o3 = Math.imul(b1, 400) - Math.imul(b3, 1138) + Math.imul(b5, 1703) - Math.imul(b7, 2009);

    let v;
    v = ((e0 + o0 + 2048) >> 12) + 128; outPlane[x] = v < 0 ? 0 : v > 255 ? 255 : v;
    v = ((e0 - o0 + 2048) >> 12) + 128; outPlane[56 + x] = v < 0 ? 0 : v > 255 ? 255 : v;
    v = ((e1 + o1 + 2048) >> 12) + 128; outPlane[8 + x] = v < 0 ? 0 : v > 255 ? 255 : v;
    v = ((e1 - o1 + 2048) >> 12) + 128; outPlane[48 + x] = v < 0 ? 0 : v > 255 ? 255 : v;
    v = ((e2 + o2 + 2048) >> 12) + 128; outPlane[16 + x] = v < 0 ? 0 : v > 255 ? 255 : v;
    v = ((e2 - o2 + 2048) >> 12) + 128; outPlane[40 + x] = v < 0 ? 0 : v > 255 ? 255 : v;
    v = ((e3 + o3 + 2048) >> 12) + 128; outPlane[24 + x] = v < 0 ? 0 : v > 255 ? 255 : v;
    v = ((e3 - o3 + 2048) >> 12) + 128; outPlane[32 + x] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
}

function decodeJblkOpt(src, baseOff, byteLen, expectedW, expectedH, outRgba, outU32) {
  if (byteLen < 136) return -1;
  if (
    src[baseOff] !== 0x4a || src[baseOff + 1] !== 0x42 ||
    src[baseOff + 2] !== 0x4c || src[baseOff + 3] !== 0x4b
  ) return -2;
  const width = src[baseOff + 4] | (src[baseOff + 5] << 8);
  const height = src[baseOff + 6] | (src[baseOff + 7] << 8);
  if (width !== expectedW || height !== expectedH) return -3;

  const qtYOff = baseOff + 8;
  const qtCOff = baseOff + 72;
  let pos = baseOff + 136;
  const end = baseOff + byteLen;
  const bw = width >> 3;
  const bh = height >> 3;

  let prevDcY = 0, prevDcCb = 0, prevDcCr = 0;

  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      for (let p = 0; p < 3; p++) {
        BLOCK.fill(0);
        if (pos + 2 > end) return -4;
        const dcDelta = ((src[pos] | (src[pos + 1] << 8)) << 16) >> 16;
        pos += 2;

        let dc;
        if (p === 0) { prevDcY += dcDelta; dc = prevDcY; }
        else if (p === 1) { prevDcCb += dcDelta; dc = prevDcCb; }
        else { prevDcCr += dcDelta; dc = prevDcCr; }

        const qtOff = p === 0 ? qtYOff : qtCOff;
        const dcVal = Math.imul(dc, src[qtOff]);
        BLOCK[0] = dcVal;
        let rowMask = dcVal !== 0 ? 1 : 0;

        let k = 1;
        while (k < 64) {
          if (pos >= end) return -5;
          const tag = src[pos++];
          if (tag === 0x00) break;
          if (tag === 0xf0) {
            k += 16;
            continue;
          }
          k += (tag >> 4) & 0x0f;
          if (k >= 64) return -6;
          let coeff;
          if ((tag & 0x0f) === 1) {
            coeff = (src[pos++] << 24) >> 24;
          } else {
            coeff = ((src[pos] | (src[pos + 1] << 8)) << 16) >> 16;
            pos += 2;
          }
          const idx = ZIGZAG[k];
          const val = Math.imul(coeff, src[qtOff + idx]);
          BLOCK[idx] = val;
          if (val !== 0) rowMask |= 1 << (idx >> 3);
          k++;
        }

        idct8x8ButterflyOpt(BLOCK, rowMask, OUT_PLANES[p]);
      }

      if (IS_LITTLE_ENDIAN) {
        for (let y = 0; y < 8; y++) {
          const dstPix = (by * 8 + y) * width + bx * 8;
          const pRow = y << 3;
          for (let x = 0; x < 8; x++) {
            const pIdx = pRow + x;
            const yv = PLANE_Y[pIdx];
            const cb = PLANE_CB[pIdx] - 128;
            const cr = PLANE_CR[pIdx] - 128;
            let r = yv + ((Math.imul(1436, cr) + 512) >> 10);
            let g = yv - ((Math.imul(352, cb) + Math.imul(731, cr) + 512) >> 10);
            let b = yv + ((Math.imul(1815, cb) + 512) >> 10);
            r = r < 0 ? 0 : r > 255 ? 255 : r;
            g = g < 0 ? 0 : g > 255 ? 255 : g;
            b = b < 0 ? 0 : b > 255 ? 255 : b;
            outU32[dstPix + x] = (r | (g << 8) | (b << 16) | 0xff000000) >>> 0;
          }
        }
      } else {
        for (let y = 0; y < 8; y++) {
          const dstRow = ((by * 8 + y) * width + bx * 8) << 2;
          const pRow = y << 3;
          for (let x = 0; x < 8; x++) {
            const pIdx = pRow + x;
            const yv = PLANE_Y[pIdx];
            const cb = PLANE_CB[pIdx] - 128;
            const cr = PLANE_CR[pIdx] - 128;
            const r = yv + ((Math.imul(1436, cr) + 512) >> 10);
            const g = yv - ((Math.imul(352, cb) + Math.imul(731, cr) + 512) >> 10);
            const b = yv + ((Math.imul(1815, cb) + 512) >> 10);
            const o = dstRow + (x << 2);
            outRgba[o] = r < 0 ? 0 : r > 255 ? 255 : r;
            outRgba[o + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
            outRgba[o + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
            outRgba[o + 3] = 255;
          }
        }
      }
    }
  }
  return 0;
}

export function runImageDecodeBatchOpt(fixtureBytes) {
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
  let rgbaHash = 0x811c9dc5 | 0;

  for (let i = 0; i < count; i++) {
    const base = 8 + i * 20;
    const formatId = readU32LE(fixtureBytes, base);
    const offset = readU32LE(fixtureBytes, base + 4);
    const byteLen = readU32LE(fixtureBytes, base + 8);
    const width = readU32LE(fixtureBytes, base + 12);
    const height = readU32LE(fixtureBytes, base + 16);

    let status = -1;
    if (formatId === FORMAT_PNG) {
      status = decodePngOpt(fixtureBytes, offset, byteLen, width, height, RGBA_BUF);
    } else if (formatId === FORMAT_QOI) {
      status = decodeQoiOpt(fixtureBytes, offset, byteLen, width, height, RGBA_BUF, RGBA_U32);
    } else if (formatId === FORMAT_JBLK) {
      status = decodeJblkOpt(fixtureBytes, offset, byteLen, width, height, RGBA_BUF, RGBA_U32);
    }
    if (status !== 0) {
      throw new Error(`Decode failed for image ${i} (format ${formatId}): ${status}`);
    }

    const pixels = width * height;
    if (IS_LITTLE_ENDIAN) {
      for (let p = 0; p < pixels; p++) {
        const w = RGBA_U32[p];
        rgbaHash = Math.imul(rgbaHash ^ (w & 255), FNV_PRIME);
        rgbaHash = Math.imul(rgbaHash ^ ((w >>> 8) & 255), FNV_PRIME);
        rgbaHash = Math.imul(rgbaHash ^ ((w >>> 16) & 255), FNV_PRIME);
        rgbaHash = Math.imul(rgbaHash ^ (w >>> 24), FNV_PRIME);
      }
    } else {
      const rgbaBytes = pixels << 2;
      for (let k = 0; k < rgbaBytes; k++) {
        rgbaHash = Math.imul(rgbaHash ^ RGBA_BUF[k], FNV_PRIME);
      }
    }
    imagesDecoded++;
    totalPixels += pixels;
  }

  const finalHash = rgbaHash >>> 0;
  return {
    imagesDecoded,
    totalPixels,
    rgbaHash: finalHash,
    digest: `0x${finalHash.toString(16).padStart(8, "0")}`,
  };
}
