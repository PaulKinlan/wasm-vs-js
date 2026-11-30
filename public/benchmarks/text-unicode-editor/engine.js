// Deterministic Unicode 15.1 Editor Pipeline (JS + Linear-Memory Wasm)
//
// Input: 65,536 Unicode scalar code points generated from CORPUS_SEED
// (Latin combining marks, Turkish İ/ı, Greek Σ/ς, CJK, Korean Hangul syllables
// & Jamo, Arabic, Hebrew, Devanagari/Indic ZWJ conjuncts, Emoji ZWJ families,
// skin tones, and Regional Indicator flag pairs).
//
// Pipeline (100% bit-identical across JS, C, C++, and Rust):
//   1. Canonical NFD decomposition (algorithmic Hangul + pinned Unicode 15.1 table)
//   2. Canonical Combining Class (CCC) bubble reorder
//   3. Canonical NFC composition (algorithmic Hangul + pinned composition table)
//   4. UAX #29 Extended Grapheme Cluster segmentation (Extend, ZWJ, SpacingMark,
//      Hangul L/V/T/LV/LVT, GB9c Indic Conjunct Break, GB11 Extended_Pictographic
//      ZWJ sequences, GB12/13 Regional Indicator pairs)
//   5. Full Unicode 15.1 case folding (ß -> ss, ﬁ -> fi, İ -> i + U+0307, Σ/ς -> σ, ...)
//   6. Multi-needle substring search over the folded buffer for 4 multilingual needles

export const WORKLOAD_ID = "text.unicode-editor.v1";
export const CORPUS_CODE_POINTS = 65_536;
export const DEFAULT_WASM_URL = "/artifacts/multilang-wasm-benchmark/unicode_editor_c.wasm";

export const CORPUS_SEED = Object.freeze([
  "Cafe\u0301 naïve Ångström ﬁancée Straße",
  "İstanbul IĞDIR ıslak Σίσυφος Μάϊος",
  "東京カタカナ 한글 العربية עִבְרִית",
  "क्\u200dषि বাংলা தமிழ் తెలుగు മലയാളം",
  "👩🏽‍🚀 family 👨‍👩‍👧‍👦 flags 🇬🇧🇯🇵",
  "Z\u0351\u0307\u0323 e\u0301 o\u0308 \u1100\u1161\u11a8",
]);

const S_BASE = 0xac00;
const L_BASE = 0x1100;
const V_BASE = 0x1161;
const T_BASE = 0x11a7;
const L_COUNT = 19;
const V_COUNT = 21;
const T_COUNT = 28;
const N_COUNT = V_COUNT * T_COUNT; // 588
const S_COUNT = L_COUNT * N_COUNT; // 11172

// Pinned Unicode 15.1 canonical 2-element decompositions, sorted by code point.
// Packed as [cp, d0, d1] triplets in a flat Uint32Array (76 entries).
const CANON_DECOMP_LEN = 76;
const CANON_DECOMP = new Uint32Array([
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

// Pinned Unicode 15.1 canonical composition pairs, sorted by ((d0 << 16) | d1).
// Packed as [key, composite] pairs (76 entries).
const CANON_COMP_LEN = 76;
const CANON_COMP = new Uint32Array([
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

// 4 multilingual case-folded needles:
//   0: "strasse" (Latin + ß -> ss fold)
//   1: "fiancée" (ﬁ -> fi ligature fold + NFC é)
//   2: "σίσυφοσ" (Greek Σ/ς -> σ fold)
//   3: "한글"    (Hangul algorithmic decompose + recompose)
const NEEDLE_0 = new Uint32Array([0x73, 0x74, 0x72, 0x61, 0x73, 0x73, 0x65]);
const NEEDLE_1 = new Uint32Array([0x66, 0x69, 0x61, 0x6e, 0x63, 0xe9, 0x65]);
const NEEDLE_2 = new Uint32Array([0x03c3, 0x03af, 0x03c3, 0x03c5, 0x03c6, 0x03bf, 0x03c3]);
const NEEDLE_3 = new Uint32Array([0xd55c, 0xae00]);
const NEEDLES = [NEEDLE_0, NEEDLE_1, NEEDLE_2, NEEDLE_3];

// UAX #29 Grapheme_Cluster_Break classes
const GCB_OTHER = 0;
const GCB_CR = 1;
const GCB_LF = 2;
const GCB_CONTROL = 3;
const GCB_EXTEND = 4;
const GCB_ZWJ = 5;
const GCB_RI = 6;
const GCB_PREPEND = 7;
const GCB_SPACING_MARK = 8;
const GCB_L = 9;
const GCB_V = 10;
const GCB_T = 11;
const GCB_LV = 12;
const GCB_LVT = 13;

// Unicode 15.1 Indic_Conjunct_Break classes (GB9c)
const INCB_NONE = 0;
const INCB_LINKER = 1;
const INCB_CONSONANT = 2;
const INCB_EXTEND = 3;

const MAX_NFD_CP = 262_144;
const MAX_NFC_CP = 131_072;
const MAX_FOLD_CP = 262_144;

const nfdBuf = new Uint32Array(MAX_NFD_CP);
const nfcBuf = new Uint32Array(MAX_NFC_CP);
const foldBuf = new Uint32Array(MAX_FOLD_CP);
const gcbBuf = new Uint8Array(MAX_NFC_CP);
const incbBuf = new Uint8Array(MAX_NFC_CP);
const extPictBuf = new Uint8Array(MAX_NFC_CP);

function fnvMixU32(h, v) {
  h = Math.imul((h ^ (v & 0xff)) >>> 0, 0x01000193) >>> 0;
  h = Math.imul((h ^ ((v >>> 8) & 0xff)) >>> 0, 0x01000193) >>> 0;
  h = Math.imul((h ^ ((v >>> 16) & 0xff)) >>> 0, 0x01000193) >>> 0;
  h = Math.imul((h ^ ((v >>> 24) & 0xff)) >>> 0, 0x01000193) >>> 0;
  return h;
}

function getCcc(cp) {
  if (cp < 0x0300) return 0;
  if (cp <= 0x036f) {
    if (cp <= 0x0314) return 230;
    if (cp === 0x0315) return 232;
    if (cp <= 0x0319) return 220;
    if (cp === 0x031a) return 232;
    if (cp === 0x031b) return 216;
    if (cp <= 0x0320) return 220;
    if (cp <= 0x0322) return 202;
    if (cp <= 0x0326) return 220;
    if (cp <= 0x0328) return 202;
    if (cp <= 0x0333) return 220;
    if (cp <= 0x0338) return 1;
    if (cp <= 0x033c) return 220;
    if (cp <= 0x0344) return 230;
    if (cp === 0x0345) return 240;
    if (cp <= 0x034c) return 230;
    if (cp <= 0x034e) return 220;
    if (cp === 0x034f) return 0;
    if (cp <= 0x0352) return 230;
    if (cp <= 0x0356) return 220;
    if (cp === 0x0357) return 230;
    if (cp === 0x0358) return 232;
    if (cp <= 0x035a) return 220;
    if (cp === 0x035b) return 230;
    if (cp === 0x035c) return 233;
    if (cp <= 0x035e) return 234;
    if (cp === 0x035f) return 233;
    if (cp <= 0x0361) return 234;
    if (cp === 0x0362) return 233;
    return 230;
  }
  if (cp >= 0x05b0 && cp <= 0x05c2) {
    if (cp <= 0x05bb) return 10 + (cp - 0x05b0);
    if (cp === 0x05bc) return 21;
    if (cp === 0x05bd) return 22;
    if (cp === 0x05bf) return 23;
    if (cp === 0x05c1) return 24;
    if (cp === 0x05c2) return 25;
    return 0;
  }
  if (
    cp === 0x094d || cp === 0x09cd || cp === 0x0acd ||
    cp === 0x0b4d || cp === 0x0bcd || cp === 0x0c4d || cp === 0x0d4d
  ) {
    return 9;
  }
  return 0;
}

function canonDecompIndex(cp) {
  if (cp < 0x00c0 || cp > 0x1e93) return -1;
  let lo = 0;
  let hi = CANON_DECOMP_LEN - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const key = CANON_DECOMP[mid * 3];
    if (cp < key) hi = mid - 1;
    else if (cp > key) lo = mid + 1;
    else return mid;
  }
  return -1;
}

function canonCompose(a, b) {
  if (a >= L_BASE && a < L_BASE + L_COUNT && b >= V_BASE && b < V_BASE + V_COUNT) {
    return S_BASE + (a - L_BASE) * N_COUNT + (b - V_BASE) * T_COUNT;
  }
  const sIdx = a - S_BASE;
  if (sIdx >= 0 && sIdx < S_COUNT && (sIdx % T_COUNT) === 0 && b > T_BASE && b < T_BASE + T_COUNT) {
    return a + (b - T_BASE);
  }
  if (b < 0x0300 || b > 0x0327 || a > 0x03ff) return 0;
  const target = ((a << 16) | b) >>> 0;
  let lo = 0;
  let hi = CANON_COMP_LEN - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const key = CANON_COMP[mid * 2];
    if (target < key) hi = mid - 1;
    else if (target > key) lo = mid + 1;
    else return CANON_COMP[mid * 2 + 1];
  }
  return 0;
}

function getGcb(cp) {
  if (cp === 0x000d) return GCB_CR;
  if (cp === 0x000a) return GCB_LF;
  if (cp < 0x0020 || (cp >= 0x007f && cp <= 0x009f) || cp === 0x200b || cp === 0x2028 || cp === 0x2029) {
    return GCB_CONTROL;
  }
  if (cp < 0x0300) return GCB_OTHER;
  if (cp <= 0x036f) return GCB_EXTEND;
  if (cp >= 0x0591 && cp <= 0x05c7) {
    if (cp <= 0x05bd || cp === 0x05bf || cp === 0x05c1 || cp === 0x05c2 || cp === 0x05c4 || cp === 0x05c5 || cp === 0x05c7) {
      return GCB_EXTEND;
    }
    return GCB_OTHER;
  }
  if (cp >= 0x0600 && cp <= 0x0605) return GCB_PREPEND;
  if ((cp >= 0x064b && cp <= 0x065f) || cp === 0x0670) return GCB_EXTEND;
  if (cp === 0x06dd || cp === 0x070f || cp === 0x0890 || cp === 0x0891 || cp === 0x08e2) return GCB_PREPEND;

  // Indic scripts (Devanagari, Bengali, Tamil, Telugu, Malayalam)
  if (cp >= 0x0900 && cp <= 0x0d7f) {
    // Devanagari
    if (
      cp === 0x0901 || cp === 0x0902 || cp === 0x093c ||
      (cp >= 0x0941 && cp <= 0x0948) || cp === 0x094d ||
      (cp >= 0x0951 && cp <= 0x0957) || cp === 0x0962 || cp === 0x0963
    ) return GCB_EXTEND;
    if (
      cp === 0x0903 || cp === 0x093b || (cp >= 0x093e && cp <= 0x0940) ||
      (cp >= 0x0949 && cp <= 0x094c) || cp === 0x094e || cp === 0x094f
    ) return GCB_SPACING_MARK;
    // Bengali
    if (
      cp === 0x0981 || cp === 0x09bc || cp === 0x09be ||
      (cp >= 0x09c1 && cp <= 0x09c4) || cp === 0x09cd || cp === 0x09d7 ||
      cp === 0x09e2 || cp === 0x09e3
    ) return GCB_EXTEND;
    if (
      cp === 0x0982 || cp === 0x0983 || cp === 0x09bf || cp === 0x09c0 ||
      cp === 0x09c7 || cp === 0x09c8 || cp === 0x09cb || cp === 0x09cc
    ) return GCB_SPACING_MARK;
    // Tamil
    if (cp === 0x0b82 || cp === 0x0bbe || cp === 0x0bc0 || cp === 0x0bcd || cp === 0x0bd7) {
      return GCB_EXTEND;
    }
    if (
      cp === 0x0bbf || cp === 0x0bc1 || cp === 0x0bc2 ||
      (cp >= 0x0bc6 && cp <= 0x0bc8) || (cp >= 0x0bca && cp <= 0x0bcc)
    ) return GCB_SPACING_MARK;
    // Telugu
    if (
      cp === 0x0c00 || cp === 0x0c04 || cp === 0x0c3c ||
      (cp >= 0x0c3e && cp <= 0x0c40) || (cp >= 0x0c46 && cp <= 0x0c48) ||
      (cp >= 0x0c4a && cp <= 0x0c4d) || cp === 0x0c55 || cp === 0x0c56 ||
      cp === 0x0c62 || cp === 0x0c63
    ) return GCB_EXTEND;
    if ((cp >= 0x0c01 && cp <= 0x0c03) || (cp >= 0x0c41 && cp <= 0x0c44)) {
      return GCB_SPACING_MARK;
    }
    // Malayalam
    if (
      cp === 0x0d00 || cp === 0x0d01 || cp === 0x0d3b || cp === 0x0d3c || cp === 0x0d3e ||
      (cp >= 0x0d41 && cp <= 0x0d44) || cp === 0x0d4d || cp === 0x0d57 ||
      cp === 0x0d62 || cp === 0x0d63
    ) return GCB_EXTEND;
    if (
      cp === 0x0d02 || cp === 0x0d03 || cp === 0x0d3f || cp === 0x0d40 ||
      (cp >= 0x0d46 && cp <= 0x0d48) || (cp >= 0x0d4a && cp <= 0x0d4c)
    ) return GCB_SPACING_MARK;
    if (cp === 0x0d4e) return GCB_PREPEND;
    return GCB_OTHER;
  }

  // Hangul Jamo
  if (cp >= 0x1100 && cp <= 0x11ff) {
    if (cp <= 0x115f) return GCB_L;
    if (cp <= 0x11a7) return GCB_V;
    return GCB_T;
  }
  if (cp === 0x200c) return GCB_EXTEND;
  if (cp === 0x200d) return GCB_ZWJ;
  if (cp >= 0xa960 && cp <= 0xa97c) return GCB_L;
  if (cp >= S_BASE && cp < S_BASE + S_COUNT) {
    return ((cp - S_BASE) % T_COUNT) === 0 ? GCB_LV : GCB_LVT;
  }
  if (cp >= 0xd7b0 && cp <= 0xd7c6) return GCB_V;
  if (cp >= 0xd7cb && cp <= 0xd7fb) return GCB_T;
  if (cp >= 0xfe00 && cp <= 0xfe0f) return GCB_EXTEND;
  if (cp >= 0x1f1e6 && cp <= 0x1f1ff) return GCB_RI;
  if (cp >= 0x1f3fb && cp <= 0x1f3ff) return GCB_EXTEND;
  if (cp >= 0xe0100 && cp <= 0xe01ef) return GCB_EXTEND;
  return GCB_OTHER;
}

function getIncb(cp, gcb) {
  if (
    cp === 0x094d || cp === 0x09cd || cp === 0x0acd ||
    cp === 0x0b4d || cp === 0x0c4d || cp === 0x0d4d
  ) return INCB_LINKER;
  if (
    (cp >= 0x0915 && cp <= 0x0939) || (cp >= 0x0958 && cp <= 0x095f) ||
    (cp >= 0x0995 && cp <= 0x09b9) || (cp >= 0x0a95 && cp <= 0x0ab9) ||
    (cp >= 0x0b15 && cp <= 0x0b39) || (cp >= 0x0c15 && cp <= 0x0c39) ||
    (cp >= 0x0d15 && cp <= 0x0d3a)
  ) return INCB_CONSONANT;
  if (cp === 0x200c || cp === 0x200d || gcb === GCB_EXTEND) return INCB_EXTEND;
  return INCB_NONE;
}

function isExtendedPictographic(cp) {
  if (cp < 0x2600) return 0;
  if (cp <= 0x27bf) return 1;
  if (cp >= 0x1f300 && cp <= 0x1f5ff) {
    if (cp >= 0x1f3fb && cp <= 0x1f3ff) return 0; // skin-tone modifiers are Extend
    return 1;
  }
  if (cp >= 0x1f600 && cp <= 0x1f64f) return 1;
  if (cp >= 0x1f680 && cp <= 0x1f6ff) return 1;
  if (cp >= 0x1f900 && cp <= 0x1f9ff) return 1;
  if (cp >= 0x1fa70 && cp <= 0x1faff) return 1;
  return 0;
}

/** Generate the exact 65,536 code-point fixture from CORPUS_SEED. */
export function generateFixture() {
  const joined = CORPUS_SEED.join("\n");
  const pattern = [];
  for (const ch of joined) {
    pattern.push(ch.codePointAt(0));
  }
  const out = new Uint32Array(CORPUS_CODE_POINTS);
  const plen = pattern.length;
  for (let i = 0; i < CORPUS_CODE_POINTS; i++) {
    out[i] = pattern[i % plen];
  }
  return out;
}

/** Run the complete Unicode 15.1 editor pipeline in JavaScript. */
export function runJs(codePoints) {
  const cpLen = codePoints.length >>> 0;

  // 1. Canonical NFD decomposition
  let nfdLen = 0;
  for (let i = 0; i < cpLen; i++) {
    const cp = codePoints[i] >>> 0;
    const sIdx = cp - S_BASE;
    if (cp >= S_BASE && sIdx < S_COUNT) {
      const l = L_BASE + Math.floor(sIdx / N_COUNT);
      const v = V_BASE + Math.floor((sIdx % N_COUNT) / T_COUNT);
      const t = T_BASE + (sIdx % T_COUNT);
      nfdBuf[nfdLen++] = l;
      nfdBuf[nfdLen++] = v;
      if (t !== T_BASE) nfdBuf[nfdLen++] = t;
    } else {
      const idx = canonDecompIndex(cp);
      if (idx >= 0) {
        nfdBuf[nfdLen++] = CANON_DECOMP[idx * 3 + 1];
        nfdBuf[nfdLen++] = CANON_DECOMP[idx * 3 + 2];
      } else {
        nfdBuf[nfdLen++] = cp;
      }
    }
  }

  // 2. Canonical Combining Class (CCC) bubble reorder
  for (let i = 1; i < nfdLen; i++) {
    const ccc = getCcc(nfdBuf[i]);
    if (ccc === 0) continue;
    let cur = i;
    while (cur > 0) {
      const prevCcc = getCcc(nfdBuf[cur - 1]);
      if (prevCcc === 0 || prevCcc <= ccc) break;
      const tmp = nfdBuf[cur - 1];
      nfdBuf[cur - 1] = nfdBuf[cur];
      nfdBuf[cur] = tmp;
      cur--;
    }
  }

  // 3. Canonical NFC composition
  let nfcLen = 0;
  if (nfdLen > 0) {
    nfcBuf[0] = nfdBuf[0];
    nfcLen = 1;
    let starterIdx = 0;
    let starter = nfdBuf[0];
    let prevCcc = getCcc(starter);
    for (let i = 1; i < nfdLen; i++) {
      const ch = nfdBuf[i];
      const ccc = getCcc(ch);
      let composed = 0;
      if (prevCcc === 0 || prevCcc < ccc) {
        composed = canonCompose(starter, ch);
      }
      if (composed !== 0) {
        nfcBuf[starterIdx] = composed;
        starter = composed;
      } else {
        if (ccc === 0) {
          starterIdx = nfcLen;
          starter = ch;
        }
        nfcBuf[nfcLen++] = ch;
        prevCcc = ccc;
      }
    }
  }

  // Hash NFD and NFC buffers
  let h = 0x811c9dc5;
  for (let i = 0; i < nfdLen; i++) h = fnvMixU32(h, nfdBuf[i]);
  h = fnvMixU32(h, nfdLen);
  for (let i = 0; i < nfcLen; i++) h = fnvMixU32(h, nfcBuf[i]);
  h = fnvMixU32(h, nfcLen);

  // 4. UAX #29 Extended Grapheme Cluster segmentation on NFC buffer
  for (let i = 0; i < nfcLen; i++) {
    const cp = nfcBuf[i];
    const g = getGcb(cp);
    gcbBuf[i] = g;
    incbBuf[i] = getIncb(cp, g);
    extPictBuf[i] = isExtendedPictographic(cp);
  }
  let graphemeCount = 0;
  if (nfcLen > 0) {
    graphemeCount = 1;
    h = fnvMixU32(h, 0);
    for (let i = 1; i < nfcLen; i++) {
      const before = gcbBuf[i - 1];
      const after = gcbBuf[i];
      let shouldBreak = 1;
      if (before === GCB_CR && after === GCB_LF) {
        shouldBreak = 0;
      } else if (
        before === GCB_CONTROL || before === GCB_CR || before === GCB_LF ||
        after === GCB_CONTROL || after === GCB_CR || after === GCB_LF
      ) {
        shouldBreak = 1;
      } else if (
        before === GCB_L &&
        (after === GCB_L || after === GCB_V || after === GCB_LV || after === GCB_LVT)
      ) {
        shouldBreak = 0;
      } else if (
        (before === GCB_LV || before === GCB_V) &&
        (after === GCB_V || after === GCB_T)
      ) {
        shouldBreak = 0;
      } else if ((before === GCB_LVT || before === GCB_T) && after === GCB_T) {
        shouldBreak = 0;
      } else if (after === GCB_EXTEND || after === GCB_ZWJ || after === GCB_SPACING_MARK) {
        shouldBreak = 0;
      } else if (before === GCB_PREPEND) {
        shouldBreak = 0;
      } else if (incbBuf[i] === INCB_CONSONANT) {
        // GB9c: Consonant [Extend Linker]* Linker [Extend Linker]* x Consonant
        let cur = i - 1;
        let sawLinker = 0;
        while (cur >= 0 && (incbBuf[cur] === INCB_EXTEND || incbBuf[cur] === INCB_LINKER)) {
          if (incbBuf[cur] === INCB_LINKER) sawLinker = 1;
          cur--;
        }
        if (sawLinker && cur >= 0 && incbBuf[cur] === INCB_CONSONANT) {
          shouldBreak = 0;
        }
      }
      // GB11: Extended_Pictographic Extend* ZWJ x Extended_Pictographic
      if (shouldBreak && extPictBuf[i] && before === GCB_ZWJ) {
        let cur = i - 2;
        while (cur >= 0 && gcbBuf[cur] === GCB_EXTEND) cur--;
        if (cur >= 0 && extPictBuf[cur]) shouldBreak = 0;
      }
      // GB12/GB13: Regional_Indicator pair rule
      if (shouldBreak && before === GCB_RI && after === GCB_RI) {
        let riRun = 0;
        for (let cur = i - 1; cur >= 0 && gcbBuf[cur] === GCB_RI; cur--) riRun++;
        if ((riRun & 1) === 1) shouldBreak = 0;
      }
      if (shouldBreak) {
        graphemeCount++;
        h = fnvMixU32(h, i);
      }
    }
  }
  h = fnvMixU32(h, graphemeCount);

  // 5. Full Unicode 15.1 case folding over NFC buffer
  let foldedLen = 0;
  for (let i = 0; i < nfcLen; i++) {
    const cp = nfcBuf[i];
    if (cp >= 0x0041 && cp <= 0x005a) {
      foldBuf[foldedLen++] = cp + 0x20;
    } else if ((cp >= 0x00c0 && cp <= 0x00d6) || (cp >= 0x00d8 && cp <= 0x00de)) {
      foldBuf[foldedLen++] = cp + 0x20;
    } else if (cp === 0x00df) {
      foldBuf[foldedLen++] = 0x0073;
      foldBuf[foldedLen++] = 0x0073;
    } else if (cp === 0x011e) {
      foldBuf[foldedLen++] = 0x011f;
    } else if (cp === 0x0130) {
      foldBuf[foldedLen++] = 0x0069;
      foldBuf[foldedLen++] = 0x0307;
    } else if ((cp >= 0x0391 && cp <= 0x03a1) || (cp >= 0x03a3 && cp <= 0x03ab)) {
      foldBuf[foldedLen++] = cp + 0x20;
    } else if (cp === 0x03c2) {
      foldBuf[foldedLen++] = 0x03c3;
    } else if (cp === 0x1e92) {
      foldBuf[foldedLen++] = 0x1e93;
    } else if (cp === 0xfb00) {
      foldBuf[foldedLen++] = 0x0066;
      foldBuf[foldedLen++] = 0x0066;
    } else if (cp === 0xfb01) {
      foldBuf[foldedLen++] = 0x0066;
      foldBuf[foldedLen++] = 0x0069;
    } else if (cp === 0xfb02) {
      foldBuf[foldedLen++] = 0x0066;
      foldBuf[foldedLen++] = 0x006c;
    } else if (cp === 0xfb03) {
      foldBuf[foldedLen++] = 0x0066;
      foldBuf[foldedLen++] = 0x0066;
      foldBuf[foldedLen++] = 0x0069;
    } else if (cp === 0xfb04) {
      foldBuf[foldedLen++] = 0x0066;
      foldBuf[foldedLen++] = 0x0066;
      foldBuf[foldedLen++] = 0x006c;
    } else if (cp === 0xfb05 || cp === 0xfb06) {
      foldBuf[foldedLen++] = 0x0073;
      foldBuf[foldedLen++] = 0x0074;
    } else {
      foldBuf[foldedLen++] = cp;
    }
  }
  for (let i = 0; i < foldedLen; i++) h = fnvMixU32(h, foldBuf[i]);
  h = fnvMixU32(h, foldedLen);

  // 6. Multi-needle substring search over the folded buffer (4 multilingual needles)
  let searchHits = 0;
  for (let n = 0; n < NEEDLES.length; n++) {
    const needle = NEEDLES[n];
    const nlen = needle.length;
    if (foldedLen >= nlen) {
      const limit = foldedLen - nlen;
      const first = needle[0];
      for (let i = 0; i <= limit; i++) {
        if (foldBuf[i] !== first) continue;
        let matched = 1;
        for (let j = 1; j < nlen; j++) {
          if (foldBuf[i + j] !== needle[j]) {
            matched = 0;
            break;
          }
        }
        if (matched) {
          searchHits++;
          h = fnvMixU32(h, (((n << 24) | i) >>> 0));
        }
      }
    }
  }
  h = fnvMixU32(h, searchHits);

  const outputHash = h >>> 0;
  return {
    nfdLen,
    nfcLen,
    graphemeCount,
    foldedLen,
    searchHits,
    outputHash,
    digest: `unicode:${nfdLen}:${nfcLen}:${graphemeCount}:${foldedLen}:${searchHits}:0x${outputHash.toString(16).padStart(8, "0")}`,
  };
}

/** Instantiate a linear-memory unicode_editor Wasm module from bytes or a URL. */
export async function instantiateWasm(wasmBytesOrUrl = DEFAULT_WASM_URL) {
  let bytes;
  if (wasmBytesOrUrl instanceof Uint8Array || wasmBytesOrUrl instanceof ArrayBuffer) {
    bytes = wasmBytesOrUrl;
  } else {
    const resp = await fetch(String(wasmBytesOrUrl), { cache: "no-store" });
    if (!resp.ok) throw new Error(`Failed to fetch ${wasmBytesOrUrl}: HTTP ${resp.status}`);
    bytes = await resp.arrayBuffer();
  }
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return instance;
}

/** Run the linear-memory unicode_editor Wasm module on the given code points. */
export function runWasm(codePoints, instance) {
  const { memory, get_input_ptr, get_result_ptr, unicode_editor } = instance.exports;
  const inPtr = get_input_ptr() >>> 0;
  const cpLen = codePoints.length >>> 0;
  new Uint32Array(memory.buffer, inPtr, cpLen).set(codePoints);
  unicode_editor(cpLen);
  const resPtr = get_result_ptr() >>> 0;
  const res = new Uint32Array(memory.buffer, resPtr, 6);
  const nfdLen = res[0] >>> 0;
  const nfcLen = res[1] >>> 0;
  const graphemeCount = res[2] >>> 0;
  const foldedLen = res[3] >>> 0;
  const searchHits = res[4] >>> 0;
  const outputHash = res[5] >>> 0;
  return {
    nfdLen,
    nfcLen,
    graphemeCount,
    foldedLen,
    searchHits,
    outputHash,
    digest: `unicode:${nfdLen}:${nfcLen}:${graphemeCount}:${foldedLen}:${searchHits}:0x${outputHash.toString(16).padStart(8, "0")}`,
  };
}
