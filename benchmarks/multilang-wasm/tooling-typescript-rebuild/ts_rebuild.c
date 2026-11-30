#include <stdint.h>

#define MAX_INPUT 1572864u
#define MAX_OUTPUT 524288u
#define MAX_MODULES 1024u
#define MAX_EDGES 8192u
#define MAX_TOKENS 1024u
#define SYM_CAP 4096u
#define SYM_MASK 4095u

#define TOK_IDENT 1u
#define TOK_NUMBER 2u
#define TOK_STRING 3u
#define TOK_PUNCT 4u

static uint8_t input_buffer[MAX_INPUT];
static uint8_t output_buffer[MAX_OUTPUT];
static uint32_t result_buffer[6];

static uint32_t mod_imp_start[MAX_MODULES];
static uint32_t mod_imp_count[MAX_MODULES];
static uint32_t mod_imp_ids[MAX_EDGES];
static uint32_t mod_src_off[MAX_MODULES];
static uint32_t mod_src_len[MAX_MODULES];

static uint32_t rev_deg[MAX_MODULES];
static uint32_t rev_head[MAX_MODULES + 1u];
static uint32_t rev_cursor[MAX_MODULES];
static uint32_t rev_edges[MAX_EDGES];

static uint8_t visited[MAX_MODULES];
static uint32_t queue_buf[MAX_MODULES];

static uint32_t sym_hash[SYM_CAP];
static uint16_t sym_arity[SYM_CAP];
static uint8_t sym_kind[SYM_CAP];
static uint8_t sym_used[SYM_CAP];

static uint8_t tok_kind[MAX_TOKENS];
static uint32_t tok_off[MAX_TOKENS];
static uint32_t tok_len[MAX_TOKENS];

static uint32_t g_out_pos = 0;

static inline uint32_t read_le32(const uint8_t *buf, uint32_t off) {
  return (uint32_t)buf[off] |
         ((uint32_t)buf[off + 1u] << 8) |
         ((uint32_t)buf[off + 2u] << 16) |
         ((uint32_t)buf[off + 3u] << 24);
}

static inline int is_ws(uint8_t b) {
  return b == 32u || b == 9u || b == 10u || b == 13u || b == 12u;
}

static inline int is_ident_start(uint8_t b) {
  return (b >= 97u && b <= 122u) || (b >= 65u && b <= 90u) || b == 95u || b == 36u;
}

static inline int is_ident_cont(uint8_t b) {
  return is_ident_start(b) || (b >= 48u && b <= 57u);
}

static inline int is_digit(uint8_t b) {
  return b >= 48u && b <= 57u;
}

static inline int is_word_tok(uint8_t kind) {
  return kind == TOK_IDENT || kind == TOK_NUMBER;
}

static inline uint32_t fnv1a_slice(const uint8_t *buf, uint32_t off, uint32_t len) {
  uint32_t h = 0x811c9dc5u;
  for (uint32_t i = 0; i < len; i++) {
    h ^= (uint32_t)buf[off + i];
    h *= 0x01000193u;
  }
  return h;
}

static void sym_insert(uint32_t h, uint16_t arity, uint8_t kind) {
  uint32_t slot = h & SYM_MASK;
  for (uint32_t step = 0; step < SYM_CAP; step++) {
    if (sym_used[slot] == 0u || sym_hash[slot] == h) {
      sym_used[slot] = 1u;
      sym_hash[slot] = h;
      sym_arity[slot] = arity;
      sym_kind[slot] = kind;
      return;
    }
    slot = (slot + 1u) & SYM_MASK;
  }
}

static int32_t sym_lookup(uint32_t h) {
  uint32_t slot = h & SYM_MASK;
  for (uint32_t step = 0; step < SYM_CAP; step++) {
    if (sym_used[slot] == 0u) return -1;
    if (sym_hash[slot] == h) return (int32_t)slot;
    slot = (slot + 1u) & SYM_MASK;
  }
  return -1;
}

static inline void emit_byte(uint8_t b) {
  if (g_out_pos < MAX_OUTPUT) {
    output_buffer[g_out_pos++] = b;
  }
}

static void emit_banner(uint32_t mod_id) {
  emit_byte(47u);
  emit_byte(42u);
  emit_byte(109u);
  uint8_t digits[10];
  uint32_t dlen = 0;
  uint32_t v = mod_id;
  if (v == 0u) {
    digits[dlen++] = 48u;
  } else {
    while (v > 0u) {
      digits[dlen++] = (uint8_t)(48u + (v % 10u));
      v /= 10u;
    }
  }
  for (uint32_t i = dlen; i > 0u; i--) {
    emit_byte(digits[i - 1u]);
  }
  emit_byte(42u);
  emit_byte(47u);
  emit_byte(10u);
}

static int tok_eq(uint32_t ti, const char *kw, uint32_t kw_len) {
  if (tok_kind[ti] != TOK_IDENT || tok_len[ti] != kw_len) return 0;
  uint32_t off = tok_off[ti];
  for (uint32_t i = 0; i < kw_len; i++) {
    if (input_buffer[off + i] != (uint8_t)kw[i]) return 0;
  }
  return 1;
}

static inline int tok_is_punct(uint32_t ti, uint8_t ch) {
  return tok_kind[ti] == TOK_PUNCT && input_buffer[tok_off[ti]] == ch;
}

static uint32_t skip_type_until(uint32_t start_ti, uint32_t ntok, uint32_t mode) {
  uint32_t ti = start_ti;
  uint32_t d_paren = 0, d_brace = 0, d_brack = 0, d_angle = 0;
  while (ti < ntok) {
    if (tok_kind[ti] == TOK_PUNCT) {
      uint8_t c = input_buffer[tok_off[ti]];
      if (d_paren == 0u && d_brace == 0u && d_brack == 0u && d_angle == 0u) {
        if (mode == 0u && (c == 44u || c == 41u || c == 61u)) break;
        if (mode == 1u && (c == 123u || c == 59u)) break;
        if (mode == 2u && (c == 61u || c == 59u || c == 44u)) break;
        if (mode == 3u && c == 59u) break;
      }
      if (c == 40u) d_paren++;
      else if (c == 41u && d_paren > 0u) d_paren--;
      else if (c == 123u) d_brace++;
      else if (c == 125u && d_brace > 0u) d_brace--;
      else if (c == 91u) d_brack++;
      else if (c == 93u && d_brack > 0u) d_brack--;
      else if (c == 60u) d_angle++;
      else if (c == 62u && d_angle > 0u) d_angle--;
    }
    ti++;
  }
  return ti;
}

static void emit_token(uint32_t ti, uint8_t *last_kind, uint8_t *last_byte) {
  uint8_t k = tok_kind[ti];
  uint32_t off = tok_off[ti];
  uint32_t len = tok_len[ti];
  uint8_t first_b = input_buffer[off];
  if (*last_byte != 0u) {
    if ((is_word_tok(*last_kind) && is_word_tok(k)) ||
        (*last_byte == 43u && first_b == 43u) ||
        (*last_byte == 45u && first_b == 45u)) {
      emit_byte(32u);
    }
  }
  for (uint32_t p = 0; p < len; p++) {
    emit_byte(input_buffer[off + p]);
  }
  *last_kind = k;
  *last_byte = input_buffer[off + len - 1u];
  if (k == TOK_PUNCT && (first_b == 59u || first_b == 123u || first_b == 125u)) {
    emit_byte(10u);
    *last_kind = 0u;
    *last_byte = 0u;
  }
}

static uint32_t fail_zero(void) {
  for (uint32_t i = 0; i < 6u; i++) result_buffer[i] = 0u;
  return 0u;
}

__attribute__((export_name("get_input_ptr")))
uint32_t get_input_ptr(void) {
  return (uint32_t)(uintptr_t)input_buffer;
}

__attribute__((export_name("get_output_ptr")))
uint32_t get_output_ptr(void) {
  return (uint32_t)(uintptr_t)output_buffer;
}

__attribute__((export_name("get_result_ptr")))
uint32_t get_result_ptr(void) {
  return (uint32_t)(uintptr_t)result_buffer;
}

__attribute__((export_name("ts_rebuild")))
uint32_t ts_rebuild(uint32_t input_len) {
  g_out_pos = 0u;

  if (input_len < 8u || input_len > MAX_INPUT) return fail_zero();

  uint32_t module_count = read_le32(input_buffer, 0u);
  uint32_t edited_id = read_le32(input_buffer, 4u);
  if (module_count == 0u || module_count > MAX_MODULES || edited_id >= module_count) {
    return fail_zero();
  }

  for (uint32_t m = 0; m < module_count; m++) {
    rev_deg[m] = 0u;
    visited[m] = 0u;
  }

  uint32_t pos = 8u;
  uint32_t total_edges = 0u;
  for (uint32_t m = 0; m < module_count; m++) {
    if (pos + 4u > input_len) return fail_zero();
    uint32_t imp_count = read_le32(input_buffer, pos);
    pos += 4u;
    if (imp_count > 16u || pos + imp_count * 4u + 8u > input_len ||
        total_edges + imp_count > MAX_EDGES) {
      return fail_zero();
    }
    mod_imp_start[m] = total_edges;
    mod_imp_count[m] = imp_count;
    for (uint32_t k = 0; k < imp_count; k++) {
      uint32_t dep = read_le32(input_buffer, pos);
      pos += 4u;
      if (dep >= module_count) return fail_zero();
      mod_imp_ids[total_edges++] = dep;
      rev_deg[dep]++;
    }
    uint32_t src_off = read_le32(input_buffer, pos);
    pos += 4u;
    uint32_t src_len = read_le32(input_buffer, pos);
    pos += 4u;
    if (src_off > input_len || src_len > input_len - src_off) return fail_zero();
    mod_src_off[m] = src_off;
    mod_src_len[m] = src_len;
  }

  // Build CSR reverse-dependency adjacency graph
  uint32_t sum = 0u;
  for (uint32_t m = 0; m < module_count; m++) {
    rev_head[m] = sum;
    rev_cursor[m] = sum;
    sum += rev_deg[m];
  }
  rev_head[module_count] = sum;

  for (uint32_t m = 0; m < module_count; m++) {
    uint32_t start = mod_imp_start[m];
    uint32_t cnt = mod_imp_count[m];
    for (uint32_t k = 0; k < cnt; k++) {
      uint32_t dep = mod_imp_ids[start + k];
      rev_edges[rev_cursor[dep]++] = m;
    }
  }

  // BFS from edited_id
  uint32_t q_head = 0u;
  uint32_t q_tail = 0u;
  visited[edited_id] = 1u;
  queue_buf[q_tail++] = edited_id;

  while (q_head < q_tail) {
    uint32_t cur = queue_buf[q_head++];
    uint32_t e_start = rev_head[cur];
    uint32_t e_end = rev_head[cur + 1u];
    for (uint32_t e = e_start; e < e_end; e++) {
      uint32_t nxt = rev_edges[e];
      if (visited[nxt] == 0u) {
        visited[nxt] = 1u;
        queue_buf[q_tail++] = nxt;
      }
    }
  }
  uint32_t rebuilt_modules = q_tail;

  for (uint32_t i = 0; i < SYM_CAP; i++) sym_used[i] = 0u;

  uint32_t stripped_decls = 0u;
  uint32_t exported_symbols = 0u;
  uint32_t validation_errors = 0u;

  for (uint32_t m = 0; m < module_count; m++) {
    if (visited[m] == 0u) continue;

    uint32_t start = mod_src_off[m];
    uint32_t end = start + mod_src_len[m];
    uint32_t ntok = 0u;
    uint32_t i = start;

    while (i < end && ntok < MAX_TOKENS) {
      uint8_t b = input_buffer[i];
      if (is_ws(b)) {
        i++;
      } else if (b == 47u && i + 1u < end && input_buffer[i + 1u] == 47u) {
        i += 2u;
        while (i < end && input_buffer[i] != 10u && input_buffer[i] != 13u) i++;
      } else if (b == 47u && i + 1u < end && input_buffer[i + 1u] == 42u) {
        i += 2u;
        while (i + 1u < end && !(input_buffer[i] == 42u && input_buffer[i + 1u] == 47u)) i++;
        if (i + 1u < end) i += 2u;
        else i = end;
      } else if (b == 34u || b == 39u) {
        uint8_t q = b;
        uint32_t s0 = i++;
        while (i < end) {
          uint8_t c = input_buffer[i++];
          if (c == 92u && i < end) i++;
          else if (c == q) break;
        }
        tok_kind[ntok] = TOK_STRING;
        tok_off[ntok] = s0;
        tok_len[ntok] = i - s0;
        ntok++;
      } else if (is_ident_start(b)) {
        uint32_t s0 = i++;
        while (i < end && is_ident_cont(input_buffer[i])) i++;
        tok_kind[ntok] = TOK_IDENT;
        tok_off[ntok] = s0;
        tok_len[ntok] = i - s0;
        ntok++;
      } else if (is_digit(b)) {
        uint32_t s0 = i++;
        while (i < end && (is_ident_cont(input_buffer[i]) || input_buffer[i] == 46u)) i++;
        tok_kind[ntok] = TOK_NUMBER;
        tok_off[ntok] = s0;
        tok_len[ntok] = i - s0;
        ntok++;
      } else {
        tok_kind[ntok] = TOK_PUNCT;
        tok_off[ntok] = i;
        tok_len[ntok] = 1u;
        ntok++;
        i++;
      }
    }

    emit_banner(m);

    uint8_t last_kind = 0u;
    uint8_t last_byte = 0u;
    uint32_t brace_depth = 0u;
    uint32_t ti = 0u;

    while (ti < ntok) {
      // 1. import type ... ;
      if (brace_depth == 0u && tok_eq(ti, "import", 6u) &&
          ti + 1u < ntok && tok_eq(ti + 1u, "type", 4u)) {
        stripped_decls++;
        ti += 2u;
        while (ti < ntok && !tok_is_punct(ti, 59u)) ti++;
        if (ti < ntok) ti++;
        continue;
      }

      // 2. [export] interface Name ... { ... }
      if (brace_depth == 0u &&
          (tok_eq(ti, "interface", 9u) ||
           (tok_eq(ti, "export", 6u) && ti + 1u < ntok && tok_eq(ti + 1u, "interface", 9u)))) {
        stripped_decls++;
        if (tok_eq(ti, "export", 6u)) ti++;
        ti++;
        while (ti < ntok && !tok_is_punct(ti, 123u)) ti++;
        if (ti < ntok) {
          uint32_t depth = 1u;
          ti++;
          while (ti < ntok && depth > 0u) {
            if (tok_is_punct(ti, 123u)) depth++;
            else if (tok_is_punct(ti, 125u)) depth--;
            ti++;
          }
        }
        continue;
      }

      // 3. [export] type Name = ... ;
      if (brace_depth == 0u &&
          (tok_eq(ti, "type", 4u) ||
           (tok_eq(ti, "export", 6u) && ti + 1u < ntok && tok_eq(ti + 1u, "type", 4u)))) {
        stripped_decls++;
        if (tok_eq(ti, "export", 6u)) ti++;
        ti++;
        ti = skip_type_until(ti, ntok, 3u);
        if (ti < ntok && tok_is_punct(ti, 59u)) ti++;
        continue;
      }

      // 4. [export] function name(params): RetType {
      if (tok_eq(ti, "function", 8u) ||
          (tok_eq(ti, "export", 6u) && ti + 1u < ntok && tok_eq(ti + 1u, "function", 8u))) {
        int is_export = tok_eq(ti, "export", 6u);
        if (is_export) {
          exported_symbols++;
          emit_token(ti++, &last_kind, &last_byte);
        }
        emit_token(ti++, &last_kind, &last_byte);
        uint32_t fn_hash = 0u;
        if (ti < ntok && tok_kind[ti] == TOK_IDENT) {
          fn_hash = fnv1a_slice(input_buffer, tok_off[ti], tok_len[ti]);
          emit_token(ti++, &last_kind, &last_byte);
        } else {
          validation_errors++;
          continue;
        }
        if (ti < ntok && tok_is_punct(ti, 40u)) {
          emit_token(ti++, &last_kind, &last_byte);
          uint16_t param_count = 0u;
          while (ti < ntok && !tok_is_punct(ti, 41u)) {
            if (tok_kind[ti] == TOK_IDENT) {
              param_count++;
              emit_token(ti++, &last_kind, &last_byte);
              if (ti < ntok && tok_is_punct(ti, 63u)) ti++;
              if (ti < ntok && tok_is_punct(ti, 58u)) {
                stripped_decls++;
                ti = skip_type_until(ti + 1u, ntok, 0u);
              }
              if (ti < ntok && tok_is_punct(ti, 61u)) {
                emit_token(ti++, &last_kind, &last_byte);
                uint32_t dp = 0u;
                while (ti < ntok) {
                  if (tok_kind[ti] == TOK_PUNCT) {
                    uint8_t c = input_buffer[tok_off[ti]];
                    if (dp == 0u && (c == 44u || c == 41u)) break;
                    if (c == 40u || c == 123u || c == 91u) dp++;
                    else if ((c == 41u || c == 125u || c == 93u) && dp > 0u) dp--;
                  }
                  emit_token(ti++, &last_kind, &last_byte);
                }
              }
              if (ti < ntok && tok_is_punct(ti, 44u)) {
                emit_token(ti++, &last_kind, &last_byte);
              }
            } else {
              validation_errors++;
              emit_token(ti++, &last_kind, &last_byte);
            }
          }
          if (ti < ntok && tok_is_punct(ti, 41u)) {
            emit_token(ti++, &last_kind, &last_byte);
          } else {
            validation_errors++;
          }
          if (is_export) {
            sym_insert(fn_hash, param_count, 1u);
          }
        }
        if (ti < ntok && tok_is_punct(ti, 58u)) {
          stripped_decls++;
          ti = skip_type_until(ti + 1u, ntok, 1u);
        }
        continue;
      }

      // 5. [export] (const | let | var) ident [: Type] = ...
      int is_var_decl = tok_eq(ti, "const", 5u) || tok_eq(ti, "let", 3u) || tok_eq(ti, "var", 3u);
      int is_export_var = tok_eq(ti, "export", 6u) && ti + 1u < ntok &&
          (tok_eq(ti + 1u, "const", 5u) || tok_eq(ti + 1u, "let", 3u) || tok_eq(ti + 1u, "var", 3u));
      if (is_var_decl || is_export_var) {
        if (is_export_var) {
          exported_symbols++;
          emit_token(ti++, &last_kind, &last_byte);
        }
        emit_token(ti++, &last_kind, &last_byte);
        if (ti < ntok && tok_kind[ti] == TOK_IDENT) {
          if (is_export_var) {
            sym_insert(fnv1a_slice(input_buffer, tok_off[ti], tok_len[ti]), 0u, 2u);
          }
          emit_token(ti++, &last_kind, &last_byte);
          if (ti < ntok && tok_is_punct(ti, 58u)) {
            stripped_decls++;
            ti = skip_type_until(ti + 1u, ntok, 2u);
          }
        }
        continue;
      }

      // 6. Validate call-site symbol arity against rebuilt export symbol table
      if (tok_kind[ti] == TOK_IDENT &&
          ti + 1u < ntok &&
          tok_is_punct(ti + 1u, 40u) &&
          !(ti > 0u && tok_is_punct(ti - 1u, 46u))) {
        int32_t slot = sym_lookup(fnv1a_slice(input_buffer, tok_off[ti], tok_len[ti]));
        if (slot >= 0 && sym_kind[slot] == 1u) {
          uint32_t p = ti + 2u;
          uint16_t arg_count = 0u;
          if (p < ntok && !tok_is_punct(p, 41u)) {
            arg_count = 1u;
            uint32_t dp = 0u;
            while (p < ntok) {
              if (tok_kind[p] == TOK_PUNCT) {
                uint8_t c = input_buffer[tok_off[p]];
                if (dp == 0u && c == 41u) break;
                if (dp == 0u && c == 44u) arg_count++;
                else if (c == 40u || c == 123u || c == 91u) dp++;
                else if ((c == 41u || c == 125u || c == 93u) && dp > 0u) dp--;
              }
              p++;
            }
          }
          if (arg_count != sym_arity[slot]) {
            validation_errors++;
          }
        }
      }

      if (tok_is_punct(ti, 123u)) brace_depth++;
      else if (tok_is_punct(ti, 125u) && brace_depth > 0u) brace_depth--;

      emit_token(ti++, &last_kind, &last_byte);
    }
  }

  if (validation_errors != 0u) return fail_zero();

  uint32_t bundle_hash = 0x811c9dc5u;
  for (uint32_t i = 0; i < g_out_pos; i++) {
    bundle_hash ^= (uint32_t)output_buffer[i];
    bundle_hash *= 0x01000193u;
  }

  result_buffer[0] = module_count;
  result_buffer[1] = rebuilt_modules;
  result_buffer[2] = stripped_decls;
  result_buffer[3] = exported_symbols;
  result_buffer[4] = g_out_pos;
  result_buffer[5] = bundle_hash;
  return g_out_pos;
}
