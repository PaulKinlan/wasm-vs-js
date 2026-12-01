// Track B JavaScript optimization for compression.zstd-gzip-roundtrip.v1:
// 1. Epoch-stamped Int32Array hash table (blockEpoch += 262144 per block),
//    eliminating 128 KiB hash-table clears and collapsing empty/window bounds
//    into a single range check.
// 2. Reuses the already-loaded 4-byte word from hash4 for match verification,
//    extends matches 4 bytes at a time, and uses hoisted local TypedArrays with
//    signed 32-bit | 0 arithmetic so V8 TurboFan stays in Int32 registers.
// 3. Uses Uint32Array word reads on little-endian hosts for xxHash32 (avoiding
//    per-byte shifts and >>> 0 float promotions), FNV-1a (4 bytes per load),
//    and full 256 KiB round-trip byte verification (4x fewer iterations).
// 4. Unrolls literal and non-overlapping LZ77 match copies in decompression.
// Equivalence class: bit-identical (exact compressed stream, restored bytes,
// compressedHash, restoredHash, and digest 0x5407d0ad).

const MAX_INPUT = 262144;
const MAX_COMPRESSED = MAX_INPUT + 4096;
const MAX_BLOCK_SIZE = 131072;
const MAX_SEQ_BUF = 196608;
const HASH_BITS = 14;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_SHIFT = 32 - HASH_BITS;
const MAX_OFFSET = 65535;
const ZSTD_MAGIC = 0xfd2fb528;
const FRAME_HEADER_DESC = 0xa4;
const EPOCH_STRIDE = 262144; // > MAX_BLOCK_SIZE + MAX_OFFSET

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

const outBufRaw = new ArrayBuffer(MAX_INPUT);
const compBufRaw = new ArrayBuffer(MAX_COMPRESSED);
const optOutputBuf = new Uint8Array(outBufRaw);
const optOutputU32 = new Uint32Array(outBufRaw);
const optCompressedBuf = new Uint8Array(compBufRaw);
const optCompressedU32 = new Uint32Array(compBufRaw);
const optLitBuf = new Uint8Array(MAX_BLOCK_SIZE);
const optSeqBuf = new Uint8Array(MAX_SEQ_BUF);
const optHashTable = new Int32Array(HASH_SIZE);
let epochCounter = EPOCH_STRIDE;

function xxhash32Opt(buf, u32View, len) {
  const P1 = 0x9e3779b1 | 0;
  const P2 = 0x85ebca77 | 0;
  const P3 = 0xc2b2ae3d | 0;
  const P4 = 0x27d4eb2f | 0;
  const P5 = 0x165667b1 | 0;

  let h = 0;
  let p = 0;

  if (len >= 16) {
    let v1 = (P1 + P2) | 0;
    let v2 = P2;
    let v3 = 0;
    let v4 = (0 - P1) | 0;

    if (u32View !== null) {
      let wi = 0;
      const wLimit = (len >>> 2) - 3;
      while (wi < wLimit) {
        let t = (v1 + Math.imul(u32View[wi], P2)) | 0;
        v1 = Math.imul((t << 13) | (t >>> 19), P1);
        t = (v2 + Math.imul(u32View[wi + 1], P2)) | 0;
        v2 = Math.imul((t << 13) | (t >>> 19), P1);
        t = (v3 + Math.imul(u32View[wi + 2], P2)) | 0;
        v3 = Math.imul((t << 13) | (t >>> 19), P1);
        t = (v4 + Math.imul(u32View[wi + 3], P2)) | 0;
        v4 = Math.imul((t << 13) | (t >>> 19), P1);
        wi += 4;
      }
      p = wi << 2;
    } else {
      const limit = len - 16;
      while (p <= limit) {
        let w = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16) | (buf[p + 3] << 24);
        let t = (v1 + Math.imul(w, P2)) | 0;
        v1 = Math.imul((t << 13) | (t >>> 19), P1);
        w = buf[p + 4] | (buf[p + 5] << 8) | (buf[p + 6] << 16) | (buf[p + 7] << 24);
        t = (v2 + Math.imul(w, P2)) | 0;
        v2 = Math.imul((t << 13) | (t >>> 19), P1);
        w = buf[p + 8] | (buf[p + 9] << 8) | (buf[p + 10] << 16) | (buf[p + 11] << 24);
        t = (v3 + Math.imul(w, P2)) | 0;
        v3 = Math.imul((t << 13) | (t >>> 19), P1);
        w = buf[p + 12] | (buf[p + 13] << 8) | (buf[p + 14] << 16) | (buf[p + 15] << 24);
        t = (v4 + Math.imul(w, P2)) | 0;
        v4 = Math.imul((t << 13) | (t >>> 19), P1);
        p += 16;
      }
    }
    h = (
      ((v1 << 1) | (v1 >>> 31)) +
      ((v2 << 7) | (v2 >>> 25)) +
      ((v3 << 12) | (v3 >>> 20)) +
      ((v4 << 18) | (v4 >>> 14))
    ) | 0;
  } else {
    h = P5;
  }

  h = (h + len) | 0;

  while (p + 4 <= len) {
    const w = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16) | (buf[p + 3] << 24);
    const t = (h + Math.imul(w, P3)) | 0;
    h = Math.imul((t << 17) | (t >>> 15), P4);
    p += 4;
  }

  while (p < len) {
    const t = (h + Math.imul(buf[p], P5)) | 0;
    h = Math.imul((t << 11) | (t >>> 21), P1);
    p++;
  }

  h = Math.imul(h ^ (h >>> 15), P2);
  h = Math.imul(h ^ (h >>> 13), P3);
  h = h ^ (h >>> 16);
  return h >>> 0;
}

function fnv1a32Opt(buf, u32View, len) {
  let h = 0x811c9dc5 | 0;
  let i = 0;
  if (u32View !== null) {
    const words = len >>> 2;
    for (let w = 0; w < words; w++) {
      const v = u32View[w];
      h = Math.imul(h ^ (v & 0xff), 0x01000193);
      h = Math.imul(h ^ ((v >>> 8) & 0xff), 0x01000193);
      h = Math.imul(h ^ ((v >>> 16) & 0xff), 0x01000193);
      h = Math.imul(h ^ (v >>> 24), 0x01000193);
    }
    i = words << 2;
  }
  while (i < len) {
    h = Math.imul(h ^ buf[i], 0x01000193);
    i++;
  }
  return h >>> 0;
}

function compressFrameOpt(src, inputLen, srcU32) {
  const comp = optCompressedBuf;
  const lit = optLitBuf;
  const seq = optSeqBuf;
  const ht = optHashTable;

  comp[0] = ZSTD_MAGIC & 0xff;
  comp[1] = (ZSTD_MAGIC >>> 8) & 0xff;
  comp[2] = (ZSTD_MAGIC >>> 16) & 0xff;
  comp[3] = (ZSTD_MAGIC >>> 24) & 0xff;
  comp[4] = FRAME_HEADER_DESC;
  comp[5] = inputLen & 0xff;
  comp[6] = (inputLen >>> 8) & 0xff;
  comp[7] = (inputLen >>> 16) & 0xff;
  comp[8] = (inputLen >>> 24) & 0xff;
  let cpos = 9;

  let blockStart = 0;
  do {
    const remAll = inputLen - blockStart;
    const blockLen = remAll > MAX_BLOCK_SIZE ? MAX_BLOCK_SIZE : remAll;
    const blockEnd = blockStart + blockLen;
    const lastBlock = blockEnd === inputLen ? 1 : 0;

    let isRle = blockLen > 0;
    if (isRle) {
      const b0 = src[blockStart];
      for (let i = blockStart + 1; i < blockEnd; i++) {
        if (src[i] !== b0) {
          isRle = false;
          break;
        }
      }
    }

    if (isRle) {
      const bh = (lastBlock | 2 | (blockLen << 3)) >>> 0;
      comp[cpos++] = bh & 0xff;
      comp[cpos++] = (bh >>> 8) & 0xff;
      comp[cpos++] = (bh >>> 16) & 0xff;
      comp[cpos++] = src[blockStart];
    } else {
      if (epochCounter > 0x70000000) {
        ht.fill(0);
        epochCounter = EPOCH_STRIDE;
      }
      const blockEpoch = epochCounter;
      epochCounter += EPOCH_STRIDE;

      let rep0 = 1;
      let rep1 = 4;
      let litLen = 0;
      let seqBytes = 0;
      let seqCount = 0;
      let anchor = blockStart;
      let p = blockStart;
      const matchLimit = blockEnd - 4;
      const hashBase = blockEpoch - blockStart;

      if (p <= matchLimit) {
        let v = src[p] | (src[p + 1] << 8) | (src[p + 2] << 16) | (src[p + 3] << 24);
        while (true) {
          const h = Math.imul(v, 2654435761) >>> HASH_SHIFT;
          const candTag = ht[h];
          const posTag = p + hashBase;
          ht[h] = posTag;

          const offset = posTag - candTag;
          if (((offset - 1) >>> 0) < MAX_OFFSET) {
            const absCand = p - offset;
            const cv = src[absCand] | (src[absCand + 1] << 8) | (src[absCand + 2] << 16) | (src[absCand + 3] << 24);
            if (cv === v) {
              let ml = 4;
              let pa = p + 4;
              let ca = absCand + 4;
              const fastEnd = blockEnd - 4;
              while (
                pa <= fastEnd &&
                src[ca] === src[pa] &&
                src[ca + 1] === src[pa + 1] &&
                src[ca + 2] === src[pa + 2] &&
                src[ca + 3] === src[pa + 3]
              ) {
                pa += 4;
                ca += 4;
                ml += 4;
              }
              while (pa < blockEnd && src[ca] === src[pa]) {
                pa++;
                ca++;
                ml++;
              }

              const ll = p - anchor;
              for (let i = 0; i < ll; i++) {
                lit[litLen + i] = src[anchor + i];
              }
              litLen += ll;

              const llCode = ll < 7 ? ll : 7;
              const mlBase = ml - 4;
              const mlCode = mlBase < 7 ? mlBase : 7;
              let ofMode;
              if (offset === rep0) {
                ofMode = 0;
              } else if (offset === rep1) {
                ofMode = 1;
                rep1 = rep0;
                rep0 = offset;
              } else if (offset <= 255) {
                ofMode = 2;
                rep1 = rep0;
                rep0 = offset;
              } else {
                ofMode = 3;
                rep1 = rep0;
                rep0 = offset;
              }

              seq[seqBytes++] = (llCode << 5) | (mlCode << 2) | ofMode;
              if (llCode === 7) {
                let val = ll - 7;
                while (val >= 128) {
                  seq[seqBytes++] = (val & 0x7f) | 0x80;
                  val >>>= 7;
                }
                seq[seqBytes++] = val;
              }
              if (mlCode === 7) {
                let val = mlBase - 7;
                while (val >= 128) {
                  seq[seqBytes++] = (val & 0x7f) | 0x80;
                  val >>>= 7;
                }
                seq[seqBytes++] = val;
              }
              if (ofMode === 2) {
                seq[seqBytes++] = offset & 0xff;
              } else if (ofMode === 3) {
                seq[seqBytes++] = offset & 0xff;
                seq[seqBytes++] = (offset >>> 8) & 0xff;
              }

              seqCount++;
              if (p + 5 <= blockEnd) {
                const v1 = (v >>> 8) | (src[p + 4] << 24);
                ht[Math.imul(v1, 2654435761) >>> HASH_SHIFT] = p + 1 + hashBase;
              }
              p += ml;
              anchor = p;
              if (p > matchLimit) break;
              v = src[p] | (src[p + 1] << 8) | (src[p + 2] << 16) | (src[p + 3] << 24);
              continue;
            }
          }
          p++;
          if (p > matchLimit) break;
          v = (v >>> 8) | (src[p + 3] << 24);
        }
      }

      const remLit = blockEnd - anchor;
      for (let i = 0; i < remLit; i++) {
        lit[litLen + i] = src[anchor + i];
      }
      litLen += remLit;

      const payloadLen = 8 + litLen + seqBytes;
      if (payloadLen < blockLen) {
        const bh = (lastBlock | 4 | (payloadLen << 3)) >>> 0;
        comp[cpos++] = bh & 0xff;
        comp[cpos++] = (bh >>> 8) & 0xff;
        comp[cpos++] = (bh >>> 16) & 0xff;
        comp[cpos] = litLen & 0xff;
        comp[cpos + 1] = (litLen >>> 8) & 0xff;
        comp[cpos + 2] = (litLen >>> 16) & 0xff;
        comp[cpos + 3] = (litLen >>> 24) & 0xff;
        cpos += 4;
        comp[cpos] = seqCount & 0xff;
        comp[cpos + 1] = (seqCount >>> 8) & 0xff;
        comp[cpos + 2] = (seqCount >>> 16) & 0xff;
        comp[cpos + 3] = (seqCount >>> 24) & 0xff;
        cpos += 4;
        comp.set(lit.subarray(0, litLen), cpos);
        cpos += litLen;
        comp.set(seq.subarray(0, seqBytes), cpos);
        cpos += seqBytes;
      } else {
        const bh = (lastBlock | (blockLen << 3)) >>> 0;
        comp[cpos++] = bh & 0xff;
        comp[cpos++] = (bh >>> 8) & 0xff;
        comp[cpos++] = (bh >>> 16) & 0xff;
        comp.set(src.subarray(blockStart, blockEnd), cpos);
        cpos += blockLen;
      }
    }

    blockStart = blockEnd;
  } while (blockStart < inputLen);

  const checksum = xxhash32Opt(src, srcU32, inputLen);
  comp[cpos] = checksum & 0xff;
  comp[cpos + 1] = (checksum >>> 8) & 0xff;
  comp[cpos + 2] = (checksum >>> 16) & 0xff;
  comp[cpos + 3] = (checksum >>> 24) & 0xff;
  return cpos + 4;
}

function decompressFrameOpt(compLen) {
  const comp = optCompressedBuf;
  const out = optOutputBuf;
  if (compLen < 13) return -1;
  const magic = (comp[0] | (comp[1] << 8) | (comp[2] << 16) | (comp[3] << 24)) >>> 0;
  if (magic !== ZSTD_MAGIC || comp[4] !== FRAME_HEADER_DESC) return -1;
  const expectedSize = (comp[5] | (comp[6] << 8) | (comp[7] << 16) | (comp[8] << 24)) >>> 0;
  if (expectedSize > MAX_INPUT) return -1;

  const bodyEnd = compLen - 4;
  let cpos = 9;
  let opos = 0;
  let lastBlock = 0;

  while (lastBlock === 0) {
    if (cpos + 3 > bodyEnd) return -1;
    const bh = comp[cpos] | (comp[cpos + 1] << 8) | (comp[cpos + 2] << 16);
    cpos += 3;

    lastBlock = bh & 1;
    const blockType = (bh >>> 1) & 3;
    const blockSize = bh >>> 3;

    if (blockType === 0) {
      if (cpos + blockSize > bodyEnd || opos + blockSize > expectedSize) return -1;
      out.set(comp.subarray(cpos, cpos + blockSize), opos);
      cpos += blockSize;
      opos += blockSize;
    } else if (blockType === 1) {
      if (cpos + 1 > bodyEnd || opos + blockSize > expectedSize) return -1;
      out.fill(comp[cpos++], opos, opos + blockSize);
      opos += blockSize;
    } else if (blockType === 2) {
      if (blockSize < 8 || cpos + blockSize > bodyEnd) return -1;
      const blockEnd = cpos + blockSize;
      const litLen = (comp[cpos] | (comp[cpos + 1] << 8) | (comp[cpos + 2] << 16) | (comp[cpos + 3] << 24)) >>> 0;
      cpos += 4;
      const seqCount = (comp[cpos] | (comp[cpos + 1] << 8) | (comp[cpos + 2] << 16) | (comp[cpos + 3] << 24)) >>> 0;
      cpos += 4;
      let litCursor = cpos;
      const litEnd = litCursor + litLen;
      if (litEnd > blockEnd) return -1;
      let seqPos = litEnd;
      let rep0 = 1;
      let rep1 = 4;
      const blockOutStart = opos;

      for (let s = 0; s < seqCount; s++) {
        if (seqPos >= blockEnd) return -1;
        const tag = comp[seqPos++];
        let ll = tag >>> 5;
        const mlCode = (tag >>> 2) & 7;
        const ofMode = tag & 3;

        if (ll === 7) {
          let extra = 0;
          let shift = 0;
          for (;;) {
            if (seqPos >= blockEnd) return -1;
            const b = comp[seqPos++];
            extra |= (b & 0x7f) << shift;
            if ((b & 0x80) === 0) break;
            shift += 7;
          }
          ll = 7 + extra;
        }

        let ml = mlCode + 4;
        if (mlCode === 7) {
          let extra = 0;
          let shift = 0;
          for (;;) {
            if (seqPos >= blockEnd) return -1;
            const b = comp[seqPos++];
            extra |= (b & 0x7f) << shift;
            if ((b & 0x80) === 0) break;
            shift += 7;
          }
          ml = 11 + extra;
        }

        let offset;
        if (ofMode === 0) {
          offset = rep0;
        } else if (ofMode === 1) {
          offset = rep1;
          rep1 = rep0;
          rep0 = offset;
        } else if (ofMode === 2) {
          if (seqPos >= blockEnd) return -1;
          offset = comp[seqPos++];
          rep1 = rep0;
          rep0 = offset;
        } else {
          if (seqPos + 2 > blockEnd) return -1;
          offset = comp[seqPos] | (comp[seqPos + 1] << 8);
          seqPos += 2;
          rep1 = rep0;
          rep0 = offset;
        }

        if (litCursor + ll > litEnd || opos + ll + ml > expectedSize) return -1;
        if (ll > 0) {
          let i = 0;
          const ll4 = ll - 3;
          for (; i < ll4; i += 4) {
            out[opos + i] = comp[litCursor + i];
            out[opos + i + 1] = comp[litCursor + i + 1];
            out[opos + i + 2] = comp[litCursor + i + 2];
            out[opos + i + 3] = comp[litCursor + i + 3];
          }
          for (; i < ll; i++) out[opos + i] = comp[litCursor + i];
          litCursor += ll;
          opos += ll;
        }

        if (offset === 0 || offset > opos - blockOutStart) return -1;
        let matchSrc = opos - offset;
        if (offset >= 4) {
          let k = 0;
          const ml4 = ml - 3;
          for (; k < ml4; k += 4) {
            out[opos + k] = out[matchSrc + k];
            out[opos + k + 1] = out[matchSrc + k + 1];
            out[opos + k + 2] = out[matchSrc + k + 2];
            out[opos + k + 3] = out[matchSrc + k + 3];
          }
          for (; k < ml; k++) out[opos + k] = out[matchSrc + k];
        } else {
          for (let k = 0; k < ml; k++) {
            out[opos + k] = out[matchSrc + k];
          }
        }
        opos += ml;
      }

      const remLit = litEnd - litCursor;
      if (opos + remLit > expectedSize) return -1;
      for (let i = 0; i < remLit; i++) {
        out[opos + i] = comp[litCursor + i];
      }
      opos += remLit;

      if (seqPos !== blockEnd) return -1;
      cpos = blockEnd;
    } else {
      return -1;
    }
  }

  if (opos !== expectedSize || cpos !== bodyEnd) return -1;
  const storedXxh = (comp[bodyEnd] | (comp[bodyEnd + 1] << 8) | (comp[bodyEnd + 2] << 16) | (comp[bodyEnd + 3] << 24)) >>> 0;
  const calcXxh = xxhash32Opt(out, IS_LITTLE_ENDIAN ? optOutputU32 : null, opos);
  if (calcXxh !== storedXxh) return -1;
  return opos;
}

export function runJsOpt(inputBytes) {
  const inputLen = inputBytes.length;
  if (inputLen > MAX_INPUT) {
    throw new Error(`Input exceeds ${MAX_INPUT} bytes`);
  }
  const srcU32 =
    IS_LITTLE_ENDIAN && (inputBytes.byteOffset & 3) === 0
      ? new Uint32Array(inputBytes.buffer, inputBytes.byteOffset, inputLen >>> 2)
      : null;

  const compressedBytes = compressFrameOpt(inputBytes, inputLen, srcU32);
  const restoredBytes = decompressFrameOpt(compressedBytes);
  if (restoredBytes !== inputLen) {
    throw new Error(`Zstd JS opt roundtrip length mismatch: ${restoredBytes} vs ${inputLen}`);
  }

  // Word-wide byte verification
  let verifyPos = 0;
  if (srcU32 !== null) {
    const words = inputLen >>> 2;
    const outU32 = optOutputU32;
    for (let w = 0; w < words; w++) {
      if (outU32[w] !== srcU32[w]) {
        const base = w << 2;
        for (let k = 0; k < 4; k++) {
          if (optOutputBuf[base + k] !== inputBytes[base + k]) {
            throw new Error(`Zstd JS opt roundtrip byte mismatch at offset ${base + k}`);
          }
        }
      }
    }
    verifyPos = words << 2;
  }
  for (let i = verifyPos; i < inputLen; i++) {
    if (optOutputBuf[i] !== inputBytes[i]) {
      throw new Error(`Zstd JS opt roundtrip byte mismatch at offset ${i}`);
    }
  }

  const compressedHash = fnv1a32Opt(optCompressedBuf, IS_LITTLE_ENDIAN ? optCompressedU32 : null, compressedBytes);
  const restoredHash = fnv1a32Opt(optOutputBuf, IS_LITTLE_ENDIAN ? optOutputU32 : null, restoredBytes);
  const combined = (compressedHash ^ restoredHash) >>> 0;
  return {
    digest: `0x${combined.toString(16).padStart(8, "0")}`,
    compressedBytes,
    restoredBytes,
    compressedHash,
    restoredHash,
  };
}
