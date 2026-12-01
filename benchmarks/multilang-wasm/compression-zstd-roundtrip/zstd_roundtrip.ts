// AssemblyScript Track A kernel for compression.zstd-gzip-roundtrip.v1.
// Bit-identical mirror of zstd_roundtrip.c using fixed linear-memory buffers.

const MAX_INPUT: u32 = 262144;
const MAX_COMPRESSED: u32 = MAX_INPUT + 4096;
const MAX_BLOCK_SIZE: u32 = 131072;
const MAX_SEQ_BUF: u32 = 196608;
const HASH_BITS: u32 = 14;
const HASH_SIZE: u32 = 1 << HASH_BITS;
const HASH_EMPTY: u32 = 0xFFFFFFFF;
const MAX_OFFSET: u32 = 65535;
const ZSTD_MAGIC: u32 = 0xFD2FB528;
const FRAME_HEADER_DESC: u8 = 0xA4;

// Fixed linear-memory layout starting at 64 KiB (16-byte aligned, no heap).
const INPUT_OFF: usize = 65536;
const OUTPUT_OFF: usize = INPUT_OFF + <usize>MAX_INPUT; // 327680
const COMP_OFF: usize = OUTPUT_OFF + <usize>MAX_INPUT; // 589824
const LIT_OFF: usize = COMP_OFF + <usize>MAX_COMPRESSED; // 856064
const SEQ_OFF: usize = LIT_OFF + <usize>MAX_BLOCK_SIZE; // 987136
const HASH_OFF: usize = SEQ_OFF + <usize>MAX_SEQ_BUF; // 1183744
const RESULT_OFF: usize = HASH_OFF + (<usize>HASH_SIZE << 2); // 1249280
// Total end = 1249296 bytes -> 20 Wasm pages (1310720 bytes).

@inline
function readU32LE(ptr: usize): u32 {
  return load<u32>(ptr);
}

@inline
function writeU32LE(ptr: usize, v: u32): void {
  store<u32>(ptr, v);
}

function xxhash32(buf: usize, len: u32): u32 {
  const P1: u32 = 0x9E3779B1;
  const P2: u32 = 0x85EBCA77;
  const P3: u32 = 0xC2B2AE3D;
  const P4: u32 = 0x27D4EB2F;
  const P5: u32 = 0x165667B1;

  let h: u32;
  let p: u32 = 0;

  if (len >= 16) {
    let v1: u32 = P1 + P2;
    let v2: u32 = P2;
    let v3: u32 = 0;
    let v4: u32 = 0 - P1;
    const limit: u32 = len - 16;
    while (p <= limit) {
      v1 = rotl<u32>(v1 + readU32LE(buf + <usize>p) * P2, 13) * P1;
      p += 4;
      v2 = rotl<u32>(v2 + readU32LE(buf + <usize>p) * P2, 13) * P1;
      p += 4;
      v3 = rotl<u32>(v3 + readU32LE(buf + <usize>p) * P2, 13) * P1;
      p += 4;
      v4 = rotl<u32>(v4 + readU32LE(buf + <usize>p) * P2, 13) * P1;
      p += 4;
    }
    h = rotl<u32>(v1, 1) + rotl<u32>(v2, 7) + rotl<u32>(v3, 12) + rotl<u32>(v4, 18);
  } else {
    h = P5;
  }

  h += len;

  while (p + 4 <= len) {
    h = rotl<u32>(h + readU32LE(buf + <usize>p) * P3, 17) * P4;
    p += 4;
  }

  while (p < len) {
    h = rotl<u32>(h + <u32>load<u8>(buf + <usize>p) * P5, 11) * P1;
    p += 1;
  }

  h ^= h >> 15;
  h *= P2;
  h ^= h >> 13;
  h *= P3;
  h ^= h >> 16;
  return h;
}

function fnv1a32(buf: usize, len: u32): u32 {
  let h: u32 = 2166136261;
  for (let i: u32 = 0; i < len; i++) {
    h = (h ^ <u32>load<u8>(buf + <usize>i)) * 16777619;
  }
  return h;
}

@inline
function hash4(src: usize, pos: u32): u32 {
  return (readU32LE(src + <usize>pos) * 2654435761) >> (32 - HASH_BITS);
}

@inline
function writeVarint(dst: usize, pos: u32, v: u32): u32 {
  while (v >= 128) {
    store<u8>(dst + <usize>pos, <u8>((v & 0x7F) | 0x80));
    pos++;
    v >>= 7;
  }
  store<u8>(dst + <usize>pos, <u8>(v & 0x7F));
  pos++;
  return pos;
}

@inline
function copyBytes(dst: usize, src: usize, n: u32): void {
  if (n > 0) {
    memory.copy(dst, src, <usize>n);
  }
}

function compressFrame(srcAll: usize, inputLen: u32): u32 {
  writeU32LE(COMP_OFF, ZSTD_MAGIC);
  store<u8>(COMP_OFF + 4, FRAME_HEADER_DESC);
  writeU32LE(COMP_OFF + 5, inputLen);
  let cpos: u32 = 9;

  let blockStart: u32 = 0;
  do {
    const remAll: u32 = inputLen - blockStart;
    const blockLen: u32 = remAll > MAX_BLOCK_SIZE ? MAX_BLOCK_SIZE : remAll;
    const lastBlock: u32 = (blockStart + blockLen == inputLen) ? 1 : 0;
    const src: usize = srcAll + <usize>blockStart;

    let isRle: bool = blockLen > 0;
    if (isRle) {
      const b0: u8 = load<u8>(src);
      for (let i: u32 = 1; i < blockLen; i++) {
        if (load<u8>(src + <usize>i) != b0) {
          isRle = false;
          break;
        }
      }
    }

    if (isRle) {
      const bh: u32 = lastBlock | (1 << 1) | (blockLen << 3);
      store<u8>(COMP_OFF + <usize>cpos, <u8>(bh & 0xFF)); cpos++;
      store<u8>(COMP_OFF + <usize>cpos, <u8>((bh >> 8) & 0xFF)); cpos++;
      store<u8>(COMP_OFF + <usize>cpos, <u8>((bh >> 16) & 0xFF)); cpos++;
      store<u8>(COMP_OFF + <usize>cpos, load<u8>(src)); cpos++;
    } else {
      memory.fill(HASH_OFF, 0xFF, <usize>HASH_SIZE << 2);

      let rep0: u32 = 1;
      let rep1: u32 = 4;
      let litLen: u32 = 0;
      let seqBytes: u32 = 0;
      let seqCount: u32 = 0;
      let anchor: u32 = 0;
      let p: u32 = 0;

      while (p + 4 <= blockLen) {
        const h: u32 = hash4(src, p);
        const hPtr: usize = HASH_OFF + (<usize>h << 2);
        const cand: u32 = load<u32>(hPtr);
        store<u32>(hPtr, p);

        if (
          cand != HASH_EMPTY &&
          p > cand &&
          (p - cand) <= MAX_OFFSET &&
          readU32LE(src + <usize>cand) == readU32LE(src + <usize>p)
        ) {
          const offset: u32 = p - cand;
          let ml: u32 = 4;
          while (p + ml < blockLen && load<u8>(src + <usize>(cand + ml)) == load<u8>(src + <usize>(p + ml))) {
            ml++;
          }

          const ll: u32 = p - anchor;
          copyBytes(LIT_OFF + <usize>litLen, src + <usize>anchor, ll);
          litLen += ll;

          const llCode: u32 = ll < 7 ? ll : 7;
          const mlBase: u32 = ml - 4;
          const mlCode: u32 = mlBase < 7 ? mlBase : 7;
          let ofMode: u32;
          if (offset == rep0) {
            ofMode = 0;
          } else if (offset == rep1) {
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

          store<u8>(SEQ_OFF + <usize>seqBytes, <u8>((llCode << 5) | (mlCode << 2) | ofMode));
          seqBytes++;
          if (llCode == 7) {
            seqBytes = writeVarint(SEQ_OFF, seqBytes, ll - 7);
          }
          if (mlCode == 7) {
            seqBytes = writeVarint(SEQ_OFF, seqBytes, mlBase - 7);
          }
          if (ofMode == 2) {
            store<u8>(SEQ_OFF + <usize>seqBytes, <u8>(offset & 0xFF));
            seqBytes++;
          } else if (ofMode == 3) {
            store<u8>(SEQ_OFF + <usize>seqBytes, <u8>(offset & 0xFF));
            seqBytes++;
            store<u8>(SEQ_OFF + <usize>seqBytes, <u8>((offset >> 8) & 0xFF));
            seqBytes++;
          }

          seqCount++;
          if (p + 5 <= blockLen) {
            const h2: u32 = hash4(src, p + 1);
            store<u32>(HASH_OFF + (<usize>h2 << 2), p + 1);
          }
          p += ml;
          anchor = p;
        } else {
          p++;
        }
      }

      const remLit: u32 = blockLen - anchor;
      copyBytes(LIT_OFF + <usize>litLen, src + <usize>anchor, remLit);
      litLen += remLit;

      const payloadLen: u32 = 8 + litLen + seqBytes;
      if (payloadLen < blockLen) {
        const bh: u32 = lastBlock | (2 << 1) | (payloadLen << 3);
        store<u8>(COMP_OFF + <usize>cpos, <u8>(bh & 0xFF)); cpos++;
        store<u8>(COMP_OFF + <usize>cpos, <u8>((bh >> 8) & 0xFF)); cpos++;
        store<u8>(COMP_OFF + <usize>cpos, <u8>((bh >> 16) & 0xFF)); cpos++;
        writeU32LE(COMP_OFF + <usize>cpos, litLen);
        cpos += 4;
        writeU32LE(COMP_OFF + <usize>cpos, seqCount);
        cpos += 4;
        copyBytes(COMP_OFF + <usize>cpos, LIT_OFF, litLen);
        cpos += litLen;
        copyBytes(COMP_OFF + <usize>cpos, SEQ_OFF, seqBytes);
        cpos += seqBytes;
      } else {
        const bh: u32 = lastBlock | (0 << 1) | (blockLen << 3);
        store<u8>(COMP_OFF + <usize>cpos, <u8>(bh & 0xFF)); cpos++;
        store<u8>(COMP_OFF + <usize>cpos, <u8>((bh >> 8) & 0xFF)); cpos++;
        store<u8>(COMP_OFF + <usize>cpos, <u8>((bh >> 16) & 0xFF)); cpos++;
        copyBytes(COMP_OFF + <usize>cpos, src, blockLen);
        cpos += blockLen;
      }
    }

    blockStart += blockLen;
  } while (blockStart < inputLen);

  const checksum: u32 = xxhash32(srcAll, inputLen);
  writeU32LE(COMP_OFF + <usize>cpos, checksum);
  cpos += 4;
  return cpos;
}

// Returns restored length (>= 0) on success, or -1 on error.
function decompressFrame(compLen: u32): i32 {
  if (compLen < 13) return -1;
  if (readU32LE(COMP_OFF) != ZSTD_MAGIC) return -1;
  if (load<u8>(COMP_OFF + 4) != FRAME_HEADER_DESC) return -1;
  const expectedSize: u32 = readU32LE(COMP_OFF + 5);
  if (expectedSize > MAX_INPUT) return -1;

  const bodyEnd: u32 = compLen - 4;
  let cpos: u32 = 9;
  let opos: u32 = 0;
  let lastBlock: u32 = 0;

  while (lastBlock == 0) {
    if (cpos + 3 > bodyEnd) return -1;
    const bh: u32 =
      <u32>load<u8>(COMP_OFF + <usize>cpos) |
      (<u32>load<u8>(COMP_OFF + <usize>(cpos + 1)) << 8) |
      (<u32>load<u8>(COMP_OFF + <usize>(cpos + 2)) << 16);
    cpos += 3;

    lastBlock = bh & 1;
    const blockType: u32 = (bh >> 1) & 3;
    const blockSize: u32 = bh >> 3;

    if (blockType == 0) {
      if (cpos + blockSize > bodyEnd || opos + blockSize > expectedSize) return -1;
      copyBytes(OUTPUT_OFF + <usize>opos, COMP_OFF + <usize>cpos, blockSize);
      cpos += blockSize;
      opos += blockSize;
    } else if (blockType == 1) {
      if (cpos + 1 > bodyEnd || opos + blockSize > expectedSize) return -1;
      const val: u8 = load<u8>(COMP_OFF + <usize>cpos);
      cpos++;
      if (blockSize > 0) {
        memory.fill(OUTPUT_OFF + <usize>opos, val, <usize>blockSize);
      }
      opos += blockSize;
    } else if (blockType == 2) {
      if (blockSize < 8 || cpos + blockSize > bodyEnd) return -1;
      const blockEnd: u32 = cpos + blockSize;
      const litLen: u32 = readU32LE(COMP_OFF + <usize>cpos);
      cpos += 4;
      const seqCount: u32 = readU32LE(COMP_OFF + <usize>cpos);
      cpos += 4;
      const litStart: u32 = cpos;
      if (litStart + litLen > blockEnd) return -1;
      let litPos: u32 = 0;
      let seqPos: u32 = litStart + litLen;
      let rep0: u32 = 1;
      let rep1: u32 = 4;
      const blockOutStart: u32 = opos;

      for (let s: u32 = 0; s < seqCount; s++) {
        if (seqPos >= blockEnd) return -1;
        const tag: u32 = <u32>load<u8>(COMP_OFF + <usize>seqPos);
        seqPos++;
        let ll: u32 = (tag >> 5) & 7;
        const mlCode: u32 = (tag >> 2) & 7;
        const ofMode: u32 = tag & 3;

        if (ll == 7) {
          let extra: u32 = 0;
          let shift: u32 = 0;
          while (true) {
            if (seqPos >= blockEnd) return -1;
            const b: u32 = <u32>load<u8>(COMP_OFF + <usize>seqPos);
            seqPos++;
            extra |= (b & 0x7F) << shift;
            if ((b & 0x80) == 0) break;
            shift += 7;
          }
          ll = 7 + extra;
        }

        let ml: u32 = mlCode + 4;
        if (mlCode == 7) {
          let extra: u32 = 0;
          let shift: u32 = 0;
          while (true) {
            if (seqPos >= blockEnd) return -1;
            const b: u32 = <u32>load<u8>(COMP_OFF + <usize>seqPos);
            seqPos++;
            extra |= (b & 0x7F) << shift;
            if ((b & 0x80) == 0) break;
            shift += 7;
          }
          ml = 11 + extra;
        }

        let offset: u32;
        if (ofMode == 0) {
          offset = rep0;
        } else if (ofMode == 1) {
          offset = rep1;
          rep1 = rep0;
          rep0 = offset;
        } else if (ofMode == 2) {
          if (seqPos >= blockEnd) return -1;
          offset = <u32>load<u8>(COMP_OFF + <usize>seqPos);
          seqPos++;
          rep1 = rep0;
          rep0 = offset;
        } else {
          if (seqPos + 2 > blockEnd) return -1;
          offset =
            <u32>load<u8>(COMP_OFF + <usize>seqPos) |
            (<u32>load<u8>(COMP_OFF + <usize>(seqPos + 1)) << 8);
          seqPos += 2;
          rep1 = rep0;
          rep0 = offset;
        }

        if (litPos + ll > litLen || opos + ll + ml > expectedSize) return -1;
        copyBytes(OUTPUT_OFF + <usize>opos, COMP_OFF + <usize>(litStart + litPos), ll);
        litPos += ll;
        opos += ll;

        if (offset == 0 || offset > opos - blockOutStart) return -1;
        const matchSrc: u32 = opos - offset;
        for (let k: u32 = 0; k < ml; k++) {
          store<u8>(OUTPUT_OFF + <usize>(opos + k), load<u8>(OUTPUT_OFF + <usize>(matchSrc + k)));
        }
        opos += ml;
      }

      const remLit: u32 = litLen - litPos;
      if (opos + remLit > expectedSize) return -1;
      copyBytes(OUTPUT_OFF + <usize>opos, COMP_OFF + <usize>(litStart + litPos), remLit);
      opos += remLit;

      if (seqPos != blockEnd) return -1;
      cpos = blockEnd;
    } else {
      return -1;
    }
  }

  if (opos != expectedSize || cpos != bodyEnd) return -1;
  const storedXxh: u32 = readU32LE(COMP_OFF + <usize>bodyEnd);
  const calcXxh: u32 = xxhash32(OUTPUT_OFF, opos);
  if (calcXxh != storedXxh) return -1;

  return <i32>opos;
}

export function get_input_ptr(): u32 {
  return <u32>INPUT_OFF;
}

export function get_output_ptr(): u32 {
  return <u32>OUTPUT_OFF;
}

export function get_result_ptr(): u32 {
  return <u32>RESULT_OFF;
}

export function zstd_roundtrip(inputLen: u32): u32 {
  store<u32>(RESULT_OFF, 0);
  store<u32>(RESULT_OFF + 4, 0);
  store<u32>(RESULT_OFF + 8, 0);
  store<u32>(RESULT_OFF + 12, 0);
  if (inputLen > MAX_INPUT) return 0;

  const compLen: u32 = compressFrame(INPUT_OFF, inputLen);
  const restoredI32: i32 = decompressFrame(compLen);
  if (restoredI32 < 0) return 0;
  const restoredLen: u32 = <u32>restoredI32;
  if (restoredLen != inputLen) return 0;

  for (let i: u32 = 0; i < inputLen; i++) {
    if (load<u8>(OUTPUT_OFF + <usize>i) != load<u8>(INPUT_OFF + <usize>i)) return 0;
  }

  const compHash: u32 = fnv1a32(COMP_OFF, compLen);
  const restHash: u32 = fnv1a32(OUTPUT_OFF, restoredLen);
  store<u32>(RESULT_OFF, compLen);
  store<u32>(RESULT_OFF + 4, restoredLen);
  store<u32>(RESULT_OFF + 8, compHash);
  store<u32>(RESULT_OFF + 12, restHash);
  return compHash ^ restHash;
}
