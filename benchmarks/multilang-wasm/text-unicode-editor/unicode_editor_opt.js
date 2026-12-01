// Track B JavaScript optimization for text.unicode-editor.v1:
// 1. Replaces binary-search NFD/NFC tables and multi-branch CCC, GCB, InCB,
//    Extended_Pictographic, and case-folding ladders with compact O(1) flat
//    typed lookup tables (CCC_LUT[0x0e00], DECOMP_D0/D1[0x0400], COMP_TABLE,
//    packed PROP_LUT[0x2800], FOLD1_LUT[0x0400]).
// 2. Replaces the 2-pass UAX #29 grapheme segmentation + backward GB9c/GB11/RI
//    scans with a single-pass O(1) finite state machine (zero intermediate
//    gcbBuf/incbBuf/extPictBuf writes).
// 3. Uses Horspool stride-skipping for the 4 multilingual search needles over
//    foldBuf and inlined int32 FNV-1a mixing without redundant per-byte >>> 0.
// Equivalence class: bit-identical (digest unicode:70437:63279:51988:64410:1508:0xf63237de).

export const WORKLOAD_ID = "text.unicode-editor.v1";

const S_BASE = 0xac00;
const L_BASE = 0x1100;
const V_BASE = 0x1161;
const T_BASE = 0x11a7;
const L_COUNT = 19;
const V_COUNT = 21;
const T_COUNT = 28;
const N_COUNT = V_COUNT * T_COUNT; // 588
const S_COUNT = L_COUNT * N_COUNT; // 11172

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

// Pinned Unicode 15.1 canonical 2-element decompositions (76 entries).
const CANON_DECOMP_RAW = [
  0x00c0, 0x0041, 0x0300, 0x00c1, 0x0041, 0x0301, 0x00c2, 0x0041, 0x0302,
  0x00c3, 0x0041, 0x0303, 0x00c4, 0x0041, 0x0308, 0x00c5, 0x0041, 0x030a,
  0x00c7, 0x0043, 0x0327, 0x00c8, 0x0045, 0x0300, 0x00c9, 0x0045, 0x0301,
  0x00ca, 0x0045, 0x0302, 0x00cb, 0x0045, 0x0308, 0x00cc, 0x0049, 0x0300,
  0x00cd, 0x0049, 0x0301, 0x00ce, 0x0049, 0x0302, 0x00cf, 0x0049, 0x0308,
  0x00d1, 0x004e, 0x0303, 0x00d2, 0x004f, 0x0300, 0x00d3, 0x004f, 0x0301,
  0x00d4, 0x004f, 0x0302, 0x00d5, 0x004f, 0x0303, 0x00d6, 0x004f, 0x0308,
  0x00d9, 0x0055, 0x0300, 0x00da, 0x0055, 0x0301, 0x00db, 0x0055, 0x0302,
  0x00dc, 0x0055, 0x0308, 0x00dd, 0x0059, 0x0301, 0x00e0, 0x0061, 0x0300,
  0x00e1, 0x0061, 0x0301, 0x00e2, 0x0061, 0x0302, 0x00e3, 0x0061, 0x0303,
  0x00e4, 0x0061, 0x0308, 0x00e5, 0x0061, 0x030a, 0x00e7, 0x0063, 0x0327,
  0x00e8, 0x0065, 0x0300, 0x00e9, 0x0065, 0x0301, 0x00ea, 0x0065, 0x0302,
  0x00eb, 0x0065, 0x0308, 0x00ec, 0x0069, 0x0300, 0x00ed, 0x0069, 0x0301,
  0x00ee, 0x0069, 0x0302, 0x00ef, 0x0069, 0x0308, 0x00f1, 0x006e, 0x0303,
  0x00f2, 0x006f, 0x0300, 0x00f3, 0x006f, 0x0301, 0x00f4, 0x006f, 0x0302,
  0x00f5, 0x006f, 0x0303, 0x00f6, 0x006f, 0x0308, 0x00f9, 0x0075, 0x0300,
  0x00fa, 0x0075, 0x0301, 0x00fb, 0x0075, 0x0302, 0x00fc, 0x0075, 0x0308,
  0x00fd, 0x0079, 0x0301, 0x00ff, 0x0079, 0x0308, 0x011e, 0x0047, 0x0306,
  0x011f, 0x0067, 0x0306, 0x0130, 0x0049, 0x0307, 0x0386, 0x0391, 0x0301,
  0x0388, 0x0395, 0x0301, 0x0389, 0x0397, 0x0301, 0x038a, 0x0399, 0x0301,
  0x038c, 0x039f, 0x0301, 0x038e, 0x03a5, 0x0301, 0x038f, 0x03a9, 0x0301,
  0x03aa, 0x0399, 0x0308, 0x03ab, 0x03a5, 0x0308, 0x03ac, 0x03b1, 0x0301,
  0x03ad, 0x03b5, 0x0301, 0x03ae, 0x03b7, 0x0301, 0x03af, 0x03b9, 0x0301,
  0x03ca, 0x03b9, 0x0308, 0x03cb, 0x03c5, 0x0308, 0x03cc, 0x03bf, 0x0301,
  0x03cd, 0x03c5, 0x0301, 0x03ce, 0x03c9, 0x0301, 0x1e92, 0x005a, 0x0323,
  0x1e93, 0x007a, 0x0323,
];

// Direct O(1) NFD decomposition tables for cp < 0x0400 (0 = no decomposition).
const DECOMP_D0 = new Uint16Array(0x0400);
const DECOMP_D1 = new Uint16Array(0x0400);

// Direct O(1) NFC composition table: 10 combining marks x 1024 base code points.
const COMP_MARK_IDX = new Int8Array(40).fill(-1);
const COMP_TABLE = new Uint16Array(10 * 1024);

{
  let nextMark = 0;
  for (let i = 0; i < CANON_DECOMP_RAW.length; i += 3) {
    const cp = CANON_DECOMP_RAW[i];
    const d0 = CANON_DECOMP_RAW[i + 1];
    const d1 = CANON_DECOMP_RAW[i + 2];
    if (cp < 0x0400) {
      DECOMP_D0[cp] = d0;
      DECOMP_D1[cp] = d1;
    }
    const off = d1 - 0x0300;
    let mi = COMP_MARK_IDX[off];
    if (mi < 0) {
      mi = nextMark++;
      COMP_MARK_IDX[off] = mi;
    }
    COMP_TABLE[(mi << 10) | d0] = cp;
  }
}

// Direct O(1) CCC LUT covering all non-zero entries (0x0000..0x0dff).
const CCC_LUT = new Uint8Array(0x0e00);
{
  for (let cp = 0x0300; cp <= 0x036f; cp++) {
    let c;
    if (cp <= 0x0314) c = 230;
    else if (cp === 0x0315) c = 232;
    else if (cp <= 0x0319) c = 220;
    else if (cp === 0x031a) c = 232;
    else if (cp === 0x031b) c = 216;
    else if (cp <= 0x0320) c = 220;
    else if (cp <= 0x0322) c = 202;
    else if (cp <= 0x0326) c = 220;
    else if (cp <= 0x0328) c = 202;
    else if (cp <= 0x0333) c = 220;
    else if (cp <= 0x0338) c = 1;
    else if (cp <= 0x033c) c = 220;
    else if (cp <= 0x0344) c = 230;
    else if (cp === 0x0345) c = 240;
    else if (cp <= 0x034c) c = 230;
    else if (cp <= 0x034e) c = 220;
    else if (cp === 0x034f) c = 0;
    else if (cp <= 0x0352) c = 230;
    else if (cp <= 0x0356) c = 220;
    else if (cp === 0x0357) c = 230;
    else if (cp === 0x0358) c = 232;
    else if (cp <= 0x035a) c = 220;
    else if (cp === 0x035b) c = 230;
    else if (cp === 0x035c) c = 233;
    else if (cp <= 0x035e) c = 234;
    else if (cp === 0x035f) c = 233;
    else if (cp <= 0x0361) c = 234;
    else if (cp === 0x0362) c = 233;
    else c = 230;
    CCC_LUT[cp] = c;
  }
  for (let cp = 0x05b0; cp <= 0x05bb; cp++) CCC_LUT[cp] = 10 + (cp - 0x05b0);
  CCC_LUT[0x05bc] = 21;
  CCC_LUT[0x05bd] = 22;
  CCC_LUT[0x05bf] = 23;
  CCC_LUT[0x05c1] = 24;
  CCC_LUT[0x05c2] = 25;
  CCC_LUT[0x094d] = 9;
  CCC_LUT[0x09cd] = 9;
  CCC_LUT[0x0acd] = 9;
  CCC_LUT[0x0b4d] = 9;
  CCC_LUT[0x0bcd] = 9;
  CCC_LUT[0x0c4d] = 9;
  CCC_LUT[0x0d4d] = 9;
}

// Packed UAX #29 property LUT for cp < 0x2800: bits 0..3 = gcb, bits 4..5 = incb, bit 6 = extPict.
const PROP_LUT = new Uint8Array(0x2800);
{
  function initGcb(cp) {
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
    if (cp >= 0x0900 && cp <= 0x0d7f) {
      if (
        cp === 0x0901 || cp === 0x0902 || cp === 0x093c ||
        (cp >= 0x0941 && cp <= 0x0948) || cp === 0x094d ||
        (cp >= 0x0951 && cp <= 0x0957) || cp === 0x0962 || cp === 0x0963
      ) return GCB_EXTEND;
      if (
        cp === 0x0903 || cp === 0x093b || (cp >= 0x093e && cp <= 0x0940) ||
        (cp >= 0x0949 && cp <= 0x094c) || cp === 0x094e || cp === 0x094f
      ) return GCB_SPACING_MARK;
      if (
        cp === 0x0981 || cp === 0x09bc || cp === 0x09be ||
        (cp >= 0x09c1 && cp <= 0x09c4) || cp === 0x09cd || cp === 0x09d7 ||
        cp === 0x09e2 || cp === 0x09e3
      ) return GCB_EXTEND;
      if (
        cp === 0x0982 || cp === 0x0983 || cp === 0x09bf || cp === 0x09c0 ||
        cp === 0x09c7 || cp === 0x09c8 || cp === 0x09cb || cp === 0x09cc
      ) return GCB_SPACING_MARK;
      if (cp === 0x0b82 || cp === 0x0bbe || cp === 0x0bc0 || cp === 0x0bcd || cp === 0x0bd7) {
        return GCB_EXTEND;
      }
      if (
        cp === 0x0bbf || cp === 0x0bc1 || cp === 0x0bc2 ||
        (cp >= 0x0bc6 && cp <= 0x0bc8) || (cp >= 0x0bca && cp <= 0x0bcc)
      ) return GCB_SPACING_MARK;
      if (
        cp === 0x0c00 || cp === 0x0c04 || cp === 0x0c3c ||
        (cp >= 0x0c3e && cp <= 0x0c40) || (cp >= 0x0c46 && cp <= 0x0c48) ||
        (cp >= 0x0c4a && cp <= 0x0c4d) || cp === 0x0c55 || cp === 0x0c56 ||
        cp === 0x0c62 || cp === 0x0c63
      ) return GCB_EXTEND;
      if ((cp >= 0x0c01 && cp <= 0x0c03) || (cp >= 0x0c41 && cp <= 0x0c44)) {
        return GCB_SPACING_MARK;
      }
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
    if (cp >= 0x1100 && cp <= 0x11ff) {
      if (cp <= 0x115f) return GCB_L;
      if (cp <= 0x11a7) return GCB_V;
      return GCB_T;
    }
    if (cp === 0x200c) return GCB_EXTEND;
    if (cp === 0x200d) return GCB_ZWJ;
    return GCB_OTHER;
  }
  function initIncb(cp, g) {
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
    if (cp === 0x200c || cp === 0x200d || g === GCB_EXTEND) return INCB_EXTEND;
    return INCB_NONE;
  }
  for (let cp = 0; cp < 0x2800; cp++) {
    const g = initGcb(cp);
    const ic = initIncb(cp, g);
    const ep = (cp >= 0x2600 && cp <= 0x27bf) ? 1 : 0;
    PROP_LUT[cp] = g | (ic << 4) | (ep << 6);
  }
}

function getPropHigh(cp) {
  if (cp >= S_BASE && cp < S_BASE + S_COUNT) {
    return ((cp - S_BASE) % T_COUNT) === 0 ? GCB_LV : GCB_LVT;
  }
  if (cp >= 0x1f1e6) {
    if (cp <= 0x1f1ff) return GCB_RI;
    if (cp >= 0x1f300 && cp <= 0x1f5ff) {
      if (cp >= 0x1f3fb && cp <= 0x1f3ff) return GCB_EXTEND | (INCB_EXTEND << 4);
      return 64; // extPict = 1, gcb = OTHER, incb = NONE
    }
    if (
      (cp >= 0x1f600 && cp <= 0x1f64f) ||
      (cp >= 0x1f680 && cp <= 0x1f6ff) ||
      (cp >= 0x1f900 && cp <= 0x1f9ff) ||
      (cp >= 0x1fa70 && cp <= 0x1faff)
    ) {
      return 64;
    }
    if (cp >= 0xe0100 && cp <= 0xe01ef) return GCB_EXTEND | (INCB_EXTEND << 4);
    return 0;
  }
  if (cp >= 0xa960 && cp <= 0xa97c) return GCB_L;
  if (cp >= 0xd7b0 && cp <= 0xd7c6) return GCB_V;
  if (cp >= 0xd7cb && cp <= 0xd7fb) return GCB_T;
  if (cp >= 0xfe00 && cp <= 0xfe0f) return GCB_EXTEND | (INCB_EXTEND << 4);
  return 0;
}

// Direct O(1) case-fold LUT for cp < 0x0400 (0xffff = multi-codepoint expansion).
const FOLD1_LUT = new Uint16Array(0x0400);
for (let cp = 0; cp < 0x0400; cp++) FOLD1_LUT[cp] = cp;
for (let cp = 0x0041; cp <= 0x005a; cp++) FOLD1_LUT[cp] = cp + 0x20;
for (let cp = 0x00c0; cp <= 0x00d6; cp++) FOLD1_LUT[cp] = cp + 0x20;
for (let cp = 0x00d8; cp <= 0x00de; cp++) FOLD1_LUT[cp] = cp + 0x20;
FOLD1_LUT[0x00df] = 0xffff;
FOLD1_LUT[0x011e] = 0x011f;
FOLD1_LUT[0x0130] = 0xffff;
for (let cp = 0x0391; cp <= 0x03a1; cp++) FOLD1_LUT[cp] = cp + 0x20;
for (let cp = 0x03a3; cp <= 0x03ab; cp++) FOLD1_LUT[cp] = cp + 0x20;
FOLD1_LUT[0x03c2] = 0x03c3;

function fnvMixU32(h, v) {
  h = Math.imul(h ^ (v & 0xff), 0x01000193);
  h = Math.imul(h ^ ((v >>> 8) & 0xff), 0x01000193);
  h = Math.imul(h ^ ((v >>> 16) & 0xff), 0x01000193);
  return Math.imul(h ^ (v >>> 24), 0x01000193);
}

// Horspool shift tables for needle 0 ("strasse") and needle 1 ("fiancée")
const SHIFT_N0 = new Uint8Array(128).fill(7);
SHIFT_N0[0x73] = 1; // 's' at index 5 (also 0, 4) -> last before index 6 is 5 => 6 - 5 = 1
SHIFT_N0[0x61] = 3; // 'a' at index 3 => 6 - 3 = 3
SHIFT_N0[0x72] = 4; // 'r' at index 2 => 6 - 2 = 4
SHIFT_N0[0x74] = 5; // 't' at index 1 => 6 - 1 = 5

const SHIFT_N1 = new Uint8Array(256).fill(7);
SHIFT_N1[0xe9] = 1; // 'é' at index 5
SHIFT_N1[0x63] = 2; // 'c' at index 4
SHIFT_N1[0x6e] = 3; // 'n' at index 3
SHIFT_N1[0x61] = 4; // 'a' at index 2
SHIFT_N1[0x69] = 5; // 'i' at index 1
SHIFT_N1[0x66] = 6; // 'f' at index 0

export function runUnicodeEditorOpt(codePoints) {
  const cpLen = codePoints.length >>> 0;

  // 1. Canonical NFD decomposition (O(1) table lookup)
  let nfdLen = 0;
  for (let i = 0; i < cpLen; i++) {
    const cp = codePoints[i];
    if (cp < 0x0400) {
      const d0 = DECOMP_D0[cp];
      if (d0 !== 0) {
        nfdBuf[nfdLen++] = d0;
        nfdBuf[nfdLen++] = DECOMP_D1[cp];
      } else {
        nfdBuf[nfdLen++] = cp;
      }
    } else if (cp >= S_BASE && cp < S_BASE + S_COUNT) {
      const sIdx = cp - S_BASE;
      const lIdx = (sIdx / N_COUNT) | 0;
      const rem = sIdx - lIdx * N_COUNT;
      const vIdx = (rem / T_COUNT) | 0;
      const tIdx = rem - vIdx * T_COUNT;
      nfdBuf[nfdLen++] = L_BASE + lIdx;
      nfdBuf[nfdLen++] = V_BASE + vIdx;
      if (tIdx !== 0) nfdBuf[nfdLen++] = T_BASE + tIdx;
    } else if (cp === 0x1e92) {
      nfdBuf[nfdLen++] = 0x005a;
      nfdBuf[nfdLen++] = 0x0323;
    } else if (cp === 0x1e93) {
      nfdBuf[nfdLen++] = 0x007a;
      nfdBuf[nfdLen++] = 0x0323;
    } else {
      nfdBuf[nfdLen++] = cp;
    }
  }

  // 2. Canonical Combining Class (CCC) bubble reorder (O(1) CCC_LUT)
  for (let i = 1; i < nfdLen; i++) {
    const cp = nfdBuf[i];
    const ccc = cp < 0x0e00 ? CCC_LUT[cp] : 0;
    if (ccc === 0) continue;
    let cur = i;
    while (cur > 0) {
      const prevCp = nfdBuf[cur - 1];
      const prevCcc = prevCp < 0x0e00 ? CCC_LUT[prevCp] : 0;
      if (prevCcc === 0 || prevCcc <= ccc) break;
      nfdBuf[cur - 1] = nfdBuf[cur];
      nfdBuf[cur] = prevCp;
      cur--;
    }
  }

  // 3. Canonical NFC composition + simultaneous NFD FNV hash
  let h = 0x811c9dc5 | 0;
  let nfcLen = 0;
  if (nfdLen > 0) {
    const first = nfdBuf[0];
    h = fnvMixU32(h, first);
    nfcBuf[0] = first;
    nfcLen = 1;
    let starterIdx = 0;
    let starter = first;
    let prevCcc = first < 0x0e00 ? CCC_LUT[first] : 0;

    for (let i = 1; i < nfdLen; i++) {
      const ch = nfdBuf[i];
      h = fnvMixU32(h, ch);
      const ccc = ch < 0x0e00 ? CCC_LUT[ch] : 0;
      let composed = 0;
      if (prevCcc === 0 || prevCcc < ccc) {
        if (ch >= 0x0300 && ch <= 0x0327 && starter < 0x0400) {
          const mi = COMP_MARK_IDX[ch - 0x0300];
          if (mi >= 0) composed = COMP_TABLE[(mi << 10) | starter];
        } else if (starter >= L_BASE && starter < L_BASE + L_COUNT && ch >= V_BASE && ch < V_BASE + V_COUNT) {
          composed = S_BASE + (starter - L_BASE) * N_COUNT + (ch - V_BASE) * T_COUNT;
        } else if (
          starter >= S_BASE && starter < S_BASE + S_COUNT &&
          ((starter - S_BASE) % T_COUNT) === 0 &&
          ch > T_BASE && ch < T_BASE + T_COUNT
        ) {
          composed = starter + (ch - T_BASE);
        }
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
  h = fnvMixU32(h, nfdLen);

  // Hash NFC buffer
  for (let i = 0; i < nfcLen; i++) {
    const v = nfcBuf[i];
    h = Math.imul(h ^ (v & 0xff), 0x01000193);
    h = Math.imul(h ^ ((v >>> 8) & 0xff), 0x01000193);
    h = Math.imul(h ^ ((v >>> 16) & 0xff), 0x01000193);
    h = Math.imul(h ^ (v >>> 24), 0x01000193);
  }
  h = fnvMixU32(h, nfcLen);

  // 4. Single-pass UAX #29 Extended Grapheme Cluster segmentation on NFC buffer
  let graphemeCount = 0;
  if (nfcLen > 0) {
    graphemeCount = 1;
    h = fnvMixU32(h, 0);

    const p0 = nfcBuf[0] < 0x2800 ? PROP_LUT[nfcBuf[0]] : getPropHigh(nfcBuf[0]);
    let before = p0 & 15;
    let incb0 = (p0 >>> 4) & 3;
    let ext0 = (p0 >>> 6) & 1;

    let gb9c = incb0 === INCB_CONSONANT ? 1 : 0;
    let gb11 = ext0 ? 1 : 0;
    let riRun = before === GCB_RI ? 1 : 0;

    for (let i = 1; i < nfcLen; i++) {
      const cp = nfcBuf[i];
      const prop = cp < 0x2800 ? PROP_LUT[cp] : getPropHigh(cp);
      const after = prop & 15;
      const incb = (prop >>> 4) & 3;
      const extPict = (prop >>> 6) & 1;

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
      } else if (incb === INCB_CONSONANT && gb9c === 2) {
        shouldBreak = 0;
      }

      if (shouldBreak && extPict && gb11 === 2) {
        shouldBreak = 0;
      }
      if (shouldBreak && before === GCB_RI && after === GCB_RI && (riRun & 1) === 1) {
        shouldBreak = 0;
      }

      if (shouldBreak) {
        graphemeCount++;
        h = fnvMixU32(h, i);
      }

      // Advance O(1) state trackers
      before = after;
      if (incb === INCB_CONSONANT) gb9c = 1;
      else if (incb === INCB_LINKER) gb9c = gb9c >= 1 ? 2 : 0;
      else if (incb !== INCB_EXTEND) gb9c = 0;

      if (extPict) gb11 = 1;
      else if (after === GCB_EXTEND) gb11 = gb11 === 1 ? 1 : 0;
      else if (after === GCB_ZWJ) gb11 = gb11 === 1 ? 2 : 0;
      else gb11 = 0;

      riRun = after === GCB_RI ? riRun + 1 : 0;
    }
  }
  h = fnvMixU32(h, graphemeCount);

  // 5. Full Unicode 15.1 case folding + simultaneous foldBuf FNV hash
  let foldedLen = 0;
  for (let i = 0; i < nfcLen; i++) {
    const cp = nfcBuf[i];
    if (cp < 0x0400) {
      const f = FOLD1_LUT[cp];
      if (f !== 0xffff) {
        foldBuf[foldedLen++] = f;
        h = fnvMixU32(h, f);
      } else if (cp === 0x00df) {
        foldBuf[foldedLen++] = 0x0073; h = fnvMixU32(h, 0x0073);
        foldBuf[foldedLen++] = 0x0073; h = fnvMixU32(h, 0x0073);
      } else {
        // 0x0130
        foldBuf[foldedLen++] = 0x0069; h = fnvMixU32(h, 0x0069);
        foldBuf[foldedLen++] = 0x0307; h = fnvMixU32(h, 0x0307);
      }
    } else if (cp === 0x1e92) {
      foldBuf[foldedLen++] = 0x1e93; h = fnvMixU32(h, 0x1e93);
    } else if (cp >= 0xfb00 && cp <= 0xfb06) {
      if (cp === 0xfb00) {
        foldBuf[foldedLen++] = 0x66; h = fnvMixU32(h, 0x66);
        foldBuf[foldedLen++] = 0x66; h = fnvMixU32(h, 0x66);
      } else if (cp === 0xfb01) {
        foldBuf[foldedLen++] = 0x66; h = fnvMixU32(h, 0x66);
        foldBuf[foldedLen++] = 0x69; h = fnvMixU32(h, 0x69);
      } else if (cp === 0xfb02) {
        foldBuf[foldedLen++] = 0x66; h = fnvMixU32(h, 0x66);
        foldBuf[foldedLen++] = 0x6c; h = fnvMixU32(h, 0x6c);
      } else if (cp === 0xfb03) {
        foldBuf[foldedLen++] = 0x66; h = fnvMixU32(h, 0x66);
        foldBuf[foldedLen++] = 0x66; h = fnvMixU32(h, 0x66);
        foldBuf[foldedLen++] = 0x69; h = fnvMixU32(h, 0x69);
      } else if (cp === 0xfb04) {
        foldBuf[foldedLen++] = 0x66; h = fnvMixU32(h, 0x66);
        foldBuf[foldedLen++] = 0x66; h = fnvMixU32(h, 0x66);
        foldBuf[foldedLen++] = 0x6c; h = fnvMixU32(h, 0x6c);
      } else {
        foldBuf[foldedLen++] = 0x73; h = fnvMixU32(h, 0x73);
        foldBuf[foldedLen++] = 0x74; h = fnvMixU32(h, 0x74);
      }
    } else {
      foldBuf[foldedLen++] = cp;
      h = fnvMixU32(h, cp);
    }
  }
  h = fnvMixU32(h, foldedLen);

  // 6. Horspool stride-skipping search for all 4 needles in exact order 0..3
  let searchHits = 0;

  // Needle 0: "strasse" [0x73, 0x74, 0x72, 0x61, 0x73, 0x73, 0x65]
  if (foldedLen >= 7) {
    const lim = foldedLen - 7;
    let i = 0;
    while (i <= lim) {
      const last = foldBuf[i + 6];
      if (last === 0x65) {
        if (
          foldBuf[i] === 0x73 && foldBuf[i + 1] === 0x74 && foldBuf[i + 2] === 0x72 &&
          foldBuf[i + 3] === 0x61 && foldBuf[i + 4] === 0x73 && foldBuf[i + 5] === 0x73
        ) {
          searchHits++;
          h = fnvMixU32(h, i);
        }
        i++;
      } else {
        i += last < 128 ? SHIFT_N0[last] : 7;
      }
    }
  }

  // Needle 1: "fiancée" [0x66, 0x69, 0x61, 0x6e, 0x63, 0xe9, 0x65]
  if (foldedLen >= 7) {
    const lim = foldedLen - 7;
    let i = 0;
    while (i <= lim) {
      const last = foldBuf[i + 6];
      if (last === 0x65) {
        if (
          foldBuf[i] === 0x66 && foldBuf[i + 1] === 0x69 && foldBuf[i + 2] === 0x61 &&
          foldBuf[i + 3] === 0x6e && foldBuf[i + 4] === 0x63 && foldBuf[i + 5] === 0xe9
        ) {
          searchHits++;
          h = fnvMixU32(h, (1 << 24) | i);
        }
        i++;
      } else {
        i += last < 256 ? SHIFT_N1[last] : 7;
      }
    }
  }

  // Needle 2: "σίσυφοσ" [0x03c3, 0x03af, 0x03c3, 0x03c5, 0x03c6, 0x03bf, 0x03c3]
  if (foldedLen >= 7) {
    const lim = foldedLen - 7;
    let i = 0;
    while (i <= lim) {
      const last = foldBuf[i + 6];
      if (last === 0x03c3) {
        if (
          foldBuf[i] === 0x03c3 && foldBuf[i + 1] === 0x03af && foldBuf[i + 2] === 0x03c3 &&
          foldBuf[i + 3] === 0x03c5 && foldBuf[i + 4] === 0x03c6 && foldBuf[i + 5] === 0x03bf
        ) {
          searchHits++;
          h = fnvMixU32(h, (2 << 24) | i);
          i++;
        } else {
          i += 4; // previous 0x03c3 is at index 2 => shift 6 - 2 = 4 (safe when full match failed)
        }
      } else if (last === 0x03bf) {
        i += 1;
      } else if (last === 0x03c6) {
        i += 2;
      } else if (last === 0x03c5) {
        i += 3;
      } else if (last === 0x03af) {
        i += 5;
      } else {
        i += 7;
      }
    }
  }

  // Needle 3: "한글" [0xd55c, 0xae00]
  if (foldedLen >= 2) {
    const lim = foldedLen - 2;
    let i = 0;
    while (i <= lim) {
      const last = foldBuf[i + 1];
      if (last === 0xae00) {
        if (foldBuf[i] === 0xd55c) {
          searchHits++;
          h = fnvMixU32(h, (3 << 24) | i);
        }
        i += 2; // 0xae00 !== 0xd55c so next match cannot start at i+1
      } else if (last === 0xd55c) {
        i += 1;
      } else {
        i += 2;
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
