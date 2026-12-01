// HTTP/2, HPACK, QUIC, and QPACK state-machine kernel — C++ / Linear-Memory Wasm
//
// Bit-identical mirror of http2_quic_kernel.c and
// benchmarks/v1/network-http2-quic-state/engine.js.

using u8 = unsigned char;
using u32 = unsigned int;

namespace {

constexpr u32 MAX_INPUT_BYTES = 65536u;
constexpr u32 STATE_WORDS = 64u;
constexpr u32 PENDING_CAP = 1024u;

enum : u32 {
  SCHEMA = 0, RECORDS = 1, BYTES = 2, H2_FRAMES = 3, H2_SETTINGS = 4, H2_HEADERS = 5,
  H2_CONT = 6, H2_DATA = 7, H2_WINDOW_UPDATE = 8, H2_RST = 9, HPACK_STATIC = 10,
  HPACK_INSERTS = 11, HPACK_HITS = 12, HPACK_BYTES = 13, H2_OPEN = 14, H2_CLOSED = 15,
  H2_DATA_BYTES = 16, H2_WINDOW = 17, QUIC_FRAMES = 18, QUIC_STREAM = 19, QUIC_ACK = 20,
  QUIC_MAX_DATA = 21, QUIC_RESET = 22, QUIC_CLOSE = 23, QPACK_CAP = 24, QPACK_INSERTS = 25,
  QPACK_DUPS = 26, QPACK_BYTES = 27, QUIC_STREAM_BYTES = 28, QUIC_MAX_VALUE = 29,
  EVENTS = 30, ERRORS = 31, EVENT_BASE = 32
};

static u8 input_buf[MAX_INPUT_BYTES];
static u32 result_buf[STATE_WORDS];
static u8 pending_buf[PENDING_CAP];

inline void push_event(u32 *o, u32 code) {
  u32 i = o[EVENTS]++;
  if (i < 32u) o[EVENT_BASE + i] = code;
}

inline void fail_code(u32 *o, u32 code) {
  o[ERRORS]++;
  push_event(o, 0x8000u | code);
}

inline u32 u24be(const u8 *b, u32 p) {
  return (static_cast<u32>(b[p]) << 16) | (static_cast<u32>(b[p + 1u]) << 8) |
         static_cast<u32>(b[p + 2u]);
}

inline u32 u32be(const u8 *b, u32 p) {
  return (static_cast<u32>(b[p]) << 24) | (static_cast<u32>(b[p + 1u]) << 16) |
         (static_cast<u32>(b[p + 2u]) << 8) | static_cast<u32>(b[p + 3u]);
}

bool read_prefixed(const u8 *b, u32 n, u32 *p, u32 prefix, u32 *v) {
  if (*p >= n) return false;
  u32 mask = (1u << prefix) - 1u;
  u32 val = static_cast<u32>(b[*p]) & mask;
  (*p)++;
  if (val < mask) {
    *v = val;
    return true;
  }
  u32 shift = 0u;
  while (*p < n && shift <= 28u) {
    u8 x = b[(*p)++];
    val += static_cast<u32>(x & 127u) << shift;
    if ((x & 128u) == 0u) {
      *v = val;
      return true;
    }
    shift += 7u;
  }
  return false;
}

bool read_qvar(const u8 *b, u32 n, u32 *p, u32 *v) {
  if (*p >= n) return false;
  u8 f = b[*p];
  u32 count = 1u << (f >> 6);
  if (count > 4u || *p + count > n) return false;
  u32 val = static_cast<u32>(f & 63u);
  (*p)++;
  for (u32 i = 1u; i < count; i++) {
    val = (val << 8) | static_cast<u32>(b[(*p)++]);
  }
  *v = val;
  return true;
}

void parse_hpack(const u8 *b, u32 n, u32 *o) {
  u32 p = 0u;
  while (p < n) {
    u8 first = b[p];
    if (first & 128u) {
      u32 idx = 0u;
      if (!read_prefixed(b, n, &p, 7u, &idx) || idx == 0u) {
        fail_code(o, 11u);
        return;
      }
      if (idx <= 61u) o[HPACK_STATIC]++;
      else if (idx <= 61u + o[HPACK_INSERTS]) o[HPACK_HITS]++;
      else fail_code(o, 12u);
      push_event(o, 0x1100u | (idx & 255u));
      continue;
    }
    if (first & 64u) {
      u32 ni = 0u;
      if (!read_prefixed(b, n, &p, 6u, &ni)) {
        fail_code(o, 13u);
        return;
      }
      u32 nl = 0u;
      if (ni == 0u) {
        if (!read_prefixed(b, n, &p, 7u, &nl)) {
          fail_code(o, 14u);
          return;
        }
        if (p + nl > n) {
          fail_code(o, 15u);
          return;
        }
        p += nl;
      } else if (ni <= 61u) {
        o[HPACK_STATIC]++;
      }
      u32 vl = 0u;
      if (!read_prefixed(b, n, &p, 7u, &vl)) {
        fail_code(o, 16u);
        return;
      }
      if (p + vl > n) {
        fail_code(o, 17u);
        return;
      }
      p += vl;
      o[HPACK_INSERTS]++;
      o[HPACK_BYTES] += nl + vl + 32u;
      push_event(o, 0x1200u | (o[HPACK_INSERTS] & 255u));
      continue;
    }
    fail_code(o, 18u);
    return;
  }
}

void parse_h2(const u8 *b, u32 n, u32 *o, u8 *pending, u32 *pn) {
  u32 p = 0u;
  while (p < n) {
    if (p + 9u > n) {
      fail_code(o, 1u);
      return;
    }
    u32 len = u24be(b, p);
    u8 type = b[p + 3u];
    u8 flags = b[p + 4u];
    u32 stream = u32be(b, p + 5u) & 0x7fffffffu;
    p += 9u;
    if (p + len > n) {
      fail_code(o, 2u);
      return;
    }
    const u8 *payload = b + p;
    p += len;
    o[H2_FRAMES]++;
    if (type == 4u) {
      if (stream != 0u || (len % 6u) != 0u) fail_code(o, 3u);
      else o[H2_SETTINGS]++;
      push_event(o, 0x0104u);
    } else if (type == 1u) {
      if (stream == 0u) fail_code(o, 4u);
      o[H2_HEADERS]++;
      o[H2_OPEN] = stream;
      *pn = 0u;
      for (u32 i = 0u; i < len && *pn < PENDING_CAP; i++) {
        pending[(*pn)++] = payload[i];
      }
      if (flags & 4u) {
        parse_hpack(pending, *pn, o);
        *pn = 0u;
      }
      push_event(o, 0x0101u);
    } else if (type == 9u) {
      o[H2_CONT]++;
      if (*pn == 0u || stream != o[H2_OPEN]) fail_code(o, 5u);
      for (u32 i = 0u; i < len && *pn < PENDING_CAP; i++) {
        pending[(*pn)++] = payload[i];
      }
      if (flags & 4u) {
        parse_hpack(pending, *pn, o);
        *pn = 0u;
      }
      push_event(o, 0x0109u);
    } else if (type == 0u) {
      o[H2_DATA]++;
      o[H2_DATA_BYTES] += len;
      if (flags & 1u) o[H2_CLOSED] = stream;
      push_event(o, 0x0100u);
    } else if (type == 8u) {
      o[H2_WINDOW_UPDATE]++;
      if (len != 4u) fail_code(o, 6u);
      else o[H2_WINDOW] += u32be(payload, 0u) & 0x7fffffffu;
      push_event(o, 0x0108u);
    } else if (type == 3u) {
      o[H2_RST]++;
      if (len != 4u || stream == 0u) fail_code(o, 7u);
      else o[H2_CLOSED] = stream;
      push_event(o, 0x0103u);
    } else {
      fail_code(o, 8u);
    }
  }
}

void parse_qpack(const u8 *b, u32 n, u32 *o) {
  u32 p = 0u;
  while (p < n) {
    u8 first = b[p];
    if ((first & 0xe0u) == 0x20u) {
      u32 v = 0u;
      if (!read_prefixed(b, n, &p, 5u, &v)) {
        fail_code(o, 31u);
        return;
      }
      o[QPACK_CAP] = v;
      push_event(o, 0x2201u);
    } else if ((first & 0xc0u) == 0x40u) {
      u32 nl = 0u;
      if (!read_prefixed(b, n, &p, 5u, &nl)) {
        fail_code(o, 32u);
        return;
      }
      if (p + nl > n) {
        fail_code(o, 33u);
        return;
      }
      p += nl;
      u32 vl = 0u;
      if (!read_prefixed(b, n, &p, 7u, &vl)) {
        fail_code(o, 34u);
        return;
      }
      if (p + vl > n) {
        fail_code(o, 35u);
        return;
      }
      p += vl;
      o[QPACK_INSERTS]++;
      o[QPACK_BYTES] += nl + vl + 32u;
      push_event(o, 0x2202u);
    } else if ((first & 0xe0u) == 0u) {
      u32 d = 0u;
      if (!read_prefixed(b, n, &p, 5u, &d)) {
        fail_code(o, 36u);
        return;
      }
      if (d >= o[QPACK_INSERTS]) {
        fail_code(o, 37u);
      } else {
        o[QPACK_DUPS]++;
        o[QPACK_BYTES] *= 2u;
      }
      push_event(o, 0x2203u);
    } else {
      fail_code(o, 38u);
      return;
    }
  }
}

void parse_quic(const u8 *b, u32 n, u32 *o) {
  u32 p = 0u;
  while (p < n) {
    u32 type = 0u;
    if (!read_qvar(b, n, &p, &type)) {
      fail_code(o, 20u);
      return;
    }
    o[QUIC_FRAMES]++;
    if ((type & 0xf8u) == 8u) {
      u32 stream = 0u;
      if (!read_qvar(b, n, &p, &stream)) {
        fail_code(o, 21u);
        return;
      }
      if (type & 4u) {
        u32 off = 0u;
        if (!read_qvar(b, n, &p, &off)) {
          fail_code(o, 22u);
          return;
        }
      }
      u32 len = n - p;
      if (type & 2u) {
        if (!read_qvar(b, n, &p, &len)) {
          fail_code(o, 23u);
          return;
        }
      }
      if (p + len > n) {
        fail_code(o, 24u);
        return;
      }
      const u8 *data = b + p;
      p += len;
      o[QUIC_STREAM]++;
      o[QUIC_STREAM_BYTES] += len;
      if (stream == 2u) parse_qpack(data, len, o);
      push_event(o, 0x0208u | (type & 7u));
    } else if (type == 2u) {
      u32 v = 0u;
      for (int i = 0; i < 4; i++) {
        if (!read_qvar(b, n, &p, &v)) {
          fail_code(o, 25u);
          return;
        }
      }
      o[QUIC_ACK]++;
      push_event(o, 0x0202u);
    } else if (type == 0x10u) {
      u32 v = 0u;
      if (!read_qvar(b, n, &p, &v)) {
        fail_code(o, 26u);
        return;
      }
      o[QUIC_MAX_DATA]++;
      o[QUIC_MAX_VALUE] = v;
      push_event(o, 0x0210u);
    } else if (type == 4u) {
      u32 v = 0u;
      for (int i = 0; i < 3; i++) {
        if (!read_qvar(b, n, &p, &v)) {
          fail_code(o, 27u);
          return;
        }
      }
      o[QUIC_RESET]++;
      push_event(o, 0x0204u);
    } else if (type == 0x1cu) {
      u32 v = 0u;
      for (int i = 0; i < 2; i++) {
        if (!read_qvar(b, n, &p, &v)) {
          fail_code(o, 28u);
          return;
        }
      }
      if (!read_qvar(b, n, &p, &v)) {
        fail_code(o, 29u);
        return;
      }
      if (p + v > n) {
        fail_code(o, 30u);
        return;
      }
      p += v;
      o[QUIC_CLOSE]++;
      push_event(o, 0x021cu);
    } else {
      fail_code(o, 39u);
      return;
    }
  }
}

}  // namespace

extern "C" {

__attribute__((export_name("get_input_ptr")))
u32 get_input_ptr() {
  return static_cast<u32>(reinterpret_cast<unsigned long>(input_buf));
}

__attribute__((export_name("get_result_ptr")))
u32 get_result_ptr() {
  return static_cast<u32>(reinterpret_cast<unsigned long>(result_buf));
}

__attribute__((export_name("http2_quic_state")))
u32 http2_quic_state(u32 input_len) {
  if (input_len > MAX_INPUT_BYTES) input_len = MAX_INPUT_BYTES;
  for (u32 i = 0u; i < STATE_WORDS; i++) result_buf[i] = 0u;
  result_buf[SCHEMA] = 1u;
  result_buf[BYTES] = input_len;

  u32 pn = 0u;
  u32 p = 0u;
  while (p < input_len) {
    if (p + 3u > input_len) {
      fail_code(result_buf, 40u);
      break;
    }
    u8 proto = input_buf[p++];
    u32 len = static_cast<u32>(input_buf[p]) | (static_cast<u32>(input_buf[p + 1u]) << 8);
    p += 2u;
    if (p + len > input_len) {
      fail_code(result_buf, 41u);
      break;
    }
    result_buf[RECORDS]++;
    if (proto == 1u) {
      parse_h2(input_buf + p, len, result_buf, pending_buf, &pn);
    } else if (proto == 2u) {
      parse_quic(input_buf + p, len, result_buf);
    } else {
      fail_code(result_buf, 42u);
    }
    p += len;
  }
  if (pn != 0u) fail_code(result_buf, 43u);
  return result_buf[ERRORS];
}

}  // extern "C"
