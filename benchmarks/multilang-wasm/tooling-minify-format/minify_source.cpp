#include <stdint.h>

namespace {

constexpr uint32_t MAX_INPUT = 786432u;
constexpr uint32_t MAX_OUTPUT = 786432u;
constexpr uint32_t KIND_JS = 0u;
constexpr uint32_t KIND_CSS = 1u;
constexpr uint32_t KIND_HTML = 2u;

uint8_t input_buffer[MAX_INPUT];
uint8_t output_buffer[MAX_OUTPUT];
uint32_t result_buffer[5];

struct MinifierState {
  uint32_t out_pos = 0;
  uint32_t comments_stripped = 0;
  uint32_t token_count = 0;

  inline void emit(uint8_t b) {
    if (out_pos < MAX_OUTPUT) {
      output_buffer[out_pos++] = b;
    }
  }
};

inline uint32_t read_le32(const uint8_t *buf, uint32_t off) {
  return static_cast<uint32_t>(buf[off]) |
         (static_cast<uint32_t>(buf[off + 1u]) << 8) |
         (static_cast<uint32_t>(buf[off + 2u]) << 16) |
         (static_cast<uint32_t>(buf[off + 3u]) << 24);
}

inline bool is_ws(uint8_t b) {
  return b == 32u || b == 9u || b == 10u || b == 13u || b == 12u;
}

inline bool is_ident(uint8_t b) {
  return (b >= 97u && b <= 122u) ||
         (b >= 65u && b <= 90u) ||
         (b >= 48u && b <= 57u) ||
         b == 95u || b == 36u || b >= 128u;
}

inline uint8_t to_lower(uint8_t b) {
  return (b >= 65u && b <= 90u) ? static_cast<uint8_t>(b + 32u) : b;
}

inline bool is_css_punct(uint8_t b) {
  return b == 123u || b == 125u || b == 58u || b == 59u ||
         b == 44u || b == 62u || b == 43u || b == 126u;
}

inline bool match_ci_pre_open(const uint8_t *src, uint32_t pos, uint32_t end) {
  if (pos + 4u > end) return false;
  if (src[pos] != 60u ||
      to_lower(src[pos + 1u]) != 112u ||
      to_lower(src[pos + 2u]) != 114u ||
      to_lower(src[pos + 3u]) != 101u) {
    return false;
  }
  if (pos + 4u == end) return true;
  uint8_t next = src[pos + 4u];
  return next == 62u || is_ws(next) || next == 47u;
}

inline bool match_ci_pre_close(const uint8_t *src, uint32_t pos, uint32_t end) {
  if (pos + 6u > end) return false;
  return src[pos] == 60u &&
         src[pos + 1u] == 47u &&
         to_lower(src[pos + 2u]) == 112u &&
         to_lower(src[pos + 3u]) == 114u &&
         to_lower(src[pos + 4u]) == 101u &&
         src[pos + 5u] == 62u;
}

void minify_js(MinifierState &st, const uint8_t *src, uint32_t start, uint32_t end) {
  uint32_t i = start;
  uint8_t last_byte = 0;
  bool pending_space = false;

  auto flush_space = [&](uint8_t next_b) {
    if (pending_space && last_byte != 0u) {
      if ((is_ident(last_byte) && is_ident(next_b)) ||
          (last_byte == 43u && next_b == 43u) ||
          (last_byte == 45u && next_b == 45u) ||
          (last_byte == 47u && next_b == 47u)) {
        st.emit(32u);
      }
    }
    pending_space = false;
  };

  while (i < end) {
    uint8_t b = src[i];
    if (is_ws(b)) {
      while (i < end && is_ws(src[i])) i++;
      pending_space = true;
    } else if (b == 47u && i + 1u < end && src[i + 1u] == 47u) {
      st.comments_stripped++;
      i += 2u;
      while (i < end && src[i] != 10u && src[i] != 13u) i++;
      pending_space = true;
    } else if (b == 47u && i + 1u < end && src[i + 1u] == 42u) {
      st.comments_stripped++;
      i += 2u;
      while (i + 1u < end && !(src[i] == 42u && src[i + 1u] == 47u)) i++;
      if (i + 1u < end) i += 2u;
      else i = end;
      pending_space = true;
    } else if (b == 39u || b == 34u || b == 96u) {
      uint8_t q = b;
      flush_space(q);
      st.token_count++;
      st.emit(q);
      i++;
      while (i < end) {
        uint8_t c = src[i++];
        st.emit(c);
        if (c == 92u && i < end) {
          st.emit(src[i++]);
        } else if (c == q) {
          break;
        }
      }
      last_byte = q;
      pending_space = false;
    } else if (is_ident(b)) {
      flush_space(b);
      st.token_count++;
      while (i < end && is_ident(src[i])) {
        uint8_t c = src[i++];
        st.emit(c);
        last_byte = c;
      }
      pending_space = false;
    } else {
      flush_space(b);
      st.token_count++;
      st.emit(b);
      last_byte = b;
      i++;
      pending_space = false;
    }
  }
}

void minify_css(MinifierState &st, const uint8_t *src, uint32_t start, uint32_t end) {
  uint32_t i = start;
  uint8_t last_byte = 0;
  bool pending_space = false;

  auto flush_space = [&](uint8_t next_b) {
    if (pending_space && last_byte != 0u && !is_css_punct(last_byte) && !is_css_punct(next_b)) {
      st.emit(32u);
    }
    pending_space = false;
  };

  while (i < end) {
    uint8_t b = src[i];
    if (is_ws(b)) {
      while (i < end && is_ws(src[i])) i++;
      pending_space = true;
    } else if (b == 47u && i + 1u < end && src[i + 1u] == 42u) {
      st.comments_stripped++;
      i += 2u;
      while (i + 1u < end && !(src[i] == 42u && src[i + 1u] == 47u)) i++;
      if (i + 1u < end) i += 2u;
      else i = end;
      pending_space = true;
    } else if (b == 39u || b == 34u) {
      uint8_t q = b;
      flush_space(q);
      st.token_count++;
      st.emit(q);
      i++;
      while (i < end) {
        uint8_t c = src[i++];
        st.emit(c);
        if (c == 92u && i < end) {
          st.emit(src[i++]);
        } else if (c == q) {
          break;
        }
      }
      last_byte = q;
      pending_space = false;
    } else if (is_css_punct(b)) {
      pending_space = false;
      st.token_count++;
      st.emit(b);
      last_byte = b;
      i++;
    } else {
      flush_space(b);
      st.token_count++;
      while (i < end &&
             !is_ws(src[i]) &&
             !is_css_punct(src[i]) &&
             src[i] != 39u &&
             src[i] != 34u &&
             !(src[i] == 47u && i + 1u < end && src[i + 1u] == 42u)) {
        uint8_t c = src[i++];
        st.emit(c);
        last_byte = c;
      }
      pending_space = false;
    }
  }
}

void minify_html(MinifierState &st, const uint8_t *src, uint32_t start, uint32_t end) {
  uint32_t i = start;
  while (i < end) {
    if (i + 4u <= end &&
        src[i] == 60u &&
        src[i + 1u] == 33u &&
        src[i + 2u] == 45u &&
        src[i + 3u] == 45u) {
      st.comments_stripped++;
      i += 4u;
      while (i + 2u < end && !(src[i] == 45u && src[i + 1u] == 45u && src[i + 2u] == 62u)) i++;
      if (i + 2u < end) i += 3u;
      else i = end;
    } else if (match_ci_pre_open(src, i, end)) {
      st.token_count++;
      st.emit(src[i++]);
      while (i < end) {
        if (match_ci_pre_close(src, i, end)) {
          for (uint32_t k = 0; k < 6u; k++) st.emit(src[i++]);
          st.token_count++;
          break;
        }
        st.emit(src[i++]);
      }
    } else if (src[i] == 60u) {
      st.token_count++;
      st.emit(60u);
      i++;
      uint8_t last_tag_byte = 60u;
      bool tag_pending_space = false;
      while (i < end) {
        uint8_t c = src[i];
        if (c == 62u) {
          st.emit(62u);
          i++;
          break;
        } else if (is_ws(c)) {
          while (i < end && is_ws(src[i])) i++;
          tag_pending_space = true;
        } else if (c == 61u) {
          tag_pending_space = false;
          st.emit(61u);
          last_tag_byte = 61u;
          i++;
        } else if (c == 34u || c == 39u) {
          uint8_t q = c;
          if (tag_pending_space && last_tag_byte != 60u && last_tag_byte != 61u) {
            st.emit(32u);
          }
          tag_pending_space = false;
          st.emit(q);
          i++;
          while (i < end) {
            uint8_t sc = src[i++];
            st.emit(sc);
            if (sc == q) break;
          }
          last_tag_byte = q;
        } else {
          if (tag_pending_space && last_tag_byte != 60u && last_tag_byte != 61u) {
            st.emit(32u);
          }
          tag_pending_space = false;
          st.emit(c);
          last_tag_byte = c;
          i++;
        }
      }
    } else {
      uint32_t text_start = i;
      uint32_t text_end = i;
      while (text_end < end && src[text_end] != 60u) text_end++;
      uint32_t p = text_start;
      bool lead_has_nl = false;
      while (p < text_end && is_ws(src[p])) {
        if (src[p] == 10u || src[p] == 13u) lead_has_nl = true;
        p++;
      }
      if (p < text_end) {
        uint32_t q = text_end;
        bool trail_has_nl = false;
        while (q > p && is_ws(src[q - 1u])) {
          if (src[q - 1u] == 10u || src[q - 1u] == 13u) trail_has_nl = true;
          q--;
        }
        st.token_count++;
        if (p > text_start && !lead_has_nl) st.emit(32u);
        bool in_ws = false;
        for (uint32_t k = p; k < q; k++) {
          uint8_t c = src[k];
          if (is_ws(c)) {
            if (!in_ws) {
              st.emit(32u);
              in_ws = true;
            }
          } else {
            st.emit(c);
            in_ws = false;
          }
        }
        if (q < text_end && !trail_has_nl) st.emit(32u);
      }
      i = text_end;
    }
  }
}

}  // namespace

extern "C" {

__attribute__((export_name("get_input_ptr")))
uint32_t get_input_ptr(void) {
  return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(input_buffer));
}

__attribute__((export_name("get_output_ptr")))
uint32_t get_output_ptr(void) {
  return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(output_buffer));
}

__attribute__((export_name("get_result_ptr")))
uint32_t get_result_ptr(void) {
  return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(result_buffer));
}

__attribute__((export_name("minify_source")))
uint32_t minify_source(uint32_t input_len) {
  MinifierState st{};

  if (input_len < 4u || input_len > MAX_INPUT) {
    for (uint32_t k = 0; k < 5u; k++) result_buffer[k] = 0;
    return 0;
  }

  uint32_t num_files = read_le32(input_buffer, 0u);
  if (num_files > (input_len - 4u) / 12u) {
    for (uint32_t k = 0; k < 5u; k++) result_buffer[k] = 0;
    return 0;
  }

  for (uint32_t f = 0; f < num_files; f++) {
    uint32_t hdr = 4u + f * 12u;
    uint32_t kind = read_le32(input_buffer, hdr);
    uint32_t off = read_le32(input_buffer, hdr + 4u);
    uint32_t len = read_le32(input_buffer, hdr + 8u);
    if (off > input_len || len > input_len - off) break;
    if (f > 0u) st.emit(10u);
    uint32_t end = off + len;
    if (kind == KIND_JS) minify_js(st, input_buffer, off, end);
    else if (kind == KIND_CSS) minify_css(st, input_buffer, off, end);
    else if (kind == KIND_HTML) minify_html(st, input_buffer, off, end);
  }

  uint32_t hash = 0x811c9dc5u;
  for (uint32_t i = 0; i < st.out_pos; i++) {
    hash ^= static_cast<uint32_t>(output_buffer[i]);
    hash *= 0x01000193u;
  }

  result_buffer[0] = input_len;
  result_buffer[1] = st.out_pos;
  result_buffer[2] = st.comments_stripped;
  result_buffer[3] = st.token_count;
  result_buffer[4] = hash;
  return st.out_pos;
}

}  // extern "C"
