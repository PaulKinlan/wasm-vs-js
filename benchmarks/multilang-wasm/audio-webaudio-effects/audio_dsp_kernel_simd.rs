// audio_dsp_kernel_simd.rs — Track B SIMD128 variant of audio_dsp_kernel.rs
// 1. Processes Left and Right channels in parallel in 2 lanes of f32x4 for the
//    biquad IIR, envelope follower, and soft-knee compressor.
// 2. Decouples the 16-tap FIR convolution into a fully unrolled 4-wide stereo
//    SIMD128 convolution over a 1.2 KiB L1-hot rolling block buffer, writing
//    directly interleaved to OUTPUT_OFFSET with -0.0f -> +0.0f via +0.0f.
// 3. Streams 4-frame sub-blocks with fused register-direct FNV-1a so NEON FP
//    DSP instructions execute out-of-order behind the serial integer FNV chain.
// Strict f32 arithmetic order: 0 ULP, 0 byte diffs (FNV 0xc4a95b57 / 3299433303).

#![no_std]
#![no_main]
#![allow(static_mut_refs)]

use core::arch::wasm32::*;

const FRAMES: usize = 48000;
const BLOCK_FRAMES: usize = 128;
const IR_LENGTH: usize = 16;

const OUTPUT_OFFSET: usize = 2097152;
const RES_OFFSET: usize = 3145728;

const B0: f32 = 0.206572083826147;
const B1: f32 = 0.413144167652294;
const B2: f32 = 0.206572083826147;
const A1: f32 = -0.369527377351241;
const A2: f32 = 0.195815712655833;

const THRESHOLD: f32 = 0.25;
const KNEE: f32 = 0.1;
const RATIO_RECIPROCAL: f32 = 0.25;
const ATTACK: f32 = 0.9;
const RELEASE: f32 = 0.9995;

const IR: [f32; 16] = [
    0.625, -0.1875, 0.140625, 0.10546875, -0.0791015625, 0.059326171875, -0.04449462890625,
    0.0333709716796875, -0.025028228759765625, 0.01877117156982422, -0.014078378677368164,
    0.010558784008026123, -0.007919088006019592, 0.005939316004514694, -0.004454487003386021,
    0.0033408652525395155,
];

static mut STEREO_IN: [f32; FRAMES * 2] = [0.0; FRAMES * 2];
static mut BLOCK_COMP: [f32; (15 + BLOCK_FRAMES + 16) * 2] = [0.0; (15 + BLOCK_FRAMES + 16) * 2];

#[inline(always)]
fn fnv_u32(mut fnv: u32, w: u32) -> u32 {
    fnv = (fnv ^ (w & 0xff)).wrapping_mul(0x01000193);
    fnv = (fnv ^ ((w >> 8) & 0xff)).wrapping_mul(0x01000193);
    fnv = (fnv ^ ((w >> 16) & 0xff)).wrapping_mul(0x01000193);
    fnv = (fnv ^ (w >> 24)).wrapping_mul(0x01000193);
    fnv
}

#[inline(always)]
fn fnv_v128(mut fnv: u32, v: v128) -> u32 {
    fnv = fnv_u32(fnv, i32x4_extract_lane::<0>(v) as u32);
    fnv = fnv_u32(fnv, i32x4_extract_lane::<1>(v) as u32);
    fnv = fnv_u32(fnv, i32x4_extract_lane::<2>(v) as u32);
    fnv = fnv_u32(fnv, i32x4_extract_lane::<3>(v) as u32);
    fnv
}

#[no_mangle]
pub extern "C" fn audio_dsp() -> u32 {
    unsafe {
        let results = RES_OFFSET as *mut u32;
        *results.add(0) = 0;
        *results.add(1) = 0;
        *results.add(2) = 0;
        *results.add(3) = 0;

        // 1. Generate interleaved stereo fixture
        let in_ptr = STEREO_IN.as_mut_ptr();
        let v1 = f32x4(
            0.10000000149011612,
            -0.07500000298023224,
            0.10000000149011612,
            -0.07500000298023224,
        );
        let mut idx = 0usize;
        while idx < 12000 {
            v128_store(in_ptr.add(idx * 2) as *mut v128, v1);
            idx += 2;
        }
        *in_ptr.add(0) = 1.0;
        *in_ptr.add(1) = -0.75;

        let v2 = f32x4(0.25, -0.1875, 0.25, -0.1875);
        while idx < 24000 {
            v128_store(in_ptr.add(idx * 2) as *mut v128, v2);
            idx += 2;
        }

        let v3 = f32x4(
            0.30000001192092896,
            -0.22499999403953552,
            0.30000001192092896,
            -0.22499999403953552,
        );
        while idx < 36000 {
            v128_store(in_ptr.add(idx * 2) as *mut v128, v3);
            idx += 2;
        }

        let v4 = f32x4(
            -0.20000000298023224,
            0.15000000596046448,
            -0.20000000298023224,
            0.15000000596046448,
        );
        while idx < FRAMES {
            v128_store(in_ptr.add(idx * 2) as *mut v128, v4);
            idx += 2;
        }

        let vzero = f32x4_splat(0.0);
        let comp_ptr = BLOCK_COMP.as_mut_ptr();
        let mut zi = 0usize;
        while zi < 32 {
            v128_store(comp_ptr.add(zi) as *mut v128, vzero);
            zi += 4;
        }

        let vb0 = f32x4_splat(B0);
        let vb1 = f32x4_splat(B1);
        let vb2 = f32x4_splat(B2);
        let va1 = f32x4_splat(A1);
        let va2 = f32x4_splat(A2);
        let vattack = f32x4_splat(ATTACK);
        let vrelease = f32x4_splat(RELEASE);
        let v1_attack = f32x4_splat(1.0 - ATTACK);
        let v1_release = f32x4_splat(1.0 - RELEASE);
        let vthresh = f32x4_splat(THRESHOLD);
        let vlow = f32x4_splat(THRESHOLD - KNEE * 0.5);
        let vhigh = f32x4_splat(THRESHOLD + KNEE * 0.5);
        let vknee = f32x4_splat(KNEE);
        let vratio = f32x4_splat(RATIO_RECIPROCAL);
        let vone = f32x4_splat(1.0);

        let h0 = f32x4_splat(IR[0]);
        let h1 = f32x4_splat(IR[1]);
        let h2 = f32x4_splat(IR[2]);
        let h3 = f32x4_splat(IR[3]);
        let h4 = f32x4_splat(IR[4]);
        let h5 = f32x4_splat(IR[5]);
        let h6 = f32x4_splat(IR[6]);
        let h7 = f32x4_splat(IR[7]);
        let h8 = f32x4_splat(IR[8]);
        let h9 = f32x4_splat(IR[9]);
        let h10 = f32x4_splat(IR[10]);
        let h11 = f32x4_splat(IR[11]);
        let h12 = f32x4_splat(IR[12]);
        let h13 = f32x4_splat(IR[13]);
        let h14 = f32x4_splat(IR[14]);
        let h15 = f32x4_splat(IR[15]);

        let mut z1 = vzero;
        let mut z2 = vzero;
        let mut env = vzero;
        let out_mem = OUTPUT_OFFSET as *mut f32;
        let mut fnv: u32 = 0x811c9dc5;
        let mut blocks: u32 = 0;
        let mut carries: u32 = 0;

        let mut offset = 0usize;
        while offset < FRAMES {
            let frames = if FRAMES - offset > BLOCK_FRAMES {
                BLOCK_FRAMES
            } else {
                FRAMES - offset
            };
            if blocks > 0 {
                carries += 2;
            }
            blocks += 2;

            let in_blk = in_ptr.add(offset * 2);
            let out_blk = out_mem.add(offset * 2);

            let mut i = 0usize;
            while i + 3 < frames {
                for s in 0..4usize {
                    let sample = v128_load64_zero(in_blk.add((i + s) * 2) as *const u64);
                    let filtered = f32x4_add(f32x4_mul(vb0, sample), z1);
                    z1 = f32x4_add(
                        f32x4_sub(f32x4_mul(vb1, sample), f32x4_mul(va1, filtered)),
                        z2,
                    );
                    z2 = f32x4_sub(f32x4_mul(vb2, sample), f32x4_mul(va2, filtered));

                    let mag = f32x4_abs(filtered);
                    let atk_mask = f32x4_gt(mag, env);
                    let coeff = v128_bitselect(vattack, vrelease, atk_mask);
                    let one_m_c = v128_bitselect(v1_attack, v1_release, atk_mask);
                    env = f32x4_add(f32x4_mul(coeff, env), f32x4_mul(one_m_c, mag));

                    let gt_low = f32x4_gt(env, vlow);
                    let mut comp_out = filtered;
                    if v128_any_true(gt_low) {
                        let over = f32x4_sub(env, vthresh);
                        let target = f32x4_add(vthresh, f32x4_mul(over, vratio));
                        let t = f32x4_div(f32x4_sub(env, vlow), vknee);
                        let mix = f32x4_mul(t, t);
                        let effective = f32x4_add(env, f32x4_mul(mix, f32x4_sub(target, env)));
                        let ge_high = f32x4_ge(env, vhigh);
                        let num = v128_bitselect(target, effective, ge_high);
                        let gain = v128_bitselect(f32x4_div(num, env), vone, gt_low);
                        comp_out = f32x4_mul(filtered, gain);
                    }
                    v128_store64_lane::<0>(comp_out, comp_ptr.add((15 + i + s) * 2) as *mut u64);
                }

                let base = comp_ptr.add((15 + i) * 2);
                let mut a0 = vzero;
                let mut a1 = vzero;
                macro_rules! tap2 {
                    ($t:expr, $hv:expr) => {
                        a0 = f32x4_add(a0, f32x4_mul(v128_load(base.sub($t * 2) as *const v128), $hv));
                        a1 = f32x4_add(a1, f32x4_mul(v128_load(base.sub($t * 2).add(4) as *const v128), $hv));
                    };
                }
                tap2!(0, h0);
                tap2!(1, h1);
                tap2!(2, h2);
                tap2!(3, h3);
                tap2!(4, h4);
                tap2!(5, h5);
                tap2!(6, h6);
                tap2!(7, h7);
                tap2!(8, h8);
                tap2!(9, h9);
                tap2!(10, h10);
                tap2!(11, h11);
                tap2!(12, h12);
                tap2!(13, h13);
                tap2!(14, h14);
                tap2!(15, h15);

                a0 = f32x4_add(a0, vzero);
                a1 = f32x4_add(a1, vzero);
                v128_store(out_blk.add(i * 2) as *mut v128, a0);
                v128_store(out_blk.add(i * 2 + 4) as *mut v128, a1);

                fnv = fnv_v128(fnv, a0);
                fnv = fnv_v128(fnv, a1);
                i += 4;
            }

            // Carry last 15 stereo frames (30 floats) to prefix of BLOCK_COMP
            let tail_src = comp_ptr.add(frames * 2);
            let mut k = 0usize;
            while k < 28 {
                v128_store(comp_ptr.add(k) as *mut v128, v128_load(tail_src.add(k) as *const v128));
                k += 4;
            }
            v128_store64_lane::<0>(
                v128_load64_zero(tail_src.add(28) as *const u64),
                comp_ptr.add(28) as *mut u64,
            );

            offset += BLOCK_FRAMES;
        }

        // Tail flush: 15 zero stereo frames
        let mut ti = 0usize;
        while ti < 32 {
            v128_store(comp_ptr.add(30 + ti) as *mut v128, vzero);
            ti += 4;
        }
        for tail in 0..(IR_LENGTH - 1) {
            let base = comp_ptr.add((15 + tail) * 2);
            let mut sl = 0.0f32;
            let mut sr = 0.0f32;
            for t in 0..IR_LENGTH {
                sl += *base.sub(t * 2) * IR[t];
                sr += *base.sub(t * 2).add(1) * IR[t];
            }
            sl += 0.0;
            sr += 0.0;
            *out_mem.add((FRAMES + tail) * 2) = sl;
            *out_mem.add((FRAMES + tail) * 2 + 1) = sr;
            fnv = fnv_u32(fnv, sl.to_bits());
            fnv = fnv_u32(fnv, sr.to_bits());
        }

        *results.add(0) = blocks;
        *results.add(1) = carries;
        *results.add(2) = 2;
        *results.add(3) = (2 * (IR_LENGTH - 1)) as u32;
        *results.add(4) = fnv;
        fnv
    }
}

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    unreachable()
}
