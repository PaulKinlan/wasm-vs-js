/* Deterministic WASI-Style Order Request Handler — C / Linear-Memory Wasm
 *
 * Bit-identical mirror of public/benchmarks/server-wasi-request-handler/engine.js:
 *   1. Byte-level JSON object parser for {"id":..,"sku":..,"qty":..,"sig":"<64-hex>"}
 *   2. Pure RFC 2104 HMAC-SHA-256 (over FIPS 180-4 SHA-256) with fixed 32-byte key
 *      and constant-time signature verification
 *   3. 256-SKU seeded in-memory inventory lookup & stock decrement (200 / 401 / 409)
 *   4. Canonical JSON response renderer folded byte-by-byte into FNV-1a digest
 */

typedef unsigned int u32;
typedef int i32;
typedef unsigned char u8;

#define MAX_INPUT_BYTES 262144u
#define SKU_COUNT 256u

static u8 input_buf[MAX_INPUT_BYTES];
static u32 result_buf[6];

static u32 inv_price[SKU_COUNT];
static u32 inv_stock[SKU_COUNT];

static const u8 HMAC_KEY[32] = {
  0x77u, 0x61u, 0x73u, 0x6du, 0x2du, 0x76u, 0x73u, 0x2du,
  0x6au, 0x73u, 0x2du, 0x62u, 0x65u, 0x6eu, 0x63u, 0x68u,
  0x6du, 0x61u, 0x72u, 0x6bu, 0x2du, 0x74u, 0x65u, 0x73u,
  0x74u, 0x2du, 0x6bu, 0x65u, 0x79u, 0x2du, 0x33u, 0x32u,
};

static const u32 SHA256_K[64] = {
  0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
  0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
  0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
  0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
  0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
  0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
  0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
  0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u,
};

static inline u32 rotr32(u32 x, u32 n) {
  return (x >> n) | (x << (32u - n));
}

static void sha256_compress(u32 state[8], const u8 block[64]) {
  u32 w[64];
  for (u32 i = 0u; i < 16u; i++) {
    u32 j = i << 2;
    w[i] = ((u32)block[j] << 24) | ((u32)block[j + 1u] << 16) |
           ((u32)block[j + 2u] << 8) | (u32)block[j + 3u];
  }
  for (u32 i = 16u; i < 64u; i++) {
    u32 w15 = w[i - 15u];
    u32 w2 = w[i - 2u];
    u32 s0 = rotr32(w15, 7u) ^ rotr32(w15, 18u) ^ (w15 >> 3);
    u32 s1 = rotr32(w2, 17u) ^ rotr32(w2, 19u) ^ (w2 >> 10);
    w[i] = w[i - 16u] + s0 + w[i - 7u] + s1;
  }

  u32 a = state[0];
  u32 b = state[1];
  u32 c = state[2];
  u32 d = state[3];
  u32 e = state[4];
  u32 f = state[5];
  u32 g = state[6];
  u32 h = state[7];

  for (u32 i = 0u; i < 64u; i++) {
    u32 S1 = rotr32(e, 6u) ^ rotr32(e, 11u) ^ rotr32(e, 25u);
    u32 ch = (e & f) ^ ((~e) & g);
    u32 temp1 = h + S1 + ch + SHA256_K[i] + w[i];
    u32 S0 = rotr32(a, 2u) ^ rotr32(a, 13u) ^ rotr32(a, 22u);
    u32 maj = (a & b) ^ (a & c) ^ (b & c);
    u32 temp2 = S0 + maj;

    h = g;
    g = f;
    f = e;
    e = d + temp1;
    d = c;
    c = b;
    b = a;
    a = temp1 + temp2;
  }

  state[0] += a;
  state[1] += b;
  state[2] += c;
  state[3] += d;
  state[4] += e;
  state[5] += f;
  state[6] += g;
  state[7] += h;
}

static inline void sha256_reset(u32 state[8]) {
  state[0] = 0x6a09e667u;
  state[1] = 0xbb67ae85u;
  state[2] = 0x3c6ef372u;
  state[3] = 0xa54ff53au;
  state[4] = 0x510e527fu;
  state[5] = 0x9b05688cu;
  state[6] = 0x1f83d9abu;
  state[7] = 0x5be0cd19u;
}

static void sha256_finish_short(u32 state[8], const u8 *data, u32 len, u32 total_bits, u8 out[32]) {
  u8 block[64];
  for (u32 i = 0u; i < 64u; i++) block[i] = 0u;
  for (u32 i = 0u; i < len; i++) block[i] = data[i];
  block[len] = 0x80u;
  block[60] = (u8)((total_bits >> 24) & 0xffu);
  block[61] = (u8)((total_bits >> 16) & 0xffu);
  block[62] = (u8)((total_bits >> 8) & 0xffu);
  block[63] = (u8)(total_bits & 0xffu);
  sha256_compress(state, block);
  for (u32 i = 0u; i < 8u; i++) {
    u32 v = state[i];
    out[i * 4u] = (u8)((v >> 24) & 0xffu);
    out[i * 4u + 1u] = (u8)((v >> 16) & 0xffu);
    out[i * 4u + 2u] = (u8)((v >> 8) & 0xffu);
    out[i * 4u + 3u] = (u8)(v & 0xffu);
  }
}

static void hmac_sha256(const u8 *msg, u32 msg_len, u8 out[32]) {
  u32 state[8];
  u8 pad[64];
  u8 inner[32];

  sha256_reset(state);
  for (u32 i = 0u; i < 32u; i++) pad[i] = (u8)(HMAC_KEY[i] ^ 0x36u);
  for (u32 i = 32u; i < 64u; i++) pad[i] = 0x36u;
  sha256_compress(state, pad);
  sha256_finish_short(state, msg, msg_len, (64u + msg_len) * 8u, inner);

  sha256_reset(state);
  for (u32 i = 0u; i < 32u; i++) pad[i] = (u8)(HMAC_KEY[i] ^ 0x5cu);
  for (u32 i = 32u; i < 64u; i++) pad[i] = 0x5cu;
  sha256_compress(state, pad);
  sha256_finish_short(state, inner, 32u, (64u + 32u) * 8u, out);
}

static inline u32 write_lit(u8 *buf, u32 pos, const char *lit, u32 len) {
  for (u32 i = 0u; i < len; i++) {
    buf[pos++] = (u8)lit[i];
  }
  return pos;
}

static inline u32 write_uint(u8 *buf, u32 pos, u32 val) {
  if (val == 0u) {
    buf[pos++] = 0x30u;
    return pos;
  }
  u32 start = pos;
  while (val > 0u) {
    u32 q = val / 10u;
    buf[pos++] = (u8)(0x30u + (val - q * 10u));
    val = q;
  }
  u32 lo = start;
  u32 hi = pos - 1u;
  while (lo < hi) {
    u8 tmp = buf[lo];
    buf[lo] = buf[hi];
    buf[hi] = tmp;
    lo++;
    hi--;
  }
  return pos;
}

static inline i32 hex_val(u8 b) {
  if (b >= 0x30u && b <= 0x39u) return (i32)(b - 0x30u);
  if (b >= 0x61u && b <= 0x66u) return (i32)(b - 0x61u + 10u);
  if (b >= 0x41u && b <= 0x46u) return (i32)(b - 0x41u + 10u);
  return -1;
}

u32 get_input_ptr(void) {
  return (u32)(unsigned long)input_buf;
}

u32 get_result_ptr(void) {
  return (u32)(unsigned long)result_buf;
}

u32 request_handler(u32 input_len) {
  if (input_len > MAX_INPUT_BYTES) input_len = MAX_INPUT_BYTES;

  for (u32 sku = 0u; sku < SKU_COUNT; sku++) {
    inv_price[sku] = 199u + ((sku * 37u + 13u) % 50u) * 100u;
    inv_stock[sku] = 8u + ((sku * 17u + 5u) % 24u);
  }

  u32 total_reqs = 0u;
  u32 ok_count = 0u;
  u32 auth_fail_count = 0u;
  u32 oos_count = 0u;
  u32 revenue_cents_lo = 0u;
  u32 response_hash = 0x811c9dc5u;

  u8 sig_bytes[32];
  u8 mac_out[32];
  u8 msg_buf[64];
  u8 resp_buf[128];

  u32 pos = 0u;
  while (pos < input_len) {
    u32 line_start = pos;
    while (pos < input_len && input_buf[pos] != 0x0au) pos++;
    u32 line_end = pos;
    if (pos < input_len && input_buf[pos] == 0x0au) pos++;

    u32 p = line_start;
    while (p < line_end && (input_buf[p] == 0x20u || input_buf[p] == 0x09u || input_buf[p] == 0x0du)) p++;
    if (p >= line_end) continue;

    total_reqs++;

    u32 req_id = 0u;
    u32 sku = 0u;
    u32 qty = 0u;
    u32 seen_mask = 0u;
    u32 sig_valid = 0u;
    u32 parse_ok = 1u;

    if (input_buf[p] != 0x7bu) {
      parse_ok = 0u;
    } else {
      p++;
      while (p < line_end) {
        while (p < line_end && (input_buf[p] == 0x20u || input_buf[p] == 0x09u || input_buf[p] == 0x0du)) p++;
        if (p < line_end && input_buf[p] == 0x7du) {
          p++;
          break;
        }
        if (p >= line_end || input_buf[p] != 0x22u) {
          parse_ok = 0u;
          break;
        }
        p++;
        u32 k_start = p;
        while (p < line_end && input_buf[p] != 0x22u) p++;
        if (p >= line_end) {
          parse_ok = 0u;
          break;
        }
        u32 k_len = p - k_start;
        p++;

        while (p < line_end && (input_buf[p] == 0x20u || input_buf[p] == 0x09u || input_buf[p] == 0x0du)) p++;
        if (p >= line_end || input_buf[p] != 0x3au) {
          parse_ok = 0u;
          break;
        }
        p++;
        while (p < line_end && (input_buf[p] == 0x20u || input_buf[p] == 0x09u || input_buf[p] == 0x0du)) p++;

        u32 key_kind = 0u;
        if (k_len == 2u && input_buf[k_start] == 0x69u && input_buf[k_start + 1u] == 0x64u) {
          key_kind = 1u;
        } else if (
          k_len == 3u && input_buf[k_start] == 0x73u &&
          input_buf[k_start + 1u] == 0x6bu && input_buf[k_start + 2u] == 0x75u
        ) {
          key_kind = 2u;
        } else if (
          k_len == 3u && input_buf[k_start] == 0x71u &&
          input_buf[k_start + 1u] == 0x74u && input_buf[k_start + 2u] == 0x79u
        ) {
          key_kind = 3u;
        } else if (
          k_len == 3u && input_buf[k_start] == 0x73u &&
          input_buf[k_start + 1u] == 0x69u && input_buf[k_start + 2u] == 0x67u
        ) {
          key_kind = 4u;
        }

        if (key_kind >= 1u && key_kind <= 3u) {
          if (p >= line_end || input_buf[p] < 0x30u || input_buf[p] > 0x39u) {
            parse_ok = 0u;
            break;
          }
          u32 val = 0u;
          while (p < line_end && input_buf[p] >= 0x30u && input_buf[p] <= 0x39u) {
            val = val * 10u + (u32)(input_buf[p] - 0x30u);
            p++;
          }
          if (key_kind == 1u) { req_id = val; seen_mask |= 1u; }
          else if (key_kind == 2u) { sku = val; seen_mask |= 2u; }
          else { qty = val; seen_mask |= 4u; }
        } else if (key_kind == 4u) {
          if (p >= line_end || input_buf[p] != 0x22u) {
            parse_ok = 0u;
            break;
          }
          p++;
          u32 s_start = p;
          while (p < line_end && input_buf[p] != 0x22u) p++;
          if (p >= line_end) {
            parse_ok = 0u;
            break;
          }
          u32 s_len = p - s_start;
          p++;
          if (s_len == 64u) {
            u32 ok_hex = 1u;
            for (u32 i = 0u; i < 32u; i++) {
              i32 hi = hex_val(input_buf[s_start + (i << 1)]);
              i32 lo = hex_val(input_buf[s_start + (i << 1) + 1u]);
              if (hi < 0 || lo < 0) {
                ok_hex = 0u;
                break;
              }
              sig_bytes[i] = (u8)((hi << 4) | lo);
            }
            sig_valid = ok_hex;
          } else {
            sig_valid = 0u;
          }
          seen_mask |= 8u;
        } else {
          if (p < line_end && input_buf[p] == 0x22u) {
            p++;
            while (p < line_end && input_buf[p] != 0x22u) p++;
            if (p < line_end) p++;
          } else {
            while (p < line_end && input_buf[p] != 0x2cu && input_buf[p] != 0x7du) p++;
          }
        }

        while (p < line_end && (input_buf[p] == 0x20u || input_buf[p] == 0x09u || input_buf[p] == 0x0du)) p++;
        if (p < line_end && input_buf[p] == 0x2cu) {
          p++;
        } else if (p < line_end && input_buf[p] == 0x7du) {
          p++;
          break;
        } else {
          parse_ok = 0u;
          break;
        }
      }
    }

    u32 auth_ok = 0u;
    if (parse_ok && seen_mask == 15u && sig_valid) {
      u32 mlen = 0u;
      mlen = write_uint(msg_buf, mlen, req_id);
      msg_buf[mlen++] = 0x3au;
      mlen = write_uint(msg_buf, mlen, sku);
      msg_buf[mlen++] = 0x3au;
      mlen = write_uint(msg_buf, mlen, qty);

      hmac_sha256(msg_buf, mlen, mac_out);
      u32 diff = 0u;
      for (u32 i = 0u; i < 32u; i++) {
        diff |= (u32)(mac_out[i] ^ sig_bytes[i]);
      }
      if (diff == 0u) auth_ok = 1u;
    }

    u32 rlen = 0u;
    if (!auth_ok) {
      auth_fail_count++;
      rlen = write_lit(resp_buf, rlen, "{\"id\":", 6u);
      rlen = write_uint(resp_buf, rlen, req_id);
      rlen = write_lit(resp_buf, rlen, ",\"status\":401,\"error\":\"unauthorized\"}\n", 38u);
    } else if (sku < SKU_COUNT && qty > 0u && inv_stock[sku] >= qty) {
      inv_stock[sku] -= qty;
      u32 remaining = inv_stock[sku];
      u32 total = inv_price[sku] * qty;
      revenue_cents_lo += total;
      ok_count++;
      rlen = write_lit(resp_buf, rlen, "{\"id\":", 6u);
      rlen = write_uint(resp_buf, rlen, req_id);
      rlen = write_lit(resp_buf, rlen, ",\"status\":200,\"sku\":", 20u);
      rlen = write_uint(resp_buf, rlen, sku);
      rlen = write_lit(resp_buf, rlen, ",\"qty\":", 7u);
      rlen = write_uint(resp_buf, rlen, qty);
      rlen = write_lit(resp_buf, rlen, ",\"total\":", 9u);
      rlen = write_uint(resp_buf, rlen, total);
      rlen = write_lit(resp_buf, rlen, ",\"stock\":", 9u);
      rlen = write_uint(resp_buf, rlen, remaining);
      resp_buf[rlen++] = 0x7du;
      resp_buf[rlen++] = 0x0au;
    } else {
      oos_count++;
      u32 remaining = (sku < SKU_COUNT) ? inv_stock[sku] : 0u;
      rlen = write_lit(resp_buf, rlen, "{\"id\":", 6u);
      rlen = write_uint(resp_buf, rlen, req_id);
      rlen = write_lit(resp_buf, rlen, ",\"status\":409,\"sku\":", 20u);
      rlen = write_uint(resp_buf, rlen, sku);
      rlen = write_lit(resp_buf, rlen, ",\"error\":\"out_of_stock\",\"stock\":", 32u);
      rlen = write_uint(resp_buf, rlen, remaining);
      resp_buf[rlen++] = 0x7du;
      resp_buf[rlen++] = 0x0au;
    }

    for (u32 i = 0u; i < rlen; i++) {
      response_hash = (response_hash ^ (u32)resp_buf[i]) * 0x01000193u;
    }
  }

  result_buf[0] = total_reqs;
  result_buf[1] = ok_count;
  result_buf[2] = auth_fail_count;
  result_buf[3] = oos_count;
  result_buf[4] = revenue_cents_lo;
  result_buf[5] = response_hash;
  return response_hash;
}
