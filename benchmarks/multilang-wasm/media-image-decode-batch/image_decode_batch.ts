// AssemblyScript Track A kernel for media.image-decode-batch.v1.
// Bit-identical mirror of image_decode_batch.c using fixed linear-memory buffers.

const BATCH_MAGIC: u32 = 0x31474d49;
const FORMAT_PNG: u32 = 1;
const FORMAT_QOI: u32 = 2;
const FORMAT_JBLK: u32 = 3;

const MAX_INPUT_BYTES: u32 = 2097152;
const MAX_IDAT_BYTES: u32 = 73728;
const MAX_INFLATE_BYTES: u32 = 73728;
const MAX_RGBA_BYTES: u32 = 65536;

// Static constant tables (low static data segment, ~1.6 KiB).
const CRC32_TABLE: usize = memory.data<u32>([
  0x00000000, 0x77073096, 0xee0e612c, 0x990951ba, 0x076dc419, 0x706af48f, 0xe963a535, 0x9e6495a3,
  0x0edb8832, 0x79dcb8a4, 0xe0d5e91e, 0x97d2d988, 0x09b64c2b, 0x7eb17cbd, 0xe7b82d07, 0x90bf1d91,
  0x1db71064, 0x6ab020f2, 0xf3b97148, 0x84be41de, 0x1adad47d, 0x6ddde4eb, 0xf4d4b551, 0x83d385c7,
  0x136c9856, 0x646ba8c0, 0xfd62f97a, 0x8a65c9ec, 0x14015c4f, 0x63066cd9, 0xfa0f3d63, 0x8d080df5,
  0x3b6e20c8, 0x4c69105e, 0xd56041e4, 0xa2677172, 0x3c03e4d1, 0x4b04d447, 0xd20d85fd, 0xa50ab56b,
  0x35b5a8fa, 0x42b2986c, 0xdbbbc9d6, 0xacbcf940, 0x32d86ce3, 0x45df5c75, 0xdcd60dcf, 0xabd13d59,
  0x26d930ac, 0x51de003a, 0xc8d75180, 0xbfd06116, 0x21b4f4b5, 0x56b3c423, 0xcfba9599, 0xb8bda50f,
  0x2802b89e, 0x5f058808, 0xc60cd9b2, 0xb10be924, 0x2f6f7c87, 0x58684c11, 0xc1611dab, 0xb6662d3d,
  0x76dc4190, 0x01db7106, 0x98d220bc, 0xefd5102a, 0x71b18589, 0x06b6b51f, 0x9fbfe4a5, 0xe8b8d433,
  0x7807c9a2, 0x0f00f934, 0x9609a88e, 0xe10e9818, 0x7f6a0dbb, 0x086d3d2d, 0x91646c97, 0xe6635c01,
  0x6b6b51f4, 0x1c6c6162, 0x856530d8, 0xf262004e, 0x6c0695ed, 0x1b01a57b, 0x8208f4c1, 0xf50fc457,
  0x65b0d9c6, 0x12b7e950, 0x8bbeb8ea, 0xfcb9887c, 0x62dd1ddf, 0x15da2d49, 0x8cd37cf3, 0xfbd44c65,
  0x4db26158, 0x3ab551ce, 0xa3bc0074, 0xd4bb30e2, 0x4adfa541, 0x3dd895d7, 0xa4d1c46d, 0xd3d6f4fb,
  0x4369e96a, 0x346ed9fc, 0xad678846, 0xda60b8d0, 0x44042d73, 0x33031de5, 0xaa0a4c5f, 0xdd0d7cc9,
  0x5005713c, 0x270241aa, 0xbe0b1010, 0xc90c2086, 0x5768b525, 0x206f85b3, 0xb966d409, 0xce61e49f,
  0x5edef90e, 0x29d9c998, 0xb0d09822, 0xc7d7a8b4, 0x59b33d17, 0x2eb40d81, 0xb7bd5c3b, 0xc0ba6cad,
  0xedb88320, 0x9abfb3b6, 0x03b6e20c, 0x74b1d29a, 0xead54739, 0x9dd277af, 0x04db2615, 0x73dc1683,
  0xe3630b12, 0x94643b84, 0x0d6d6a3e, 0x7a6a5aa8, 0xe40ecf0b, 0x9309ff9d, 0x0a00ae27, 0x7d079eb1,
  0xf00f9344, 0x8708a3d2, 0x1e01f268, 0x6906c2fe, 0xf762575d, 0x806567cb, 0x196c3671, 0x6e6b06e7,
  0xfed41b76, 0x89d32be0, 0x10da7a5a, 0x67dd4acc, 0xf9b9df6f, 0x8ebeeff9, 0x17b7be43, 0x60b08ed5,
  0xd6d6a3e8, 0xa1d1937e, 0x38d8c2c4, 0x4fdff252, 0xd1bb67f1, 0xa6bc5767, 0x3fb506dd, 0x48b2364b,
  0xd80d2bda, 0xaf0a1b4c, 0x36034af6, 0x41047a60, 0xdf60efc3, 0xa867df55, 0x316e8eef, 0x4669be79,
  0xcb61b38c, 0xbc66831a, 0x256fd2a0, 0x5268e236, 0xcc0c7795, 0xbb0b4703, 0x220216b9, 0x5505262f,
  0xc5ba3bbe, 0xb2bd0b28, 0x2bb45a92, 0x5cb36a04, 0xc2d7ffa7, 0xb5d0cf31, 0x2cd99e8b, 0x5bdeae1d,
  0x9b64c2b0, 0xec63f226, 0x756aa39c, 0x026d930a, 0x9c0906a9, 0xeb0e363f, 0x72076785, 0x05005713,
  0x95bf4a82, 0xe2b87a14, 0x7bb12bae, 0x0cb61b38, 0x92d28e9b, 0xe5d5be0d, 0x7cdcefb7, 0x0bdbdf21,
  0x86d3d2d4, 0xf1d4e242, 0x68ddb3f8, 0x1fda836e, 0x81be16cd, 0xf6b9265b, 0x6fb077e1, 0x18b74777,
  0x88085ae6, 0xff0f6a70, 0x66063bca, 0x11010b5c, 0x8f659eff, 0xf862ae69, 0x616bffd3, 0x166ccf45,
  0xa00ae278, 0xd70dd2ee, 0x4e048354, 0x3903b3c2, 0xa7672661, 0xd06016f7, 0x4969474d, 0x3e6e77db,
  0xaed16a4a, 0xd9d65adc, 0x40df0b66, 0x37d83bf0, 0xa9bcae53, 0xdebb9ec5, 0x47b2cf7f, 0x30b5ffe9,
  0xbdbdf21c, 0xcabac28a, 0x53b39330, 0x24b4a3a6, 0xbad03605, 0xcdd70693, 0x54de5729, 0x23d967bf,
  0xb3667a2e, 0xc4614ab8, 0x5d681b02, 0x2a6f2b94, 0xb40bbe37, 0xc30c8ea1, 0x5a05df1b, 0x2d02ef8d,
]);

const LEN_BASE: usize = memory.data<u16>([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
]);

const LEN_EXTRA: usize = memory.data<u8>([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
]);

const DIST_BASE: usize = memory.data<u16>([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289,
  16385, 24577,
]);

const DIST_EXTRA: usize = memory.data<u8>([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);

const ZIGZAG: usize = memory.data<u8>([
  0, 1, 8, 16, 9, 2, 3, 10,
  17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34,
  27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63,
]);

const COS_Q12: usize = memory.data<i32>([
  1448, 1448, 1448, 1448, 1448, 1448, 1448, 1448,
  2009, 1703, 1138, 400, -400, -1138, -1703, -2009,
  1892, 784, -784, -1892, -1892, -784, 784, 1892,
  1703, -400, -2009, -1138, 1138, 2009, 400, -1703,
  1448, -1448, -1448, 1448, 1448, -1448, -1448, 1448,
  1138, -2009, 400, 1703, -1703, -400, 2009, -1138,
  784, -1892, 1892, -784, -784, 1892, -1892, 784,
  400, -1138, 1703, -2009, 2009, -1703, 1138, -400,
]);

// Fixed linear-memory layout starting at 64 KiB (16-byte aligned, no heap).
const INPUT_OFF: usize = 65536;
const IDAT_OFF: usize = INPUT_OFF + <usize>MAX_INPUT_BYTES; // 2162688
const INFLATE_OFF: usize = IDAT_OFF + <usize>MAX_IDAT_BYTES; // 2236416
const RGBA_OFF: usize = INFLATE_OFF + <usize>MAX_INFLATE_BYTES; // 2310144
const RESULT_OFF: usize = RGBA_OFF + <usize>MAX_RGBA_BYTES; // 2375680
const QOI_IDX_R_OFF: usize = RESULT_OFF + 16; // 2375696
const QOI_IDX_G_OFF: usize = QOI_IDX_R_OFF + 64; // 2375760
const QOI_IDX_B_OFF: usize = QOI_IDX_G_OFF + 64; // 2375824
const QOI_IDX_A_OFF: usize = QOI_IDX_B_OFF + 64; // 2375888
const IDCT_TMP_OFF: usize = QOI_IDX_A_OFF + 64; // 2375952
const JBLK_BLOCK_OFF: usize = IDCT_TMP_OFF + 256; // 2376208
const PLANE_Y_OFF: usize = JBLK_BLOCK_OFF + 256; // 2376464
const PLANE_CB_OFF: usize = PLANE_Y_OFF + 64; // 2376528
const PLANE_CR_OFF: usize = PLANE_CB_OFF + 64; // 2376592
// Total end = 2376656 bytes -> 37 Wasm pages (2424832 bytes).

let gBitPos: u32 = 0;
let gBitBuf: u32 = 0;
let gBitCnt: u32 = 0;

@inline
function readU32BE(buf: usize, off: u32): u32 {
  const p: usize = buf + <usize>off;
  return (<u32>load<u8>(p) << 24) |
         (<u32>load<u8>(p + 1) << 16) |
         (<u32>load<u8>(p + 2) << 8) |
         <u32>load<u8>(p + 3);
}

@inline
function readU32LE(buf: usize, off: u32): u32 {
  return load<u32>(buf + <usize>off);
}

function calcCrc32(buf: usize, start: u32, len: u32): u32 {
  let crc: u32 = 0xffffffff;
  const end: u32 = start + len;
  for (let i: u32 = start; i < end; i++) {
    const idx: usize = <usize>((crc ^ <u32>load<u8>(buf + <usize>i)) & 0xff);
    crc = load<u32>(CRC32_TABLE + (idx << 2)) ^ (crc >> 8);
  }
  return crc ^ 0xffffffff;
}

function calcAdler32(buf: usize, len: u32): u32 {
  let s1: u32 = 1;
  let s2: u32 = 0;
  let i: u32 = 0;
  while (i < len) {
    let chunkEnd: u32 = i + 5552;
    if (chunkEnd > len) chunkEnd = len;
    while (i < chunkEnd) {
      s1 += <u32>load<u8>(buf + <usize>i);
      s2 += s1;
      i++;
    }
    s1 %= 65521;
    s2 %= 65521;
  }
  return (s2 << 16) | s1;
}

@inline
function paethPredictor(a: i32, b: i32, c: i32): u8 {
  const p: i32 = a + b - c;
  let pa: i32 = p - a;
  if (pa < 0) pa = -pa;
  let pb: i32 = p - b;
  if (pb < 0) pb = -pb;
  let pc: i32 = p - c;
  if (pc < 0) pc = -pc;
  if (pa <= pb && pa <= pc) return <u8>a;
  if (pb <= pc) return <u8>b;
  return <u8>c;
}

@inline
function clamp255(v: i32): u8 {
  if (v < 0) return 0;
  if (v > 255) return 255;
  return <u8>v;
}

@inline
function readBits(src: usize, n: u32): u32 {
  while (gBitCnt < n) {
    gBitBuf |= (<u32>load<u8>(src + <usize>gBitPos)) << gBitCnt;
    gBitPos++;
    gBitCnt += 8;
  }
  const val: u32 = gBitBuf & ((1 << n) - 1);
  gBitBuf >>= n;
  gBitCnt -= n;
  return val;
}

@inline
function readBit(src: usize): u32 {
  if (gBitCnt == 0) {
    gBitBuf = <u32>load<u8>(src + <usize>gBitPos);
    gBitPos++;
    gBitCnt = 8;
  }
  const b: u32 = gBitBuf & 1;
  gBitBuf >>= 1;
  gBitCnt--;
  return b;
}

function decodePng(src: usize, baseOff: u32, byteLen: u32, expectedW: u32, expectedH: u32, outRgba: usize): i32 {
  if (byteLen < 33) return -1;
  const sig: usize = src + <usize>baseOff;
  if (load<u8>(sig + 0) != 137 || load<u8>(sig + 1) != 80 || load<u8>(sig + 2) != 78 ||
      load<u8>(sig + 3) != 71 || load<u8>(sig + 4) != 13 || load<u8>(sig + 5) != 10 ||
      load<u8>(sig + 6) != 26 || load<u8>(sig + 7) != 10) {
    return -2;
  }

  let cursor: u32 = baseOff + 8;
  const end: u32 = baseOff + byteLen;
  let idatLen: u32 = 0;
  let width: u32 = 0;
  let height: u32 = 0;
  let seenIhdr: bool = false;
  let seenIend: bool = false;

  while (cursor + 12 <= end) {
    const chunkLen: u32 = readU32BE(src, cursor);
    const type: u32 = readU32BE(src, cursor + 4);
    const dataOff: u32 = cursor + 8;
    if (dataOff + chunkLen + 4 > end) return -3;

    const expectedCrc: u32 = readU32BE(src, dataOff + chunkLen);
    const actualCrc: u32 = calcCrc32(src, cursor + 4, 4 + chunkLen);
    if (actualCrc != expectedCrc) return -4;

    if (type == 0x49484452) {
      if (chunkLen != 13) return -5;
      width = readU32BE(src, dataOff);
      height = readU32BE(src, dataOff + 4);
      if (width != expectedW || height != expectedH ||
          load<u8>(src + <usize>(dataOff + 8)) != 8 ||
          load<u8>(src + <usize>(dataOff + 9)) != 6) {
        return -6;
      }
      seenIhdr = true;
    } else if (type == 0x49444154) {
      if (idatLen + chunkLen > MAX_IDAT_BYTES) return -7;
      if (chunkLen > 0) {
        memory.copy(IDAT_OFF + <usize>idatLen, src + <usize>dataOff, <usize>chunkLen);
      }
      idatLen += chunkLen;
    } else if (type == 0x49454e44) {
      seenIend = true;
      break;
    }
    cursor = dataOff + chunkLen + 4;
  }

  if (!seenIhdr || !seenIend || idatLen < 6) return -8;

  const cmf: u32 = <u32>load<u8>(IDAT_OFF);
  const flg: u32 = <u32>load<u8>(IDAT_OFF + 1);
  if ((cmf & 0x0f) != 8 || ((cmf * 256 + flg) % 31) != 0) return -9;

  gBitPos = 2;
  const zEnd: u32 = idatLen - 4;
  gBitBuf = 0;
  gBitCnt = 0;
  let outPos: u32 = 0;
  const expectedRaw: u32 = height * (1 + width * 4);

  let bfinal: u32 = 0;
  while (bfinal == 0) {
    bfinal = readBits(IDAT_OFF, 1);
    const btype: u32 = readBits(IDAT_OFF, 2);
    if (btype == 0) {
      gBitPos -= gBitCnt >> 3;
      gBitBuf = 0;
      gBitCnt = 0;
      if (gBitPos + 4 > zEnd) return -10;
      const len: u32 = <u32>load<u8>(IDAT_OFF + <usize>gBitPos) | (<u32>load<u8>(IDAT_OFF + <usize>(gBitPos + 1)) << 8);
      const nlen: u32 = <u32>load<u8>(IDAT_OFF + <usize>(gBitPos + 2)) | (<u32>load<u8>(IDAT_OFF + <usize>(gBitPos + 3)) << 8);
      gBitPos += 4;
      if (((len ^ nlen) & 0xffff) != 0xffff) return -11;
      if (gBitPos + len > zEnd || outPos + len > MAX_INFLATE_BYTES) return -12;
      if (len > 0) {
        memory.copy(INFLATE_OFF + <usize>outPos, IDAT_OFF + <usize>gBitPos, <usize>len);
      }
      gBitPos += len;
      outPos += len;
    } else if (btype == 1) {
      while (true) {
        let v: u32 = 0;
        for (let b: u32 = 0; b < 7; b++) {
          v = (v << 1) | readBit(IDAT_OFF);
        }
        let sym: u32;
        if (v <= 23) {
          sym = 256 + v;
        } else {
          v = (v << 1) | readBit(IDAT_OFF);
          if (v <= 191) {
            sym = v - 48;
          } else if (v <= 199) {
            sym = 280 + (v - 192);
          } else {
            v = (v << 1) | readBit(IDAT_OFF);
            sym = 144 + (v - 400);
          }
        }
        if (sym < 256) {
          store<u8>(INFLATE_OFF + <usize>outPos, <u8>sym);
          outPos++;
        } else if (sym == 256) {
          break;
        } else {
          const lc: u32 = sym - 257;
          let length: u32 = <u32>load<u16>(LEN_BASE + (<usize>lc << 1));
          const lextra: u32 = <u32>load<u8>(LEN_EXTRA + <usize>lc);
          if (lextra > 0) {
            length += readBits(IDAT_OFF, lextra);
          }
          let dc: u32 = 0;
          for (let b: u32 = 0; b < 5; b++) {
            dc = (dc << 1) | readBit(IDAT_OFF);
          }
          let dist: u32 = <u32>load<u16>(DIST_BASE + (<usize>dc << 1));
          const dextra: u32 = <u32>load<u8>(DIST_EXTRA + <usize>dc);
          if (dextra > 0) {
            dist += readBits(IDAT_OFF, dextra);
          }
          for (let k: u32 = 0; k < length; k++) {
            store<u8>(INFLATE_OFF + <usize>outPos, load<u8>(INFLATE_OFF + <usize>(outPos - dist)));
            outPos++;
          }
        }
      }
    } else {
      return -13;
    }
  }

  if (outPos != expectedRaw) return -14;
  const expectedAdler: u32 = readU32BE(IDAT_OFF, idatLen - 4);
  if (calcAdler32(INFLATE_OFF, outPos) != expectedAdler) return -15;

  const stride: u32 = width * 4;
  for (let y: u32 = 0; y < height; y++) {
    const rawRow: u32 = y * (1 + stride);
    const filterType: u8 = load<u8>(INFLATE_OFF + <usize>rawRow);
    const outRow: u32 = y * stride;
    const prevRow: u32 = (y - 1) * stride;

    if (filterType == 0) {
      memory.copy(outRgba + <usize>outRow, INFLATE_OFF + <usize>(rawRow + 1), <usize>stride);
    } else if (filterType == 1) {
      for (let x: u32 = 0; x < stride; x++) {
        const a: u8 = x >= 4 ? load<u8>(outRgba + <usize>(outRow + x - 4)) : 0;
        store<u8>(outRgba + <usize>(outRow + x), <u8>(load<u8>(INFLATE_OFF + <usize>(rawRow + 1 + x)) + a));
      }
    } else if (filterType == 2) {
      for (let x: u32 = 0; x < stride; x++) {
        const b: u8 = y > 0 ? load<u8>(outRgba + <usize>(prevRow + x)) : 0;
        store<u8>(outRgba + <usize>(outRow + x), <u8>(load<u8>(INFLATE_OFF + <usize>(rawRow + 1 + x)) + b));
      }
    } else if (filterType == 3) {
      for (let x: u32 = 0; x < stride; x++) {
        const a: u32 = x >= 4 ? <u32>load<u8>(outRgba + <usize>(outRow + x - 4)) : 0;
        const b: u32 = y > 0 ? <u32>load<u8>(outRgba + <usize>(prevRow + x)) : 0;
        store<u8>(outRgba + <usize>(outRow + x), <u8>(<u32>load<u8>(INFLATE_OFF + <usize>(rawRow + 1 + x)) + ((a + b) >> 1)));
      }
    } else if (filterType == 4) {
      for (let x: u32 = 0; x < stride; x++) {
        const a: i32 = x >= 4 ? <i32>load<u8>(outRgba + <usize>(outRow + x - 4)) : 0;
        const b: i32 = y > 0 ? <i32>load<u8>(outRgba + <usize>(prevRow + x)) : 0;
        const c: i32 = (x >= 4 && y > 0) ? <i32>load<u8>(outRgba + <usize>(prevRow + x - 4)) : 0;
        store<u8>(
          outRgba + <usize>(outRow + x),
          <u8>(load<u8>(INFLATE_OFF + <usize>(rawRow + 1 + x)) + paethPredictor(a, b, c)),
        );
      }
    } else {
      return -16;
    }
  }
  return 0;
}

function decodeQoi(src: usize, baseOff: u32, byteLen: u32, expectedW: u32, expectedH: u32, outRgba: usize): i32 {
  if (byteLen < 22) return -1;
  const hdr: usize = src + <usize>baseOff;
  if (load<u8>(hdr + 0) != 0x71 || load<u8>(hdr + 1) != 0x6f ||
      load<u8>(hdr + 2) != 0x69 || load<u8>(hdr + 3) != 0x66) {
    return -2;
  }
  const width: u32 = readU32BE(src, baseOff + 4);
  const height: u32 = readU32BE(src, baseOff + 8);
  if (width != expectedW || height != expectedH) return -3;

  // Clear all 4 x 64-byte index tables at once.
  memory.fill(QOI_IDX_R_OFF, 0, 256);

  let r: u8 = 0;
  let g: u8 = 0;
  let b: u8 = 0;
  let a: u8 = 255;
  let run: u32 = 0;
  let p: u32 = baseOff + 14;
  const end: u32 = baseOff + byteLen - 8;
  const pixelCount: u32 = width * height;

  for (let i: u32 = 0; i < pixelCount; i++) {
    if (run > 0) {
      run--;
    } else if (p < end) {
      const b1: u8 = load<u8>(src + <usize>p);
      p++;
      if (b1 == 0xfe) {
        r = load<u8>(src + <usize>p); p++;
        g = load<u8>(src + <usize>p); p++;
        b = load<u8>(src + <usize>p); p++;
      } else if (b1 == 0xff) {
        r = load<u8>(src + <usize>p); p++;
        g = load<u8>(src + <usize>p); p++;
        b = load<u8>(src + <usize>p); p++;
        a = load<u8>(src + <usize>p); p++;
      } else {
        const tag: u8 = b1 & 0xc0;
        if (tag == 0x00) {
          r = load<u8>(QOI_IDX_R_OFF + <usize>b1);
          g = load<u8>(QOI_IDX_G_OFF + <usize>b1);
          b = load<u8>(QOI_IDX_B_OFF + <usize>b1);
          a = load<u8>(QOI_IDX_A_OFF + <usize>b1);
        } else if (tag == 0x40) {
          r = <u8>(<u32>r + ((<u32>b1 >> 4) & 3) - 2);
          g = <u8>(<u32>g + ((<u32>b1 >> 2) & 3) - 2);
          b = <u8>(<u32>b + (<u32>b1 & 3) - 2);
        } else if (tag == 0x80) {
          const b2: u8 = load<u8>(src + <usize>p);
          p++;
          const vg: i32 = <i32>(b1 & 0x3f) - 32;
          r = <u8>(<i32>r + vg - 8 + <i32>((b2 >> 4) & 0x0f));
          g = <u8>(<i32>g + vg);
          b = <u8>(<i32>b + vg - 8 + <i32>(b2 & 0x0f));
        } else {
          run = <u32>(b1 & 0x3f);
        }
      }
      const idx: usize = <usize>(((<u32>r * 3 + <u32>g * 5 + <u32>b * 7 + <u32>a * 11) & 63));
      store<u8>(QOI_IDX_R_OFF + idx, r);
      store<u8>(QOI_IDX_G_OFF + idx, g);
      store<u8>(QOI_IDX_B_OFF + idx, b);
      store<u8>(QOI_IDX_A_OFF + idx, a);
    }
    const off: usize = outRgba + <usize>(i * 4);
    store<u8>(off + 0, r);
    store<u8>(off + 1, g);
    store<u8>(off + 2, b);
    store<u8>(off + 3, a);
  }
  return 0;
}

function idct8x8ToPlane(block: usize, outPlane: usize): void {
  for (let y: u32 = 0; y < 8; y++) {
    const rOff: u32 = y * 8;
    for (let x: u32 = 0; x < 8; x++) {
      let sum: i32 = 0;
      for (let u: u32 = 0; u < 8; u++) {
        sum += load<i32>(block + (<usize>(rOff + u) << 2)) * load<i32>(COS_Q12 + (<usize>(u * 8 + x) << 2));
      }
      store<i32>(IDCT_TMP_OFF + (<usize>(rOff + x) << 2), (sum + 2048) >> 12);
    }
  }
  for (let x: u32 = 0; x < 8; x++) {
    for (let y: u32 = 0; y < 8; y++) {
      let sum: i32 = 0;
      for (let v: u32 = 0; v < 8; v++) {
        sum += load<i32>(IDCT_TMP_OFF + (<usize>(v * 8 + x) << 2)) * load<i32>(COS_Q12 + (<usize>(v * 8 + y) << 2));
      }
      const val: i32 = ((sum + 2048) >> 12) + 128;
      store<u8>(outPlane + <usize>(y * 8 + x), clamp255(val));
    }
  }
}

function decodeJblk(src: usize, baseOff: u32, byteLen: u32, expectedW: u32, expectedH: u32, outRgba: usize): i32 {
  if (byteLen < 136) return -1;
  const hdr: usize = src + <usize>baseOff;
  if (load<u8>(hdr + 0) != 0x4a || load<u8>(hdr + 1) != 0x42 ||
      load<u8>(hdr + 2) != 0x4c || load<u8>(hdr + 3) != 0x4b) {
    return -2;
  }
  const width: u32 = <u32>load<u8>(hdr + 4) | (<u32>load<u8>(hdr + 5) << 8);
  const height: u32 = <u32>load<u8>(hdr + 6) | (<u32>load<u8>(hdr + 7) << 8);
  if (width != expectedW || height != expectedH) return -3;

  const qtY: usize = src + <usize>(baseOff + 8);
  const qtC: usize = src + <usize>(baseOff + 72);
  let pos: u32 = baseOff + 136;
  const end: u32 = baseOff + byteLen;
  const bw: u32 = width >> 3;
  const bh: u32 = height >> 3;

  let prevDc0: i32 = 0;
  let prevDc1: i32 = 0;
  let prevDc2: i32 = 0;

  for (let by: u32 = 0; by < bh; by++) {
    for (let bx: u32 = 0; bx < bw; bx++) {
      for (let p: u32 = 0; p < 3; p++) {
        memory.fill(JBLK_BLOCK_OFF, 0, 256);
        if (pos + 2 > end) return -4;
        const dcRaw: u16 = <u16>(<u32>load<u8>(src + <usize>pos) | (<u32>load<u8>(src + <usize>(pos + 1)) << 8));
        const dcDelta: i32 = <i32><i16>dcRaw;
        pos += 2;

        let curDc: i32;
        if (p == 0) {
          prevDc0 += dcDelta;
          curDc = prevDc0;
        } else if (p == 1) {
          prevDc1 += dcDelta;
          curDc = prevDc1;
        } else {
          prevDc2 += dcDelta;
          curDc = prevDc2;
        }

        const qt: usize = p == 0 ? qtY : qtC;
        store<i32>(JBLK_BLOCK_OFF, curDc * <i32>load<u8>(qt));

        let k: u32 = 1;
        while (k < 64) {
          if (pos >= end) return -5;
          const tag: u8 = load<u8>(src + <usize>pos);
          pos++;
          if (tag == 0x00) break;
          if (tag == 0xf0) {
            k += 16;
            continue;
          }
          const run: u32 = <u32>((tag >> 4) & 0x0f);
          const vlen: u32 = <u32>(tag & 0x0f);
          k += run;
          if (k >= 64) return -6;
          let coeff: i32;
          if (vlen == 1) {
            coeff = <i32>load<i8>(src + <usize>pos);
            pos++;
          } else {
            const raw: u16 = <u16>(<u32>load<u8>(src + <usize>pos) | (<u32>load<u8>(src + <usize>(pos + 1)) << 8));
            coeff = <i32><i16>raw;
            pos += 2;
          }
          const idx: u32 = <u32>load<u8>(ZIGZAG + <usize>k);
          store<i32>(JBLK_BLOCK_OFF + (<usize>idx << 2), coeff * <i32>load<u8>(qt + <usize>idx));
          k++;
        }

        const planeOut: usize = p == 0 ? PLANE_Y_OFF : (p == 1 ? PLANE_CB_OFF : PLANE_CR_OFF);
        idct8x8ToPlane(JBLK_BLOCK_OFF, planeOut);
      }

      for (let y: u32 = 0; y < 8; y++) {
        const dstRow: u32 = ((by * 8 + y) * width + bx * 8) * 4;
        const pRow: u32 = y * 8;
        for (let x: u32 = 0; x < 8; x++) {
          const pOff: usize = <usize>(pRow + x);
          const yv: i32 = <i32>load<u8>(PLANE_Y_OFF + pOff);
          const cb: i32 = <i32>load<u8>(PLANE_CB_OFF + pOff) - 128;
          const cr: i32 = <i32>load<u8>(PLANE_CR_OFF + pOff) - 128;
          const r: i32 = yv + ((1436 * cr + 512) >> 10);
          const g: i32 = yv - ((352 * cb + 731 * cr + 512) >> 10);
          const b: i32 = yv + ((1815 * cb + 512) >> 10);
          const o: usize = outRgba + <usize>(dstRow + x * 4);
          store<u8>(o + 0, clamp255(r));
          store<u8>(o + 1, clamp255(g));
          store<u8>(o + 2, clamp255(b));
          store<u8>(o + 3, 255);
        }
      }
    }
  }
  return 0;
}

export function get_input_ptr(): u32 {
  return <u32>INPUT_OFF;
}

export function get_result_ptr(): u32 {
  return <u32>RESULT_OFF;
}

export function image_decode_batch(inputLen: u32): u32 {
  store<u32>(RESULT_OFF + 0, 0);
  store<u32>(RESULT_OFF + 4, 0);
  store<u32>(RESULT_OFF + 8, 0);
  store<u32>(RESULT_OFF + 12, 0);

  if (inputLen < 8 || inputLen > MAX_INPUT_BYTES) return 0;
  if (readU32LE(INPUT_OFF, 0) != BATCH_MAGIC) return 0;
  const count: u32 = readU32LE(INPUT_OFF, 4);
  if (count * 20 + 8 > inputLen) return 0;

  let imagesDecoded: u32 = 0;
  let totalPixels: u32 = 0;
  let rgbaHash: u32 = 0x811c9dc5;

  for (let i: u32 = 0; i < count; i++) {
    const base: u32 = 8 + i * 20;
    const formatId: u32 = readU32LE(INPUT_OFF, base);
    const offset: u32 = readU32LE(INPUT_OFF, base + 4);
    const byteLen: u32 = readU32LE(INPUT_OFF, base + 8);
    const width: u32 = readU32LE(INPUT_OFF, base + 12);
    const height: u32 = readU32LE(INPUT_OFF, base + 16);

    if (offset + byteLen > inputLen) return 0;
    const rgbaBytes: u32 = width * height * 4;
    if (rgbaBytes > MAX_RGBA_BYTES) return 0;

    let status: i32 = -1;
    if (formatId == FORMAT_PNG) {
      status = decodePng(INPUT_OFF, offset, byteLen, width, height, RGBA_OFF);
    } else if (formatId == FORMAT_QOI) {
      status = decodeQoi(INPUT_OFF, offset, byteLen, width, height, RGBA_OFF);
    } else if (formatId == FORMAT_JBLK) {
      status = decodeJblk(INPUT_OFF, offset, byteLen, width, height, RGBA_OFF);
    }
    if (status != 0) return 0;

    for (let k: u32 = 0; k < rgbaBytes; k++) {
      rgbaHash = (rgbaHash ^ <u32>load<u8>(RGBA_OFF + <usize>k)) * 0x01000193;
    }
    imagesDecoded++;
    totalPixels += width * height;
  }

  store<u32>(RESULT_OFF + 0, imagesDecoded);
  store<u32>(RESULT_OFF + 4, totalPixels);
  store<u32>(RESULT_OFF + 8, rgbaHash);
  return rgbaHash;
}
