#include <stdint.h>

// Multi-format binary image decode batch kernel (C++ / wasm32).
// Identical pure-integer algorithm to image_decode_batch.c.

namespace {

constexpr uint32_t BATCH_MAGIC = 0x31474d49u;
constexpr uint32_t FORMAT_PNG = 1u;
constexpr uint32_t FORMAT_QOI = 2u;
constexpr uint32_t FORMAT_JBLK = 3u;

constexpr uint32_t MAX_INPUT_BYTES = 2097152u;
constexpr uint32_t MAX_IDAT_BYTES = 73728u;
constexpr uint32_t MAX_INFLATE_BYTES = 73728u;
constexpr uint32_t MAX_RGBA_BYTES = 65536u;

uint8_t INPUT_BUF[MAX_INPUT_BYTES];
uint8_t IDAT_BUF[MAX_IDAT_BYTES];
uint8_t INFLATE_BUF[MAX_INFLATE_BYTES];
uint8_t RGBA_BUF[MAX_RGBA_BYTES];
uint32_t RESULT_BUF[4];

constexpr uint32_t CRC32_TABLE[256] = {
  0x00000000u, 0x77073096u, 0xee0e612cu, 0x990951bau, 0x076dc419u, 0x706af48fu, 0xe963a535u, 0x9e6495a3u,
  0x0edb8832u, 0x79dcb8a4u, 0xe0d5e91eu, 0x97d2d988u, 0x09b64c2bu, 0x7eb17cbdu, 0xe7b82d07u, 0x90bf1d91u,
  0x1db71064u, 0x6ab020f2u, 0xf3b97148u, 0x84be41deu, 0x1adad47du, 0x6ddde4ebu, 0xf4d4b551u, 0x83d385c7u,
  0x136c9856u, 0x646ba8c0u, 0xfd62f97au, 0x8a65c9ecu, 0x14015c4fu, 0x63066cd9u, 0xfa0f3d63u, 0x8d080df5u,
  0x3b6e20c8u, 0x4c69105eu, 0xd56041e4u, 0xa2677172u, 0x3c03e4d1u, 0x4b04d447u, 0xd20d85fdu, 0xa50ab56bu,
  0x35b5a8fau, 0x42b2986cu, 0xdbbbc9d6u, 0xacbcf940u, 0x32d86ce3u, 0x45df5c75u, 0xdcd60dcfu, 0xabd13d59u,
  0x26d930acu, 0x51de003au, 0xc8d75180u, 0xbfd06116u, 0x21b4f4b5u, 0x56b3c423u, 0xcfba9599u, 0xb8bda50fu,
  0x2802b89eu, 0x5f058808u, 0xc60cd9b2u, 0xb10be924u, 0x2f6f7c87u, 0x58684c11u, 0xc1611dabu, 0xb6662d3du,
  0x76dc4190u, 0x01db7106u, 0x98d220bcu, 0xefd5102au, 0x71b18589u, 0x06b6b51fu, 0x9fbfe4a5u, 0xe8b8d433u,
  0x7807c9a2u, 0x0f00f934u, 0x9609a88eu, 0xe10e9818u, 0x7f6a0dbbu, 0x086d3d2du, 0x91646c97u, 0xe6635c01u,
  0x6b6b51f4u, 0x1c6c6162u, 0x856530d8u, 0xf262004eu, 0x6c0695edu, 0x1b01a57bu, 0x8208f4c1u, 0xf50fc457u,
  0x65b0d9c6u, 0x12b7e950u, 0x8bbeb8eau, 0xfcb9887cu, 0x62dd1ddfu, 0x15da2d49u, 0x8cd37cf3u, 0xfbd44c65u,
  0x4db26158u, 0x3ab551ceu, 0xa3bc0074u, 0xd4bb30e2u, 0x4adfa541u, 0x3dd895d7u, 0xa4d1c46du, 0xd3d6f4fbu,
  0x4369e96au, 0x346ed9fcu, 0xad678846u, 0xda60b8d0u, 0x44042d73u, 0x33031de5u, 0xaa0a4c5fu, 0xdd0d7cc9u,
  0x5005713cu, 0x270241aau, 0xbe0b1010u, 0xc90c2086u, 0x5768b525u, 0x206f85b3u, 0xb966d409u, 0xce61e49fu,
  0x5edef90eu, 0x29d9c998u, 0xb0d09822u, 0xc7d7a8b4u, 0x59b33d17u, 0x2eb40d81u, 0xb7bd5c3bu, 0xc0ba6cadu,
  0xedb88320u, 0x9abfb3b6u, 0x03b6e20cu, 0x74b1d29au, 0xead54739u, 0x9dd277afu, 0x04db2615u, 0x73dc1683u,
  0xe3630b12u, 0x94643b84u, 0x0d6d6a3eu, 0x7a6a5aa8u, 0xe40ecf0bu, 0x9309ff9du, 0x0a00ae27u, 0x7d079eb1u,
  0xf00f9344u, 0x8708a3d2u, 0x1e01f268u, 0x6906c2feu, 0xf762575du, 0x806567cbu, 0x196c3671u, 0x6e6b06e7u,
  0xfed41b76u, 0x89d32be0u, 0x10da7a5au, 0x67dd4accu, 0xf9b9df6fu, 0x8ebeeff9u, 0x17b7be43u, 0x60b08ed5u,
  0xd6d6a3e8u, 0xa1d1937eu, 0x38d8c2c4u, 0x4fdff252u, 0xd1bb67f1u, 0xa6bc5767u, 0x3fb506ddu, 0x48b2364bu,
  0xd80d2bdau, 0xaf0a1b4cu, 0x36034af6u, 0x41047a60u, 0xdf60efc3u, 0xa867df55u, 0x316e8eefu, 0x4669be79u,
  0xcb61b38cu, 0xbc66831au, 0x256fd2a0u, 0x5268e236u, 0xcc0c7795u, 0xbb0b4703u, 0x220216b9u, 0x5505262fu,
  0xc5ba3bbeu, 0xb2bd0b28u, 0x2bb45a92u, 0x5cb36a04u, 0xc2d7ffa7u, 0xb5d0cf31u, 0x2cd99e8bu, 0x5bdeae1du,
  0x9b64c2b0u, 0xec63f226u, 0x756aa39cu, 0x026d930au, 0x9c0906a9u, 0xeb0e363fu, 0x72076785u, 0x05005713u,
  0x95bf4a82u, 0xe2b87a14u, 0x7bb12baeu, 0x0cb61b38u, 0x92d28e9bu, 0xe5d5be0du, 0x7cdcefb7u, 0x0bdbdf21u,
  0x86d3d2d4u, 0xf1d4e242u, 0x68ddb3f8u, 0x1fda836eu, 0x81be16cdu, 0xf6b9265bu, 0x6fb077e1u, 0x18b74777u,
  0x88085ae6u, 0xff0f6a70u, 0x66063bcau, 0x11010b5cu, 0x8f659effu, 0xf862ae69u, 0x616bffd3u, 0x166ccf45u,
  0xa00ae278u, 0xd70dd2eeu, 0x4e048354u, 0x3903b3c2u, 0xa7672661u, 0xd06016f7u, 0x4969474du, 0x3e6e77dbu,
  0xaed16a4au, 0xd9d65adcu, 0x40df0b66u, 0x37d83bf0u, 0xa9bcae53u, 0xdebb9ec5u, 0x47b2cf7fu, 0x30b5ffe9u,
  0xbdbdf21cu, 0xcabac28au, 0x53b39330u, 0x24b4a3a6u, 0xbad03605u, 0xcdd70693u, 0x54de5729u, 0x23d967bfu,
  0xb3667a2eu, 0xc4614ab8u, 0x5d681b02u, 0x2a6f2b94u, 0xb40bbe37u, 0xc30c8ea1u, 0x5a05df1bu, 0x2d02ef8du,
};

constexpr uint16_t LEN_BASE[29] = {
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
};
constexpr uint8_t LEN_EXTRA[29] = {
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
};
constexpr uint16_t DIST_BASE[30] = {
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289,
  16385, 24577,
};
constexpr uint8_t DIST_EXTRA[30] = {
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
};

constexpr uint8_t ZIGZAG[64] = {
  0, 1, 8, 16, 9, 2, 3, 10,
  17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34,
  27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63,
};

constexpr int32_t COS_Q12[64] = {
  1448, 1448, 1448, 1448, 1448, 1448, 1448, 1448,
  2009, 1703, 1138, 400, -400, -1138, -1703, -2009,
  1892, 784, -784, -1892, -1892, -784, 784, 1892,
  1703, -400, -2009, -1138, 1138, 2009, 400, -1703,
  1448, -1448, -1448, 1448, 1448, -1448, -1448, 1448,
  1138, -2009, 400, 1703, -1703, -400, 2009, -1138,
  784, -1892, 1892, -784, -784, 1892, -1892, 784,
  400, -1138, 1703, -2009, 2009, -1703, 1138, -400,
};

inline uint32_t read_u32_be(const uint8_t *buf, uint32_t off) {
  return (static_cast<uint32_t>(buf[off]) << 24) |
         (static_cast<uint32_t>(buf[off + 1]) << 16) |
         (static_cast<uint32_t>(buf[off + 2]) << 8) |
         static_cast<uint32_t>(buf[off + 3]);
}

inline uint32_t read_u32_le(const uint8_t *buf, uint32_t off) {
  return static_cast<uint32_t>(buf[off]) |
         (static_cast<uint32_t>(buf[off + 1]) << 8) |
         (static_cast<uint32_t>(buf[off + 2]) << 16) |
         (static_cast<uint32_t>(buf[off + 3]) << 24);
}

uint32_t calc_crc32(const uint8_t *buf, uint32_t start, uint32_t len) {
  uint32_t crc = 0xffffffffu;
  uint32_t end = start + len;
  for (uint32_t i = start; i < end; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xffu] ^ (crc >> 8);
  }
  return crc ^ 0xffffffffu;
}

uint32_t calc_adler32(const uint8_t *buf, uint32_t len) {
  uint32_t s1 = 1u;
  uint32_t s2 = 0u;
  uint32_t i = 0u;
  while (i < len) {
    uint32_t chunk_end = i + 5552u;
    if (chunk_end > len) chunk_end = len;
    while (i < chunk_end) {
      s1 += buf[i++];
      s2 += s1;
    }
    s1 %= 65521u;
    s2 %= 65521u;
  }
  return (s2 << 16) | s1;
}

inline uint8_t paeth_predictor(int32_t a, int32_t b, int32_t c) {
  int32_t p = a + b - c;
  int32_t pa = p - a;
  if (pa < 0) pa = -pa;
  int32_t pb = p - b;
  if (pb < 0) pb = -pb;
  int32_t pc = p - c;
  if (pc < 0) pc = -pc;
  if (pa <= pb && pa <= pc) return static_cast<uint8_t>(a);
  if (pb <= pc) return static_cast<uint8_t>(b);
  return static_cast<uint8_t>(c);
}

inline uint8_t clamp255(int32_t v) {
  if (v < 0) return 0u;
  if (v > 255) return 255u;
  return static_cast<uint8_t>(v);
}

struct BitReader {
  const uint8_t *src;
  uint32_t pos;
  uint32_t bitbuf;
  uint32_t bitcnt;

  inline uint32_t read_bits(uint32_t n) {
    while (bitcnt < n) {
      bitbuf |= static_cast<uint32_t>(src[pos++]) << bitcnt;
      bitcnt += 8u;
    }
    uint32_t val = bitbuf & ((1u << n) - 1u);
    bitbuf >>= n;
    bitcnt -= n;
    return val;
  }

  inline uint32_t read_bit() {
    if (bitcnt == 0u) {
      bitbuf = static_cast<uint32_t>(src[pos++]);
      bitcnt = 8u;
    }
    uint32_t b = bitbuf & 1u;
    bitbuf >>= 1;
    bitcnt--;
    return b;
  }
};

int32_t decode_png(const uint8_t *src, uint32_t base_off, uint32_t byte_len,
                   uint32_t expected_w, uint32_t expected_h, uint8_t *out_rgba) {
  if (byte_len < 33u) return -1;
  if (src[base_off] != 137u || src[base_off + 1] != 80u || src[base_off + 2] != 78u ||
      src[base_off + 3] != 71u || src[base_off + 4] != 13u || src[base_off + 5] != 10u ||
      src[base_off + 6] != 26u || src[base_off + 7] != 10u) {
    return -2;
  }

  uint32_t cursor = base_off + 8u;
  uint32_t end = base_off + byte_len;
  uint32_t idat_len = 0u;
  uint32_t width = 0u;
  uint32_t height = 0u;
  bool seen_ihdr = false;
  bool seen_iend = false;

  while (cursor + 12u <= end) {
    uint32_t chunk_len = read_u32_be(src, cursor);
    uint32_t type = read_u32_be(src, cursor + 4u);
    uint32_t data_off = cursor + 8u;
    if (data_off + chunk_len + 4u > end) return -3;

    uint32_t expected_crc = read_u32_be(src, data_off + chunk_len);
    uint32_t actual_crc = calc_crc32(src, cursor + 4u, 4u + chunk_len);
    if (actual_crc != expected_crc) return -4;

    if (type == 0x49484452u) {
      if (chunk_len != 13u) return -5;
      width = read_u32_be(src, data_off);
      height = read_u32_be(src, data_off + 4u);
      if (width != expected_w || height != expected_h ||
          src[data_off + 8u] != 8u || src[data_off + 9u] != 6u) {
        return -6;
      }
      seen_ihdr = true;
    } else if (type == 0x49444154u) {
      if (idat_len + chunk_len > MAX_IDAT_BYTES) return -7;
      for (uint32_t k = 0u; k < chunk_len; k++) {
        IDAT_BUF[idat_len + k] = src[data_off + k];
      }
      idat_len += chunk_len;
    } else if (type == 0x49454e44u) {
      seen_iend = true;
      break;
    }
    cursor = data_off + chunk_len + 4u;
  }

  if (!seen_ihdr || !seen_iend || idat_len < 6u) return -8;

  uint32_t cmf = IDAT_BUF[0];
  uint32_t flg = IDAT_BUF[1];
  if ((cmf & 0x0fu) != 8u || ((cmf * 256u + flg) % 31u) != 0u) return -9;

  BitReader br{IDAT_BUF, 2u, 0u, 0u};
  uint32_t z_end = idat_len - 4u;
  uint32_t out_pos = 0u;
  uint32_t expected_raw = height * (1u + width * 4u);

  uint32_t bfinal = 0u;
  while (!bfinal) {
    bfinal = br.read_bits(1u);
    uint32_t btype = br.read_bits(2u);
    if (btype == 0u) {
      br.pos -= (br.bitcnt >> 3);
      br.bitbuf = 0u;
      br.bitcnt = 0u;
      if (br.pos + 4u > z_end) return -10;
      uint32_t len = static_cast<uint32_t>(IDAT_BUF[br.pos]) |
                     (static_cast<uint32_t>(IDAT_BUF[br.pos + 1u]) << 8);
      uint32_t nlen = static_cast<uint32_t>(IDAT_BUF[br.pos + 2u]) |
                      (static_cast<uint32_t>(IDAT_BUF[br.pos + 3u]) << 8);
      br.pos += 4u;
      if (((len ^ nlen) & 0xffffu) != 0xffffu) return -11;
      if (br.pos + len > z_end || out_pos + len > MAX_INFLATE_BYTES) return -12;
      for (uint32_t k = 0u; k < len; k++) {
        INFLATE_BUF[out_pos++] = IDAT_BUF[br.pos++];
      }
    } else if (btype == 1u) {
      for (;;) {
        uint32_t v = 0u;
        for (uint32_t b = 0u; b < 7u; b++) v = (v << 1) | br.read_bit();
        uint32_t sym;
        if (v <= 23u) {
          sym = 256u + v;
        } else {
          v = (v << 1) | br.read_bit();
          if (v <= 191u) {
            sym = v - 48u;
          } else if (v <= 199u) {
            sym = 280u + (v - 192u);
          } else {
            v = (v << 1) | br.read_bit();
            sym = 144u + (v - 400u);
          }
        }
        if (sym < 256u) {
          INFLATE_BUF[out_pos++] = static_cast<uint8_t>(sym);
        } else if (sym == 256u) {
          break;
        } else {
          uint32_t lc = sym - 257u;
          uint32_t length = static_cast<uint32_t>(LEN_BASE[lc]);
          if (LEN_EXTRA[lc] > 0u) length += br.read_bits(LEN_EXTRA[lc]);
          uint32_t dc = 0u;
          for (uint32_t b = 0u; b < 5u; b++) dc = (dc << 1) | br.read_bit();
          uint32_t dist = static_cast<uint32_t>(DIST_BASE[dc]);
          if (DIST_EXTRA[dc] > 0u) dist += br.read_bits(DIST_EXTRA[dc]);
          for (uint32_t k = 0u; k < length; k++) {
            INFLATE_BUF[out_pos] = INFLATE_BUF[out_pos - dist];
            out_pos++;
          }
        }
      }
    } else {
      return -13;
    }
  }

  if (out_pos != expected_raw) return -14;
  uint32_t expected_adler = read_u32_be(IDAT_BUF, idat_len - 4u);
  if (calc_adler32(INFLATE_BUF, out_pos) != expected_adler) return -15;

  uint32_t stride = width * 4u;
  for (uint32_t y = 0u; y < height; y++) {
    uint32_t raw_row = y * (1u + stride);
    uint8_t filter_type = INFLATE_BUF[raw_row];
    uint32_t out_row = y * stride;
    uint32_t prev_row = (y - 1u) * stride;

    if (filter_type == 0u) {
      for (uint32_t x = 0u; x < stride; x++) {
        out_rgba[out_row + x] = INFLATE_BUF[raw_row + 1u + x];
      }
    } else if (filter_type == 1u) {
      for (uint32_t x = 0u; x < stride; x++) {
        uint8_t a = x >= 4u ? out_rgba[out_row + x - 4u] : 0u;
        out_rgba[out_row + x] = static_cast<uint8_t>(INFLATE_BUF[raw_row + 1u + x] + a);
      }
    } else if (filter_type == 2u) {
      for (uint32_t x = 0u; x < stride; x++) {
        uint8_t b = y > 0u ? out_rgba[prev_row + x] : 0u;
        out_rgba[out_row + x] = static_cast<uint8_t>(INFLATE_BUF[raw_row + 1u + x] + b);
      }
    } else if (filter_type == 3u) {
      for (uint32_t x = 0u; x < stride; x++) {
        uint32_t a = x >= 4u ? static_cast<uint32_t>(out_rgba[out_row + x - 4u]) : 0u;
        uint32_t b = y > 0u ? static_cast<uint32_t>(out_rgba[prev_row + x]) : 0u;
        out_rgba[out_row + x] =
            static_cast<uint8_t>(INFLATE_BUF[raw_row + 1u + x] + ((a + b) >> 1));
      }
    } else if (filter_type == 4u) {
      for (uint32_t x = 0u; x < stride; x++) {
        int32_t a = x >= 4u ? static_cast<int32_t>(out_rgba[out_row + x - 4u]) : 0;
        int32_t b = y > 0u ? static_cast<int32_t>(out_rgba[prev_row + x]) : 0;
        int32_t c = (x >= 4u && y > 0u) ? static_cast<int32_t>(out_rgba[prev_row + x - 4u]) : 0;
        out_rgba[out_row + x] =
            static_cast<uint8_t>(INFLATE_BUF[raw_row + 1u + x] + paeth_predictor(a, b, c));
      }
    } else {
      return -16;
    }
  }
  return 0;
}

int32_t decode_qoi(const uint8_t *src, uint32_t base_off, uint32_t byte_len,
                   uint32_t expected_w, uint32_t expected_h, uint8_t *out_rgba) {
  if (byte_len < 22u) return -1;
  if (src[base_off] != 0x71u || src[base_off + 1] != 0x6fu ||
      src[base_off + 2] != 0x69u || src[base_off + 3] != 0x66u) {
    return -2;
  }
  uint32_t width = read_u32_be(src, base_off + 4u);
  uint32_t height = read_u32_be(src, base_off + 8u);
  if (width != expected_w || height != expected_h) return -3;

  uint8_t index_r[64] = {};
  uint8_t index_g[64] = {};
  uint8_t index_b[64] = {};
  uint8_t index_a[64] = {};

  uint8_t r = 0u, g = 0u, b = 0u, a = 255u;
  uint32_t run = 0u;
  uint32_t p = base_off + 14u;
  uint32_t end = base_off + byte_len - 8u;
  uint32_t pixel_count = width * height;

  for (uint32_t i = 0u; i < pixel_count; i++) {
    if (run > 0u) {
      run--;
    } else if (p < end) {
      uint8_t b1 = src[p++];
      if (b1 == 0xfeu) {
        r = src[p++];
        g = src[p++];
        b = src[p++];
      } else if (b1 == 0xffu) {
        r = src[p++];
        g = src[p++];
        b = src[p++];
        a = src[p++];
      } else {
        uint8_t tag = b1 & 0xc0u;
        if (tag == 0x00u) {
          r = index_r[b1];
          g = index_g[b1];
          b = index_b[b1];
          a = index_a[b1];
        } else if (tag == 0x40u) {
          r = static_cast<uint8_t>(r + ((b1 >> 4) & 3u) - 2u);
          g = static_cast<uint8_t>(g + ((b1 >> 2) & 3u) - 2u);
          b = static_cast<uint8_t>(b + (b1 & 3u) - 2u);
        } else if (tag == 0x80u) {
          uint8_t b2 = src[p++];
          int32_t vg = static_cast<int32_t>(b1 & 0x3fu) - 32;
          r = static_cast<uint8_t>(static_cast<int32_t>(r) + vg - 8 + static_cast<int32_t>((b2 >> 4) & 0x0fu));
          g = static_cast<uint8_t>(static_cast<int32_t>(g) + vg);
          b = static_cast<uint8_t>(static_cast<int32_t>(b) + vg - 8 + static_cast<int32_t>(b2 & 0x0fu));
        } else {
          run = static_cast<uint32_t>(b1 & 0x3fu);
        }
      }
      uint32_t idx = (static_cast<uint32_t>(r) * 3u + static_cast<uint32_t>(g) * 5u +
                      static_cast<uint32_t>(b) * 7u + static_cast<uint32_t>(a) * 11u) & 63u;
      index_r[idx] = r;
      index_g[idx] = g;
      index_b[idx] = b;
      index_a[idx] = a;
    }
    uint32_t off = i * 4u;
    out_rgba[off] = r;
    out_rgba[off + 1u] = g;
    out_rgba[off + 2u] = b;
    out_rgba[off + 3u] = a;
  }
  return 0;
}

void idct8x8_to_plane(const int32_t *block, uint8_t *out_plane) {
  int32_t tmp[64];
  for (uint32_t y = 0u; y < 8u; y++) {
    uint32_t r_off = y * 8u;
    for (uint32_t x = 0u; x < 8u; x++) {
      int32_t sum = 0;
      for (uint32_t u = 0u; u < 8u; u++) {
        sum += block[r_off + u] * COS_Q12[u * 8u + x];
      }
      tmp[r_off + x] = (sum + 2048) >> 12;
    }
  }
  for (uint32_t x = 0u; x < 8u; x++) {
    for (uint32_t y = 0u; y < 8u; y++) {
      int32_t sum = 0;
      for (uint32_t v = 0u; v < 8u; v++) {
        sum += tmp[v * 8u + x] * COS_Q12[v * 8u + y];
      }
      int32_t val = ((sum + 2048) >> 12) + 128;
      out_plane[y * 8u + x] = clamp255(val);
    }
  }
}

int32_t decode_jblk(const uint8_t *src, uint32_t base_off, uint32_t byte_len,
                    uint32_t expected_w, uint32_t expected_h, uint8_t *out_rgba) {
  if (byte_len < 136u) return -1;
  if (src[base_off] != 0x4au || src[base_off + 1] != 0x42u ||
      src[base_off + 2] != 0x4cu || src[base_off + 3] != 0x4bu) {
    return -2;
  }
  uint32_t width = static_cast<uint32_t>(src[base_off + 4u]) |
                   (static_cast<uint32_t>(src[base_off + 5u]) << 8);
  uint32_t height = static_cast<uint32_t>(src[base_off + 6u]) |
                    (static_cast<uint32_t>(src[base_off + 7u]) << 8);
  if (width != expected_w || height != expected_h) return -3;

  const uint8_t *qt_y = src + base_off + 8u;
  const uint8_t *qt_c = src + base_off + 72u;
  uint32_t pos = base_off + 136u;
  uint32_t end = base_off + byte_len;
  uint32_t bw = width >> 3;
  uint32_t bh = height >> 3;

  int32_t prev_dc[3] = {0, 0, 0};
  int32_t block[64];
  uint8_t plane_y[64];
  uint8_t plane_cb[64];
  uint8_t plane_cr[64];
  uint8_t *planes[3] = {plane_y, plane_cb, plane_cr};

  for (uint32_t by = 0u; by < bh; by++) {
    for (uint32_t bx = 0u; bx < bw; bx++) {
      for (uint32_t p = 0u; p < 3u; p++) {
        for (uint32_t i = 0u; i < 64u; i++) block[i] = 0;
        if (pos + 2u > end) return -4;
        uint16_t dc_raw = static_cast<uint16_t>(
            static_cast<uint32_t>(src[pos]) | (static_cast<uint32_t>(src[pos + 1u]) << 8));
        int32_t dc_delta = static_cast<int32_t>(static_cast<int16_t>(dc_raw));
        pos += 2u;

        prev_dc[p] += dc_delta;
        const uint8_t *qt = (p == 0u) ? qt_y : qt_c;
        block[0] = prev_dc[p] * static_cast<int32_t>(qt[0]);

        uint32_t k = 1u;
        while (k < 64u) {
          if (pos >= end) return -5;
          uint8_t tag = src[pos++];
          if (tag == 0x00u) break;
          if (tag == 0xf0u) {
            k += 16u;
            continue;
          }
          uint32_t run = static_cast<uint32_t>((tag >> 4) & 0x0fu);
          uint32_t vlen = static_cast<uint32_t>(tag & 0x0fu);
          k += run;
          if (k >= 64u) return -6;
          int32_t coeff;
          if (vlen == 1u) {
            coeff = static_cast<int32_t>(static_cast<int8_t>(src[pos++]));
          } else {
            uint16_t raw = static_cast<uint16_t>(
                static_cast<uint32_t>(src[pos]) | (static_cast<uint32_t>(src[pos + 1u]) << 8));
            coeff = static_cast<int32_t>(static_cast<int16_t>(raw));
            pos += 2u;
          }
          uint32_t idx = static_cast<uint32_t>(ZIGZAG[k]);
          block[idx] = coeff * static_cast<int32_t>(qt[idx]);
          k++;
        }

        idct8x8_to_plane(block, planes[p]);
      }

      for (uint32_t y = 0u; y < 8u; y++) {
        uint32_t dst_row = ((by * 8u + y) * width + bx * 8u) * 4u;
        uint32_t p_row = y * 8u;
        for (uint32_t x = 0u; x < 8u; x++) {
          int32_t yv = static_cast<int32_t>(plane_y[p_row + x]);
          int32_t cb = static_cast<int32_t>(plane_cb[p_row + x]) - 128;
          int32_t cr = static_cast<int32_t>(plane_cr[p_row + x]) - 128;
          int32_t r = yv + ((1436 * cr + 512) >> 10);
          int32_t g = yv - ((352 * cb + 731 * cr + 512) >> 10);
          int32_t b = yv + ((1815 * cb + 512) >> 10);
          uint32_t o = dst_row + x * 4u;
          out_rgba[o] = clamp255(r);
          out_rgba[o + 1u] = clamp255(g);
          out_rgba[o + 2u] = clamp255(b);
          out_rgba[o + 3u] = 255u;
        }
      }
    }
  }
  return 0;
}

}  // namespace

extern "C" {

uint32_t get_input_ptr() {
  return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(INPUT_BUF));
}

uint32_t get_result_ptr() {
  return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(RESULT_BUF));
}

uint32_t image_decode_batch(uint32_t input_len) {
  RESULT_BUF[0] = 0u;
  RESULT_BUF[1] = 0u;
  RESULT_BUF[2] = 0u;
  RESULT_BUF[3] = 0u;

  if (input_len < 8u || input_len > MAX_INPUT_BYTES) return 0u;
  if (read_u32_le(INPUT_BUF, 0u) != BATCH_MAGIC) return 0u;
  uint32_t count = read_u32_le(INPUT_BUF, 4u);
  if (8u + count * 20u > input_len) return 0u;

  uint32_t images_decoded = 0u;
  uint32_t total_pixels = 0u;
  uint32_t rgba_hash = 0x811c9dc5u;

  for (uint32_t i = 0u; i < count; i++) {
    uint32_t base = 8u + i * 20u;
    uint32_t format_id = read_u32_le(INPUT_BUF, base);
    uint32_t offset = read_u32_le(INPUT_BUF, base + 4u);
    uint32_t byte_len = read_u32_le(INPUT_BUF, base + 8u);
    uint32_t width = read_u32_le(INPUT_BUF, base + 12u);
    uint32_t height = read_u32_le(INPUT_BUF, base + 16u);

    if (offset + byte_len > input_len) return 0u;
    uint32_t rgba_bytes = width * height * 4u;
    if (rgba_bytes > MAX_RGBA_BYTES) return 0u;

    int32_t status = -1;
    if (format_id == FORMAT_PNG) {
      status = decode_png(INPUT_BUF, offset, byte_len, width, height, RGBA_BUF);
    } else if (format_id == FORMAT_QOI) {
      status = decode_qoi(INPUT_BUF, offset, byte_len, width, height, RGBA_BUF);
    } else if (format_id == FORMAT_JBLK) {
      status = decode_jblk(INPUT_BUF, offset, byte_len, width, height, RGBA_BUF);
    }
    if (status != 0) return 0u;

    for (uint32_t k = 0u; k < rgba_bytes; k++) {
      rgba_hash = (rgba_hash ^ static_cast<uint32_t>(RGBA_BUF[k])) * 0x01000193u;
    }
    images_decoded++;
    total_pixels += width * height;
  }

  RESULT_BUF[0] = images_decoded;
  RESULT_BUF[1] = total_pixels;
  RESULT_BUF[2] = rgba_hash;
  return rgba_hash;
}

}  // extern "C"
