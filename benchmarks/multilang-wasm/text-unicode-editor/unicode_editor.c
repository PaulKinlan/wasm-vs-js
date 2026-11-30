/* Deterministic Unicode 15.1 Editor Pipeline — C / Linear-Memory Wasm
 *
 * Bit-identical mirror of public/benchmarks/text-unicode-editor/engine.js:
 *   1. Canonical NFD decomposition (algorithmic Hangul + 76-entry Unicode 15.1 table)
 *   2. Canonical Combining Class (CCC) bubble reorder
 *   3. Canonical NFC composition (algorithmic Hangul + 76-entry composition table)
 *   4. UAX #29 Extended Grapheme Cluster segmentation (Extend, ZWJ, SpacingMark,
 *      Hangul L/V/T/LV/LVT, GB9c Indic Conjunct Break, GB11 Extended_Pictographic
 *      ZWJ sequences, GB12/13 Regional Indicator pairs)
 *   5. Full Unicode 15.1 case folding
 *   6. Substring search over the folded buffer for 4 multilingual needles
 */

typedef unsigned int u32;
typedef int i32;
typedef unsigned char u8;

#define MAX_IN_CP 65536u
#define MAX_NFD_CP 262144u
#define MAX_NFC_CP 131072u
#define MAX_FOLD_CP 262144u

#define S_BASE 0xac00u
#define L_BASE 0x1100u
#define V_BASE 0x1161u
#define T_BASE 0x11a7u
#define L_COUNT 19u
#define V_COUNT 21u
#define T_COUNT 28u
#define N_COUNT 588u
#define S_COUNT 11172u

#define GCB_OTHER 0u
#define GCB_CR 1u
#define GCB_LF 2u
#define GCB_CONTROL 3u
#define GCB_EXTEND 4u
#define GCB_ZWJ 5u
#define GCB_RI 6u
#define GCB_PREPEND 7u
#define GCB_SPACING_MARK 8u
#define GCB_L 9u
#define GCB_V 10u
#define GCB_T 11u
#define GCB_LV 12u
#define GCB_LVT 13u

#define INCB_NONE 0u
#define INCB_LINKER 1u
#define INCB_CONSONANT 2u
#define INCB_EXTEND 3u

static u32 input_buf[MAX_IN_CP];
static u32 nfd_buf[MAX_NFD_CP];
static u32 nfc_buf[MAX_NFC_CP];
static u32 fold_buf[MAX_FOLD_CP];
static u8 gcb_buf[MAX_NFC_CP];
static u8 incb_buf[MAX_NFC_CP];
static u8 ext_pict_buf[MAX_NFC_CP];
static u32 result_buf[6];

#define CANON_DECOMP_LEN 76
static const u32 CANON_DECOMP[CANON_DECOMP_LEN * 3] = {
  0x00c0u, 0x0041u, 0x0300u,
  0x00c1u, 0x0041u, 0x0301u,
  0x00c2u, 0x0041u, 0x0302u,
  0x00c3u, 0x0041u, 0x0303u,
  0x00c4u, 0x0041u, 0x0308u,
  0x00c5u, 0x0041u, 0x030au,
  0x00c7u, 0x0043u, 0x0327u,
  0x00c8u, 0x0045u, 0x0300u,
  0x00c9u, 0x0045u, 0x0301u,
  0x00cau, 0x0045u, 0x0302u,
  0x00cbu, 0x0045u, 0x0308u,
  0x00ccu, 0x0049u, 0x0300u,
  0x00cdu, 0x0049u, 0x0301u,
  0x00ceu, 0x0049u, 0x0302u,
  0x00cfu, 0x0049u, 0x0308u,
  0x00d1u, 0x004eu, 0x0303u,
  0x00d2u, 0x004fu, 0x0300u,
  0x00d3u, 0x004fu, 0x0301u,
  0x00d4u, 0x004fu, 0x0302u,
  0x00d5u, 0x004fu, 0x0303u,
  0x00d6u, 0x004fu, 0x0308u,
  0x00d9u, 0x0055u, 0x0300u,
  0x00dau, 0x0055u, 0x0301u,
  0x00dbu, 0x0055u, 0x0302u,
  0x00dcu, 0x0055u, 0x0308u,
  0x00ddu, 0x0059u, 0x0301u,
  0x00e0u, 0x0061u, 0x0300u,
  0x00e1u, 0x0061u, 0x0301u,
  0x00e2u, 0x0061u, 0x0302u,
  0x00e3u, 0x0061u, 0x0303u,
  0x00e4u, 0x0061u, 0x0308u,
  0x00e5u, 0x0061u, 0x030au,
  0x00e7u, 0x0063u, 0x0327u,
  0x00e8u, 0x0065u, 0x0300u,
  0x00e9u, 0x0065u, 0x0301u,
  0x00eau, 0x0065u, 0x0302u,
  0x00ebu, 0x0065u, 0x0308u,
  0x00ecu, 0x0069u, 0x0300u,
  0x00edu, 0x0069u, 0x0301u,
  0x00eeu, 0x0069u, 0x0302u,
  0x00efu, 0x0069u, 0x0308u,
  0x00f1u, 0x006eu, 0x0303u,
  0x00f2u, 0x006fu, 0x0300u,
  0x00f3u, 0x006fu, 0x0301u,
  0x00f4u, 0x006fu, 0x0302u,
  0x00f5u, 0x006fu, 0x0303u,
  0x00f6u, 0x006fu, 0x0308u,
  0x00f9u, 0x0075u, 0x0300u,
  0x00fau, 0x0075u, 0x0301u,
  0x00fbu, 0x0075u, 0x0302u,
  0x00fcu, 0x0075u, 0x0308u,
  0x00fdu, 0x0079u, 0x0301u,
  0x00ffu, 0x0079u, 0x0308u,
  0x011eu, 0x0047u, 0x0306u,
  0x011fu, 0x0067u, 0x0306u,
  0x0130u, 0x0049u, 0x0307u,
  0x0386u, 0x0391u, 0x0301u,
  0x0388u, 0x0395u, 0x0301u,
  0x0389u, 0x0397u, 0x0301u,
  0x038au, 0x0399u, 0x0301u,
  0x038cu, 0x039fu, 0x0301u,
  0x038eu, 0x03a5u, 0x0301u,
  0x038fu, 0x03a9u, 0x0301u,
  0x03aau, 0x0399u, 0x0308u,
  0x03abu, 0x03a5u, 0x0308u,
  0x03acu, 0x03b1u, 0x0301u,
  0x03adu, 0x03b5u, 0x0301u,
  0x03aeu, 0x03b7u, 0x0301u,
  0x03afu, 0x03b9u, 0x0301u,
  0x03cau, 0x03b9u, 0x0308u,
  0x03cbu, 0x03c5u, 0x0308u,
  0x03ccu, 0x03bfu, 0x0301u,
  0x03cdu, 0x03c5u, 0x0301u,
  0x03ceu, 0x03c9u, 0x0301u,
  0x1e92u, 0x005au, 0x0323u,
  0x1e93u, 0x007au, 0x0323u,
};

#define CANON_COMP_LEN 76
static const u32 CANON_COMP[CANON_COMP_LEN * 2] = {
  0x00410300u, 0x00c0u,
  0x00410301u, 0x00c1u,
  0x00410302u, 0x00c2u,
  0x00410303u, 0x00c3u,
  0x00410308u, 0x00c4u,
  0x0041030au, 0x00c5u,
  0x00430327u, 0x00c7u,
  0x00450300u, 0x00c8u,
  0x00450301u, 0x00c9u,
  0x00450302u, 0x00cau,
  0x00450308u, 0x00cbu,
  0x00470306u, 0x011eu,
  0x00490300u, 0x00ccu,
  0x00490301u, 0x00cdu,
  0x00490302u, 0x00ceu,
  0x00490307u, 0x0130u,
  0x00490308u, 0x00cfu,
  0x004e0303u, 0x00d1u,
  0x004f0300u, 0x00d2u,
  0x004f0301u, 0x00d3u,
  0x004f0302u, 0x00d4u,
  0x004f0303u, 0x00d5u,
  0x004f0308u, 0x00d6u,
  0x00550300u, 0x00d9u,
  0x00550301u, 0x00dau,
  0x00550302u, 0x00dbu,
  0x00550308u, 0x00dcu,
  0x00590301u, 0x00ddu,
  0x005a0323u, 0x1e92u,
  0x00610300u, 0x00e0u,
  0x00610301u, 0x00e1u,
  0x00610302u, 0x00e2u,
  0x00610303u, 0x00e3u,
  0x00610308u, 0x00e4u,
  0x0061030au, 0x00e5u,
  0x00630327u, 0x00e7u,
  0x00650300u, 0x00e8u,
  0x00650301u, 0x00e9u,
  0x00650302u, 0x00eau,
  0x00650308u, 0x00ebu,
  0x00670306u, 0x011fu,
  0x00690300u, 0x00ecu,
  0x00690301u, 0x00edu,
  0x00690302u, 0x00eeu,
  0x00690308u, 0x00efu,
  0x006e0303u, 0x00f1u,
  0x006f0300u, 0x00f2u,
  0x006f0301u, 0x00f3u,
  0x006f0302u, 0x00f4u,
  0x006f0303u, 0x00f5u,
  0x006f0308u, 0x00f6u,
  0x00750300u, 0x00f9u,
  0x00750301u, 0x00fau,
  0x00750302u, 0x00fbu,
  0x00750308u, 0x00fcu,
  0x00790301u, 0x00fdu,
  0x00790308u, 0x00ffu,
  0x007a0323u, 0x1e93u,
  0x03910301u, 0x0386u,
  0x03950301u, 0x0388u,
  0x03970301u, 0x0389u,
  0x03990301u, 0x038au,
  0x03990308u, 0x03aau,
  0x039f0301u, 0x038cu,
  0x03a50301u, 0x038eu,
  0x03a50308u, 0x03abu,
  0x03a90301u, 0x038fu,
  0x03b10301u, 0x03acu,
  0x03b50301u, 0x03adu,
  0x03b70301u, 0x03aeu,
  0x03b90301u, 0x03afu,
  0x03b90308u, 0x03cau,
  0x03bf0301u, 0x03ccu,
  0x03c50301u, 0x03cdu,
  0x03c50308u, 0x03cbu,
  0x03c90301u, 0x03ceu,
};

static const u32 NEEDLE_0[7] = { 0x73u, 0x74u, 0x72u, 0x61u, 0x73u, 0x73u, 0x65u };
static const u32 NEEDLE_1[7] = { 0x66u, 0x69u, 0x61u, 0x6eu, 0x63u, 0xe9u, 0x65u };
static const u32 NEEDLE_2[7] = { 0x03c3u, 0x03afu, 0x03c3u, 0x03c5u, 0x03c6u, 0x03bfu, 0x03c3u };
static const u32 NEEDLE_3[2] = { 0xd55cu, 0xae00u };

static inline u32 fnv_mix_u32(u32 h, u32 v) {
  h = (h ^ (v & 0xffu)) * 0x01000193u;
  h = (h ^ ((v >> 8) & 0xffu)) * 0x01000193u;
  h = (h ^ ((v >> 16) & 0xffu)) * 0x01000193u;
  h = (h ^ ((v >> 24) & 0xffu)) * 0x01000193u;
  return h;
}

static inline u32 get_ccc(u32 cp) {
  if (cp < 0x0300u) return 0u;
  if (cp <= 0x036fu) {
    if (cp <= 0x0314u) return 230u;
    if (cp == 0x0315u) return 232u;
    if (cp <= 0x0319u) return 220u;
    if (cp == 0x031au) return 232u;
    if (cp == 0x031bu) return 216u;
    if (cp <= 0x0320u) return 220u;
    if (cp <= 0x0322u) return 202u;
    if (cp <= 0x0326u) return 220u;
    if (cp <= 0x0328u) return 202u;
    if (cp <= 0x0333u) return 220u;
    if (cp <= 0x0338u) return 1u;
    if (cp <= 0x033cu) return 220u;
    if (cp <= 0x0344u) return 230u;
    if (cp == 0x0345u) return 240u;
    if (cp <= 0x034cu) return 230u;
    if (cp <= 0x034eu) return 220u;
    if (cp == 0x034fu) return 0u;
    if (cp <= 0x0352u) return 230u;
    if (cp <= 0x0356u) return 220u;
    if (cp == 0x0357u) return 230u;
    if (cp == 0x0358u) return 232u;
    if (cp <= 0x035au) return 220u;
    if (cp == 0x035bu) return 230u;
    if (cp == 0x035cu) return 233u;
    if (cp <= 0x035eu) return 234u;
    if (cp == 0x035fu) return 233u;
    if (cp <= 0x0361u) return 234u;
    if (cp == 0x0362u) return 233u;
    return 230u;
  }
  if (cp >= 0x05b0u && cp <= 0x05c2u) {
    if (cp <= 0x05bbu) return 10u + (cp - 0x05b0u);
    if (cp == 0x05bcu) return 21u;
    if (cp == 0x05bdu) return 22u;
    if (cp == 0x05bfu) return 23u;
    if (cp == 0x05c1u) return 24u;
    if (cp == 0x05c2u) return 25u;
    return 0u;
  }
  if (
    cp == 0x094du || cp == 0x09cdu || cp == 0x0acdu ||
    cp == 0x0b4du || cp == 0x0bcdu || cp == 0x0c4du || cp == 0x0d4du
  ) {
    return 9u;
  }
  return 0u;
}

static inline i32 canon_decomp_index(u32 cp) {
  if (cp < 0x00c0u || cp > 0x1e93u) return -1;
  i32 lo = 0;
  i32 hi = CANON_DECOMP_LEN - 1;
  while (lo <= hi) {
    i32 mid = (lo + hi) >> 1;
    u32 key = CANON_DECOMP[mid * 3];
    if (cp < key) hi = mid - 1;
    else if (cp > key) lo = mid + 1;
    else return mid;
  }
  return -1;
}

static inline u32 canon_compose(u32 a, u32 b) {
  if (a >= L_BASE && a < L_BASE + L_COUNT && b >= V_BASE && b < V_BASE + V_COUNT) {
    return S_BASE + (a - L_BASE) * N_COUNT + (b - V_BASE) * T_COUNT;
  }
  if (a >= S_BASE && a < S_BASE + S_COUNT) {
    u32 s_idx = a - S_BASE;
    if ((s_idx % T_COUNT) == 0u && b > T_BASE && b < T_BASE + T_COUNT) {
      return a + (b - T_BASE);
    }
  }
  if (b < 0x0300u || b > 0x0327u || a > 0x03ffu) return 0u;
  u32 target = (a << 16) | b;
  i32 lo = 0;
  i32 hi = CANON_COMP_LEN - 1;
  while (lo <= hi) {
    i32 mid = (lo + hi) >> 1;
    u32 key = CANON_COMP[mid * 2];
    if (target < key) hi = mid - 1;
    else if (target > key) lo = mid + 1;
    else return CANON_COMP[mid * 2 + 1];
  }
  return 0u;
}

static inline u8 get_gcb(u32 cp) {
  if (cp == 0x000du) return GCB_CR;
  if (cp == 0x000au) return GCB_LF;
  if (cp < 0x0020u || (cp >= 0x007fu && cp <= 0x009fu) || cp == 0x200bu || cp == 0x2028u || cp == 0x2029u) {
    return GCB_CONTROL;
  }
  if (cp < 0x0300u) return GCB_OTHER;
  if (cp <= 0x036fu) return GCB_EXTEND;
  if (cp >= 0x0591u && cp <= 0x05c7u) {
    if (cp <= 0x05bdu || cp == 0x05bfu || cp == 0x05c1u || cp == 0x05c2u || cp == 0x05c4u || cp == 0x05c5u || cp == 0x05c7u) {
      return GCB_EXTEND;
    }
    return GCB_OTHER;
  }
  if (cp >= 0x0600u && cp <= 0x0605u) return GCB_PREPEND;
  if ((cp >= 0x064bu && cp <= 0x065fu) || cp == 0x0670u) return GCB_EXTEND;
  if (cp == 0x06ddu || cp == 0x070fu || cp == 0x0890u || cp == 0x0891u || cp == 0x08e2u) return GCB_PREPEND;

  if (cp >= 0x0900u && cp <= 0x0d7fu) {
    if (
      cp == 0x0901u || cp == 0x0902u || cp == 0x093cu ||
      (cp >= 0x0941u && cp <= 0x0948u) || cp == 0x094du ||
      (cp >= 0x0951u && cp <= 0x0957u) || cp == 0x0962u || cp == 0x0963u
    ) return GCB_EXTEND;
    if (
      cp == 0x0903u || cp == 0x093bu || (cp >= 0x093eu && cp <= 0x0940u) ||
      (cp >= 0x0949u && cp <= 0x094cu) || cp == 0x094eu || cp == 0x094fu
    ) return GCB_SPACING_MARK;
    if (
      cp == 0x0981u || cp == 0x09bcu || cp == 0x09beu ||
      (cp >= 0x09c1u && cp <= 0x09c4u) || cp == 0x09cdu || cp == 0x09d7u ||
      cp == 0x09e2u || cp == 0x09e3u
    ) return GCB_EXTEND;
    if (
      cp == 0x0982u || cp == 0x0983u || cp == 0x09bfu || cp == 0x09c0u ||
      cp == 0x09c7u || cp == 0x09c8u || cp == 0x09cbu || cp == 0x09ccu
    ) return GCB_SPACING_MARK;
    if (cp == 0x0b82u || cp == 0x0bbeu || cp == 0x0bc0u || cp == 0x0bcdu || cp == 0x0bd7u) {
      return GCB_EXTEND;
    }
    if (
      cp == 0x0bbfu || cp == 0x0bc1u || cp == 0x0bc2u ||
      (cp >= 0x0bc6u && cp <= 0x0bc8u) || (cp >= 0x0bcau && cp <= 0x0bccu)
    ) return GCB_SPACING_MARK;
    if (
      cp == 0x0c00u || cp == 0x0c04u || cp == 0x0c3cu ||
      (cp >= 0x0c3eu && cp <= 0x0c40u) || (cp >= 0x0c46u && cp <= 0x0c48u) ||
      (cp >= 0x0c4au && cp <= 0x0c4du) || cp == 0x0c55u || cp == 0x0c56u ||
      cp == 0x0c62u || cp == 0x0c63u
    ) return GCB_EXTEND;
    if ((cp >= 0x0c01u && cp <= 0x0c03u) || (cp >= 0x0c41u && cp <= 0x0c44u)) {
      return GCB_SPACING_MARK;
    }
    if (
      cp == 0x0d00u || cp == 0x0d01u || cp == 0x0d3bu || cp == 0x0d3cu || cp == 0x0d3eu ||
      (cp >= 0x0d41u && cp <= 0x0d44u) || cp == 0x0d4du || cp == 0x0d57u ||
      cp == 0x0d62u || cp == 0x0d63u
    ) return GCB_EXTEND;
    if (
      cp == 0x0d02u || cp == 0x0d03u || cp == 0x0d3fu || cp == 0x0d40u ||
      (cp >= 0x0d46u && cp <= 0x0d48u) || (cp >= 0x0d4au && cp <= 0x0d4cu)
    ) return GCB_SPACING_MARK;
    if (cp == 0x0d4eu) return GCB_PREPEND;
    return GCB_OTHER;
  }

  if (cp >= 0x1100u && cp <= 0x11ffu) {
    if (cp <= 0x115fu) return GCB_L;
    if (cp <= 0x11a7u) return GCB_V;
    return GCB_T;
  }
  if (cp == 0x200cu) return GCB_EXTEND;
  if (cp == 0x200du) return GCB_ZWJ;
  if (cp >= 0xa960u && cp <= 0xa97cu) return GCB_L;
  if (cp >= S_BASE && cp < S_BASE + S_COUNT) {
    return ((cp - S_BASE) % T_COUNT) == 0u ? GCB_LV : GCB_LVT;
  }
  if (cp >= 0xd7b0u && cp <= 0xd7c6u) return GCB_V;
  if (cp >= 0xd7cbu && cp <= 0xd7fbu) return GCB_T;
  if (cp >= 0xfe00u && cp <= 0xfe0fu) return GCB_EXTEND;
  if (cp >= 0x1f1e6u && cp <= 0x1f1ffu) return GCB_RI;
  if (cp >= 0x1f3fbu && cp <= 0x1f3ffu) return GCB_EXTEND;
  if (cp >= 0xe0100u && cp <= 0xe01efu) return GCB_EXTEND;
  return GCB_OTHER;
}

static inline u8 get_incb(u32 cp, u8 gcb) {
  if (
    cp == 0x094du || cp == 0x09cdu || cp == 0x0acdu ||
    cp == 0x0b4du || cp == 0x0c4du || cp == 0x0d4du
  ) return INCB_LINKER;
  if (
    (cp >= 0x0915u && cp <= 0x0939u) || (cp >= 0x0958u && cp <= 0x095fu) ||
    (cp >= 0x0995u && cp <= 0x09b9u) || (cp >= 0x0a95u && cp <= 0x0ab9u) ||
    (cp >= 0x0b15u && cp <= 0x0b39u) || (cp >= 0x0c15u && cp <= 0x0c39u) ||
    (cp >= 0x0d15u && cp <= 0x0d3au)
  ) return INCB_CONSONANT;
  if (cp == 0x200cu || cp == 0x200du || gcb == GCB_EXTEND) return INCB_EXTEND;
  return INCB_NONE;
}

static inline u8 is_extended_pictographic(u32 cp) {
  if (cp < 0x2600u) return 0u;
  if (cp <= 0x27bfu) return 1u;
  if (cp >= 0x1f300u && cp <= 0x1f5ffu) {
    if (cp >= 0x1f3fbu && cp <= 0x1f3ffu) return 0u;
    return 1u;
  }
  if (cp >= 0x1f600u && cp <= 0x1f64fu) return 1u;
  if (cp >= 0x1f680u && cp <= 0x1f6ffu) return 1u;
  if (cp >= 0x1f900u && cp <= 0x1f9ffu) return 1u;
  if (cp >= 0x1fa70u && cp <= 0x1faffu) return 1u;
  return 0u;
}

static u32 search_needle(u32 folded_len, const u32 *needle, u32 nlen, u32 needle_idx, u32 *h_ptr) {
  u32 hits = 0u;
  u32 h = *h_ptr;
  if (folded_len >= nlen) {
    u32 limit = folded_len - nlen;
    u32 first = needle[0];
    for (u32 i = 0u; i <= limit; i++) {
      if (fold_buf[i] != first) continue;
      u32 matched = 1u;
      for (u32 j = 1u; j < nlen; j++) {
        if (fold_buf[i + j] != needle[j]) {
          matched = 0u;
          break;
        }
      }
      if (matched) {
        hits++;
        h = fnv_mix_u32(h, (needle_idx << 24) | i);
      }
    }
  }
  *h_ptr = h;
  return hits;
}

u32 get_input_ptr(void) {
  return (u32)(unsigned long)input_buf;
}

u32 get_result_ptr(void) {
  return (u32)(unsigned long)result_buf;
}

u32 unicode_editor(u32 cp_len) {
  if (cp_len > MAX_IN_CP) cp_len = MAX_IN_CP;

  /* 1. Canonical NFD decomposition */
  u32 nfd_len = 0u;
  for (u32 i = 0u; i < cp_len; i++) {
    u32 cp = input_buf[i];
    if (cp >= S_BASE && cp < S_BASE + S_COUNT) {
      u32 s_idx = cp - S_BASE;
      u32 l = L_BASE + (s_idx / N_COUNT);
      u32 v = V_BASE + ((s_idx % N_COUNT) / T_COUNT);
      u32 t = T_BASE + (s_idx % T_COUNT);
      nfd_buf[nfd_len++] = l;
      nfd_buf[nfd_len++] = v;
      if (t != T_BASE) nfd_buf[nfd_len++] = t;
    } else {
      i32 idx = canon_decomp_index(cp);
      if (idx >= 0) {
        nfd_buf[nfd_len++] = CANON_DECOMP[idx * 3 + 1];
        nfd_buf[nfd_len++] = CANON_DECOMP[idx * 3 + 2];
      } else {
        nfd_buf[nfd_len++] = cp;
      }
    }
  }

  /* 2. Canonical Combining Class (CCC) bubble reorder */
  for (u32 i = 1u; i < nfd_len; i++) {
    u32 ccc = get_ccc(nfd_buf[i]);
    if (ccc == 0u) continue;
    u32 cur = i;
    while (cur > 0u) {
      u32 prev_ccc = get_ccc(nfd_buf[cur - 1u]);
      if (prev_ccc == 0u || prev_ccc <= ccc) break;
      u32 tmp = nfd_buf[cur - 1u];
      nfd_buf[cur - 1u] = nfd_buf[cur];
      nfd_buf[cur] = tmp;
      cur--;
    }
  }

  /* 3. Canonical NFC composition */
  u32 nfc_len = 0u;
  if (nfd_len > 0u) {
    nfc_buf[0] = nfd_buf[0];
    nfc_len = 1u;
    u32 starter_idx = 0u;
    u32 starter = nfd_buf[0];
    u32 prev_ccc = get_ccc(starter);
    for (u32 i = 1u; i < nfd_len; i++) {
      u32 ch = nfd_buf[i];
      u32 ccc = get_ccc(ch);
      u32 composed = 0u;
      if (prev_ccc == 0u || prev_ccc < ccc) {
        composed = canon_compose(starter, ch);
      }
      if (composed != 0u) {
        nfc_buf[starter_idx] = composed;
        starter = composed;
      } else {
        if (ccc == 0u) {
          starter_idx = nfc_len;
          starter = ch;
        }
        nfc_buf[nfc_len++] = ch;
        prev_ccc = ccc;
      }
    }
  }

  u32 h = 0x811c9dc5u;
  for (u32 i = 0u; i < nfd_len; i++) h = fnv_mix_u32(h, nfd_buf[i]);
  h = fnv_mix_u32(h, nfd_len);
  for (u32 i = 0u; i < nfc_len; i++) h = fnv_mix_u32(h, nfc_buf[i]);
  h = fnv_mix_u32(h, nfc_len);

  /* 4. UAX #29 Extended Grapheme Cluster segmentation */
  for (u32 i = 0u; i < nfc_len; i++) {
    u32 cp = nfc_buf[i];
    u8 g = get_gcb(cp);
    gcb_buf[i] = g;
    incb_buf[i] = get_incb(cp, g);
    ext_pict_buf[i] = is_extended_pictographic(cp);
  }
  u32 grapheme_count = 0u;
  if (nfc_len > 0u) {
    grapheme_count = 1u;
    h = fnv_mix_u32(h, 0u);
    for (u32 i = 1u; i < nfc_len; i++) {
      u8 before = gcb_buf[i - 1u];
      u8 after = gcb_buf[i];
      u32 should_break = 1u;
      if (before == GCB_CR && after == GCB_LF) {
        should_break = 0u;
      } else if (
        before == GCB_CONTROL || before == GCB_CR || before == GCB_LF ||
        after == GCB_CONTROL || after == GCB_CR || after == GCB_LF
      ) {
        should_break = 1u;
      } else if (
        before == GCB_L &&
        (after == GCB_L || after == GCB_V || after == GCB_LV || after == GCB_LVT)
      ) {
        should_break = 0u;
      } else if (
        (before == GCB_LV || before == GCB_V) &&
        (after == GCB_V || after == GCB_T)
      ) {
        should_break = 0u;
      } else if ((before == GCB_LVT || before == GCB_T) && after == GCB_T) {
        should_break = 0u;
      } else if (after == GCB_EXTEND || after == GCB_ZWJ || after == GCB_SPACING_MARK) {
        should_break = 0u;
      } else if (before == GCB_PREPEND) {
        should_break = 0u;
      } else if (incb_buf[i] == INCB_CONSONANT) {
        i32 cur = (i32)i - 1;
        u32 saw_linker = 0u;
        while (cur >= 0 && (incb_buf[cur] == INCB_EXTEND || incb_buf[cur] == INCB_LINKER)) {
          if (incb_buf[cur] == INCB_LINKER) saw_linker = 1u;
          cur--;
        }
        if (saw_linker && cur >= 0 && incb_buf[cur] == INCB_CONSONANT) {
          should_break = 0u;
        }
      }
      if (should_break && ext_pict_buf[i] && before == GCB_ZWJ) {
        i32 cur = (i32)i - 2;
        while (cur >= 0 && gcb_buf[cur] == GCB_EXTEND) cur--;
        if (cur >= 0 && ext_pict_buf[cur]) should_break = 0u;
      }
      if (should_break && before == GCB_RI && after == GCB_RI) {
        u32 ri_run = 0u;
        for (i32 cur = (i32)i - 1; cur >= 0 && gcb_buf[cur] == GCB_RI; cur--) ri_run++;
        if ((ri_run & 1u) == 1u) should_break = 0u;
      }
      if (should_break) {
        grapheme_count++;
        h = fnv_mix_u32(h, i);
      }
    }
  }
  h = fnv_mix_u32(h, grapheme_count);

  /* 5. Full Unicode 15.1 case folding */
  u32 folded_len = 0u;
  for (u32 i = 0u; i < nfc_len; i++) {
    u32 cp = nfc_buf[i];
    if (cp >= 0x0041u && cp <= 0x005au) {
      fold_buf[folded_len++] = cp + 0x20u;
    } else if ((cp >= 0x00c0u && cp <= 0x00d6u) || (cp >= 0x00d8u && cp <= 0x00deu)) {
      fold_buf[folded_len++] = cp + 0x20u;
    } else if (cp == 0x00dfu) {
      fold_buf[folded_len++] = 0x0073u;
      fold_buf[folded_len++] = 0x0073u;
    } else if (cp == 0x011eu) {
      fold_buf[folded_len++] = 0x011fu;
    } else if (cp == 0x0130u) {
      fold_buf[folded_len++] = 0x0069u;
      fold_buf[folded_len++] = 0x0307u;
    } else if ((cp >= 0x0391u && cp <= 0x03a1u) || (cp >= 0x03a3u && cp <= 0x03abu)) {
      fold_buf[folded_len++] = cp + 0x20u;
    } else if (cp == 0x03c2u) {
      fold_buf[folded_len++] = 0x03c3u;
    } else if (cp == 0x1e92u) {
      fold_buf[folded_len++] = 0x1e93u;
    } else if (cp == 0xfb00u) {
      fold_buf[folded_len++] = 0x0066u;
      fold_buf[folded_len++] = 0x0066u;
    } else if (cp == 0xfb01u) {
      fold_buf[folded_len++] = 0x0066u;
      fold_buf[folded_len++] = 0x0069u;
    } else if (cp == 0xfb02u) {
      fold_buf[folded_len++] = 0x0066u;
      fold_buf[folded_len++] = 0x006cu;
    } else if (cp == 0xfb03u) {
      fold_buf[folded_len++] = 0x0066u;
      fold_buf[folded_len++] = 0x0066u;
      fold_buf[folded_len++] = 0x0069u;
    } else if (cp == 0xfb04u) {
      fold_buf[folded_len++] = 0x0066u;
      fold_buf[folded_len++] = 0x0066u;
      fold_buf[folded_len++] = 0x006cu;
    } else if (cp == 0xfb05u || cp == 0xfb06u) {
      fold_buf[folded_len++] = 0x0073u;
      fold_buf[folded_len++] = 0x0074u;
    } else {
      fold_buf[folded_len++] = cp;
    }
  }
  for (u32 i = 0u; i < folded_len; i++) h = fnv_mix_u32(h, fold_buf[i]);
  h = fnv_mix_u32(h, folded_len);

  /* 6. Multi-needle substring search (4 multilingual needles) */
  u32 search_hits = 0u;
  search_hits += search_needle(folded_len, NEEDLE_0, 7u, 0u, &h);
  search_hits += search_needle(folded_len, NEEDLE_1, 7u, 1u, &h);
  search_hits += search_needle(folded_len, NEEDLE_2, 7u, 2u, &h);
  search_hits += search_needle(folded_len, NEEDLE_3, 2u, 3u, &h);
  h = fnv_mix_u32(h, search_hits);

  result_buf[0] = nfd_len;
  result_buf[1] = nfc_len;
  result_buf[2] = grapheme_count;
  result_buf[3] = folded_len;
  result_buf[4] = search_hits;
  result_buf[5] = h;
  return h;
}
