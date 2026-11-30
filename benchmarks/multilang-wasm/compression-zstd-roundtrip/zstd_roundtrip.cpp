#include <stdint.h>

namespace {

constexpr uint32_t MAX_INPUT = 262144u;
constexpr uint32_t MAX_COMPRESSED = MAX_INPUT + 4096u;
constexpr uint32_t MAX_BLOCK_SIZE = 131072u;
constexpr uint32_t MAX_SEQ_BUF = 196608u;
constexpr uint32_t HASH_BITS = 14u;
constexpr uint32_t HASH_SIZE = 1u << HASH_BITS;
constexpr uint32_t HASH_EMPTY = 0xFFFFFFFFu;
constexpr uint32_t MAX_OFFSET = 65535u;
constexpr uint32_t ZSTD_MAGIC = 0xFD2FB528u;
constexpr uint8_t FRAME_HEADER_DESC = 0xA4u;

uint8_t input_buf[MAX_INPUT];
uint8_t output_buf[MAX_INPUT];
uint8_t compressed_buf[MAX_COMPRESSED];
uint8_t lit_buf[MAX_BLOCK_SIZE];
uint8_t seq_buf[MAX_SEQ_BUF];
uint32_t hash_table[HASH_SIZE];
uint32_t result_buf[4];

inline uint32_t read_u32_le(const uint8_t *p) {
  return static_cast<uint32_t>(p[0]) |
         (static_cast<uint32_t>(p[1]) << 8) |
         (static_cast<uint32_t>(p[2]) << 16) |
         (static_cast<uint32_t>(p[3]) << 24);
}

inline void write_u32_le(uint8_t *p, uint32_t v) {
  p[0] = static_cast<uint8_t>(v & 0xFFu);
  p[1] = static_cast<uint8_t>((v >> 8) & 0xFFu);
  p[2] = static_cast<uint8_t>((v >> 16) & 0xFFu);
  p[3] = static_cast<uint8_t>((v >> 24) & 0xFFu);
}

inline uint32_t rotl32(uint32_t x, uint32_t r) {
  return (x << r) | (x >> (32u - r));
}

uint32_t xxhash32(const uint8_t *buf, uint32_t len) {
  constexpr uint32_t P1 = 0x9E3779B1u;
  constexpr uint32_t P2 = 0x85EBCA77u;
  constexpr uint32_t P3 = 0xC2B2AE3Du;
  constexpr uint32_t P4 = 0x27D4EB2Fu;
  constexpr uint32_t P5 = 0x165667B1u;

  uint32_t h;
  uint32_t p = 0u;

  if (len >= 16u) {
    uint32_t v1 = P1 + P2;
    uint32_t v2 = P2;
    uint32_t v3 = 0u;
    uint32_t v4 = 0u - P1;
    uint32_t limit = len - 16u;
    while (p <= limit) {
      v1 = rotl32(v1 + read_u32_le(buf + p) * P2, 13u) * P1;
      p += 4u;
      v2 = rotl32(v2 + read_u32_le(buf + p) * P2, 13u) * P1;
      p += 4u;
      v3 = rotl32(v3 + read_u32_le(buf + p) * P2, 13u) * P1;
      p += 4u;
      v4 = rotl32(v4 + read_u32_le(buf + p) * P2, 13u) * P1;
      p += 4u;
    }
    h = rotl32(v1, 1u) + rotl32(v2, 7u) + rotl32(v3, 12u) + rotl32(v4, 18u);
  } else {
    h = P5;
  }

  h += len;

  while (p + 4u <= len) {
    h = rotl32(h + read_u32_le(buf + p) * P3, 17u) * P4;
    p += 4u;
  }

  while (p < len) {
    h = rotl32(h + static_cast<uint32_t>(buf[p]) * P5, 11u) * P1;
    p += 1u;
  }

  h ^= h >> 15;
  h *= P2;
  h ^= h >> 13;
  h *= P3;
  h ^= h >> 16;
  return h;
}

uint32_t fnv1a32(const uint8_t *buf, uint32_t len) {
  uint32_t h = 2166136261u;
  for (uint32_t i = 0u; i < len; i++) {
    h = (h ^ static_cast<uint32_t>(buf[i])) * 16777619u;
  }
  return h;
}

inline uint32_t hash4(const uint8_t *src, uint32_t pos) {
  return (read_u32_le(src + pos) * 2654435761u) >> (32u - HASH_BITS);
}

inline uint32_t write_varint(uint8_t *dst, uint32_t pos, uint32_t v) {
  while (v >= 128u) {
    dst[pos++] = static_cast<uint8_t>((v & 0x7Fu) | 0x80u);
    v >>= 7;
  }
  dst[pos++] = static_cast<uint8_t>(v & 0x7Fu);
  return pos;
}

void copy_bytes(uint8_t *dst, const uint8_t *src, uint32_t n) {
  for (uint32_t i = 0u; i < n; i++) {
    dst[i] = src[i];
  }
}

uint32_t compress_frame(const uint8_t *src_all, uint32_t input_len) {
  write_u32_le(compressed_buf, ZSTD_MAGIC);
  compressed_buf[4] = FRAME_HEADER_DESC;
  write_u32_le(compressed_buf + 5, input_len);
  uint32_t cpos = 9u;

  uint32_t block_start = 0u;
  do {
    uint32_t rem_all = input_len - block_start;
    uint32_t block_len = rem_all > MAX_BLOCK_SIZE ? MAX_BLOCK_SIZE : rem_all;
    uint32_t last_block = (block_start + block_len == input_len) ? 1u : 0u;
    const uint8_t *src = src_all + block_start;

    uint32_t is_rle = (block_len > 0u) ? 1u : 0u;
    if (is_rle) {
      uint8_t b0 = src[0];
      for (uint32_t i = 1u; i < block_len; i++) {
        if (src[i] != b0) {
          is_rle = 0u;
          break;
        }
      }
    }

    if (is_rle) {
      uint32_t bh = last_block | (1u << 1) | (block_len << 3);
      compressed_buf[cpos++] = static_cast<uint8_t>(bh & 0xFFu);
      compressed_buf[cpos++] = static_cast<uint8_t>((bh >> 8) & 0xFFu);
      compressed_buf[cpos++] = static_cast<uint8_t>((bh >> 16) & 0xFFu);
      compressed_buf[cpos++] = src[0];
    } else {
      for (uint32_t i = 0u; i < HASH_SIZE; i++) {
        hash_table[i] = HASH_EMPTY;
      }

      uint32_t rep0 = 1u;
      uint32_t rep1 = 4u;
      uint32_t lit_len = 0u;
      uint32_t seq_bytes = 0u;
      uint32_t seq_count = 0u;
      uint32_t anchor = 0u;
      uint32_t p = 0u;

      while (p + 4u <= block_len) {
        uint32_t h = hash4(src, p);
        uint32_t cand = hash_table[h];
        hash_table[h] = p;

        if (cand != HASH_EMPTY && p > cand && (p - cand) <= MAX_OFFSET &&
            src[cand] == src[p] && src[cand + 1u] == src[p + 1u] &&
            src[cand + 2u] == src[p + 2u] && src[cand + 3u] == src[p + 3u]) {
          uint32_t offset = p - cand;
          uint32_t ml = 4u;
          while (p + ml < block_len && src[cand + ml] == src[p + ml]) {
            ml++;
          }

          uint32_t ll = p - anchor;
          copy_bytes(lit_buf + lit_len, src + anchor, ll);
          lit_len += ll;

          uint32_t ll_code = ll < 7u ? ll : 7u;
          uint32_t ml_base = ml - 4u;
          uint32_t ml_code = ml_base < 7u ? ml_base : 7u;
          uint32_t of_mode;
          if (offset == rep0) {
            of_mode = 0u;
          } else if (offset == rep1) {
            of_mode = 1u;
            rep1 = rep0;
            rep0 = offset;
          } else if (offset <= 255u) {
            of_mode = 2u;
            rep1 = rep0;
            rep0 = offset;
          } else {
            of_mode = 3u;
            rep1 = rep0;
            rep0 = offset;
          }

          seq_buf[seq_bytes++] = static_cast<uint8_t>((ll_code << 5) | (ml_code << 2) | of_mode);
          if (ll_code == 7u) {
            seq_bytes = write_varint(seq_buf, seq_bytes, ll - 7u);
          }
          if (ml_code == 7u) {
            seq_bytes = write_varint(seq_buf, seq_bytes, ml_base - 7u);
          }
          if (of_mode == 2u) {
            seq_buf[seq_bytes++] = static_cast<uint8_t>(offset & 0xFFu);
          } else if (of_mode == 3u) {
            seq_buf[seq_bytes++] = static_cast<uint8_t>(offset & 0xFFu);
            seq_buf[seq_bytes++] = static_cast<uint8_t>((offset >> 8) & 0xFFu);
          }

          seq_count++;
          if (p + 5u <= block_len) {
            hash_table[hash4(src, p + 1u)] = p + 1u;
          }
          p += ml;
          anchor = p;
        } else {
          p++;
        }
      }

      uint32_t rem_lit = block_len - anchor;
      copy_bytes(lit_buf + lit_len, src + anchor, rem_lit);
      lit_len += rem_lit;

      uint32_t payload_len = 8u + lit_len + seq_bytes;
      if (payload_len < block_len) {
        uint32_t bh = last_block | (2u << 1) | (payload_len << 3);
        compressed_buf[cpos++] = static_cast<uint8_t>(bh & 0xFFu);
        compressed_buf[cpos++] = static_cast<uint8_t>((bh >> 8) & 0xFFu);
        compressed_buf[cpos++] = static_cast<uint8_t>((bh >> 16) & 0xFFu);
        write_u32_le(compressed_buf + cpos, lit_len);
        cpos += 4u;
        write_u32_le(compressed_buf + cpos, seq_count);
        cpos += 4u;
        copy_bytes(compressed_buf + cpos, lit_buf, lit_len);
        cpos += lit_len;
        copy_bytes(compressed_buf + cpos, seq_buf, seq_bytes);
        cpos += seq_bytes;
      } else {
        uint32_t bh = last_block | (0u << 1) | (block_len << 3);
        compressed_buf[cpos++] = static_cast<uint8_t>(bh & 0xFFu);
        compressed_buf[cpos++] = static_cast<uint8_t>((bh >> 8) & 0xFFu);
        compressed_buf[cpos++] = static_cast<uint8_t>((bh >> 16) & 0xFFu);
        copy_bytes(compressed_buf + cpos, src, block_len);
        cpos += block_len;
      }
    }

    block_start += block_len;
  } while (block_start < input_len);

  uint32_t checksum = xxhash32(src_all, input_len);
  write_u32_le(compressed_buf + cpos, checksum);
  cpos += 4u;
  return cpos;
}

uint32_t decompress_frame(uint32_t comp_len, uint32_t *out_len) {
  if (comp_len < 13u) return 0u;
  if (read_u32_le(compressed_buf) != ZSTD_MAGIC) return 0u;
  if (compressed_buf[4] != FRAME_HEADER_DESC) return 0u;
  uint32_t expected_size = read_u32_le(compressed_buf + 5);
  if (expected_size > MAX_INPUT) return 0u;

  uint32_t body_end = comp_len - 4u;
  uint32_t cpos = 9u;
  uint32_t opos = 0u;
  uint32_t last_block = 0u;

  while (!last_block) {
    if (cpos + 3u > body_end) return 0u;
    uint32_t bh = static_cast<uint32_t>(compressed_buf[cpos]) |
                  (static_cast<uint32_t>(compressed_buf[cpos + 1u]) << 8) |
                  (static_cast<uint32_t>(compressed_buf[cpos + 2u]) << 16);
    cpos += 3u;

    last_block = bh & 1u;
    uint32_t block_type = (bh >> 1) & 3u;
    uint32_t block_size = bh >> 3;

    if (block_type == 0u) {
      if (cpos + block_size > body_end || opos + block_size > expected_size) return 0u;
      copy_bytes(output_buf + opos, compressed_buf + cpos, block_size);
      cpos += block_size;
      opos += block_size;
    } else if (block_type == 1u) {
      if (cpos + 1u > body_end || opos + block_size > expected_size) return 0u;
      uint8_t val = compressed_buf[cpos++];
      for (uint32_t i = 0u; i < block_size; i++) {
        output_buf[opos + i] = val;
      }
      opos += block_size;
    } else if (block_type == 2u) {
      if (block_size < 8u || cpos + block_size > body_end) return 0u;
      uint32_t block_end = cpos + block_size;
      uint32_t lit_len = read_u32_le(compressed_buf + cpos);
      cpos += 4u;
      uint32_t seq_count = read_u32_le(compressed_buf + cpos);
      cpos += 4u;
      uint32_t lit_start = cpos;
      if (lit_start + lit_len > block_end) return 0u;
      uint32_t lit_pos = 0u;
      uint32_t seq_pos = lit_start + lit_len;
      uint32_t rep0 = 1u;
      uint32_t rep1 = 4u;
      uint32_t block_out_start = opos;

      for (uint32_t s = 0u; s < seq_count; s++) {
        if (seq_pos >= block_end) return 0u;
        uint32_t tag = static_cast<uint32_t>(compressed_buf[seq_pos++]);
        uint32_t ll = (tag >> 5) & 7u;
        uint32_t ml_code = (tag >> 2) & 7u;
        uint32_t of_mode = tag & 3u;

        if (ll == 7u) {
          uint32_t extra = 0u;
          uint32_t shift = 0u;
          while (true) {
            if (seq_pos >= block_end) return 0u;
            uint32_t b = static_cast<uint32_t>(compressed_buf[seq_pos++]);
            extra |= (b & 0x7Fu) << shift;
            if ((b & 0x80u) == 0u) break;
            shift += 7u;
          }
          ll = 7u + extra;
        }

        uint32_t ml = ml_code + 4u;
        if (ml_code == 7u) {
          uint32_t extra = 0u;
          uint32_t shift = 0u;
          while (true) {
            if (seq_pos >= block_end) return 0u;
            uint32_t b = static_cast<uint32_t>(compressed_buf[seq_pos++]);
            extra |= (b & 0x7Fu) << shift;
            if ((b & 0x80u) == 0u) break;
            shift += 7u;
          }
          ml = 11u + extra;
        }

        uint32_t offset;
        if (of_mode == 0u) {
          offset = rep0;
        } else if (of_mode == 1u) {
          offset = rep1;
          rep1 = rep0;
          rep0 = offset;
        } else if (of_mode == 2u) {
          if (seq_pos >= block_end) return 0u;
          offset = static_cast<uint32_t>(compressed_buf[seq_pos++]);
          rep1 = rep0;
          rep0 = offset;
        } else {
          if (seq_pos + 2u > block_end) return 0u;
          offset = static_cast<uint32_t>(compressed_buf[seq_pos]) |
                   (static_cast<uint32_t>(compressed_buf[seq_pos + 1u]) << 8);
          seq_pos += 2u;
          rep1 = rep0;
          rep0 = offset;
        }

        if (lit_pos + ll > lit_len || opos + ll + ml > expected_size) return 0u;
        copy_bytes(output_buf + opos, compressed_buf + lit_start + lit_pos, ll);
        lit_pos += ll;
        opos += ll;

        if (offset == 0u || offset > opos - block_out_start) return 0u;
        uint32_t match_src = opos - offset;
        for (uint32_t k = 0u; k < ml; k++) {
          output_buf[opos + k] = output_buf[match_src + k];
        }
        opos += ml;
      }

      uint32_t rem_lit = lit_len - lit_pos;
      if (opos + rem_lit > expected_size) return 0u;
      copy_bytes(output_buf + opos, compressed_buf + lit_start + lit_pos, rem_lit);
      opos += rem_lit;

      if (seq_pos != block_end) return 0u;
      cpos = block_end;
    } else {
      return 0u;
    }
  }

  if (opos != expected_size || cpos != body_end) return 0u;
  uint32_t stored_xxh = read_u32_le(compressed_buf + body_end);
  uint32_t calc_xxh = xxhash32(output_buf, opos);
  if (calc_xxh != stored_xxh) return 0u;

  *out_len = opos;
  return 1u;
}

}  // namespace

extern "C" {

uint32_t get_input_ptr(void) {
  return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(input_buf));
}

uint32_t get_output_ptr(void) {
  return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(output_buf));
}

uint32_t get_result_ptr(void) {
  return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(result_buf));
}

uint32_t zstd_roundtrip(uint32_t input_len) {
  result_buf[0] = 0u;
  result_buf[1] = 0u;
  result_buf[2] = 0u;
  result_buf[3] = 0u;
  if (input_len > MAX_INPUT) return 0u;

  uint32_t comp_len = compress_frame(input_buf, input_len);
  uint32_t restored_len = 0u;
  if (!decompress_frame(comp_len, &restored_len)) return 0u;
  if (restored_len != input_len) return 0u;

  for (uint32_t i = 0u; i < input_len; i++) {
    if (output_buf[i] != input_buf[i]) return 0u;
  }

  uint32_t comp_hash = fnv1a32(compressed_buf, comp_len);
  uint32_t rest_hash = fnv1a32(output_buf, restored_len);
  result_buf[0] = comp_len;
  result_buf[1] = restored_len;
  result_buf[2] = comp_hash;
  result_buf[3] = rest_hash;
  return comp_hash ^ rest_hash;
}

}  // extern "C"
