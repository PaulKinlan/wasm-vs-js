#![no_std]

use core::cell::UnsafeCell;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// Photo thumbnail pipeline kernel (Rust / wasm32).
// Identical fixed-point integer pipeline to photo_thumbnail.c (Track A).

#[repr(C, align(16))]
struct StaticBuf<T>(UnsafeCell<T>);
unsafe impl<T> Sync for StaticBuf<T> {}

const MAX_PIXELS: usize = 640 * 480;
const MAX_INPUT_BYTES: usize = MAX_PIXELS * 4;
const MAX_HORIZ_BYTES: usize = (MAX_PIXELS / 2) * 4;
const MAX_THUMB_BYTES: usize = (MAX_PIXELS / 4) * 4;
const MAX_OUTPUT_BYTES: usize = (MAX_PIXELS / 4) * 5 + 32;

const L3_W0: i32 = 100;
const L3_W1: i32 = -557;
const L3_W2: i32 = 2505;

static INPUT_BUF: StaticBuf<[u8; MAX_INPUT_BYTES]> = StaticBuf(UnsafeCell::new([0u8; MAX_INPUT_BYTES]));
static ORIENT_BUF: StaticBuf<[u8; MAX_INPUT_BYTES]> = StaticBuf(UnsafeCell::new([0u8; MAX_INPUT_BYTES]));
static HORIZ_BUF: StaticBuf<[u8; MAX_HORIZ_BYTES]> = StaticBuf(UnsafeCell::new([0u8; MAX_HORIZ_BYTES]));
static VERT_BUF: StaticBuf<[u8; MAX_THUMB_BYTES]> = StaticBuf(UnsafeCell::new([0u8; MAX_THUMB_BYTES]));
static SHARP_BUF: StaticBuf<[u8; MAX_THUMB_BYTES]> = StaticBuf(UnsafeCell::new([0u8; MAX_THUMB_BYTES]));
static OUTPUT_BUF: StaticBuf<[u8; MAX_OUTPUT_BYTES]> = StaticBuf(UnsafeCell::new([0u8; MAX_OUTPUT_BYTES]));
static RESULT_BUF: StaticBuf<[u32; 4]> = StaticBuf(UnsafeCell::new([0u32; 4]));

#[inline(always)]
fn clamp255(v: i32) -> u8 {
    if v < 0 {
        0
    } else if v > 255 {
        255
    } else {
        v as u8
    }
}

unsafe fn stage_exif_orient(width: usize, height: usize, orient: u32) -> (usize, usize) {
    let src32 = (*INPUT_BUF.0.get()).as_ptr() as *const u32;
    let dst32 = (*ORIENT_BUF.0.get()).as_mut_ptr() as *mut u32;

    if orient == 6 {
        let ow = height;
        let oh = width;
        let mut sy: usize = 0;
        while sy < height {
            let dx = height - 1 - sy;
            let src_row = sy * width;
            let mut sx: usize = 0;
            while sx < width {
                *dst32.add(sx * ow + dx) = *src32.add(src_row + sx);
                sx += 1;
            }
            sy += 1;
        }
        (ow, oh)
    } else if orient == 8 {
        let ow = height;
        let oh = width;
        let mut sy: usize = 0;
        while sy < height {
            let src_row = sy * width;
            let mut sx: usize = 0;
            while sx < width {
                *dst32.add((width - 1 - sx) * ow + sy) = *src32.add(src_row + sx);
                sx += 1;
            }
            sy += 1;
        }
        (ow, oh)
    } else if orient == 3 {
        let total = width * height;
        let mut i: usize = 0;
        while i < total {
            *dst32.add(total - 1 - i) = *src32.add(i);
            i += 1;
        }
        (width, height)
    } else {
        core::ptr::copy_nonoverlapping(src32, dst32, width * height);
        (width, height)
    }
}

unsafe fn stage_lanczos3_horiz(ow: usize, oh: usize, tw: usize) {
    let src = (*ORIENT_BUF.0.get()).as_ptr();
    let dst = (*HORIZ_BUF.0.get()).as_mut_ptr();
    let src_stride = ow * 4;
    let dst_stride = tw * 4;
    let ow_i = ow as isize;

    let mut y: usize = 0;
    while y < oh {
        let s_row = src.add(y * src_stride);
        let d_row = dst.add(y * dst_stride);
        let mut x: usize = 0;
        while x < tw {
            let base = (x * 2) as isize;
            let x0 = if base - 2 < 0 { 0 } else { (base - 2) as usize };
            let x1 = if base - 1 < 0 { 0 } else { (base - 1) as usize };
            let x2 = base as usize;
            let x3 = (base + 1) as usize;
            let x4 = if base + 2 >= ow_i { ow - 1 } else { (base + 2) as usize };
            let x5 = if base + 3 >= ow_i { ow - 1 } else { (base + 3) as usize };

            let p0 = s_row.add(x0 * 4);
            let p1 = s_row.add(x1 * 4);
            let p2 = s_row.add(x2 * 4);
            let p3 = s_row.add(x3 * 4);
            let p4 = s_row.add(x4 * 4);
            let p5 = s_row.add(x5 * 4);
            let dp = d_row.add(x * 4);

            let mut c: usize = 0;
            while c < 4 {
                let sum = (*p0.add(c) as i32 + *p5.add(c) as i32) * L3_W0
                    + (*p1.add(c) as i32 + *p4.add(c) as i32) * L3_W1
                    + (*p2.add(c) as i32 + *p3.add(c) as i32) * L3_W2;
                *dp.add(c) = clamp255((sum + 2048) >> 12);
                c += 1;
            }
            x += 1;
        }
        y += 1;
    }
}

unsafe fn stage_lanczos3_vert(tw: usize, oh: usize, th: usize) {
    let src = (*HORIZ_BUF.0.get()).as_ptr();
    let dst = (*VERT_BUF.0.get()).as_mut_ptr();
    let stride = tw * 4;
    let oh_i = oh as isize;

    let mut y: usize = 0;
    while y < th {
        let base = (y * 2) as isize;
        let y0 = if base - 2 < 0 { 0 } else { (base - 2) as usize };
        let y1 = if base - 1 < 0 { 0 } else { (base - 1) as usize };
        let y2 = base as usize;
        let y3 = (base + 1) as usize;
        let y4 = if base + 2 >= oh_i { oh - 1 } else { (base + 2) as usize };
        let y5 = if base + 3 >= oh_i { oh - 1 } else { (base + 3) as usize };

        let r0 = src.add(y0 * stride);
        let r1 = src.add(y1 * stride);
        let r2 = src.add(y2 * stride);
        let r3 = src.add(y3 * stride);
        let r4 = src.add(y4 * stride);
        let r5 = src.add(y5 * stride);
        let d_row = dst.add(y * stride);

        let mut i: usize = 0;
        while i < stride {
            let sum = (*r0.add(i) as i32 + *r5.add(i) as i32) * L3_W0
                + (*r1.add(i) as i32 + *r4.add(i) as i32) * L3_W1
                + (*r2.add(i) as i32 + *r3.add(i) as i32) * L3_W2;
            *d_row.add(i) = clamp255((sum + 2048) >> 12);
            i += 1;
        }
        y += 1;
    }
}

unsafe fn stage_unsharp_mask(tw: usize, th: usize) {
    let src = (*VERT_BUF.0.get()).as_ptr();
    let dst = (*SHARP_BUF.0.get()).as_mut_ptr();
    let stride = tw * 4;

    let mut y: usize = 0;
    while y < th {
        let rm1 = src.add((if y > 0 { y - 1 } else { 0 }) * stride);
        let r0 = src.add(y * stride);
        let rp1 = src.add((if y + 1 < th { y + 1 } else { th - 1 }) * stride);
        let d_row = dst.add(y * stride);

        let mut x: usize = 0;
        while x < tw {
            let xm1 = (if x > 0 { x - 1 } else { 0 }) * 4;
            let x0 = x * 4;
            let xp1 = (if x + 1 < tw { x + 1 } else { tw - 1 }) * 4;

            let mut c: usize = 0;
            while c < 4 {
                let diag = *rm1.add(xm1 + c) as i32
                    + *rm1.add(xp1 + c) as i32
                    + *rp1.add(xm1 + c) as i32
                    + *rp1.add(xp1 + c) as i32;
                let axial = *rm1.add(x0 + c) as i32
                    + *rp1.add(x0 + c) as i32
                    + *r0.add(xm1 + c) as i32
                    + *r0.add(xp1 + c) as i32;
                let acc = *r0.add(x0 + c) as i32 * 28 - (axial << 1) - diag;
                *d_row.add(x0 + c) = clamp255((acc + 8) >> 4);
                c += 1;
            }
            x += 1;
        }
        y += 1;
    }
}

unsafe fn stage_qoi_encode(tw: usize, th: usize) -> usize {
    let src = (*SHARP_BUF.0.get()).as_ptr();
    let out = (*OUTPUT_BUF.0.get()).as_mut_ptr();

    *out.add(0) = 0x71;
    *out.add(1) = 0x6f;
    *out.add(2) = 0x69;
    *out.add(3) = 0x66;
    *out.add(4) = ((tw >> 24) & 0xff) as u8;
    *out.add(5) = ((tw >> 16) & 0xff) as u8;
    *out.add(6) = ((tw >> 8) & 0xff) as u8;
    *out.add(7) = (tw & 0xff) as u8;
    *out.add(8) = ((th >> 24) & 0xff) as u8;
    *out.add(9) = ((th >> 16) & 0xff) as u8;
    *out.add(10) = ((th >> 8) & 0xff) as u8;
    *out.add(11) = (th & 0xff) as u8;
    *out.add(12) = 4;
    *out.add(13) = 0;
    let mut pos: usize = 14;

    let mut index = [0u32; 64];
    let idx_p = index.as_mut_ptr();

    let mut pr: u8 = 0;
    let mut pg: u8 = 0;
    let mut pb: u8 = 0;
    let mut pa: u8 = 255;
    let mut prev_px: u32 = 0xff00_0000;
    let mut run: u32 = 0;
    let pixel_count = tw * th;

    let mut i: usize = 0;
    while i < pixel_count {
        let off = i * 4;
        let r = *src.add(off);
        let g = *src.add(off + 1);
        let b = *src.add(off + 2);
        let a = *src.add(off + 3);
        let px = (r as u32) | ((g as u32) << 8) | ((b as u32) << 16) | ((a as u32) << 24);

        if px == prev_px {
            run += 1;
            if run == 62 || i == pixel_count - 1 {
                *out.add(pos) = (0xc0 | (run - 1)) as u8;
                pos += 1;
                run = 0;
            }
        } else {
            if run > 0 {
                *out.add(pos) = (0xc0 | (run - 1)) as u8;
                pos += 1;
                run = 0;
            }
            let idx = ((r as usize) * 3 + (g as usize) * 5 + (b as usize) * 7 + (a as usize) * 11) & 63;
            if *idx_p.add(idx) == px {
                *out.add(pos) = idx as u8;
                pos += 1;
            } else {
                *idx_p.add(idx) = px;
                if a == pa {
                    let vr = r.wrapping_sub(pr) as i8;
                    let vg = g.wrapping_sub(pg) as i8;
                    let vb = b.wrapping_sub(pb) as i8;
                    let vg_r = vr.wrapping_sub(vg);
                    let vg_b = vb.wrapping_sub(vg);
                    if vr >= -2 && vr <= 1 && vg >= -2 && vg <= 1 && vb >= -2 && vb <= 1 {
                        *out.add(pos) = (0x40i32
                            | (((vr as i32) + 2) << 4)
                            | (((vg as i32) + 2) << 2)
                            | ((vb as i32) + 2)) as u8;
                        pos += 1;
                    } else if vg >= -32 && vg <= 31 && vg_r >= -8 && vg_r <= 7 && vg_b >= -8 && vg_b <= 7 {
                        *out.add(pos) = (0x80i32 | ((vg as i32) + 32)) as u8;
                        *out.add(pos + 1) = ((((vg_r as i32) + 8) << 4) | ((vg_b as i32) + 8)) as u8;
                        pos += 2;
                    } else {
                        *out.add(pos) = 0xfe;
                        *out.add(pos + 1) = r;
                        *out.add(pos + 2) = g;
                        *out.add(pos + 3) = b;
                        pos += 4;
                    }
                } else {
                    *out.add(pos) = 0xff;
                    *out.add(pos + 1) = r;
                    *out.add(pos + 2) = g;
                    *out.add(pos + 3) = b;
                    *out.add(pos + 4) = a;
                    pos += 5;
                }
            }
            pr = r;
            pg = g;
            pb = b;
            pa = a;
            prev_px = px;
        }
        i += 1;
    }

    let mut k: usize = 0;
    while k < 7 {
        *out.add(pos) = 0;
        pos += 1;
        k += 1;
    }
    *out.add(pos) = 1;
    pos += 1;
    pos
}

#[no_mangle]
pub extern "C" fn get_input_ptr() -> u32 {
    INPUT_BUF.0.get() as u32
}

#[no_mangle]
pub extern "C" fn get_output_ptr() -> u32 {
    OUTPUT_BUF.0.get() as u32
}

#[no_mangle]
pub extern "C" fn get_result_ptr() -> u32 {
    RESULT_BUF.0.get() as u32
}

#[no_mangle]
pub extern "C" fn photo_thumbnail(width: u32, height: u32, orient: u32) -> u32 {
    unsafe {
        let res = (*RESULT_BUF.0.get()).as_mut_ptr();
        *res = 0;
        *res.add(1) = 0;
        *res.add(2) = 0;
        *res.add(3) = 0;

        let w = width as usize;
        let h = height as usize;
        if w < 4 || h < 4 || (w & 1) != 0 || (h & 1) != 0 || w * h > MAX_PIXELS {
            return 0;
        }

        let (ow, oh) = stage_exif_orient(w, h, orient);
        let tw = ow >> 1;
        let th = oh >> 1;
        stage_lanczos3_horiz(ow, oh, tw);
        stage_lanczos3_vert(tw, oh, th);
        stage_unsharp_mask(tw, th);

        let encoded_bytes = stage_qoi_encode(tw, th);
        let out = (*OUTPUT_BUF.0.get()).as_ptr();
        let mut qoi_hash: u32 = 0x811c_9dc5;
        let mut i: usize = 0;
        while i < encoded_bytes {
            qoi_hash = (qoi_hash ^ (*out.add(i) as u32)).wrapping_mul(0x0100_0193);
            i += 1;
        }

        *res = tw as u32;
        *res.add(1) = th as u32;
        *res.add(2) = encoded_bytes as u32;
        *res.add(3) = qoi_hash;
        qoi_hash
    }
}
