// AssemblyScript Track A kernel for text.unicode-editor.v1.
// Bit-identical mirror of unicode_editor.c using fixed linear-memory buffers.

const MAX_IN_CP: u32 = 65536;
const MAX_NFD_CP: u32 = 262144;
const MAX_NFC_CP: u32 = 131072;
const MAX_FOLD_CP: u32 = 262144;

const S_BASE: u32 = 0xac00;
const L_BASE: u32 = 0x1100;
const V_BASE: u32 = 0x1161;
const T_BASE: u32 = 0x11a7;
const L_COUNT: u32 = 19;
const V_COUNT: u32 = 21;
const T_COUNT: u32 = 28;
const N_COUNT: u32 = 588;
const S_COUNT: u32 = 11172;

const GCB_OTHER: u8 = 0;
const GCB_CR: u8 = 1;
const GCB_LF: u8 = 2;
const GCB_CONTROL: u8 = 3;
const GCB_EXTEND: u8 = 4;
const GCB_ZWJ: u8 = 5;
const GCB_RI: u8 = 6;
const GCB_PREPEND: u8 = 7;
const GCB_SPACING_MARK: u8 = 8;
const GCB_L: u8 = 9;
const GCB_V: u8 = 10;
const GCB_T: u8 = 11;
const GCB_LV: u8 = 12;
const GCB_LVT: u8 = 13;

const INCB_NONE: u8 = 0;
const INCB_LINKER: u8 = 1;
const INCB_CONSONANT: u8 = 2;
const INCB_EXTEND: u8 = 3;

const CANON_DECOMP_LEN: i32 = 76;
const CANON_DECOMP: usize = memory.data<u32>([
  0x00c0, 0x0041, 0x0300,
  0x00c1, 0x0041, 0x0301,
  0x00c2, 0x0041, 0x0302,
  0x00c3, 0x0041, 0x0303,
  0x00c4, 0x0041, 0x0308,
  0x00c5, 0x0041, 0x030a,
  0x00c7, 0x0043, 0x0327,
  0x00c8, 0x0045, 0x0300,
  0x00c9, 0x0045, 0x0301,
  0x00ca, 0x0045, 0x0302,
  0x00cb, 0x0045, 0x0308,
  0x00cc, 0x0049, 0x0300,
  0x00cd, 0x0049, 0x0301,
  0x00ce, 0x0049, 0x0302,
  0x00cf, 0x0049, 0x0308,
  0x00d1, 0x004e, 0x0303,
  0x00d2, 0x004f, 0x0300,
  0x00d3, 0x004f, 0x0301,
  0x00d4, 0x004f, 0x0302,
  0x00d5, 0x004f, 0x0303,
  0x00d6, 0x004f, 0x0308,
  0x00d9, 0x0055, 0x0300,
  0x00da, 0x0055, 0x0301,
  0x00db, 0x0055, 0x0302,
  0x00dc, 0x0055, 0x0308,
  0x00dd, 0x0059, 0x0301,
  0x00e0, 0x0061, 0x0300,
  0x00e1, 0x0061, 0x0301,
  0x00e2, 0x0061, 0x0302,
  0x00e3, 0x0061, 0x0303,
  0x00e4, 0x0061, 0x0308,
  0x00e5, 0x0061, 0x030a,
  0x00e7, 0x0063, 0x0327,
  0x00e8, 0x0065, 0x0300,
  0x00e9, 0x0065, 0x0301,
  0x00ea, 0x0065, 0x0302,
  0x00eb, 0x0065, 0x0308,
  0x00ec, 0x0069, 0x0300,
  0x00ed, 0x0069, 0x0301,
  0x00ee, 0x0069, 0x0302,
  0x00ef, 0x0069, 0x0308,
  0x00f1, 0x006e, 0x0303,
  0x00f2, 0x006f, 0x0300,
  0x00f3, 0x006f, 0x0301,
  0x00f4, 0x006f, 0x0302,
  0x00f5, 0x006f, 0x0303,
  0x00f6, 0x006f, 0x0308,
  0x00f9, 0x0075, 0x0300,
  0x00fa, 0x0075, 0x0301,
  0x00fb, 0x0075, 0x0302,
  0x00fc, 0x0075, 0x0308,
  0x00fd, 0x0079, 0x0301,
  0x00ff, 0x0079, 0x0308,
  0x011e, 0x0047, 0x0306,
  0x011f, 0x0067, 0x0306,
  0x0130, 0x0049, 0x0307,
  0x0386, 0x0391, 0x0301,
  0x0388, 0x0395, 0x0301,
  0x0389, 0x0397, 0x0301,
  0x038a, 0x0399, 0x0301,
  0x038c, 0x039f, 0x0301,
  0x038e, 0x03a5, 0x0301,
  0x038f, 0x03a9, 0x0301,
  0x03aa, 0x0399, 0x0308,
  0x03ab, 0x03a5, 0x0308,
  0x03ac, 0x03b1, 0x0301,
  0x03ad, 0x03b5, 0x0301,
  0x03ae, 0x03b7, 0x0301,
  0x03af, 0x03b9, 0x0301,
  0x03ca, 0x03b9, 0x0308,
  0x03cb, 0x03c5, 0x0308,
  0x03cc, 0x03bf, 0x0301,
  0x03cd, 0x03c5, 0x0301,
  0x03ce, 0x03c9, 0x0301,
  0x1e92, 0x005a, 0x0323,
  0x1e93, 0x007a, 0x0323,
]);

const CANON_COMP_LEN: i32 = 76;
const CANON_COMP: usize = memory.data<u32>([
  0x00410300, 0x00c0,
  0x00410301, 0x00c1,
  0x00410302, 0x00c2,
  0x00410303, 0x00c3,
  0x00410308, 0x00c4,
  0x0041030a, 0x00c5,
  0x00430327, 0x00c7,
  0x00450300, 0x00c8,
  0x00450301, 0x00c9,
  0x00450302, 0x00ca,
  0x00450308, 0x00cb,
  0x00470306, 0x011e,
  0x00490300, 0x00cc,
  0x00490301, 0x00cd,
  0x00490302, 0x00ce,
  0x00490307, 0x0130,
  0x00490308, 0x00cf,
  0x004e0303, 0x00d1,
  0x004f0300, 0x00d2,
  0x004f0301, 0x00d3,
  0x004f0302, 0x00d4,
  0x004f0303, 0x00d5,
  0x004f0308, 0x00d6,
  0x00550300, 0x00d9,
  0x00550301, 0x00da,
  0x00550302, 0x00db,
  0x00550308, 0x00dc,
  0x00590301, 0x00dd,
  0x005a0323, 0x1e92,
  0x00610300, 0x00e0,
  0x00610301, 0x00e1,
  0x00610302, 0x00e2,
  0x00610303, 0x00e3,
  0x00610308, 0x00e4,
  0x0061030a, 0x00e5,
  0x00630327, 0x00e7,
  0x00650300, 0x00e8,
  0x00650301, 0x00e9,
  0x00650302, 0x00ea,
  0x00650308, 0x00eb,
  0x00670306, 0x011f,
  0x00690300, 0x00ec,
  0x00690301, 0x00ed,
  0x00690302, 0x00ee,
  0x00690308, 0x00ef,
  0x006e0303, 0x00f1,
  0x006f0300, 0x00f2,
  0x006f0301, 0x00f3,
  0x006f0302, 0x00f4,
  0x006f0303, 0x00f5,
  0x006f0308, 0x00f6,
  0x00750300, 0x00f9,
  0x00750301, 0x00fa,
  0x00750302, 0x00fb,
  0x00750308, 0x00fc,
  0x00790301, 0x00fd,
  0x00790308, 0x00ff,
  0x007a0323, 0x1e93,
  0x03910301, 0x0386,
  0x03950301, 0x0388,
  0x03970301, 0x0389,
  0x03990301, 0x038a,
  0x03990308, 0x03aa,
  0x039f0301, 0x038c,
  0x03a50301, 0x038e,
  0x03a50308, 0x03ab,
  0x03a90301, 0x038f,
  0x03b10301, 0x03ac,
  0x03b50301, 0x03ad,
  0x03b70301, 0x03ae,
  0x03b90301, 0x03af,
  0x03b90308, 0x03ca,
  0x03bf0301, 0x03cc,
  0x03c50301, 0x03cd,
  0x03c50308, 0x03cb,
  0x03c90301, 0x03ce,
]);

const NEEDLE_0: usize = memory.data<u32>([0x73, 0x74, 0x72, 0x61, 0x73, 0x73, 0x65]);
const NEEDLE_1: usize = memory.data<u32>([0x66, 0x69, 0x61, 0x6e, 0x63, 0xe9, 0x65]);
const NEEDLE_2: usize = memory.data<u32>([0x03c3, 0x03af, 0x03c3, 0x03c5, 0x03c6, 0x03bf, 0x03c3]);
const NEEDLE_3: usize = memory.data<u32>([0xd55c, 0xae00]);

// Fixed linear-memory layout starting at 64 KiB (16-byte aligned, no heap).
const INPUT_OFF: usize = 65536;
const NFD_OFF: usize = INPUT_OFF + (<usize>MAX_IN_CP << 2); // 327680
const NFC_OFF: usize = NFD_OFF + (<usize>MAX_NFD_CP << 2); // 1376256
const FOLD_OFF: usize = NFC_OFF + (<usize>MAX_NFC_CP << 2); // 1900544
const GCB_OFF: usize = FOLD_OFF + (<usize>MAX_FOLD_CP << 2); // 2949120
const INCB_OFF: usize = GCB_OFF + <usize>MAX_NFC_CP; // 3080192
const EXT_PICT_OFF: usize = INCB_OFF + <usize>MAX_NFC_CP; // 3211264
const RESULT_OFF: usize = EXT_PICT_OFF + <usize>MAX_NFC_CP; // 3342336
// Total end = 3342360 bytes -> 52 Wasm pages (3407872 bytes).

let gHash: u32 = 0;

@inline
function fnvMixU32(h: u32, v: u32): u32 {
  h = (h ^ (v & 0xff)) * 0x01000193;
  h = (h ^ ((v >> 8) & 0xff)) * 0x01000193;
  h = (h ^ ((v >> 16) & 0xff)) * 0x01000193;
  h = (h ^ ((v >> 24) & 0xff)) * 0x01000193;
  return h;
}

@inline
function getCcc(cp: u32): u32 {
  if (cp < 0x0300) return 0;
  if (cp <= 0x036f) {
    if (cp <= 0x0314) return 230;
    if (cp == 0x0315) return 232;
    if (cp <= 0x0319) return 220;
    if (cp == 0x031a) return 232;
    if (cp == 0x031b) return 216;
    if (cp <= 0x0320) return 220;
    if (cp <= 0x0322) return 202;
    if (cp <= 0x0326) return 220;
    if (cp <= 0x0328) return 202;
    if (cp <= 0x0333) return 220;
    if (cp <= 0x0338) return 1;
    if (cp <= 0x033c) return 220;
    if (cp <= 0x0344) return 230;
    if (cp == 0x0345) return 240;
    if (cp <= 0x034c) return 230;
    if (cp <= 0x034e) return 220;
    if (cp == 0x034f) return 0;
    if (cp <= 0x0352) return 230;
    if (cp <= 0x0356) return 220;
    if (cp == 0x0357) return 230;
    if (cp == 0x0358) return 232;
    if (cp <= 0x035a) return 220;
    if (cp == 0x035b) return 230;
    if (cp == 0x035c) return 233;
    if (cp <= 0x035e) return 234;
    if (cp == 0x035f) return 233;
    if (cp <= 0x0361) return 234;
    if (cp == 0x0362) return 233;
    return 230;
  }
  if (cp >= 0x05b0 && cp <= 0x05c2) {
    if (cp <= 0x05bb) return 10 + (cp - 0x05b0);
    if (cp == 0x05bc) return 21;
    if (cp == 0x05bd) return 22;
    if (cp == 0x05bf) return 23;
    if (cp == 0x05c1) return 24;
    if (cp == 0x05c2) return 25;
    return 0;
  }
  if (
    cp == 0x094d || cp == 0x09cd || cp == 0x0acd ||
    cp == 0x0b4d || cp == 0x0bcd || cp == 0x0c4d || cp == 0x0d4d
  ) {
    return 9;
  }
  return 0;
}

@inline
function canonDecompIndex(cp: u32): i32 {
  if (cp < 0x00c0 || cp > 0x1e93) return -1;
  let lo: i32 = 0;
  let hi: i32 = CANON_DECOMP_LEN - 1;
  while (lo <= hi) {
    const mid: i32 = (lo + hi) >> 1;
    const key: u32 = load<u32>(CANON_DECOMP + (<usize>(mid * 3) << 2));
    if (cp < key) hi = mid - 1;
    else if (cp > key) lo = mid + 1;
    else return mid;
  }
  return -1;
}

@inline
function canonCompose(a: u32, b: u32): u32 {
  if (a >= L_BASE && a < L_BASE + L_COUNT && b >= V_BASE && b < V_BASE + V_COUNT) {
    return S_BASE + (a - L_BASE) * N_COUNT + (b - V_BASE) * T_COUNT;
  }
  if (a >= S_BASE && a < S_BASE + S_COUNT) {
    const sIdx: u32 = a - S_BASE;
    if ((sIdx % T_COUNT) == 0 && b > T_BASE && b < T_BASE + T_COUNT) {
      return a + (b - T_BASE);
    }
  }
  if (b < 0x0300 || b > 0x0327 || a > 0x03ff) return 0;
  const target: u32 = (a << 16) | b;
  let lo: i32 = 0;
  let hi: i32 = CANON_COMP_LEN - 1;
  while (lo <= hi) {
    const mid: i32 = (lo + hi) >> 1;
    const key: u32 = load<u32>(CANON_COMP + (<usize>(mid * 2) << 2));
    if (target < key) hi = mid - 1;
    else if (target > key) lo = mid + 1;
    else return load<u32>(CANON_COMP + (<usize>(mid * 2 + 1) << 2));
  }
  return 0;
}

@inline
function getGcb(cp: u32): u8 {
  if (cp == 0x000d) return GCB_CR;
  if (cp == 0x000a) return GCB_LF;
  if (cp < 0x0020 || (cp >= 0x007f && cp <= 0x009f) || cp == 0x200b || cp == 0x2028 || cp == 0x2029) {
    return GCB_CONTROL;
  }
  if (cp < 0x0300) return GCB_OTHER;
  if (cp <= 0x036f) return GCB_EXTEND;
  if (cp >= 0x0591 && cp <= 0x05c7) {
    if (cp <= 0x05bd || cp == 0x05bf || cp == 0x05c1 || cp == 0x05c2 || cp == 0x05c4 || cp == 0x05c5 || cp == 0x05c7) {
      return GCB_EXTEND;
    }
    return GCB_OTHER;
  }
  if (cp >= 0x0600 && cp <= 0x0605) return GCB_PREPEND;
  if ((cp >= 0x064b && cp <= 0x065f) || cp == 0x0670) return GCB_EXTEND;
  if (cp == 0x06dd || cp == 0x070f || cp == 0x0890 || cp == 0x0891 || cp == 0x08e2) return GCB_PREPEND;

  if (cp >= 0x0900 && cp <= 0x0d7f) {
    if (
      cp == 0x0901 || cp == 0x0902 || cp == 0x093c ||
      (cp >= 0x0941 && cp <= 0x0948) || cp == 0x094d ||
      (cp >= 0x0951 && cp <= 0x0957) || cp == 0x0962 || cp == 0x0963
    ) return GCB_EXTEND;
    if (
      cp == 0x0903 || cp == 0x093b || (cp >= 0x093e && cp <= 0x0940) ||
      (cp >= 0x0949 && cp <= 0x094c) || cp == 0x094e || cp == 0x094f
    ) return GCB_SPACING_MARK;
    if (
      cp == 0x0981 || cp == 0x09bc || cp == 0x09be ||
      (cp >= 0x09c1 && cp <= 0x09c4) || cp == 0x09cd || cp == 0x09d7 ||
      cp == 0x09e2 || cp == 0x09e3
    ) return GCB_EXTEND;
    if (
      cp == 0x0982 || cp == 0x0983 || cp == 0x09bf || cp == 0x09c0 ||
      cp == 0x09c7 || cp == 0x09c8 || cp == 0x09cb || cp == 0x09cc
    ) return GCB_SPACING_MARK;
    if (cp == 0x0b82 || cp == 0x0bbe || cp == 0x0bc0 || cp == 0x0bcd || cp == 0x0bd7) {
      return GCB_EXTEND;
    }
    if (
      cp == 0x0bbf || cp == 0x0bc1 || cp == 0x0bc2 ||
      (cp >= 0x0bc6 && cp <= 0x0bc8) || (cp >= 0x0bca && cp <= 0x0bcc)
    ) return GCB_SPACING_MARK;
    if (
      cp == 0x0c00 || cp == 0x0c04 || cp == 0x0c3c ||
      (cp >= 0x0c3e && cp <= 0x0c40) || (cp >= 0x0c46 && cp <= 0x0c48) ||
      (cp >= 0x0c4a && cp <= 0x0c4d) || cp == 0x0c55 || cp == 0x0c56 ||
      cp == 0x0c62 || cp == 0x0c63
    ) return GCB_EXTEND;
    if ((cp >= 0x0c01 && cp <= 0x0c03) || (cp >= 0x0c41 && cp <= 0x0c44)) {
      return GCB_SPACING_MARK;
    }
    if (
      cp == 0x0d00 || cp == 0x0d01 || cp == 0x0d3b || cp == 0x0d3c || cp == 0x0d3e ||
      (cp >= 0x0d41 && cp <= 0x0d44) || cp == 0x0d4d || cp == 0x0d57 ||
      cp == 0x0d62 || cp == 0x0d63
    ) return GCB_EXTEND;
    if (
      cp == 0x0d02 || cp == 0x0d03 || cp == 0x0d3f || cp == 0x0d40 ||
      (cp >= 0x0d46 && cp <= 0x0d48) || (cp >= 0x0d4a && cp <= 0x0d4c)
    ) return GCB_SPACING_MARK;
    if (cp == 0x0d4e) return GCB_PREPEND;
    return GCB_OTHER;
  }

  if (cp >= 0x1100 && cp <= 0x11ff) {
    if (cp <= 0x115f) return GCB_L;
    if (cp <= 0x11a7) return GCB_V;
    return GCB_T;
  }
  if (cp == 0x200c) return GCB_EXTEND;
  if (cp == 0x200d) return GCB_ZWJ;
  if (cp >= 0xa960 && cp <= 0xa97c) return GCB_L;
  if (cp >= S_BASE && cp < S_BASE + S_COUNT) {
    return ((cp - S_BASE) % T_COUNT) == 0 ? GCB_LV : GCB_LVT;
  }
  if (cp >= 0xd7b0 && cp <= 0xd7c6) return GCB_V;
  if (cp >= 0xd7cb && cp <= 0xd7fb) return GCB_T;
  if (cp >= 0xfe00 && cp <= 0xfe0f) return GCB_EXTEND;
  if (cp >= 0x1f1e6 && cp <= 0x1f1ff) return GCB_RI;
  if (cp >= 0x1f3fb && cp <= 0x1f3ff) return GCB_EXTEND;
  if (cp >= 0xe0100 && cp <= 0xe01ef) return GCB_EXTEND;
  return GCB_OTHER;
}

@inline
function getIncb(cp: u32, gcb: u8): u8 {
  if (
    cp == 0x094d || cp == 0x09cd || cp == 0x0acd ||
    cp == 0x0b4d || cp == 0x0c4d || cp == 0x0d4d
  ) return INCB_LINKER;
  if (
    (cp >= 0x0915 && cp <= 0x0939) || (cp >= 0x0958 && cp <= 0x095f) ||
    (cp >= 0x0995 && cp <= 0x09b9) || (cp >= 0x0a95 && cp <= 0x0ab9) ||
    (cp >= 0x0b15 && cp <= 0x0b39) || (cp >= 0x0c15 && cp <= 0x0c39) ||
    (cp >= 0x0d15 && cp <= 0x0d3a)
  ) return INCB_CONSONANT;
  if (cp == 0x200c || cp == 0x200d || gcb == GCB_EXTEND) return INCB_EXTEND;
  return INCB_NONE;
}

@inline
function isExtendedPictographic(cp: u32): u8 {
  if (cp < 0x2600) return 0;
  if (cp <= 0x27bf) return 1;
  if (cp >= 0x1f300 && cp <= 0x1f5ff) {
    if (cp >= 0x1f3fb && cp <= 0x1f3ff) return 0;
    return 1;
  }
  if (cp >= 0x1f600 && cp <= 0x1f64f) return 1;
  if (cp >= 0x1f680 && cp <= 0x1f6ff) return 1;
  if (cp >= 0x1f900 && cp <= 0x1f9ff) return 1;
  if (cp >= 0x1fa70 && cp <= 0x1faff) return 1;
  return 0;
}

function searchNeedle(foldedLen: u32, needle: usize, nlen: u32, needleIdx: u32): u32 {
  let hits: u32 = 0;
  let h: u32 = gHash;
  if (foldedLen >= nlen) {
    const limit: u32 = foldedLen - nlen;
    const first: u32 = load<u32>(needle);
    for (let i: u32 = 0; i <= limit; i++) {
      if (load<u32>(FOLD_OFF + (<usize>i << 2)) != first) continue;
      let matched: bool = true;
      for (let j: u32 = 1; j < nlen; j++) {
        if (load<u32>(FOLD_OFF + (<usize>(i + j) << 2)) != load<u32>(needle + (<usize>j << 2))) {
          matched = false;
          break;
        }
      }
      if (matched) {
        hits++;
        h = fnvMixU32(h, (needleIdx << 24) | i);
      }
    }
  }
  gHash = h;
  return hits;
}

export function get_input_ptr(): u32 {
  return <u32>INPUT_OFF;
}

export function get_result_ptr(): u32 {
  return <u32>RESULT_OFF;
}

export function unicode_editor(cpLen: u32): u32 {
  if (cpLen > MAX_IN_CP) cpLen = MAX_IN_CP;

  // 1. Canonical NFD decomposition
  let nfdLen: u32 = 0;
  for (let i: u32 = 0; i < cpLen; i++) {
    const cp: u32 = load<u32>(INPUT_OFF + (<usize>i << 2));
    if (cp >= S_BASE && cp < S_BASE + S_COUNT) {
      const sIdx: u32 = cp - S_BASE;
      const l: u32 = L_BASE + (sIdx / N_COUNT);
      const v: u32 = V_BASE + ((sIdx % N_COUNT) / T_COUNT);
      const t: u32 = T_BASE + (sIdx % T_COUNT);
      store<u32>(NFD_OFF + (<usize>nfdLen << 2), l); nfdLen++;
      store<u32>(NFD_OFF + (<usize>nfdLen << 2), v); nfdLen++;
      if (t != T_BASE) {
        store<u32>(NFD_OFF + (<usize>nfdLen << 2), t); nfdLen++;
      }
    } else {
      const idx: i32 = canonDecompIndex(cp);
      if (idx >= 0) {
        const base: usize = CANON_DECOMP + (<usize>(idx * 3) << 2);
        store<u32>(NFD_OFF + (<usize>nfdLen << 2), load<u32>(base + 4)); nfdLen++;
        store<u32>(NFD_OFF + (<usize>nfdLen << 2), load<u32>(base + 8)); nfdLen++;
      } else {
        store<u32>(NFD_OFF + (<usize>nfdLen << 2), cp); nfdLen++;
      }
    }
  }

  // 2. Canonical Combining Class (CCC) bubble reorder
  for (let i: u32 = 1; i < nfdLen; i++) {
    const ccc: u32 = getCcc(load<u32>(NFD_OFF + (<usize>i << 2)));
    if (ccc == 0) continue;
    let cur: u32 = i;
    while (cur > 0) {
      const prevCp: u32 = load<u32>(NFD_OFF + (<usize>(cur - 1) << 2));
      const prevCcc: u32 = getCcc(prevCp);
      if (prevCcc == 0 || prevCcc <= ccc) break;
      const curCp: u32 = load<u32>(NFD_OFF + (<usize>cur << 2));
      store<u32>(NFD_OFF + (<usize>(cur - 1) << 2), curCp);
      store<u32>(NFD_OFF + (<usize>cur << 2), prevCp);
      cur--;
    }
  }

  // 3. Canonical NFC composition
  let nfcLen: u32 = 0;
  if (nfdLen > 0) {
    const first: u32 = load<u32>(NFD_OFF);
    store<u32>(NFC_OFF, first);
    nfcLen = 1;
    let starterIdx: u32 = 0;
    let starter: u32 = first;
    let prevCcc: u32 = getCcc(starter);
    for (let i: u32 = 1; i < nfdLen; i++) {
      const ch: u32 = load<u32>(NFD_OFF + (<usize>i << 2));
      const ccc: u32 = getCcc(ch);
      let composed: u32 = 0;
      if (prevCcc == 0 || prevCcc < ccc) {
        composed = canonCompose(starter, ch);
      }
      if (composed != 0) {
        store<u32>(NFC_OFF + (<usize>starterIdx << 2), composed);
        starter = composed;
      } else {
        if (ccc == 0) {
          starterIdx = nfcLen;
          starter = ch;
        }
        store<u32>(NFC_OFF + (<usize>nfcLen << 2), ch);
        nfcLen++;
        prevCcc = ccc;
      }
    }
  }

  let h: u32 = 0x811c9dc5;
  for (let i: u32 = 0; i < nfdLen; i++) h = fnvMixU32(h, load<u32>(NFD_OFF + (<usize>i << 2)));
  h = fnvMixU32(h, nfdLen);
  for (let i: u32 = 0; i < nfcLen; i++) h = fnvMixU32(h, load<u32>(NFC_OFF + (<usize>i << 2)));
  h = fnvMixU32(h, nfcLen);

  // 4. UAX #29 Extended Grapheme Cluster segmentation
  for (let i: u32 = 0; i < nfcLen; i++) {
    const cp: u32 = load<u32>(NFC_OFF + (<usize>i << 2));
    const g: u8 = getGcb(cp);
    store<u8>(GCB_OFF + <usize>i, g);
    store<u8>(INCB_OFF + <usize>i, getIncb(cp, g));
    store<u8>(EXT_PICT_OFF + <usize>i, isExtendedPictographic(cp));
  }
  let graphemeCount: u32 = 0;
  if (nfcLen > 0) {
    graphemeCount = 1;
    h = fnvMixU32(h, 0);
    for (let i: u32 = 1; i < nfcLen; i++) {
      const before: u8 = load<u8>(GCB_OFF + <usize>(i - 1));
      const after: u8 = load<u8>(GCB_OFF + <usize>i);
      let shouldBreak: bool = true;
      if (before == GCB_CR && after == GCB_LF) {
        shouldBreak = false;
      } else if (
        before == GCB_CONTROL || before == GCB_CR || before == GCB_LF ||
        after == GCB_CONTROL || after == GCB_CR || after == GCB_LF
      ) {
        shouldBreak = true;
      } else if (
        before == GCB_L &&
        (after == GCB_L || after == GCB_V || after == GCB_LV || after == GCB_LVT)
      ) {
        shouldBreak = false;
      } else if (
        (before == GCB_LV || before == GCB_V) &&
        (after == GCB_V || after == GCB_T)
      ) {
        shouldBreak = false;
      } else if ((before == GCB_LVT || before == GCB_T) && after == GCB_T) {
        shouldBreak = false;
      } else if (after == GCB_EXTEND || after == GCB_ZWJ || after == GCB_SPACING_MARK) {
        shouldBreak = false;
      } else if (before == GCB_PREPEND) {
        shouldBreak = false;
      } else if (load<u8>(INCB_OFF + <usize>i) == INCB_CONSONANT) {
        let cur: i32 = <i32>i - 1;
        let sawLinker: bool = false;
        while (cur >= 0) {
          const ic: u8 = load<u8>(INCB_OFF + <usize>cur);
          if (ic != INCB_EXTEND && ic != INCB_LINKER) break;
          if (ic == INCB_LINKER) sawLinker = true;
          cur--;
        }
        if (sawLinker && cur >= 0 && load<u8>(INCB_OFF + <usize>cur) == INCB_CONSONANT) {
          shouldBreak = false;
        }
      }
      if (shouldBreak && load<u8>(EXT_PICT_OFF + <usize>i) != 0 && before == GCB_ZWJ) {
        let cur: i32 = <i32>i - 2;
        while (cur >= 0 && load<u8>(GCB_OFF + <usize>cur) == GCB_EXTEND) cur--;
        if (cur >= 0 && load<u8>(EXT_PICT_OFF + <usize>cur) != 0) shouldBreak = false;
      }
      if (shouldBreak && before == GCB_RI && after == GCB_RI) {
        let riRun: u32 = 0;
        for (let cur: i32 = <i32>i - 1; cur >= 0 && load<u8>(GCB_OFF + <usize>cur) == GCB_RI; cur--) {
          riRun++;
        }
        if ((riRun & 1) == 1) shouldBreak = false;
      }
      if (shouldBreak) {
        graphemeCount++;
        h = fnvMixU32(h, i);
      }
    }
  }
  h = fnvMixU32(h, graphemeCount);

  // 5. Full Unicode 15.1 case folding
  let foldedLen: u32 = 0;
  for (let i: u32 = 0; i < nfcLen; i++) {
    const cp: u32 = load<u32>(NFC_OFF + (<usize>i << 2));
    if (cp >= 0x0041 && cp <= 0x005a) {
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), cp + 0x20); foldedLen++;
    } else if ((cp >= 0x00c0 && cp <= 0x00d6) || (cp >= 0x00d8 && cp <= 0x00de)) {
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), cp + 0x20); foldedLen++;
    } else if (cp == 0x00df) {
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), 0x0073); foldedLen++;
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), 0x0073); foldedLen++;
    } else if (cp == 0x011e) {
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), 0x011f); foldedLen++;
    } else if (cp == 0x0130) {
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), 0x0069); foldedLen++;
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), 0x0307); foldedLen++;
    } else if ((cp >= 0x0391 && cp <= 0x03a1) || (cp >= 0x03a3 && cp <= 0x03ab)) {
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), cp + 0x20); foldedLen++;
    } else if (cp == 0x03c2) {
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), 0x03c3); foldedLen++;
    } else if (cp == 0x1e92) {
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), 0x1e93); foldedLen++;
    } else if (cp == 0xfb00) {
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), 0x0066); foldedLen++;
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), 0x0066); foldedLen++;
    } else if (cp == 0xfb01) {
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), 0x0066); foldedLen++;
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), 0x0069); foldedLen++;
    } else if (cp == 0xfb02) {
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), 0x0066); foldedLen++;
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), 0x006c); foldedLen++;
    } else if (cp == 0xfb03) {
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), 0x0066); foldedLen++;
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), 0x0066); foldedLen++;
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), 0x0069); foldedLen++;
    } else if (cp == 0xfb04) {
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), 0x0066); foldedLen++;
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), 0x0066); foldedLen++;
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), 0x006c); foldedLen++;
    } else if (cp == 0xfb05 || cp == 0xfb06) {
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), 0x0073); foldedLen++;
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), 0x0074); foldedLen++;
    } else {
      store<u32>(FOLD_OFF + (<usize>foldedLen << 2), cp); foldedLen++;
    }
  }
  for (let i: u32 = 0; i < foldedLen; i++) h = fnvMixU32(h, load<u32>(FOLD_OFF + (<usize>i << 2)));
  h = fnvMixU32(h, foldedLen);

  // 6. Multi-needle substring search (4 multilingual needles)
  gHash = h;
  let searchHits: u32 = 0;
  searchHits += searchNeedle(foldedLen, NEEDLE_0, 7, 0);
  searchHits += searchNeedle(foldedLen, NEEDLE_1, 7, 1);
  searchHits += searchNeedle(foldedLen, NEEDLE_2, 7, 2);
  searchHits += searchNeedle(foldedLen, NEEDLE_3, 2, 3);
  h = fnvMixU32(gHash, searchHits);

  store<u32>(RESULT_OFF + 0, nfdLen);
  store<u32>(RESULT_OFF + 4, nfcLen);
  store<u32>(RESULT_OFF + 8, graphemeCount);
  store<u32>(RESULT_OFF + 12, foldedLen);
  store<u32>(RESULT_OFF + 16, searchHits);
  store<u32>(RESULT_OFF + 20, h);
  return h;
}
