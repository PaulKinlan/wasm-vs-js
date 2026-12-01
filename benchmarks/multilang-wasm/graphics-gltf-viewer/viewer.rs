#![no_std]

use core::panic::PanicInfo;

#[panic_handler]
fn panic(_info: &PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// Track A scalar Rust port of benchmarks/base/graphics-gltf-viewer/viewer.c.
// Exports: memory (64 MiB), heap_ptr, output_ptr, validate_gltf, run.

const FRAMES: usize = 600;
const WIDTH: i32 = 96;
const HEIGHT: i32 = 96;
const RETAINED_FRAMES: u32 = 600;
const HEADER_WORDS: usize = 28;
const FRAME_WORDS: usize = 8;
const ROT_SCALE: i32 = 1_048_576;
const NORMAL_SCALE: i32 = 32_767;
const FIXTURE_BYTES: u32 = 3083;
const FIXTURE_FNV1A: u32 = 0xea7d_57a4;
const HEAP_SIZE: usize = 50_331_648;

#[repr(align(16))]
struct AlignedHeap([u8; HEAP_SIZE]);

static mut HEAP: AlignedHeap = AlignedHeap([0u8; HEAP_SIZE]);

#[inline(always)]
fn heap_base() -> *mut u8 {
    unsafe { core::ptr::addr_of_mut!(HEAP.0) as *mut u8 }
}

#[no_mangle]
pub extern "C" fn heap_ptr() -> u32 {
    unsafe { core::ptr::addr_of!(HEAP.0) as usize as u32 }
}

#[no_mangle]
pub extern "C" fn output_ptr() -> u32 {
    unsafe { (core::ptr::addr_of!(HEAP.0) as usize + 8_000_000) as u32 }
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
fn edge(ax: i32, ay: i32, bx: i32, by: i32, px: i32, py: i32) -> i64 {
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

    unsafe fn parse_array(&mut self) -> bool {
        let d = self.depth;
        self.depth += 1;
        if d >= 64 || self.p >= self.end {
            return false;
        }
        let open = *self.p;
        self.p = self.p.add(1);
        if open != b'[' {
            return false;
        }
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
            let sep = *self.p;
            self.p = self.p.add(1);
            if sep != b',' {
                return false;
            }
            self.ws();
        }
    }

    unsafe fn parse_object(&mut self) -> bool {
        let d = self.depth;
        self.depth += 1;
        if d >= 64 || self.p >= self.end {
            return false;
        }
        let open = *self.p;
        self.p = self.p.add(1);
        if open != b'{' {
            return false;
        }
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
            if self.p >= self.end {
                return false;
            }
            let colon = *self.p;
            self.p = self.p.add(1);
            if colon != b':' {
                return false;
            }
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
            let sep = *self.p;
            self.p = self.p.add(1);
            if sep != b',' {
                return false;
            }
            self.ws();
        }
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
    let off_u = off as usize;
    let len_u = len as usize;
    if off_u > HEAP_SIZE || len_u > HEAP_SIZE - off_u {
        return -1;
    }
    unsafe {
        let base = heap_base() as *const u8;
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
        let heap = heap_base();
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

        let vcount = vertex_count as usize;
        let sx = heap.add(5_000_000) as *mut i32;
        let sy = sx.add(vcount);
        let sz = sy.add(vcount);
        let rny = sz.add(vcount);

        let depthbuf = heap.add(6_000_000) as *mut i32;
        let frame_pixels = heap.add(6_100_000);

        let tri_count = (index_count / 3) as usize;
        let mut visible_total: u32 = 0;
        let mut pick_hits: u32 = 0;
        let mut transform_hash: u32 = 2_166_136_261;
        let mut draw_hash: u32 = 2_166_136_261;
        let mut rasterized: u32 = 0;

        for frame in 0..FRAMES {
            let co = *anim.add(frame * 3);
            let si = *anim.add(frame * 3 + 1);
            let bounce = *anim.add(frame * 3 + 2);
            let mut minx: i32 = i32::MAX;
            let mut miny: i32 = i32::MAX;
            let mut maxx: i32 = i32::MIN;
            let mut maxy: i32 = i32::MIN;

            for i in 0..vcount {
                let p = i * 3;
                let x = -(*pos.add(p));
                let y = -(*pos.add(p + 1)) + bounce;
                let z = *pos.add(p + 2);
                let rx = div_trunc((x as i64) * (co as i64) - (z as i64) * (si as i64), ROT_SCALE);
                let rz = div_trunc((x as i64) * (si as i64) + (z as i64) * (co as i64), ROT_SCALE);
                let depth = 2_000_000 + rz;
                let sxi = 48 + div_trunc((rx as i64) * 1000, depth);
                let syi = 58 - div_trunc((y as i64) * 1000, depth);
                *sx.add(i) = sxi;
                *sy.add(i) = syi;
                *sz.add(i) = depth;
                *rny.add(i) = -(*norm.add(p + 1));

                if sxi < minx { minx = sxi; }
                if syi < miny { miny = syi; }
                if sxi > maxx { maxx = sxi; }
                if syi > maxy { maxy = syi; }

                transform_hash = hash_word(transform_hash, sxi);
                transform_hash = hash_word(transform_hash, syi);
                transform_hash = hash_word(transform_hash, depth);
            }

            let mut visible: u32 = 0;
            let mut picked: i32 = -1;
            let mut best_depth: i32 = i32::MAX;
            let pick = is_pick(frame);
            let pickx: i32 = 48 + ((((frame as i32) / 50) % 3) - 1) * 4;
            let picky: i32 = 70 + (((frame as i32) / 50) % 2) * 6;

            for tri in 0..tri_count {
                let a = *ind.add(tri * 3) as usize;
                let b = *ind.add(tri * 3 + 1) as usize;
                let c = *ind.add(tri * 3 + 2) as usize;
                let area = edge(*sx.add(a), *sy.add(a), *sx.add(b), *sy.add(b), *sx.add(c), *sy.add(c));
                if area >= 0 {
                    continue;
                }
                visible += 1;
                draw_hash = hash_word(draw_hash, tri as i32);
                draw_hash = hash_word(draw_hash, frame as i32);
                if pick {
                    let e0 = edge(*sx.add(a), *sy.add(a), *sx.add(b), *sy.add(b), pickx, picky);
                    let e1 = edge(*sx.add(b), *sy.add(b), *sx.add(c), *sy.add(c), pickx, picky);
                    let e2 = edge(*sx.add(c), *sy.add(c), *sx.add(a), *sy.add(a), pickx, picky);
                    if e0 <= 0 && e1 <= 0 && e2 <= 0 {
                        let d = (*sz.add(a) + *sz.add(b) + *sz.add(c)) / 3;
                        if d < best_depth {
                            best_depth = d;
                            picked = tri as i32;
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

            for i in 0..((WIDTH * HEIGHT) as usize) {
                *depthbuf.add(i) = i32::MAX;
                let po = i * 4;
                *frame_pixels.add(po) = 0;
                *frame_pixels.add(po + 1) = 0;
                *frame_pixels.add(po + 2) = 0;
                *frame_pixels.add(po + 3) = 0;
            }

            for tri in 0..tri_count {
                let a = *ind.add(tri * 3) as usize;
                let b = *ind.add(tri * 3 + 1) as usize;
                let c = *ind.add(tri * 3 + 2) as usize;
                let sxa = *sx.add(a);
                let sya = *sy.add(a);
                let sxb = *sx.add(b);
                let syb = *sy.add(b);
                let sxc = *sx.add(c);
                let syc = *sy.add(c);
                let area = edge(sxa, sya, sxb, syb, sxc, syc);
                if area >= 0 {
                    continue;
                }
                let mut lox = min3(sxa, sxb, sxc);
                let mut hix = max3(sxa, sxb, sxc);
                let mut loy = min3(sya, syb, syc);
                let mut hiy = max3(sya, syb, syc);
                if lox < 0 { lox = 0; }
                if hix > 95 { hix = 95; }
                if loy < 0 { loy = 0; }
                if hiy > 95 { hiy = 95; }

                let depth = (*sz.add(a) + *sz.add(b) + *sz.add(c)) / 3;
                let mut u = div_trunc((*uv.add(a * 2) as i64) * 63, 65535);
                let mut v = div_trunc((*uv.add(a * 2 + 1) as i64) * 63, 65535);
                if u < 0 { u = 0; }
                if u > 63 { u = 63; }
                if v < 0 { v = 0; }
                if v > 63 { v = 63; }
                let ti = ((v * 64 + u) * 4) as usize;

                let mut light = 128 + div_trunc((*rny.add(a) as i64) * 127, NORMAL_SCALE);
                if light < 64 { light = 64; }
                if light > 255 { light = 255; }

                let tr = *texture.add(ti) as i32;
                let tg = *texture.add(ti + 1) as i32;
                let tb = *texture.add(ti + 2) as i32;

                let mut y = loy;
                while y <= hiy {
                    let mut x = lox;
                    while x <= hix {
                        let e0 = edge(sxa, sya, sxb, syb, x, y);
                        let e1 = edge(sxb, syb, sxc, syc, x, y);
                        let e2 = edge(sxc, syc, sxa, sya, x, y);
                        let pi = (y * WIDTH + x) as usize;
                        if e0 <= 0 && e1 <= 0 && e2 <= 0 && depth < *depthbuf.add(pi) {
                            *depthbuf.add(pi) = depth;
                            let po = pi * 4;
                            *frame_pixels.add(po) = ((tr * light) / 255) as u8;
                            *frame_pixels.add(po + 1) = ((tg * light) / 255) as u8;
                            *frame_pixels.add(po + 2) = ((tb * light) / 255) as u8;
                            *frame_pixels.add(po + 3) = 255;
                            rasterized += 1;
                        }
                        x += 1;
                    }
                    y += 1;
                }
            }

            let frame_bytes = (WIDTH * HEIGHT * 4) as usize;
            let pixels = pixel_base.add(frame * frame_bytes);
            for i in 0..frame_bytes {
                *pixels.add(i) = *frame_pixels.add(i);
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
        *words.add(9) = vertex_count * (FRAMES as u32);
        *words.add(10) = (index_count / 3) * (FRAMES as u32) * 2;
        *words.add(11) = FRAMES as u32;
        *words.add(12) = RETAINED_FRAMES;
        *words.add(13) = 12;
        *words.add(14) = decoder_boundaries + 4;
        *words.add(15) = decoder_allocations + 5;
        *words.add(16) = vertex_count * 8 * 4 + index_count * 4 + 64 * 64 * 4;
        *words.add(17) = (HEADER_WORDS * 4
            + FRAMES * FRAME_WORDS * 4
            + (RETAINED_FRAMES as usize) * (WIDTH as usize) * (HEIGHT as usize) * 4)
            as u32;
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
