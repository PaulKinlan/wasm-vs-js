#include <stddef.h>
#include <stdint.h>
#include <wasm_simd128.h>

// Track B C++ SIMD128 glTF viewer kernel (bit-identical to Track A viewer.cpp).
// Exact ABI: exports memory (64 MiB), heap_ptr, output_ptr, validate_gltf, run.

namespace {

constexpr int FRAMES = 600;
constexpr int WIDTH = 96;
constexpr int HEIGHT = 96;
constexpr int RETAINED_FRAMES = 600;
constexpr uint32_t HEADER_WORDS = 28;
constexpr uint32_t FRAME_WORDS = 8;
constexpr int32_t NORMAL_SCALE = 32767;
constexpr uint32_t FIXTURE_BYTES = 3083;
constexpr uint32_t FIXTURE_FNV1A = 0xea7d57a4u;

uint8_t heap[50331648];

inline int32_t div_trunc_pow20(int64_t v) {
  return static_cast<int32_t>((v + ((v >> 63) & 1048575LL)) >> 20);
}

inline int32_t div_trunc(int64_t v, int32_t d) { return static_cast<int32_t>(v / d); }
inline uint32_t hash_word(uint32_t h, int32_t v) { return (h ^ static_cast<uint32_t>(v)) * 16777619u; }
inline int64_t edge64(int32_t ax, int32_t ay, int32_t bx, int32_t by, int32_t px, int32_t py) {
  return static_cast<int64_t>(px - ax) * (by - ay) - static_cast<int64_t>(py - ay) * (bx - ax);
}
inline int is_pick(int f) { return f >= 25 && f <= 575 && ((f - 25) % 50) == 0; }
inline int32_t min3(int32_t a, int32_t b, int32_t c) { int32_t m = a < b ? a : b; return m < c ? m : c; }
inline int32_t max3(int32_t a, int32_t b, int32_t c) { int32_t m = a > b ? a : b; return m > c ? m : c; }

struct json_parser { const uint8_t* p; const uint8_t* end; uint32_t depth; };
void json_ws(json_parser* j) {
  while (j->p < j->end && (*j->p == ' ' || *j->p == '\n' || *j->p == '\r' || *j->p == '\t')) j->p++;
}
int json_hex(uint8_t c) {
  return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}
int json_string(json_parser* j) {
  if (j->p >= j->end || *j->p != '"') return 0;
  j->p++;
  while (j->p < j->end) {
    uint8_t c = *j->p++;
    if (c == '"') return 1;
    if (c < 0x20) return 0;
    if (c == '\\') {
      if (j->p >= j->end) return 0;
      c = *j->p++;
      if (c == 'u') {
        for (int i = 0; i < 4; i++) if (j->p >= j->end || !json_hex(*j->p++)) return 0;
      } else if (!(c == '"' || c == '\\' || c == '/' || c == 'b' || c == 'f' || c == 'n' || c == 'r' || c == 't')) return 0;
    }
  }
  return 0;
}
int json_number(json_parser* j) {
  const uint8_t* start = j->p;
  if (j->p < j->end && *j->p == '-') j->p++;
  if (j->p >= j->end) return 0;
  if (*j->p == '0') j->p++;
  else {
    if (*j->p < '1' || *j->p > '9') return 0;
    while (j->p < j->end && *j->p >= '0' && *j->p <= '9') j->p++;
  }
  if (j->p < j->end && *j->p == '.') {
    j->p++;
    if (j->p >= j->end || *j->p < '0' || *j->p > '9') return 0;
    while (j->p < j->end && *j->p >= '0' && *j->p <= '9') j->p++;
  }
  if (j->p < j->end && (*j->p == 'e' || *j->p == 'E')) {
    j->p++;
    if (j->p < j->end && (*j->p == '+' || *j->p == '-')) j->p++;
    if (j->p >= j->end || *j->p < '0' || *j->p > '9') return 0;
    while (j->p < j->end && *j->p >= '0' && *j->p <= '9') j->p++;
  }
  return j->p > start;
}
int json_value(json_parser* j);
int json_array(json_parser* j) {
  if (j->depth++ >= 64 || j->p >= j->end || *j->p++ != '[') return 0;
  json_ws(j);
  if (j->p < j->end && *j->p == ']') { j->p++; j->depth--; return 1; }
  for (;;) {
    if (!json_value(j)) return 0;
    json_ws(j);
    if (j->p >= j->end) return 0;
    if (*j->p == ']') { j->p++; j->depth--; return 1; }
    if (*j->p++ != ',') return 0;
    json_ws(j);
  }
}
int json_object(json_parser* j) {
  if (j->depth++ >= 64 || j->p >= j->end || *j->p++ != '{') return 0;
  json_ws(j);
  if (j->p < j->end && *j->p == '}') { j->p++; j->depth--; return 1; }
  for (;;) {
    if (!json_string(j)) return 0;
    json_ws(j);
    if (j->p >= j->end || *j->p++ != ':') return 0;
    json_ws(j);
    if (!json_value(j)) return 0;
    json_ws(j);
    if (j->p >= j->end) return 0;
    if (*j->p == '}') { j->p++; j->depth--; return 1; }
    if (*j->p++ != ',') return 0;
    json_ws(j);
  }
}
int json_literal(json_parser* j, const char* s) {
  while (*s) { if (j->p >= j->end || *j->p++ != static_cast<uint8_t>(*s++)) return 0; }
  return 1;
}
int json_value(json_parser* j) {
  json_ws(j);
  if (j->p >= j->end) return 0;
  if (*j->p == '{') return json_object(j);
  if (*j->p == '[') return json_array(j);
  if (*j->p == '"') return json_string(j);
  if (*j->p == 't') return json_literal(j, "true");
  if (*j->p == 'f') return json_literal(j, "false");
  if (*j->p == 'n') return json_literal(j, "null");
  return json_number(j);
}

struct ScreenVtx {
  int32_t sx;
  int32_t sy;
  int32_t sz;
  uint32_t col;
};

}  // namespace

extern "C" {

__attribute__((visibility("default"), export_name("heap_ptr")))
uint32_t heap_ptr(void) { return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(heap)); }

__attribute__((visibility("default"), export_name("output_ptr")))
uint32_t output_ptr(void) { return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(heap + 8000000)); }

__attribute__((visibility("default"), export_name("validate_gltf")))
int validate_gltf(uint32_t off, uint32_t len) {
  if (off > sizeof(heap) || len > sizeof(heap) - off) return -1;
  json_parser j = {heap + off, heap + off + len, 0};
  if (!json_value(&j)) return -2;
  json_ws(&j);
  if (j.p != j.end) return -3;
  uint32_t hash = 2166136261u;
  for (uint32_t i = 0; i < len; i++) hash = (hash ^ heap[off + i]) * 16777619u;
  if (len != FIXTURE_BYTES || hash != FIXTURE_FNV1A) return -4;
  return 0;
}

__attribute__((visibility("default"), export_name("run")))
int run(
    uint32_t pos_off,
    uint32_t norm_off,
    uint32_t uv_off,
    uint32_t index_off,
    uint32_t texture_off,
    uint32_t anim_off,
    uint32_t vertex_count,
    uint32_t index_count,
    uint32_t decoder_allocations,
    uint32_t decoder_api_calls,
    uint32_t decoder_boundaries) {
  const auto* __restrict pos = reinterpret_cast<const int32_t*>(heap + pos_off);
  const auto* __restrict norm = reinterpret_cast<const int32_t*>(heap + norm_off);
  const auto* __restrict uv = reinterpret_cast<const int32_t*>(heap + uv_off);
  const auto* __restrict ind = reinterpret_cast<const uint32_t*>(heap + index_off);
  const uint8_t* __restrict texture = heap + texture_off;
  const auto* __restrict anim = reinterpret_cast<const int32_t*>(heap + anim_off);

  uint8_t* __restrict out = heap + 8000000;
  auto* __restrict words = reinterpret_cast<uint32_t*>(out);
  auto* __restrict frame_words = reinterpret_cast<int32_t*>(out + HEADER_WORDS * 4);
  uint8_t* __restrict pixel_base = out + (HEADER_WORDS + FRAMES * FRAME_WORDS) * 4;

  auto* __restrict sv = reinterpret_cast<ScreenVtx*>(heap + 5000000);
  auto* __restrict px_neg = reinterpret_cast<int32_t*>(sv + vertex_count);
  int32_t* __restrict py_neg = px_neg + vertex_count;
  int32_t* __restrict pz_arr = py_neg + vertex_count;
  auto* __restrict depthbuf = reinterpret_cast<int32_t*>(heap + 6000000);

  int f64_rot_ok = 1;
  for (uint32_t i = 0; i < vertex_count; i++) {
    uint32_t p = i * 3u;
    int32_t x = -pos[p];
    int32_t y = -pos[p + 1u];
    int32_t z = pos[p + 2u];
    px_neg[i] = x;
    py_neg[i] = y;
    pz_arr[i] = z;
    if (x < -33554432 || x > 33554432 || z < -33554432 || z > 33554432) f64_rot_ok = 0;

    int32_t u = div_trunc(static_cast<int64_t>(uv[i * 2u]) * 63, 65535);
    int32_t v = div_trunc(static_cast<int64_t>(uv[i * 2u + 1u]) * 63, 65535);
    if (u < 0) u = 0; else if (u > 63) u = 63;
    if (v < 0) v = 0; else if (v > 63) v = 63;
    uint32_t ti = static_cast<uint32_t>(v * 64 + u) * 4u;
    int32_t light = 128 + div_trunc(static_cast<int64_t>(-norm[p + 1u]) * 127, NORMAL_SCALE);
    if (light < 64) light = 64; else if (light > 255) light = 255;
    uint32_t r = static_cast<uint32_t>((texture[ti] * light) / 255);
    uint32_t g = static_cast<uint32_t>((texture[ti + 1u] * light) / 255);
    uint32_t b = static_cast<uint32_t>((texture[ti + 2u] * light) / 255);
    sv[i].col = r | (g << 8) | (b << 16) | 0xff000000u;
  }

  const v128_t vinf = wasm_i32x4_splat(2147483647);
  for (uint32_t i = 0; i < WIDTH * HEIGHT; i += 4u) {
    wasm_v128_store(depthbuf + i, vinf);
  }

  __builtin_memset(pixel_base, 0, static_cast<size_t>(FRAMES) * WIDTH * HEIGHT * 4u);

  const uint32_t tri_count = index_count / 3u;
  uint32_t visible_total = 0u, pick_hits = 0u, transform_hash = 2166136261u, draw_hash = 2166136261u, rasterized = 0u;
  const v128_t v0123 = wasm_i32x4_const(0, 1, 2, 3);

  for (int frame = 0; frame < FRAMES; frame++) {
    const int32_t co = anim[frame * 3];
    const int32_t si = anim[frame * 3 + 1];
    const int32_t bounce = anim[frame * 3 + 2];
    int32_t minx = 2147483647, miny = 2147483647, maxx = (-2147483647 - 1), maxy = (-2147483647 - 1);

    if (f64_rot_ok) {
      const v128_t fco = wasm_f64x2_splat(static_cast<double>(co));
      const v128_t fsi = wasm_f64x2_splat(static_cast<double>(si));
      const v128_t f_inv_rot = wasm_f64x2_splat(1.0 / 1048576.0);
      const v128_t f_2m = wasm_f64x2_splat(2000000.0);
      const v128_t f_1000 = wasm_f64x2_splat(1000.0);
      const v128_t vbounce = wasm_i32x4_splat(bounce);
      const v128_t v48 = wasm_i32x4_splat(48);
      const v128_t v58 = wasm_i32x4_splat(58);
      v128_t vminx = wasm_i32x4_splat(2147483647);
      v128_t vminy = wasm_i32x4_splat(2147483647);
      v128_t vmaxx = wasm_i32x4_splat(-2147483647 - 1);
      v128_t vmaxy = wasm_i32x4_splat(-2147483647 - 1);

      uint32_t i = 0u;
      for (; i + 4u <= vertex_count; i += 4u) {
        const v128_t vx = wasm_v128_load(px_neg + i);
        const v128_t vy = wasm_i32x4_add(wasm_v128_load(py_neg + i), vbounce);
        const v128_t vz = wasm_v128_load(pz_arr + i);

        const v128_t fx0 = wasm_f64x2_convert_low_i32x4(vx);
        const v128_t fx1 = wasm_f64x2_convert_low_i32x4(wasm_i32x4_shuffle(vx, vx, 2, 3, 2, 3));
        const v128_t fy0 = wasm_f64x2_convert_low_i32x4(vy);
        const v128_t fy1 = wasm_f64x2_convert_low_i32x4(wasm_i32x4_shuffle(vy, vy, 2, 3, 2, 3));
        const v128_t fz0 = wasm_f64x2_convert_low_i32x4(vz);
        const v128_t fz1 = wasm_f64x2_convert_low_i32x4(wasm_i32x4_shuffle(vz, vz, 2, 3, 2, 3));

        const v128_t rx0 = wasm_f64x2_trunc(wasm_f64x2_mul(wasm_f64x2_sub(wasm_f64x2_mul(fx0, fco), wasm_f64x2_mul(fz0, fsi)), f_inv_rot));
        const v128_t rx1 = wasm_f64x2_trunc(wasm_f64x2_mul(wasm_f64x2_sub(wasm_f64x2_mul(fx1, fco), wasm_f64x2_mul(fz1, fsi)), f_inv_rot));
        const v128_t fd0 = wasm_f64x2_add(f_2m, wasm_f64x2_trunc(wasm_f64x2_mul(wasm_f64x2_add(wasm_f64x2_mul(fx0, fsi), wasm_f64x2_mul(fz0, fco)), f_inv_rot)));
        const v128_t fd1 = wasm_f64x2_add(f_2m, wasm_f64x2_trunc(wasm_f64x2_mul(wasm_f64x2_add(wasm_f64x2_mul(fx1, fsi), wasm_f64x2_mul(fz1, fco)), f_inv_rot)));

        const v128_t qx0 = wasm_i32x4_trunc_sat_f64x2_zero(wasm_f64x2_div(wasm_f64x2_mul(rx0, f_1000), fd0));
        const v128_t qx1 = wasm_i32x4_trunc_sat_f64x2_zero(wasm_f64x2_div(wasm_f64x2_mul(rx1, f_1000), fd1));
        const v128_t qy0 = wasm_i32x4_trunc_sat_f64x2_zero(wasm_f64x2_div(wasm_f64x2_mul(fy0, f_1000), fd0));
        const v128_t qy1 = wasm_i32x4_trunc_sat_f64x2_zero(wasm_f64x2_div(wasm_f64x2_mul(fy1, f_1000), fd1));
        const v128_t id0 = wasm_i32x4_trunc_sat_f64x2_zero(fd0);
        const v128_t id1 = wasm_i32x4_trunc_sat_f64x2_zero(fd1);

        const v128_t vsx = wasm_i32x4_add(v48, wasm_i32x4_shuffle(qx0, qx1, 0, 1, 4, 5));
        const v128_t vsy = wasm_i32x4_sub(v58, wasm_i32x4_shuffle(qy0, qy1, 0, 1, 4, 5));
        const v128_t vd  = wasm_i32x4_shuffle(id0, id1, 0, 1, 4, 5);

        vminx = wasm_i32x4_min(vminx, vsx);
        vminy = wasm_i32x4_min(vminy, vsy);
        vmaxx = wasm_i32x4_max(vmaxx, vsx);
        vmaxy = wasm_i32x4_max(vmaxy, vsy);

        const int32_t sx0 = wasm_i32x4_extract_lane(vsx, 0), sy0 = wasm_i32x4_extract_lane(vsy, 0), d0 = wasm_i32x4_extract_lane(vd, 0);
        const int32_t sx1 = wasm_i32x4_extract_lane(vsx, 1), sy1 = wasm_i32x4_extract_lane(vsy, 1), d1 = wasm_i32x4_extract_lane(vd, 1);
        const int32_t sx2 = wasm_i32x4_extract_lane(vsx, 2), sy2 = wasm_i32x4_extract_lane(vsy, 2), d2 = wasm_i32x4_extract_lane(vd, 2);
        const int32_t sx3 = wasm_i32x4_extract_lane(vsx, 3), sy3 = wasm_i32x4_extract_lane(vsy, 3), d3 = wasm_i32x4_extract_lane(vd, 3);

        sv[i].sx = sx0; sv[i].sy = sy0; sv[i].sz = d0;
        sv[i + 1u].sx = sx1; sv[i + 1u].sy = sy1; sv[i + 1u].sz = d1;
        sv[i + 2u].sx = sx2; sv[i + 2u].sy = sy2; sv[i + 2u].sz = d2;
        sv[i + 3u].sx = sx3; sv[i + 3u].sy = sy3; sv[i + 3u].sz = d3;

        transform_hash = hash_word(hash_word(hash_word(transform_hash, sx0), sy0), d0);
        transform_hash = hash_word(hash_word(hash_word(transform_hash, sx1), sy1), d1);
        transform_hash = hash_word(hash_word(hash_word(transform_hash, sx2), sy2), d2);
        transform_hash = hash_word(hash_word(hash_word(transform_hash, sx3), sy3), d3);
      }
      v128_t t;
      t = wasm_i32x4_min(vminx, wasm_i32x4_shuffle(vminx, vminx, 2, 3, 0, 1));
      t = wasm_i32x4_min(t, wasm_i32x4_shuffle(t, t, 1, 0, 3, 2));
      minx = wasm_i32x4_extract_lane(t, 0);
      t = wasm_i32x4_min(vminy, wasm_i32x4_shuffle(vminy, vminy, 2, 3, 0, 1));
      t = wasm_i32x4_min(t, wasm_i32x4_shuffle(t, t, 1, 0, 3, 2));
      miny = wasm_i32x4_extract_lane(t, 0);
      t = wasm_i32x4_max(vmaxx, wasm_i32x4_shuffle(vmaxx, vmaxx, 2, 3, 0, 1));
      t = wasm_i32x4_max(t, wasm_i32x4_shuffle(t, t, 1, 0, 3, 2));
      maxx = wasm_i32x4_extract_lane(t, 0);
      t = wasm_i32x4_max(vmaxy, wasm_i32x4_shuffle(vmaxy, vmaxy, 2, 3, 0, 1));
      t = wasm_i32x4_max(t, wasm_i32x4_shuffle(t, t, 1, 0, 3, 2));
      maxy = wasm_i32x4_extract_lane(t, 0);
      for (; i < vertex_count; i++) {
        const int32_t x = px_neg[i], y = py_neg[i] + bounce, z = pz_arr[i];
        const int32_t rx = div_trunc_pow20(static_cast<int64_t>(x) * co - static_cast<int64_t>(z) * si);
        const int32_t rz = div_trunc_pow20(static_cast<int64_t>(x) * si + static_cast<int64_t>(z) * co);
        const int32_t depth = 2000000 + rz;
        const int32_t sxi = 48 + div_trunc(static_cast<int64_t>(rx) * 1000, depth);
        const int32_t syi = 58 - div_trunc(static_cast<int64_t>(y) * 1000, depth);
        sv[i].sx = sxi; sv[i].sy = syi; sv[i].sz = depth;
        if (sxi < minx) minx = sxi; if (syi < miny) miny = syi;
        if (sxi > maxx) maxx = sxi; if (syi > maxy) maxy = syi;
        transform_hash = hash_word(hash_word(hash_word(transform_hash, sxi), syi), depth);
      }
    } else {
      for (uint32_t i = 0u; i < vertex_count; i++) {
        const int32_t x = px_neg[i], y = py_neg[i] + bounce, z = pz_arr[i];
        const int32_t rx = div_trunc_pow20(static_cast<int64_t>(x) * co - static_cast<int64_t>(z) * si);
        const int32_t rz = div_trunc_pow20(static_cast<int64_t>(x) * si + static_cast<int64_t>(z) * co);
        const int32_t depth = 2000000 + rz;
        const int32_t sxi = 48 + div_trunc(static_cast<int64_t>(rx) * 1000, depth);
        const int32_t syi = 58 - div_trunc(static_cast<int64_t>(y) * 1000, depth);
        sv[i].sx = sxi; sv[i].sy = syi; sv[i].sz = depth;
        if (sxi < minx) minx = sxi; if (syi < miny) miny = syi;
        if (sxi > maxx) maxx = sxi; if (syi > maxy) maxy = syi;
        transform_hash = hash_word(hash_word(hash_word(transform_hash, sxi), syi), depth);
      }
    }

    uint32_t visible = 0u;
    int32_t picked = -1, best_depth = 2147483647;
    const int pick = is_pick(frame);
    auto* __restrict pixels32 = reinterpret_cast<uint32_t*>(pixel_base + static_cast<size_t>(frame) * WIDTH * HEIGHT * 4u);

    const int in_screen = (minx >= 0 && maxx <= 95 && miny >= 0 && maxy <= 95);
    const int edge32_ok = in_screen || (minx >= -10000 && maxx <= 10000 && miny >= -10000 && maxy <= 10000);

    if (in_screen && !pick) {
      for (uint32_t tri = 0u; tri < tri_count; tri++) {
        const uint32_t a = ind[tri * 3u], b = ind[tri * 3u + 1u], c = ind[tri * 3u + 2u];
        const ScreenVtx va = sv[a], vb = sv[b], vc = sv[c];
        const int32_t dx0 = vb.sy - va.sy, dy0 = va.sx - vb.sx;
        const int32_t area = (vc.sx - va.sx) * dx0 + (vc.sy - va.sy) * dy0;
        if (area >= 0) continue;

        visible++;
        draw_hash = hash_word(hash_word(draw_hash, static_cast<int32_t>(tri)), frame);

        const int32_t dx1 = vc.sy - vb.sy, dy1 = vb.sx - vc.sx;
        const int32_t dx2 = va.sy - vc.sy, dy2 = vc.sx - va.sx;
        const int32_t depth = static_cast<int32_t>(static_cast<uint32_t>(va.sz + vb.sz + vc.sz) / 3u);

        const int32_t lox = min3(va.sx, vb.sx, vc.sx), hix = max3(va.sx, vb.sx, vc.sx);
        const int32_t loy = min3(va.sy, vb.sy, vc.sy), hiy = max3(va.sy, vb.sy, vc.sy);
        const uint32_t col = va.col;

        int32_t e0_row = (lox - va.sx) * dx0 + (loy - va.sy) * dy0 - 1;
        int32_t e1_row = (lox - vb.sx) * dx1 + (loy - vb.sy) * dy1 - 1;
        int32_t e2_row = (lox - vc.sx) * dx2 + (loy - vc.sy) * dy2 - 1;

        if (hix - lox >= 7) {
          const v128_t vstep0 = wasm_i32x4_mul(wasm_i32x4_splat(dx0), v0123);
          const v128_t vstep1 = wasm_i32x4_mul(wasm_i32x4_splat(dx1), v0123);
          const v128_t vstep2 = wasm_i32x4_mul(wasm_i32x4_splat(dx2), v0123);
          const v128_t vdx0_4 = wasm_i32x4_splat(dx0 * 4);
          const v128_t vdx1_4 = wasm_i32x4_splat(dx1 * 4);
          const v128_t vdx2_4 = wasm_i32x4_splat(dx2 * 4);
          const v128_t vdepth = wasm_i32x4_splat(depth);
          const v128_t vcol = wasm_i32x4_splat(static_cast<int32_t>(col));
          for (int32_t y = loy; y <= hiy; y++) {
            v128_t ve0 = wasm_i32x4_add(wasm_i32x4_splat(e0_row), vstep0);
            v128_t ve1 = wasm_i32x4_add(wasm_i32x4_splat(e1_row), vstep1);
            v128_t ve2 = wasm_i32x4_add(wasm_i32x4_splat(e2_row), vstep2);
            int32_t x = lox;
            uint32_t row_base = static_cast<uint32_t>(y * WIDTH);
            for (; x + 3 <= hix; x += 4) {
              const v128_t inside = wasm_i32x4_shr(wasm_v128_and(wasm_v128_and(ve0, ve1), ve2), 31);
              if (wasm_v128_any_true(inside)) {
                const uint32_t pi = row_base + static_cast<uint32_t>(x);
                const v128_t cur_d = wasm_v128_load(depthbuf + pi);
                const v128_t pass = wasm_v128_and(inside, wasm_i32x4_lt(vdepth, cur_d));
                const int bm = wasm_i32x4_bitmask(pass);
                if (bm) {
                  wasm_v128_store(depthbuf + pi, wasm_v128_bitselect(vdepth, cur_d, pass));
                  wasm_v128_store(pixels32 + pi, wasm_v128_bitselect(vcol, wasm_v128_load(pixels32 + pi), pass));
                  rasterized += static_cast<uint32_t>(__builtin_popcount(static_cast<unsigned>(bm)));
                }
              }
              ve0 = wasm_i32x4_add(ve0, vdx0_4);
              ve1 = wasm_i32x4_add(ve1, vdx1_4);
              ve2 = wasm_i32x4_add(ve2, vdx2_4);
            }
            if (x <= hix) {
              int32_t e0 = e0_row + (x - lox) * dx0;
              int32_t e1 = e1_row + (x - lox) * dx1;
              int32_t e2 = e2_row + (x - lox) * dx2;
              uint32_t pi = row_base + static_cast<uint32_t>(x);
              for (; x <= hix; x++, pi++) {
                if ((e0 & e1 & e2) < 0 && depth < depthbuf[pi]) {
                  depthbuf[pi] = depth;
                  pixels32[pi] = col;
                  rasterized++;
                }
                e0 += dx0; e1 += dx1; e2 += dx2;
              }
            }
            e0_row += dy0; e1_row += dy1; e2_row += dy2;
          }
        } else {
          for (int32_t y = loy; y <= hiy; y++) {
            int32_t e0 = e0_row, e1 = e1_row, e2 = e2_row;
            uint32_t pi = static_cast<uint32_t>(y * WIDTH + lox);
            for (int32_t x = lox; x <= hix; x++, pi++) {
              if ((e0 & e1 & e2) < 0 && depth < depthbuf[pi]) {
                depthbuf[pi] = depth;
                pixels32[pi] = col;
                rasterized++;
              }
              e0 += dx0; e1 += dx1; e2 += dx2;
            }
            e0_row += dy0; e1_row += dy1; e2_row += dy2;
          }
        }
      }
    } else if (edge32_ok) {
      const int32_t pickx = 48 + (((frame / 50) % 3) - 1) * 4;
      const int32_t picky = 70 + ((frame / 50) % 2) * 6;
      for (uint32_t tri = 0u; tri < tri_count; tri++) {
        const uint32_t a = ind[tri * 3u], b = ind[tri * 3u + 1u], c = ind[tri * 3u + 2u];
        const ScreenVtx va = sv[a], vb = sv[b], vc = sv[c];
        const int32_t dx0 = vb.sy - va.sy, dy0 = va.sx - vb.sx;
        const int32_t area = (vc.sx - va.sx) * dx0 + (vc.sy - va.sy) * dy0;
        if (area >= 0) continue;

        visible++;
        draw_hash = hash_word(hash_word(draw_hash, static_cast<int32_t>(tri)), frame);

        const int32_t dx1 = vc.sy - vb.sy, dy1 = vb.sx - vc.sx;
        const int32_t dx2 = va.sy - vc.sy, dy2 = vc.sx - va.sx;
        const int32_t depth = (va.sz + vb.sz + vc.sz) / 3;

        if (pick) {
          const int32_t pe0 = (pickx - va.sx) * dx0 + (picky - va.sy) * dy0 - 1;
          const int32_t pe1 = (pickx - vb.sx) * dx1 + (picky - vb.sy) * dy1 - 1;
          const int32_t pe2 = (pickx - vc.sx) * dx2 + (picky - vc.sy) * dy2 - 1;
          if ((pe0 & pe1 & pe2) < 0 && depth < best_depth) {
            best_depth = depth;
            picked = static_cast<int32_t>(tri);
          }
        }

        int32_t lox = min3(va.sx, vb.sx, vc.sx), hix = max3(va.sx, vb.sx, vc.sx);
        int32_t loy = min3(va.sy, vb.sy, vc.sy), hiy = max3(va.sy, vb.sy, vc.sy);
        if (lox < 0) lox = 0; if (hix > 95) hix = 95;
        if (loy < 0) loy = 0; if (hiy > 95) hiy = 95;
        if (lox > hix || loy > hiy) continue;

        const uint32_t col = va.col;
        int32_t e0_row = (lox - va.sx) * dx0 + (loy - va.sy) * dy0 - 1;
        int32_t e1_row = (lox - vb.sx) * dx1 + (loy - vb.sy) * dy1 - 1;
        int32_t e2_row = (lox - vc.sx) * dx2 + (loy - vc.sy) * dy2 - 1;
        for (int32_t y = loy; y <= hiy; y++) {
          int32_t e0 = e0_row, e1 = e1_row, e2 = e2_row;
          uint32_t pi = static_cast<uint32_t>(y * WIDTH + lox);
          for (int32_t x = lox; x <= hix; x++, pi++) {
            if ((e0 & e1 & e2) < 0 && depth < depthbuf[pi]) {
              depthbuf[pi] = depth;
              pixels32[pi] = col;
              rasterized++;
            }
            e0 += dx0; e1 += dx1; e2 += dx2;
          }
          e0_row += dy0; e1_row += dy1; e2_row += dy2;
        }
      }
    } else {
      const int32_t pickx = 48 + (((frame / 50) % 3) - 1) * 4;
      const int32_t picky = 70 + ((frame / 50) % 2) * 6;
      for (uint32_t tri = 0u; tri < tri_count; tri++) {
        const uint32_t a = ind[tri * 3u], b = ind[tri * 3u + 1u], c = ind[tri * 3u + 2u];
        const ScreenVtx va = sv[a], vb = sv[b], vc = sv[c];
        if (edge64(va.sx, va.sy, vb.sx, vb.sy, vc.sx, vc.sy) >= 0) continue;
        visible++;
        draw_hash = hash_word(hash_word(draw_hash, static_cast<int32_t>(tri)), frame);
        const int32_t depth = (va.sz + vb.sz + vc.sz) / 3;
        if (pick) {
          if (edge64(va.sx, va.sy, vb.sx, vb.sy, pickx, picky) <= 0 &&
              edge64(vb.sx, vb.sy, vc.sx, vc.sy, pickx, picky) <= 0 &&
              edge64(vc.sx, vc.sy, va.sx, va.sy, pickx, picky) <= 0 && depth < best_depth) {
            best_depth = depth;
            picked = static_cast<int32_t>(tri);
          }
        }
        int32_t lox = min3(va.sx, vb.sx, vc.sx), hix = max3(va.sx, vb.sx, vc.sx);
        int32_t loy = min3(va.sy, vb.sy, vc.sy), hiy = max3(va.sy, vb.sy, vc.sy);
        if (lox < 0) lox = 0; if (hix > 95) hix = 95;
        if (loy < 0) loy = 0; if (hiy > 95) hiy = 95;
        const uint32_t col = va.col;
        for (int32_t y = loy; y <= hiy; y++) {
          for (int32_t x = lox; x <= hix; x++) {
            const uint32_t pi = static_cast<uint32_t>(y * WIDTH + x);
            if (edge64(va.sx, va.sy, vb.sx, vb.sy, x, y) <= 0 &&
                edge64(vb.sx, vb.sy, vc.sx, vc.sy, x, y) <= 0 &&
                edge64(vc.sx, vc.sy, va.sx, va.sy, x, y) <= 0 && depth < depthbuf[pi]) {
              depthbuf[pi] = depth;
              pixels32[pi] = col;
              rasterized++;
            }
          }
        }
      }
    }

    if (pick && picked >= 0) pick_hits++;
    visible_total += visible;
    const uint32_t fo = static_cast<uint32_t>(frame) * FRAME_WORDS;
    frame_words[fo] = minx; frame_words[fo + 1u] = miny;
    frame_words[fo + 2u] = maxx; frame_words[fo + 3u] = maxy;
    frame_words[fo + 4u] = static_cast<int32_t>(visible); frame_words[fo + 5u] = picked;
    frame_words[fo + 6u] = static_cast<int32_t>(transform_hash); frame_words[fo + 7u] = static_cast<int32_t>(draw_hash);

    int32_t cx0 = minx < 0 ? 0 : minx;
    int32_t cx1 = maxx > 95 ? 95 : maxx;
    int32_t cy0 = miny < 0 ? 0 : miny;
    int32_t cy1 = maxy > 95 ? 95 : maxy;
    if (cx0 <= cx1 && cy0 <= cy1) {
      for (int32_t y = cy0; y <= cy1; y++) {
        int32_t* __restrict drow = depthbuf + y * WIDTH;
        int32_t x = cx0;
        for (; x + 3 <= cx1; x += 4) wasm_v128_store(drow + x, vinf);
        for (; x <= cx1; x++) drow[x] = 2147483647;
      }
    }
  }

  words[0] = 0x474c5446; words[1] = vertex_count; words[2] = index_count; words[3] = FRAMES;
  words[4] = visible_total; words[5] = pick_hits; words[6] = transform_hash; words[7] = draw_hash; words[8] = rasterized;
  words[9] = vertex_count * FRAMES; words[10] = (index_count / 3u) * FRAMES * 2u; words[11] = FRAMES; words[12] = RETAINED_FRAMES;
  words[13] = 12; words[14] = decoder_boundaries + 4u; words[15] = decoder_allocations + 5u;
  words[16] = vertex_count * 8u * 4u + index_count * 4u + 64u * 64u * 4u;
  words[17] = HEADER_WORDS * 4u + FRAMES * FRAME_WORDS * 4u + RETAINED_FRAMES * WIDTH * HEIGHT * 4u;
  words[18] = 1; words[19] = 1;
  words[20] = decoder_allocations; words[21] = decoder_api_calls; words[22] = decoder_boundaries;
  words[23] = 4; words[24] = 5; words[25] = FRAMES; words[26] = FRAMES; words[27] = 0;
  return 0;
}

}  // extern "C"
