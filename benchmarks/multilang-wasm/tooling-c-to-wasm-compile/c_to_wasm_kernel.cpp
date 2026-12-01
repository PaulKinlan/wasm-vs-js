// Self-hosted C-to-Wasm batch compiler kernel — C++ / Linear-Memory Wasm
//
// Bit-identical mirror of c_to_wasm_kernel.c and
// benchmarks/base/tooling-c-to-wasm-compile/compiler-js.js.

using u8 = unsigned char;
using u32 = unsigned int;
using i32 = int;

namespace {

constexpr u32 MAX_BATCH_BYTES = 16384u;
constexpr u32 MAX_OUT_BYTES = 16384u;
constexpr u32 MAX_EXPR_BYTES = 2048u;
constexpr u32 MAX_MOD_BYTES = 4096u;

static u8 input_buf[MAX_BATCH_BYTES];
static u8 output_buf[MAX_OUT_BYTES];
static u32 result_buf[6];
static u8 g_expr[MAX_EXPR_BYTES];
static u8 g_mod[MAX_MOD_BYTES];

static const u8 *g_src;
static u32 g_len;
static u32 g_pos;
static u32 g_base;
static u32 g_expr_len;
static u32 g_tokens;
static u32 g_ast;
static u32 g_instructions;
static i32 g_error;

inline bool is_space(u8 c) { return c == 9u || c == 10u || c == 13u || c == 32u; }
inline bool is_alpha(u8 c) {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_';
}
inline bool is_digit(u8 c) { return c >= '0' && c <= '9'; }
inline bool is_ascii(u8 c) {
  return c == 9u || c == 10u || c == 13u || (c >= 32u && c <= 126u);
}

bool bytes_equal(const u8 *a, const char *b, u32 n) {
  for (u32 i = 0u; i < n; i++) {
    if (a[i] != static_cast<u8>(b[i])) return false;
  }
  return true;
}

void skip_ws() {
  while (g_pos < g_len && is_space(g_src[g_pos])) g_pos++;
}

bool consume_char(u8 c) {
  skip_ws();
  if (g_pos >= g_len || g_src[g_pos] != c) return false;
  g_pos++;
  g_tokens++;
  return true;
}

bool consume_pair(u8 a, u8 b) {
  skip_ws();
  if (g_pos + 1u >= g_len || g_src[g_pos] != a || g_src[g_pos + 1u] != b) return false;
  g_pos += 2u;
  g_tokens++;
  return true;
}

bool consume_word(const char *word, u32 n) {
  skip_ws();
  if (g_pos + n > g_len || !bytes_equal(g_src + g_pos, word, n)) return false;
  if (g_pos + n < g_len && (is_alpha(g_src[g_pos + n]) || is_digit(g_src[g_pos + n]))) return false;
  g_pos += n;
  g_tokens++;
  return true;
}

void emit_byte(u8 value) {
  if (g_expr_len < MAX_EXPR_BYTES) g_expr[g_expr_len++] = value;
  else g_error = -20;
}

void emit_sleb(i32 value) {
  bool more = true;
  while (more) {
    u8 byte = static_cast<u8>(value & 0x7f);
    value >>= 7;
    bool sign = (byte & 0x40u) != 0u;
    more = !((value == 0 && !sign) || (value == -1 && sign));
    if (more) byte |= 0x80u;
    emit_byte(byte);
  }
}

void emit_const(u32 value) {
  emit_byte(0x41u);
  emit_sleb(static_cast<i32>(value));
  g_ast++;
  g_instructions++;
}

u32 signed_right(u32 value, u32 count) {
  if (count == 0u) return value;
  if ((value & 0x80000000u) == 0u) return value >> count;
  return (value >> count) | (~0u << (32u - count));
}

bool parse_or(u32 *value);

bool parse_primary(u32 *value) {
  skip_ws();
  if (consume_char('(')) {
    if (!parse_or(value) || !consume_char(')')) return false;
    return true;
  }
  if (consume_char('-')) {
    emit_byte(0x41u);
    emit_byte(0x00u);
    g_instructions++;
    if (!parse_primary(value)) return false;
    emit_byte(0x6bu);
    g_ast++;
    g_instructions++;
    *value = 0u - *value;
    return true;
  }
  if (g_pos < g_len && is_digit(g_src[g_pos])) {
    u32 parsed = 0u;
    while (g_pos < g_len && is_digit(g_src[g_pos])) {
      u32 digit = static_cast<u32>(g_src[g_pos++] - '0');
      if (parsed > 214748364u || (parsed == 214748364u && digit > 7u)) return false;
      parsed = parsed * 10u + digit;
    }
    g_tokens++;
    emit_const(parsed);
    *value = parsed;
    return true;
  }
  if (consume_word("BASE", 4u)) {
    emit_const(g_base);
    *value = g_base;
    return true;
  }
  return false;
}

bool parse_mul(u32 *value) {
  if (!parse_primary(value)) return false;
  while (consume_char('*')) {
    u32 right = 0u;
    if (!parse_primary(&right)) return false;
    emit_byte(0x6cu);
    g_ast++;
    g_instructions++;
    *value = *value * right;
  }
  return true;
}

bool parse_add(u32 *value) {
  if (!parse_mul(value)) return false;
  for (;;) {
    skip_ws();
    u8 op = g_pos < g_len ? g_src[g_pos] : 0u;
    if (op != '+' && op != '-') break;
    g_pos++;
    g_tokens++;
    u32 right = 0u;
    if (!parse_mul(&right)) return false;
    emit_byte(op == '+' ? 0x6au : 0x6bu);
    g_ast++;
    g_instructions++;
    *value = op == '+' ? (*value + right) : (*value - right);
  }
  return true;
}

bool parse_shift(u32 *value) {
  if (!parse_add(value)) return false;
  for (;;) {
    u8 opcode = 0u;
    if (consume_pair('<', '<')) opcode = 0x74u;
    else if (consume_pair('>', '>')) opcode = 0x75u;
    else break;
    u32 right = 0u;
    if (!parse_add(&right) || right >= 32u) return false;
    emit_byte(opcode);
    g_ast++;
    g_instructions++;
    *value = opcode == 0x74u ? (*value << right) : signed_right(*value, right);
  }
  return true;
}

bool parse_and(u32 *value) {
  if (!parse_shift(value)) return false;
  while (consume_char('&')) {
    u32 right = 0u;
    if (!parse_shift(&right)) return false;
    emit_byte(0x71u);
    g_ast++;
    g_instructions++;
    *value &= right;
  }
  return true;
}

bool parse_xor(u32 *value) {
  if (!parse_and(value)) return false;
  while (consume_char('^')) {
    u32 right = 0u;
    if (!parse_and(&right)) return false;
    emit_byte(0x73u);
    g_ast++;
    g_instructions++;
    *value ^= right;
  }
  return true;
}

bool parse_or(u32 *value) {
  if (!parse_xor(value)) return false;
  while (consume_char('|')) {
    u32 right = 0u;
    if (!parse_xor(&right)) return false;
    emit_byte(0x72u);
    g_ast++;
    g_instructions++;
    *value |= right;
  }
  return true;
}

u32 put_uleb(u8 *out, u32 pos, u32 value) {
  do {
    u8 b = static_cast<u8>(value & 0x7fu);
    value >>= 7;
    if (value) b |= 0x80u;
    out[pos++] = b;
  } while (value);
  return pos;
}

u32 put_bytes(u8 *out, u32 pos, const u8 *values, u32 count) {
  for (u32 i = 0u; i < count; i++) out[pos++] = values[i];
  return pos;
}

i32 compile_one(const u8 *source, u32 source_len, const u8 *header, u32 header_len,
                u8 *out, u32 capacity) {
  constexpr char INC[] = "#include \"fixture.h\"\n";
  constexpr char DEF[] = "#define BASE ";
  constexpr u8 MAGIC[8] = {0u, 97u, 115u, 109u, 1u, 0u, 0u, 0u};
  constexpr u8 TYPE_SEC[7] = {1u, 5u, 1u, 0x60u, 0u, 1u, 0x7fu};
  constexpr u8 FUNC_SEC[4] = {3u, 2u, 1u, 0u};
  constexpr u8 EXPORT_SEC[10] = {7u, 8u, 1u, 4u, 't', 'e', 's', 't', 0u, 0u};

  g_error = 0;
  g_expr_len = 0u;
  g_tokens = 0u;
  g_ast = 2u;
  g_instructions = 0u;

  for (u32 i = 0u; i < source_len; i++) if (!is_ascii(source[i])) return -9;
  if (source_len < 21u || !bytes_equal(source, INC, 21u)) return -1;
  for (u32 i = 0u; i < header_len; i++) if (!is_ascii(header[i])) return -10;
  if (header_len < 15u || !bytes_equal(header, DEF, 13u) || header[header_len - 1u] != '\n') return -2;

  u32 hp = 13u;
  bool negative = false;
  if (header[hp] == '-') {
    negative = true;
    hp++;
  }
  if (hp >= header_len - 1u || !is_digit(header[hp])) return -3;
  u32 base = 0u;
  while (hp < header_len - 1u && is_digit(header[hp])) {
    u32 digit = static_cast<u32>(header[hp++] - '0');
    if (base > 214748364u || (base == 214748364u && digit > (negative ? 8u : 7u))) return -4;
    base = base * 10u + digit;
  }
  if (hp != header_len - 1u) return -5;
  g_base = negative ? (0u - base) : base;

  g_src = source + 21u;
  g_len = source_len - 21u;
  g_pos = 0u;

  u32 expr_val = 0u;
  if (!consume_word("int", 3u) || !consume_word("test", 4u) || !consume_char('(') ||
      !consume_word("void", 4u) || !consume_char(')') || !consume_char('{') ||
      !consume_word("return", 6u) || !parse_or(&expr_val) || !consume_char(';') ||
      !consume_char('}')) {
    return -6;
  }
  skip_ws();
  if (g_pos != g_len || g_error != 0) return -7;

  u32 body_len = 1u + g_expr_len + 1u;
  u32 body_leb_len = body_len < 128u ? 1u : 2u;
  u32 code_payload_len = 1u + body_leb_len + body_len;
  u32 total = 8u + 7u + 4u + 10u + 1u + (code_payload_len < 128u ? 1u : 2u) + code_payload_len;
  if (capacity < total) return -8;

  u32 p = 0u;
  p = put_bytes(out, p, MAGIC, 8u);
  p = put_bytes(out, p, TYPE_SEC, 7u);
  p = put_bytes(out, p, FUNC_SEC, 4u);
  p = put_bytes(out, p, EXPORT_SEC, 10u);
  out[p++] = 10u;
  p = put_uleb(out, p, code_payload_len);
  out[p++] = 1u;
  p = put_uleb(out, p, body_len);
  out[p++] = 0u;
  p = put_bytes(out, p, g_expr, g_expr_len);
  out[p++] = 0x0bu;
  return static_cast<i32>(p);
}

inline u32 read_u32le(const u8 *b, u32 p) {
  return static_cast<u32>(b[p]) | (static_cast<u32>(b[p + 1u]) << 8) |
         (static_cast<u32>(b[p + 2u]) << 16) | (static_cast<u32>(b[p + 3u]) << 24);
}

}  // namespace

extern "C" {

__attribute__((export_name("get_input_ptr")))
u32 get_input_ptr() {
  return static_cast<u32>(reinterpret_cast<unsigned long>(input_buf));
}

__attribute__((export_name("get_output_ptr")))
u32 get_output_ptr() {
  return static_cast<u32>(reinterpret_cast<unsigned long>(output_buf));
}

__attribute__((export_name("get_result_ptr")))
u32 get_result_ptr() {
  return static_cast<u32>(reinterpret_cast<unsigned long>(result_buf));
}

__attribute__((export_name("c_to_wasm_compile")))
i32 c_to_wasm_compile(u32 batch_len) {
  if (batch_len < 4u || batch_len > MAX_BATCH_BYTES) return -100;
  u32 count = read_u32le(input_buf, 0u);
  u32 pos = 4u;
  u32 out_pos = 0u;
  u32 total_tokens = 0u;
  u32 total_ast = 0u;
  u32 total_insns = 0u;
  u32 fnv = 0x811c9dc5u;

  for (u32 idx = 0u; idx < count; idx++) {
    if (pos + 8u > batch_len) return -101;
    u32 src_len = read_u32le(input_buf, pos);
    u32 hdr_len = read_u32le(input_buf, pos + 4u);
    pos += 8u;
    if (pos + src_len + hdr_len > batch_len) return -102;
    const u8 *src = input_buf + pos;
    const u8 *hdr = src + src_len;
    pos += src_len + hdr_len;

    i32 mod_len = compile_one(src, src_len, hdr, hdr_len, g_mod, MAX_MOD_BYTES);
    if (mod_len <= 0) return mod_len;
    u32 mlen = static_cast<u32>(mod_len);
    if (out_pos + mlen > MAX_OUT_BYTES) return -103;
    for (u32 i = 0u; i < mlen; i++) {
      u8 byte = g_mod[i];
      output_buf[out_pos++] = byte;
      fnv = (fnv ^ static_cast<u32>(byte)) * 0x01000193u;
    }
    total_tokens += g_tokens;
    total_ast += g_ast;
    total_insns += g_instructions;
  }

  result_buf[0] = count;
  result_buf[1] = out_pos;
  result_buf[2] = total_tokens;
  result_buf[3] = total_ast;
  result_buf[4] = total_insns;
  result_buf[5] = fnv;
  return static_cast<i32>(out_pos);
}

}  // extern "C"
