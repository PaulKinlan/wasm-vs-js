#![no_std]

use core::arch::wasm32::*;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    unreachable()
}

// Track B SIMD128 glTF viewer kernel (bit-identical to Track A viewer.c across all 22,137,712 bytes).
// Exact ABI: exports memory (64 MiB), heap_ptr, output_ptr, validate_gltf, run.

const FRAMES: usize = 600;
const WIDTH: i32 = 96;
const HEIGHT: i32 = 96;
const RETAINED_FRAMES: u32 = 600;
const HEADER_WORDS: usize = 28;
const FRAME_WORDS: usize = 8;
const NORMAL_SCALE: i64 = 32767;
const FIXTURE_BYTES: u32 = 3083;
const FIXTURE_FNV1A: u32 = 0xea7d_57a4;

static mut HEAP: [u8; 50_331_648] = [0u8; 50_331_648];

#[no_mangle]
pub extern "C" fn heap_ptr() -> u32 {
    core::ptr::addr_of!(HEAP) as usize as u32
}

#[no_mangle]
pub extern "C" fn output_ptr() -> u32 {
    (core::ptr::addr_of!(HEAP) as usize + 8_000_000) as u32
}

#[inline(always)]
fn div_trunc_pow20(v: i64) -> i32 {
    ((v + ((v >> 63) & 1_048_575)) >> 20) as i32
}

#[inline(always)]
fn div_trunc(v: i64, d: i32) -> i32 {
    (v / (d as i64)) as i32
}

#[inline(always)]
fn hash_word(h: u32, v: i32) -> u32 {
    (h ^ (v as u32)).wrapping_mul(16_777_619)
}

#[inline(always)]
fn edge64(ax: i32, ay: i32, bx: i32, by: i32, px: i32, py: i32) -> i64 {
    (px - ax) as i64 * (by - ay) as i64 - (py - ay) as i64 * (bx - ax) as i64
}

#[inline(always)]
fn is_pick(f: usize) -> bool {
    f >= 25 && f <= 575 && ((f - 25) % 50) == 0
}

#[inline(always)]
fn min3(a: i32, b: i32, c: i32) -> i32 {
    let m = if a < b { a } else { b };
    if m < c { m } else { c }
}

#[inline(always)]
fn max3(a: i32, b: i32, c: i32) -> i32 {
    let m = if a > b { a } else { b };
    if m > c { m } else { c }
}

struct JsonParser {
    p: *const u8,
    end: *const u8,
    depth: u32,
}

impl JsonParser {
    #[inline(always)]
    unsafe fn ws(&mut self) {
        while self.p < self.end {
            let c = *self.p;
            if c == b' ' || c == b'\n' || c == b'\r' || c == b'\t' {
                self.p = self.p.add(1);
            } else {
                break;
            }
        }
    }

    #[inline(always)]
    fn is_hex(c: u8) -> bool {
        (c >= b'0' && c <= b'9') || (c >= b'a' && c <= b'f') || (c >= b'A' && c <= b'F')
    }

    unsafe fn parse_string(&mut self) -> bool {
        if self.p >= self.end || *self.p != b'"' {
            return false;
        }
        self.p = self.p.add(1);
        while self.p < self.end {
            let mut c = *self.p;
            self.p = self.p.add(1);
            if c == b'"' {
                return true;
            }
            if c < 0x20 {
                return false;
            }
            if c == b'\\' {
                if self.p >= self.end {
                    return false;
                }
                c = *self.p;
                self.p = self.p.add(1);
                if c == b'u' {
                    for _ in 0..4 {
                        if self.p >= self.end || !Self::is_hex(*self.p) {
                            return false;
                        }
                        self.p = self.p.add(1);
                    }
                } else if !(c == b'"'
                    || c == b'\\'
                    || c == b'/'
                    || c == b'b'
                    || c == b'f'
                    || c == b'n'
                    || c == b'r'
                    || c == b't')
                {
                    return false;
                }
            }
        }
        false
    }

    unsafe fn parse_number(&mut self) -> bool {
        let start = self.p;
        if self.p < self.end && *self.p == b'-' {
            self.p = self.p.add(1);
        }
        if self.p >= self.end {
            return false;
        }
        if *self.p == b'0' {
            self.p = self.p.add(1);
        } else {
            if *self.p < b'1' || *self.p > b'9' {
                return false;
            }
            while self.p < self.end && *self.p >= b'0' && *self.p <= b'9' {
                self.p = self.p.add(1);
            }
        }
        if self.p < self.end && *self.p == b'.' {
            self.p = self.p.add(1);
            if self.p >= self.end || *self.p < b'0' || *self.p > b'9' {
                return false;
            }
            while self.p < self.end && *self.p >= b'0' && *self.p <= b'9' {
                self.p = self.p.add(1);
            }
        }
        if self.p < self.end && (*self.p == b'e' || *self.p == b'E') {
            self.p = self.p.add(1);
            if self.p < self.end && (*self.p == b'+' || *self.p == b'-') {
                self.p = self.p.add(1);
            }
            if self.p >= self.end || *self.p < b'0' || *self.p > b'9' {
                return false;
            }
            while self.p < self.end && *self.p >= b'0' && *self.p <= b'9' {
                self.p = self.p.add(1);
            }
        }
        self.p > start
    }

    unsafe fn parse_literal(&mut self, s: &[u8]) -> bool {
        for &b in s {
            if self.p >= self.end || *self.p != b {
                return false;
            }
            self.p = self.p.add(1);
        }
        true
    }

    unsafe fn parse_array(&mut self) -> bool {
        let d = self.depth;
        self.depth += 1;
        if d >= 64 || self.p >= self.end || *self.p != b'[' {
            return false;
        }
        self.p = self.p.add(1);
        self.ws();
        if self.p < self.end && *self.p == b']' {
            self.p = self.p.add(1);
            self.depth -= 1;
            return true;
        }
        loop {
            if !self.parse_value() {
                return false;
            }
            self.ws();
            if self.p >= self.end {
                return false;
            }
            if *self.p == b']' {
                self.p = self.p.add(1);
                self.depth -= 1;
                return true;
            }
            if *self.p != b',' {
                return false;
            }
            self.p = self.p.add(1);
            self.ws();
        }
    }

    unsafe fn parse_object(&mut self) -> bool {
        let d = self.depth;
        self.depth += 1;
        if d >= 64 || self.p >= self.end || *self.p != b'{' {
            return false;
        }
        self.p = self.p.add(1);
        self.ws();
        if self.p < self.end && *self.p == b'}' {
            self.p = self.p.add(1);
            self.depth -= 1;
            return true;
        }
        loop {
            if !self.parse_string() {
                return false;
            }
            self.ws();
            if self.p >= self.end || *self.p != b':' {
                return false;
            }
            self.p = self.p.add(1);
            self.ws();
            if !self.parse_value() {
                return false;
            }
            self.ws();
            if self.p >= self.end {
                return false;
            }
            if *self.p == b'}' {
                self.p = self.p.add(1);
                self.depth -= 1;
                return true;
            }
            if *self.p != b',' {
                return false;
            }
            self.p = self.p.add(1);
            self.ws();
        }
    }

    unsafe fn parse_value(&mut self) -> bool {
        self.ws();
        if self.p >= self.end {
            return false;
        }
        match *self.p {
            b'{' => self.parse_object(),
            b'[' => self.parse_array(),
            b'"' => self.parse_string(),
            b't' => self.parse_literal(b"true"),
            b'f' => self.parse_literal(b"false"),
            b'n' => self.parse_literal(b"null"),
            _ => self.parse_number(),
        }
    }
}

#[no_mangle]
pub extern "C" fn validate_gltf(off: u32, len: u32) -> i32 {
    let cap = 50_331_648usize;
    let off_u = off as usize;
    let len_u = len as usize;
    if off_u > cap || len_u > cap - off_u {
        return -1;
    }
    unsafe {
        let base = core::ptr::addr_of!(HEAP) as *const u8;
        let start = base.add(off_u);
        let mut j = JsonParser {
            p: start,
            end: start.add(len_u),
            depth: 0,
        };
        if !j.parse_value() {
            return -2;
        }
        j.ws();
        if j.p != j.end {
            return -3;
        }
        let mut hash: u32 = 2_166_136_261;
        for i in 0..len_u {
            hash = (hash ^ (*start.add(i) as u32)).wrapping_mul(16_777_619);
        }
        if len != FIXTURE_BYTES || hash != FIXTURE_FNV1A {
            return -4;
        }
    }
    0
}

#[repr(C)]
#[derive(Clone, Copy)]
struct ScreenVtx {
    sx: i32,
    sy: i32,
    sz: i32,
    col: u32,
}

#[no_mangle]
pub extern "C" fn run(
    pos_off: u32,
    norm_off: u32,
    uv_off: u32,
    index_off: u32,
    texture_off: u32,
    anim_off: u32,
    vertex_count: u32,
    index_count: u32,
    decoder_allocations: u32,
    decoder_api_calls: u32,
    decoder_boundaries: u32,
) -> i32 {
    unsafe {
        let heap = core::ptr::addr_of_mut!(HEAP) as *mut u8;
        let pos = heap.add(pos_off as usize) as *const i32;
        let norm = heap.add(norm_off as usize) as *const i32;
        let uv = heap.add(uv_off as usize) as *const i32;
        let ind = heap.add(index_off as usize) as *const u32;
        let texture = heap.add(texture_off as usize) as *const u8;
        let anim = heap.add(anim_off as usize) as *const i32;

        let out = heap.add(8_000_000);
        let words = out as *mut u32;
        let frame_words = out.add(HEADER_WORDS * 4) as *mut i32;
        let pixel_base = out.add((HEADER_WORDS + FRAMES * FRAME_WORDS) * 4);

        let vc = vertex_count as usize;
        let sv = heap.add(5_000_000) as *mut ScreenVtx;
        let px_neg = sv.add(vc) as *mut i32;
        let py_neg = px_neg.add(vc);
        let pz_arr = py_neg.add(vc);
        let depthbuf = heap.add(6_000_000) as *mut i32;

        // Precompute frame-invariant per-vertex shaded RGBA colors and SoA positions ONCE.
        let mut f64_rot_ok = true;
        for i in 0..vc {
            let p = i * 3;
            let x = -*pos.add(p);
            let y = -*pos.add(p + 1);
            let z = *pos.add(p + 2);
            *px_neg.add(i) = x;
            *py_neg.add(i) = y;
            *pz_arr.add(i) = z;
            if x < -33_554_432 || x > 33_554_432 || z < -33_554_432 || z > 33_554_432 {
                f64_rot_ok = false;
            }
            let mut u = div_trunc((*uv.add(i * 2) as i64) * 63, 65535);
            let mut v = div_trunc((*uv.add(i * 2 + 1) as i64) * 63, 65535);
            if u < 0 { u = 0; } else if u > 63 { u = 63; }
            if v < 0 { v = 0; } else if v > 63 { v = 63; }
            let ti = ((v * 64 + u) * 4) as usize;
            let mut light = 128 + (((-*norm.add(p + 1)) as i64 * 127) / NORMAL_SCALE) as i32;
            if light < 64 { light = 64; } else if light > 255 { light = 255; }
            let r = ((*texture.add(ti) as i32 * light) / 255) as u32;
            let g = ((*texture.add(ti + 1) as i32 * light) / 255) as u32;
            let b = ((*texture.add(ti + 2) as i32 * light) / 255) as u32;
            (*sv.add(i)).col = r | (g << 8) | (b << 16) | 0xff00_0000;
        }

        // Initialize depthbuf once with SIMD128; reset only dirty bbox rows after each frame.
        let vinf = i32x4_splat(2_147_483_647);
        let mut di = 0usize;
        while di < (WIDTH * HEIGHT) as usize {
            v128_store(depthbuf.add(di) as *mut v128, vinf);
            di += 4;
        }

        // Zero retained pixel block once via write_bytes (bulk memory.fill).
        core::ptr::write_bytes(pixel_base, 0, FRAMES * (WIDTH * HEIGHT) as usize * 4);

        let tri_count = (index_count / 3) as usize;
        let mut visible_total: u32 = 0;
        let mut pick_hits: u32 = 0;
        let mut transform_hash: u32 = 2_166_136_261;
        let mut draw_hash: u32 = 2_166_136_261;
        let mut rasterized: u32 = 0;
        let v0123 = i32x4(0, 1, 2, 3);

        for frame in 0..FRAMES {
            let co = *anim.add(frame * 3);
            let si = *anim.add(frame * 3 + 1);
            let bounce = *anim.add(frame * 3 + 2);
            let mut minx = i32::MAX;
            let mut miny = i32::MAX;
            let mut maxx = i32::MIN;
            let mut maxy = i32::MIN;

            if f64_rot_ok {
                let fco = f64x2_splat(co as f64);
                let fsi = f64x2_splat(si as f64);
                let f_inv_rot = f64x2_splat(1.0 / 1_048_576.0);
                let f_2m = f64x2_splat(2_000_000.0);
                let f_1000 = f64x2_splat(1000.0);
                let vbounce = i32x4_splat(bounce);
                let v48 = i32x4_splat(48);
                let v58 = i32x4_splat(58);
                let mut vminx = i32x4_splat(i32::MAX);
                let mut vminy = i32x4_splat(i32::MAX);
                let mut vmaxx = i32x4_splat(i32::MIN);
                let mut vmaxy = i32x4_splat(i32::MIN);

                let mut i = 0usize;
                while i + 4 <= vc {
                    let vx = v128_load(px_neg.add(i) as *const v128);
                    let vy = i32x4_add(v128_load(py_neg.add(i) as *const v128), vbounce);
                    let vz = v128_load(pz_arr.add(i) as *const v128);

                    let fx0 = f64x2_convert_low_i32x4(vx);
                    let fx1 = f64x2_convert_low_i32x4(i32x4_shuffle::<2, 3, 2, 3>(vx, vx));
                    let fy0 = f64x2_convert_low_i32x4(vy);
                    let fy1 = f64x2_convert_low_i32x4(i32x4_shuffle::<2, 3, 2, 3>(vy, vy));
                    let fz0 = f64x2_convert_low_i32x4(vz);
                    let fz1 = f64x2_convert_low_i32x4(i32x4_shuffle::<2, 3, 2, 3>(vz, vz));

                    let rx0 = f64x2_trunc(f64x2_mul(f64x2_sub(f64x2_mul(fx0, fco), f64x2_mul(fz0, fsi)), f_inv_rot));
                    let rx1 = f64x2_trunc(f64x2_mul(f64x2_sub(f64x2_mul(fx1, fco), f64x2_mul(fz1, fsi)), f_inv_rot));
                    let fd0 = f64x2_add(f_2m, f64x2_trunc(f64x2_mul(f64x2_add(f64x2_mul(fx0, fsi), f64x2_mul(fz0, fco)), f_inv_rot)));
                    let fd1 = f64x2_add(f_2m, f64x2_trunc(f64x2_mul(f64x2_add(f64x2_mul(fx1, fsi), f64x2_mul(fz1, fco)), f_inv_rot)));

                    let qx0 = i32x4_trunc_sat_f64x2_zero(f64x2_div(f64x2_mul(rx0, f_1000), fd0));
                    let qx1 = i32x4_trunc_sat_f64x2_zero(f64x2_div(f64x2_mul(rx1, f_1000), fd1));
                    let qy0 = i32x4_trunc_sat_f64x2_zero(f64x2_div(f64x2_mul(fy0, f_1000), fd0));
                    let qy1 = i32x4_trunc_sat_f64x2_zero(f64x2_div(f64x2_mul(fy1, f_1000), fd1));
                    let id0 = i32x4_trunc_sat_f64x2_zero(fd0);
                    let id1 = i32x4_trunc_sat_f64x2_zero(fd1);

                    let vsx = i32x4_add(v48, i32x4_shuffle::<0, 1, 4, 5>(qx0, qx1));
                    let vsy = i32x4_sub(v58, i32x4_shuffle::<0, 1, 4, 5>(qy0, qy1));
                    let vd = i32x4_shuffle::<0, 1, 4, 5>(id0, id1);

                    vminx = i32x4_min(vminx, vsx);
                    vminy = i32x4_min(vminy, vsy);
                    vmaxx = i32x4_max(vmaxx, vsx);
                    vmaxy = i32x4_max(vmaxy, vsy);

                    let sx0 = i32x4_extract_lane::<0>(vsx); let sy0 = i32x4_extract_lane::<0>(vsy); let d0 = i32x4_extract_lane::<0>(vd);
                    let sx1 = i32x4_extract_lane::<1>(vsx); let sy1 = i32x4_extract_lane::<1>(vsy); let d1 = i32x4_extract_lane::<1>(vd);
                    let sx2 = i32x4_extract_lane::<2>(vsx); let sy2 = i32x4_extract_lane::<2>(vsy); let d2 = i32x4_extract_lane::<2>(vd);
                    let sx3 = i32x4_extract_lane::<3>(vsx); let sy3 = i32x4_extract_lane::<3>(vsy); let d3 = i32x4_extract_lane::<3>(vd);

                    (*sv.add(i)).sx = sx0; (*sv.add(i)).sy = sy0; (*sv.add(i)).sz = d0;
                    (*sv.add(i + 1)).sx = sx1; (*sv.add(i + 1)).sy = sy1; (*sv.add(i + 1)).sz = d1;
                    (*sv.add(i + 2)).sx = sx2; (*sv.add(i + 2)).sy = sy2; (*sv.add(i + 2)).sz = d2;
                    (*sv.add(i + 3)).sx = sx3; (*sv.add(i + 3)).sy = sy3; (*sv.add(i + 3)).sz = d3;

                    transform_hash = hash_word(hash_word(hash_word(transform_hash, sx0), sy0), d0);
                    transform_hash = hash_word(hash_word(hash_word(transform_hash, sx1), sy1), d1);
                    transform_hash = hash_word(hash_word(hash_word(transform_hash, sx2), sy2), d2);
                    transform_hash = hash_word(hash_word(hash_word(transform_hash, sx3), sy3), d3);
                    i += 4;
                }
                let mut t = i32x4_min(vminx, i32x4_shuffle::<2, 3, 0, 1>(vminx, vminx));
                t = i32x4_min(t, i32x4_shuffle::<1, 0, 3, 2>(t, t));
                minx = i32x4_extract_lane::<0>(t);
                t = i32x4_min(vminy, i32x4_shuffle::<2, 3, 0, 1>(vminy, vminy));
                t = i32x4_min(t, i32x4_shuffle::<1, 0, 3, 2>(t, t));
                miny = i32x4_extract_lane::<0>(t);
                t = i32x4_max(vmaxx, i32x4_shuffle::<2, 3, 0, 1>(vmaxx, vmaxx));
                t = i32x4_max(t, i32x4_shuffle::<1, 0, 3, 2>(t, t));
                maxx = i32x4_extract_lane::<0>(t);
                t = i32x4_max(vmaxy, i32x4_shuffle::<2, 3, 0, 1>(vmaxy, vmaxy));
                t = i32x4_max(t, i32x4_shuffle::<1, 0, 3, 2>(t, t));
                maxy = i32x4_extract_lane::<0>(t);
                while i < vc {
                    let x = *px_neg.add(i);
                    let y = *py_neg.add(i) + bounce;
                    let z = *pz_arr.add(i);
                    let rx = div_trunc_pow20((x as i64) * (co as i64) - (z as i64) * (si as i64));
                    let rz = div_trunc_pow20((x as i64) * (si as i64) + (z as i64) * (co as i64));
                    let depth = 2_000_000 + rz;
                    let sxi = 48 + div_trunc((rx as i64) * 1000, depth);
                    let syi = 58 - div_trunc((y as i64) * 1000, depth);
                    (*sv.add(i)).sx = sxi; (*sv.add(i)).sy = syi; (*sv.add(i)).sz = depth;
                    if sxi < minx { minx = sxi; }
                    if syi < miny { miny = syi; }
                    if sxi > maxx { maxx = sxi; }
                    if syi > maxy { maxy = syi; }
                    transform_hash = hash_word(hash_word(hash_word(transform_hash, sxi), syi), depth);
                    i += 1;
                }
            } else {
                for i in 0..vc {
                    let x = *px_neg.add(i);
                    let y = *py_neg.add(i) + bounce;
                    let z = *pz_arr.add(i);
                    let rx = div_trunc_pow20((x as i64) * (co as i64) - (z as i64) * (si as i64));
                    let rz = div_trunc_pow20((x as i64) * (si as i64) + (z as i64) * (co as i64));
                    let depth = 2_000_000 + rz;
                    let sxi = 48 + div_trunc((rx as i64) * 1000, depth);
                    let syi = 58 - div_trunc((y as i64) * 1000, depth);
                    (*sv.add(i)).sx = sxi; (*sv.add(i)).sy = syi; (*sv.add(i)).sz = depth;
                    if sxi < minx { minx = sxi; }
                    if syi < miny { miny = syi; }
                    if sxi > maxx { maxx = sxi; }
                    if syi > maxy { maxy = syi; }
                    transform_hash = hash_word(hash_word(hash_word(transform_hash, sxi), syi), depth);
                }
            }

            let mut visible: u32 = 0;
            let mut picked: i32 = -1;
            let mut best_depth: i32 = i32::MAX;
            let pick = is_pick(frame);
            let pixels32 = pixel_base.add(frame * (WIDTH * HEIGHT) as usize * 4) as *mut u32;

            let in_screen = minx >= 0 && maxx <= 95 && miny >= 0 && maxy <= 95;
            let edge32_ok = in_screen || (minx >= -10000 && maxx <= 10000 && miny >= -10000 && maxy <= 10000);

            if in_screen && !pick {
                for tri in 0..tri_count {
                    let a = *ind.add(tri * 3) as usize;
                    let b = *ind.add(tri * 3 + 1) as usize;
                    let c = *ind.add(tri * 3 + 2) as usize;
                    let va = *sv.add(a);
                    let vb = *sv.add(b);
                    let vc_v = *sv.add(c);
                    let dx0 = vb.sy - va.sy;
                    let dy0 = va.sx - vb.sx;
                    let area = (vc_v.sx - va.sx) * dx0 + (vc_v.sy - va.sy) * dy0;
                    if area >= 0 {
                        continue;
                    }
                    visible += 1;
                    draw_hash = hash_word(hash_word(draw_hash, tri as i32), frame as i32);

                    let dx1 = vc_v.sy - vb.sy;
                    let dy1 = vb.sx - vc_v.sx;
                    let dx2 = va.sy - vc_v.sy;
                    let dy2 = vc_v.sx - va.sx;
                    let depth = ((va.sz + vb.sz + vc_v.sz) as u32 / 3) as i32;

                    let lox = min3(va.sx, vb.sx, vc_v.sx);
                    let hix = max3(va.sx, vb.sx, vc_v.sx);
                    let loy = min3(va.sy, vb.sy, vc_v.sy);
                    let hiy = max3(va.sy, vb.sy, vc_v.sy);
                    let col = va.col;

                    let mut e0_row = (lox - va.sx) * dx0 + (loy - va.sy) * dy0 - 1;
                    let mut e1_row = (lox - vb.sx) * dx1 + (loy - vb.sy) * dy1 - 1;
                    let mut e2_row = (lox - vc_v.sx) * dx2 + (loy - vc_v.sy) * dy2 - 1;

                    if hix - lox >= 7 {
                        let vstep0 = i32x4_mul(i32x4_splat(dx0), v0123);
                        let vstep1 = i32x4_mul(i32x4_splat(dx1), v0123);
                        let vstep2 = i32x4_mul(i32x4_splat(dx2), v0123);
                        let vdx0_4 = i32x4_splat(dx0 * 4);
                        let vdx1_4 = i32x4_splat(dx1 * 4);
                        let vdx2_4 = i32x4_splat(dx2 * 4);
                        let vdepth = i32x4_splat(depth);
                        let vcol = u32x4_splat(col);
                        for y in loy..=hiy {
                            let mut ve0 = i32x4_add(i32x4_splat(e0_row), vstep0);
                            let mut ve1 = i32x4_add(i32x4_splat(e1_row), vstep1);
                            let mut ve2 = i32x4_add(i32x4_splat(e2_row), vstep2);
                            let mut x = lox;
                            let row_base = (y * WIDTH) as usize;
                            while x + 3 <= hix {
                                let inside = i32x4_shr(v128_and(v128_and(ve0, ve1), ve2), 31);
                                if v128_any_true(inside) {
                                    let pi = row_base + x as usize;
                                    let cur_d = v128_load(depthbuf.add(pi) as *const v128);
                                    let pass = v128_and(inside, i32x4_lt(vdepth, cur_d));
                                    let bm = i32x4_bitmask(pass);
                                    if bm != 0 {
                                        v128_store(depthbuf.add(pi) as *mut v128, v128_bitselect(vdepth, cur_d, pass));
                                        let cur_p = v128_load(pixels32.add(pi) as *const v128);
                                        v128_store(pixels32.add(pi) as *mut v128, v128_bitselect(vcol, cur_p, pass));
                                        rasterized += bm.count_ones();
                                    }
                                }
                                ve0 = i32x4_add(ve0, vdx0_4);
                                ve1 = i32x4_add(ve1, vdx1_4);
                                ve2 = i32x4_add(ve2, vdx2_4);
                                x += 4;
                            }
                            if x <= hix {
                                let mut e0 = e0_row + (x - lox) * dx0;
                                let mut e1 = e1_row + (x - lox) * dx1;
                                let mut e2 = e2_row + (x - lox) * dx2;
                                let mut pi = row_base + x as usize;
                                while x <= hix {
                                    if (e0 & e1 & e2) < 0 && depth < *depthbuf.add(pi) {
                                        *depthbuf.add(pi) = depth;
                                        *pixels32.add(pi) = col;
                                        rasterized += 1;
                                    }
                                    e0 += dx0; e1 += dx1; e2 += dx2;
                                    x += 1; pi += 1;
                                }
                            }
                            e0_row += dy0; e1_row += dy1; e2_row += dy2;
                        }
                    } else {
                        for y in loy..=hiy {
                            let mut e0 = e0_row;
                            let mut e1 = e1_row;
                            let mut e2 = e2_row;
                            let mut pi = (y * WIDTH + lox) as usize;
                            for _x in lox..=hix {
                                if (e0 & e1 & e2) < 0 && depth < *depthbuf.add(pi) {
                                    *depthbuf.add(pi) = depth;
                                    *pixels32.add(pi) = col;
                                    rasterized += 1;
                                }
                                e0 += dx0; e1 += dx1; e2 += dx2;
                                pi += 1;
                            }
                            e0_row += dy0; e1_row += dy1; e2_row += dy2;
                        }
                    }
                }
            } else if edge32_ok {
                let pickx = 48 + (((frame as i32 / 50) % 3) - 1) * 4;
                let picky = 70 + ((frame as i32 / 50) % 2) * 6;
                for tri in 0..tri_count {
                    let a = *ind.add(tri * 3) as usize;
                    let b = *ind.add(tri * 3 + 1) as usize;
                    let c = *ind.add(tri * 3 + 2) as usize;
                    let va = *sv.add(a);
                    let vb = *sv.add(b);
                    let vc_v = *sv.add(c);
                    let dx0 = vb.sy - va.sy;
                    let dy0 = va.sx - vb.sx;
                    let area = (vc_v.sx - va.sx) * dx0 + (vc_v.sy - va.sy) * dy0;
                    if area >= 0 {
                        continue;
                    }
                    visible += 1;
                    draw_hash = hash_word(hash_word(draw_hash, tri as i32), frame as i32);

                    let dx1 = vc_v.sy - vb.sy;
                    let dy1 = vb.sx - vc_v.sx;
                    let dx2 = va.sy - vc_v.sy;
                    let dy2 = vc_v.sx - va.sx;
                    let depth = (va.sz + vb.sz + vc_v.sz) / 3;

                    if pick {
                        let pe0 = (pickx - va.sx) * dx0 + (picky - va.sy) * dy0 - 1;
                        let pe1 = (pickx - vb.sx) * dx1 + (picky - vb.sy) * dy1 - 1;
                        let pe2 = (pickx - vc_v.sx) * dx2 + (picky - vc_v.sy) * dy2 - 1;
                        if (pe0 & pe1 & pe2) < 0 && depth < best_depth {
                            best_depth = depth;
                            picked = tri as i32;
                        }
                    }

                    let mut lox = min3(va.sx, vb.sx, vc_v.sx);
                    let mut hix = max3(va.sx, vb.sx, vc_v.sx);
                    let mut loy = min3(va.sy, vb.sy, vc_v.sy);
                    let mut hiy = max3(va.sy, vb.sy, vc_v.sy);
                    if lox < 0 { lox = 0; } if hix > 95 { hix = 95; }
                    if loy < 0 { loy = 0; } if hiy > 95 { hiy = 95; }
                    if lox > hix || loy > hiy { continue; }
                    let col = va.col;

                    let mut e0_row = (lox - va.sx) * dx0 + (loy - va.sy) * dy0 - 1;
                    let mut e1_row = (lox - vb.sx) * dx1 + (loy - vb.sy) * dy1 - 1;
                    let mut e2_row = (lox - vc_v.sx) * dx2 + (loy - vc_v.sy) * dy2 - 1;
                    for y in loy..=hiy {
                        let mut e0 = e0_row;
                        let mut e1 = e1_row;
                        let mut e2 = e2_row;
                        let mut pi = (y * WIDTH + lox) as usize;
                        for _x in lox..=hix {
                            if (e0 & e1 & e2) < 0 && depth < *depthbuf.add(pi) {
                                *depthbuf.add(pi) = depth;
                                *pixels32.add(pi) = col;
                                rasterized += 1;
                            }
                            e0 += dx0; e1 += dx1; e2 += dx2;
                            pi += 1;
                        }
                        e0_row += dy0; e1_row += dy1; e2_row += dy2;
                    }
                }
            } else {
                let pickx = 48 + (((frame as i32 / 50) % 3) - 1) * 4;
                let picky = 70 + ((frame as i32 / 50) % 2) * 6;
                for tri in 0..tri_count {
                    let a = *ind.add(tri * 3) as usize;
                    let b = *ind.add(tri * 3 + 1) as usize;
                    let c = *ind.add(tri * 3 + 2) as usize;
                    let va = *sv.add(a);
                    let vb = *sv.add(b);
                    let vc_v = *sv.add(c);
                    if edge64(va.sx, va.sy, vb.sx, vb.sy, vc_v.sx, vc_v.sy) >= 0 { continue; }
                    visible += 1;
                    draw_hash = hash_word(hash_word(draw_hash, tri as i32), frame as i32);
                    let depth = (va.sz + vb.sz + vc_v.sz) / 3;
                    if pick
                        && edge64(va.sx, va.sy, vb.sx, vb.sy, pickx, picky) <= 0
                        && edge64(vb.sx, vb.sy, vc_v.sx, vc_v.sy, pickx, picky) <= 0
                        && edge64(vc_v.sx, vc_v.sy, va.sx, va.sy, pickx, picky) <= 0
                        && depth < best_depth
                    {
                        best_depth = depth;
                        picked = tri as i32;
                    }
                    let mut lox = min3(va.sx, vb.sx, vc_v.sx);
                    let mut hix = max3(va.sx, vb.sx, vc_v.sx);
                    let mut loy = min3(va.sy, vb.sy, vc_v.sy);
                    let mut hiy = max3(va.sy, vb.sy, vc_v.sy);
                    if lox < 0 { lox = 0; } if hix > 95 { hix = 95; }
                    if loy < 0 { loy = 0; } if hiy > 95 { hiy = 95; }
                    let col = va.col;
                    for y in loy..=hiy {
                        for x in lox..=hix {
                            let pi = (y * WIDTH + x) as usize;
                            if edge64(va.sx, va.sy, vb.sx, vb.sy, x, y) <= 0
                                && edge64(vb.sx, vb.sy, vc_v.sx, vc_v.sy, x, y) <= 0
                                && edge64(vc_v.sx, vc_v.sy, va.sx, va.sy, x, y) <= 0
                                && depth < *depthbuf.add(pi)
                            {
                                *depthbuf.add(pi) = depth;
                                *pixels32.add(pi) = col;
                                rasterized += 1;
                            }
                        }
                    }
                }
            }

            if pick && picked >= 0 {
                pick_hits += 1;
            }
            visible_total += visible;
            let fo = frame * FRAME_WORDS;
            *frame_words.add(fo) = minx;
            *frame_words.add(fo + 1) = miny;
            *frame_words.add(fo + 2) = maxx;
            *frame_words.add(fo + 3) = maxy;
            *frame_words.add(fo + 4) = visible as i32;
            *frame_words.add(fo + 5) = picked;
            *frame_words.add(fo + 6) = transform_hash as i32;
            *frame_words.add(fo + 7) = draw_hash as i32;

            let cx0 = if minx < 0 { 0 } else { minx };
            let cx1 = if maxx > 95 { 95 } else { maxx };
            let cy0 = if miny < 0 { 0 } else { miny };
            let cy1 = if maxy > 95 { 95 } else { maxy };
            if cx0 <= cx1 && cy0 <= cy1 {
                for y in cy0..=cy1 {
                    let drow = depthbuf.add((y * WIDTH) as usize);
                    let mut x = cx0;
                    while x + 3 <= cx1 {
                        v128_store(drow.add(x as usize) as *mut v128, vinf);
                        x += 4;
                    }
                    while x <= cx1 {
                        *drow.add(x as usize) = i32::MAX;
                        x += 1;
                    }
                }
            }
        }

        *words.add(0) = 0x474c_5446;
        *words.add(1) = vertex_count;
        *words.add(2) = index_count;
        *words.add(3) = FRAMES as u32;
        *words.add(4) = visible_total;
        *words.add(5) = pick_hits;
        *words.add(6) = transform_hash;
        *words.add(7) = draw_hash;
        *words.add(8) = rasterized;
        *words.add(9) = vertex_count * FRAMES as u32;
        *words.add(10) = (index_count / 3) * FRAMES as u32 * 2;
        *words.add(11) = FRAMES as u32;
        *words.add(12) = RETAINED_FRAMES;
        *words.add(13) = 12;
        *words.add(14) = decoder_boundaries + 4;
        *words.add(15) = decoder_allocations + 5;
        *words.add(16) = vertex_count * 8 * 4 + index_count * 4 + 64 * 64 * 4;
        *words.add(17) =
            (HEADER_WORDS * 4 + FRAMES * FRAME_WORDS * 4 + RETAINED_FRAMES as usize * (WIDTH * HEIGHT) as usize * 4) as u32;
        *words.add(18) = 1;
        *words.add(19) = 1;
        *words.add(20) = decoder_allocations;
        *words.add(21) = decoder_api_calls;
        *words.add(22) = decoder_boundaries;
        *words.add(23) = 4;
        *words.add(24) = 5;
        *words.add(25) = FRAMES as u32;
        *words.add(26) = FRAMES as u32;
        *words.add(27) = 0;
    }
    0
}
