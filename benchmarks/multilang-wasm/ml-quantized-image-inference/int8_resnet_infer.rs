#![no_std]
#![allow(static_mut_refs)]

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

const MAX_IMAGES: usize = 200;
const IMG_W: usize = 16;
const IMG_H: usize = 16;
const IMG_C: usize = 3;
const IMG_BYTES: usize = IMG_W * IMG_H * IMG_C;
const MAX_INPUT: usize = MAX_IMAGES * IMG_BYTES;

const FEAT_W: usize = 8;
const FEAT_H: usize = 8;
const FEAT_C: usize = 8;
const FEAT_BYTES: usize = FEAT_W * FEAT_H * FEAT_C;
const NUM_CLASSES: usize = 10;

const OFF_CONV1_W: usize = 0;
const OFF_CONV1_B: usize = 216;
const OFF_CONV2A_W: usize = 224;
const OFF_CONV2A_B: usize = 800;
const OFF_CONV2B_W: usize = 808;
const OFF_CONV2B_B: usize = 1384;
const OFF_DENSE_W: usize = 1392;
const OFF_DENSE_B: usize = 1472;
const WEIGHTS_BUF_SIZE: usize = 1536;

const RESULT_WORDS: usize = 12 + MAX_IMAGES + MAX_IMAGES * NUM_CLASSES;

static mut INPUT_BUF: [i8; MAX_INPUT] = [0; MAX_INPUT];
static mut WEIGHTS_BUF: [i8; WEIGHTS_BUF_SIZE] = [0; WEIGHTS_BUF_SIZE];
static mut FEAT_A: [i8; FEAT_BYTES] = [0; FEAT_BYTES];
static mut FEAT_B: [i8; FEAT_BYTES] = [0; FEAT_BYTES];
static mut FEAT_C_BUF: [i8; FEAT_BYTES] = [0; FEAT_BYTES];
static mut RESULT_BUF: [u32; RESULT_WORDS] = [0; RESULT_WORDS];

#[inline(always)]
fn clamp_relu_i8(x: i32) -> i8 {
    if x <= 0 {
        0
    } else if x >= 127 {
        127
    } else {
        x as i8
    }
}

fn conv1_3x3_s2(img: &[i8], w: &[i8], b: &[i8], out: &mut [i8]) {
    let mut oy = 0;
    while oy < FEAT_H {
        let mut ox = 0;
        while ox < FEAT_W {
            let mut acc = [0i32; FEAT_C];
            let mut oc = 0;
            while oc < FEAT_C {
                acc[oc] = (b[oc] as i32) << 4;
                oc += 1;
            }
            let mut ky = 0;
            while ky < 3 {
                let iy = (oy * 2 + ky) as isize - 1;
                if iy >= 0 && (iy as usize) < IMG_H {
                    let mut kx = 0;
                    while kx < 3 {
                        let ix = (ox * 2 + kx) as isize - 1;
                        if ix >= 0 && (ix as usize) < IMG_W {
                            let px_base = ((iy as usize) * IMG_W + (ix as usize)) * IMG_C;
                            let wk_base = ((ky * 3 + kx) * IMG_C) * FEAT_C;
                            let mut ic = 0;
                            while ic < IMG_C {
                                let v = img[px_base + ic] as i32;
                                let wr = wk_base + ic * FEAT_C;
                                let mut c = 0;
                                while c < FEAT_C {
                                    acc[c] = acc[c].wrapping_add(v.wrapping_mul(w[wr + c] as i32));
                                    c += 1;
                                }
                                ic += 1;
                            }
                        }
                        kx += 1;
                    }
                }
                ky += 1;
            }
            let dst_base = (oy * FEAT_W + ox) * FEAT_C;
            let mut c = 0;
            while c < FEAT_C {
                out[dst_base + c] = clamp_relu_i8(acc[c] >> 8);
                c += 1;
            }
            ox += 1;
        }
        oy += 1;
    }
}

fn conv_3x3_s1_relu(src: &[i8], w: &[i8], b: &[i8], out: &mut [i8]) {
    let mut oy = 0;
    while oy < FEAT_H {
        let mut ox = 0;
        while ox < FEAT_W {
            let mut acc = [0i32; FEAT_C];
            let mut oc = 0;
            while oc < FEAT_C {
                acc[oc] = (b[oc] as i32) << 4;
                oc += 1;
            }
            let mut ky = 0;
            while ky < 3 {
                let iy = (oy + ky) as isize - 1;
                if iy >= 0 && (iy as usize) < FEAT_H {
                    let mut kx = 0;
                    while kx < 3 {
                        let ix = (ox + kx) as isize - 1;
                        if ix >= 0 && (ix as usize) < FEAT_W {
                            let px_base = ((iy as usize) * FEAT_W + (ix as usize)) * FEAT_C;
                            let wk_base = ((ky * 3 + kx) * FEAT_C) * FEAT_C;
                            let mut ic = 0;
                            while ic < FEAT_C {
                                let v = src[px_base + ic] as i32;
                                let wr = wk_base + ic * FEAT_C;
                                let mut c = 0;
                                while c < FEAT_C {
                                    acc[c] = acc[c].wrapping_add(v.wrapping_mul(w[wr + c] as i32));
                                    c += 1;
                                }
                                ic += 1;
                            }
                        }
                        kx += 1;
                    }
                }
                ky += 1;
            }
            let dst_base = (oy * FEAT_W + ox) * FEAT_C;
            let mut c = 0;
            while c < FEAT_C {
                out[dst_base + c] = clamp_relu_i8(acc[c] >> 8);
                c += 1;
            }
            ox += 1;
        }
        oy += 1;
    }
}

fn conv_3x3_s1_skip_relu(src: &[i8], skip: &[i8], w: &[i8], b: &[i8], out: &mut [i8]) {
    let mut oy = 0;
    while oy < FEAT_H {
        let mut ox = 0;
        while ox < FEAT_W {
            let mut acc = [0i32; FEAT_C];
            let mut oc = 0;
            while oc < FEAT_C {
                acc[oc] = (b[oc] as i32) << 4;
                oc += 1;
            }
            let mut ky = 0;
            while ky < 3 {
                let iy = (oy + ky) as isize - 1;
                if iy >= 0 && (iy as usize) < FEAT_H {
                    let mut kx = 0;
                    while kx < 3 {
                        let ix = (ox + kx) as isize - 1;
                        if ix >= 0 && (ix as usize) < FEAT_W {
                            let px_base = ((iy as usize) * FEAT_W + (ix as usize)) * FEAT_C;
                            let wk_base = ((ky * 3 + kx) * FEAT_C) * FEAT_C;
                            let mut ic = 0;
                            while ic < FEAT_C {
                                let v = src[px_base + ic] as i32;
                                let wr = wk_base + ic * FEAT_C;
                                let mut c = 0;
                                while c < FEAT_C {
                                    acc[c] = acc[c].wrapping_add(v.wrapping_mul(w[wr + c] as i32));
                                    c += 1;
                                }
                                ic += 1;
                            }
                        }
                        kx += 1;
                    }
                }
                ky += 1;
            }
            let dst_base = (oy * FEAT_W + ox) * FEAT_C;
            let mut c = 0;
            while c < FEAT_C {
                out[dst_base + c] = clamp_relu_i8((acc[c] >> 8) + (skip[dst_base + c] as i32));
                c += 1;
            }
            ox += 1;
        }
        oy += 1;
    }
}

#[no_mangle]
pub extern "C" fn get_input_ptr() -> u32 {
    unsafe { INPUT_BUF.as_ptr() as u32 }
}

#[no_mangle]
pub extern "C" fn get_weights_ptr() -> u32 {
    unsafe { WEIGHTS_BUF.as_ptr() as u32 }
}

#[no_mangle]
pub extern "C" fn get_result_ptr() -> u32 {
    unsafe { RESULT_BUF.as_ptr() as u32 }
}

#[no_mangle]
pub extern "C" fn int8_resnet_infer(num_images: u32) -> u32 {
    unsafe {
        let count = if (num_images as usize) > MAX_IMAGES {
            MAX_IMAGES
        } else {
            num_images as usize
        };

        RESULT_BUF[0] = 0;
        RESULT_BUF[1] = count as u32;
        let mut c = 0;
        while c < NUM_CLASSES {
            RESULT_BUF[2 + c] = 0;
            c += 1;
        }

        let conv1_w = &WEIGHTS_BUF[OFF_CONV1_W..OFF_CONV1_W + 216];
        let conv1_b = &WEIGHTS_BUF[OFF_CONV1_B..OFF_CONV1_B + 8];
        let conv2a_w = &WEIGHTS_BUF[OFF_CONV2A_W..OFF_CONV2A_W + 576];
        let conv2a_b = &WEIGHTS_BUF[OFF_CONV2A_B..OFF_CONV2A_B + 8];
        let conv2b_w = &WEIGHTS_BUF[OFF_CONV2B_W..OFF_CONV2B_W + 576];
        let conv2b_b = &WEIGHTS_BUF[OFF_CONV2B_B..OFF_CONV2B_B + 8];
        let dense_w = &WEIGHTS_BUF[OFF_DENSE_W..OFF_DENSE_W + 80];
        let dense_b = &WEIGHTS_BUF[OFF_DENSE_B..OFF_DENSE_B + 10];

        let mut digest: u32 = 2_166_136_261;

        let mut img = 0;
        while img < count {
            let img_slice = &INPUT_BUF[img * IMG_BYTES..(img + 1) * IMG_BYTES];
            conv1_3x3_s2(img_slice, conv1_w, conv1_b, &mut FEAT_A);
            conv_3x3_s1_relu(&FEAT_A, conv2a_w, conv2a_b, &mut FEAT_B);
            conv_3x3_s1_skip_relu(&FEAT_B, &FEAT_A, conv2b_w, conv2b_b, &mut FEAT_C_BUF);

            let mut gap = [0i32; FEAT_C];
            let mut ch = 0;
            while ch < FEAT_C {
                let mut sum: i32 = 0;
                let mut p = 0;
                while p < FEAT_W * FEAT_H {
                    sum += FEAT_C_BUF[p * FEAT_C + ch] as i32;
                    p += 1;
                }
                gap[ch] = sum >> 6;
                ch += 1;
            }

            let mut best_class: u32 = 0;
            let mut best_logit: i32 = 0;
            let logit_base = 12 + MAX_IMAGES + img * NUM_CLASSES;

            let mut oc = 0;
            while oc < NUM_CLASSES {
                let mut acc: i32 = (dense_b[oc] as i32) << 4;
                let dw_base = oc * FEAT_C;
                let mut ic = 0;
                while ic < FEAT_C {
                    acc = acc.wrapping_add(gap[ic].wrapping_mul(dense_w[dw_base + ic] as i32));
                    ic += 1;
                }
                let u = acc as u32;
                RESULT_BUF[logit_base + oc] = u;
                digest = (digest ^ (u & 0xFF)).wrapping_mul(16_777_619);
                digest = (digest ^ ((u >> 8) & 0xFF)).wrapping_mul(16_777_619);
                digest = (digest ^ ((u >> 16) & 0xFF)).wrapping_mul(16_777_619);
                digest = (digest ^ ((u >> 24) & 0xFF)).wrapping_mul(16_777_619);

                if oc == 0 || acc > best_logit {
                    best_logit = acc;
                    best_class = oc as u32;
                }
                oc += 1;
            }

            RESULT_BUF[12 + img] = best_class;
            RESULT_BUF[2 + (best_class as usize)] += 1;
            digest = (digest ^ best_class).wrapping_mul(16_777_619);
            img += 1;
        }

        RESULT_BUF[0] = digest;
        digest
    }
}
