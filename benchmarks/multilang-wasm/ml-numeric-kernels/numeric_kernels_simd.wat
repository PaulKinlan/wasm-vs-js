;; ml.numeric-kernels.v1 - Hand-written Track B Raw WAT SIMD128 kernels
;; Bit-identical (0 ULP, digest 0x82cbdd1f) across all 6 frozen kernels:
;;   gemm_f32 (8x9x7), gemm_i8 (8x9x7),
;;   conv_f32 (8x8x3 -> 4, k3/s1/p1), conv_i8 (8x8x3 -> 4, k3/s1/p1),
;;   softmax_f32 (8x16), softmax_i8 (8x16)
;; Zero static data segments (runner writes inA=0, inB=1024, inW=2048, out=8192).
;; Zero imports; 16 pages (1,048,576 bytes) linear memory matching Track A.

(module
  (memory (export "memory") 16)

  ;; ---------------------------------------------------------------------------
  ;; Helper: $all_finite_f32(ptr, nbytes) -> 1 if all f32s finite, 0 otherwise.
  ;; Requires nbytes >= 16 and multiple of 4.
  ;; Uses IEEE-754 identity: for finite x, (x - x) === +0.0 (all zero bits);
  ;; for NaN/+Inf/-Inf, (x - x) is NaN (nonzero bits).
  ;; ---------------------------------------------------------------------------
  (func $all_finite_f32 (param $p i32) (param $nbytes i32) (result i32)
    (local $end i32)
    (local $end64 i32)
    (local $cur i32)
    (local $bad v128)
    (local $v v128)

    (local.set $bad (v128.const i32x4 0 0 0 0))
    (local.set $cur (local.get $p))
    (local.set $end (i32.add (local.get $p) (local.get $nbytes)))
    (local.set $end64 (i32.sub (local.get $end) (i32.const 64)))

    ;; 4-vector unrolled loop (64 bytes per iter)
    (block $b64
      (loop $l64
        (br_if $b64 (i32.gt_u (local.get $cur) (local.get $end64)))
        (local.set $v (v128.load offset=0 (local.get $cur)))
        (local.set $bad (v128.or (local.get $bad) (f32x4.sub (local.get $v) (local.get $v))))
        (local.set $v (v128.load offset=16 (local.get $cur)))
        (local.set $bad (v128.or (local.get $bad) (f32x4.sub (local.get $v) (local.get $v))))
        (local.set $v (v128.load offset=32 (local.get $cur)))
        (local.set $bad (v128.or (local.get $bad) (f32x4.sub (local.get $v) (local.get $v))))
        (local.set $v (v128.load offset=48 (local.get $cur)))
        (local.set $bad (v128.or (local.get $bad) (f32x4.sub (local.get $v) (local.get $v))))
        (local.set $cur (i32.add (local.get $cur) (i32.const 64)))
        (br $l64)
      )
    )

    ;; Remaining 16-byte vectors
    (local.set $end64 (i32.sub (local.get $end) (i32.const 16)))
    (block $b16
      (loop $l16
        (br_if $b16 (i32.gt_u (local.get $cur) (local.get $end64)))
        (local.set $v (v128.load (local.get $cur)))
        (local.set $bad (v128.or (local.get $bad) (f32x4.sub (local.get $v) (local.get $v))))
        (local.set $cur (i32.add (local.get $cur) (i32.const 16)))
        (br $l16)
      )
    )

    ;; Final overlapping 16-byte load covers non-multiple-of-4 tails (e.g. 63 floats = 252B)
    ;; without ever reading past [p, p + nbytes).
    (local.set $v (v128.load (local.get $end64)))
    (local.set $bad (v128.or (local.get $bad) (f32x4.sub (local.get $v) (local.get $v))))

    (i32.eqz (v128.any_true (local.get $bad)))
  )

  ;; ---------------------------------------------------------------------------
  ;; gemm_f32: A(8x9) * B(9x7) -> out(8x7)
  ;; Preloads all 9 rows of B into 18 f32x4 registers (cols 0..3 and 3..6),
  ;; streams rows of A in strict ascending k=0..8 order for 0 ULP identity.
  ;; ---------------------------------------------------------------------------
  (func (export "gemm_f32") (param $a i32) (param $b i32) (param $out i32) (result i32)
    (local $ar i32) (local $ar_end i32) (local $orow i32)
    (local $b0_lo v128) (local $b0_hi v128)
    (local $b1_lo v128) (local $b1_hi v128)
    (local $b2_lo v128) (local $b2_hi v128)
    (local $b3_lo v128) (local $b3_hi v128)
    (local $b4_lo v128) (local $b4_hi v128)
    (local $b5_lo v128) (local $b5_hi v128)
    (local $b6_lo v128) (local $b6_hi v128)
    (local $b7_lo v128) (local $b7_hi v128)
    (local $b8_lo v128) (local $b8_hi v128)
    (local $a03 v128) (local $a47 v128) (local $s v128)
    (local $c_lo v128) (local $c_hi v128)

    (if (i32.eqz (call $all_finite_f32 (local.get $a) (i32.const 288)))
      (then (return (i32.const 1))))
    (if (i32.eqz (call $all_finite_f32 (local.get $b) (i32.const 252)))
      (then (return (i32.const 1))))

    (local.set $b0_lo (v128.load offset=0 (local.get $b)))
    (local.set $b0_hi (v128.load offset=12 (local.get $b)))
    (local.set $b1_lo (v128.load offset=28 (local.get $b)))
    (local.set $b1_hi (v128.load offset=40 (local.get $b)))
    (local.set $b2_lo (v128.load offset=56 (local.get $b)))
    (local.set $b2_hi (v128.load offset=68 (local.get $b)))
    (local.set $b3_lo (v128.load offset=84 (local.get $b)))
    (local.set $b3_hi (v128.load offset=96 (local.get $b)))
    (local.set $b4_lo (v128.load offset=112 (local.get $b)))
    (local.set $b4_hi (v128.load offset=124 (local.get $b)))
    (local.set $b5_lo (v128.load offset=140 (local.get $b)))
    (local.set $b5_hi (v128.load offset=152 (local.get $b)))
    (local.set $b6_lo (v128.load offset=168 (local.get $b)))
    (local.set $b6_hi (v128.load offset=180 (local.get $b)))
    (local.set $b7_lo (v128.load offset=196 (local.get $b)))
    (local.set $b7_hi (v128.load offset=208 (local.get $b)))
    (local.set $b8_lo (v128.load offset=224 (local.get $b)))
    (local.set $b8_hi (v128.load offset=236 (local.get $b)))

    (local.set $ar (local.get $a))
    (local.set $ar_end (i32.add (local.get $a) (i32.const 288)))
    (local.set $orow (local.get $out))

    (loop $l_row
      (local.set $a03 (v128.load offset=0 (local.get $ar)))
      (local.set $a47 (v128.load offset=16 (local.get $ar)))

      ;; k = 0
      (local.set $s (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $a03) (local.get $a03)))
      (local.set $c_lo (f32x4.mul (local.get $s) (local.get $b0_lo)))
      (local.set $c_hi (f32x4.mul (local.get $s) (local.get $b0_hi)))
      ;; k = 1
      (local.set $s (i8x16.shuffle 4 5 6 7 4 5 6 7 4 5 6 7 4 5 6 7 (local.get $a03) (local.get $a03)))
      (local.set $c_lo (f32x4.add (local.get $c_lo) (f32x4.mul (local.get $s) (local.get $b1_lo))))
      (local.set $c_hi (f32x4.add (local.get $c_hi) (f32x4.mul (local.get $s) (local.get $b1_hi))))
      ;; k = 2
      (local.set $s (i8x16.shuffle 8 9 10 11 8 9 10 11 8 9 10 11 8 9 10 11 (local.get $a03) (local.get $a03)))
      (local.set $c_lo (f32x4.add (local.get $c_lo) (f32x4.mul (local.get $s) (local.get $b2_lo))))
      (local.set $c_hi (f32x4.add (local.get $c_hi) (f32x4.mul (local.get $s) (local.get $b2_hi))))
      ;; k = 3
      (local.set $s (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $a03) (local.get $a03)))
      (local.set $c_lo (f32x4.add (local.get $c_lo) (f32x4.mul (local.get $s) (local.get $b3_lo))))
      (local.set $c_hi (f32x4.add (local.get $c_hi) (f32x4.mul (local.get $s) (local.get $b3_hi))))
      ;; k = 4
      (local.set $s (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $a47) (local.get $a47)))
      (local.set $c_lo (f32x4.add (local.get $c_lo) (f32x4.mul (local.get $s) (local.get $b4_lo))))
      (local.set $c_hi (f32x4.add (local.get $c_hi) (f32x4.mul (local.get $s) (local.get $b4_hi))))
      ;; k = 5
      (local.set $s (i8x16.shuffle 4 5 6 7 4 5 6 7 4 5 6 7 4 5 6 7 (local.get $a47) (local.get $a47)))
      (local.set $c_lo (f32x4.add (local.get $c_lo) (f32x4.mul (local.get $s) (local.get $b5_lo))))
      (local.set $c_hi (f32x4.add (local.get $c_hi) (f32x4.mul (local.get $s) (local.get $b5_hi))))
      ;; k = 6
      (local.set $s (i8x16.shuffle 8 9 10 11 8 9 10 11 8 9 10 11 8 9 10 11 (local.get $a47) (local.get $a47)))
      (local.set $c_lo (f32x4.add (local.get $c_lo) (f32x4.mul (local.get $s) (local.get $b6_lo))))
      (local.set $c_hi (f32x4.add (local.get $c_hi) (f32x4.mul (local.get $s) (local.get $b6_hi))))
      ;; k = 7
      (local.set $s (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $a47) (local.get $a47)))
      (local.set $c_lo (f32x4.add (local.get $c_lo) (f32x4.mul (local.get $s) (local.get $b7_lo))))
      (local.set $c_hi (f32x4.add (local.get $c_hi) (f32x4.mul (local.get $s) (local.get $b7_hi))))
      ;; k = 8
      (local.set $s (v128.load32_splat offset=32 (local.get $ar)))
      (local.set $c_lo (f32x4.add (local.get $c_lo) (f32x4.mul (local.get $s) (local.get $b8_lo))))
      (local.set $c_hi (f32x4.add (local.get $c_hi) (f32x4.mul (local.get $s) (local.get $b8_hi))))

      ;; Normalize -0.0 to +0.0 and store overlapping cols [0..3] and [3..6]
      (v128.store offset=0 (local.get $orow)
        (f32x4.add (local.get $c_lo) (v128.const f32x4 0.0 0.0 0.0 0.0)))
      (v128.store offset=12 (local.get $orow)
        (f32x4.add (local.get $c_hi) (v128.const f32x4 0.0 0.0 0.0 0.0)))

      (local.set $orow (i32.add (local.get $orow) (i32.const 28)))
      (local.set $ar (i32.add (local.get $ar) (i32.const 36)))
      (br_if $l_row (i32.lt_u (local.get $ar) (local.get $ar_end)))
    )
    (i32.const 0)
  )

  ;; ---------------------------------------------------------------------------
  ;; gemm_i8: A(8x9 i8) * B(9x7 i8) -> out(8x7 i32)
  ;; Pairs B rows (0,1), (2,3), (4,5), (6,7) into interleaved i16x8 vectors for
  ;; i32x4.dot_i16x8_s (2 k-steps per instruction), plus k=8 via extmul.
  ;; ---------------------------------------------------------------------------
  (func (export "gemm_i8") (param $a i32) (param $b i32) (param $out i32)
    (local $ar i32) (local $ar_end i32) (local $orow i32)
    (local $b01_lo v128) (local $b01_hi v128)
    (local $b23_lo v128) (local $b23_hi v128)
    (local $b45_lo v128) (local $b45_hi v128)
    (local $b67_lo v128) (local $b67_hi v128)
    (local $b8 v128)
    (local $a07 v128) (local $s v128)
    (local $c_lo v128) (local $c_hi v128)

    ;; Preload paired B rows into 9 i16x8 registers
    (local.set $b01_lo (i16x8.extend_low_i8x16_s
      (i8x16.shuffle 0 16 1 17 2 18 3 19 0 0 0 0 0 0 0 0
        (v128.load32_zero offset=0 (local.get $b))
        (v128.load32_zero offset=7 (local.get $b)))))
    (local.set $b01_hi (i16x8.extend_low_i8x16_s
      (i8x16.shuffle 0 16 1 17 2 18 3 19 0 0 0 0 0 0 0 0
        (v128.load32_zero offset=3 (local.get $b))
        (v128.load32_zero offset=10 (local.get $b)))))

    (local.set $b23_lo (i16x8.extend_low_i8x16_s
      (i8x16.shuffle 0 16 1 17 2 18 3 19 0 0 0 0 0 0 0 0
        (v128.load32_zero offset=14 (local.get $b))
        (v128.load32_zero offset=21 (local.get $b)))))
    (local.set $b23_hi (i16x8.extend_low_i8x16_s
      (i8x16.shuffle 0 16 1 17 2 18 3 19 0 0 0 0 0 0 0 0
        (v128.load32_zero offset=17 (local.get $b))
        (v128.load32_zero offset=24 (local.get $b)))))

    (local.set $b45_lo (i16x8.extend_low_i8x16_s
      (i8x16.shuffle 0 16 1 17 2 18 3 19 0 0 0 0 0 0 0 0
        (v128.load32_zero offset=28 (local.get $b))
        (v128.load32_zero offset=35 (local.get $b)))))
    (local.set $b45_hi (i16x8.extend_low_i8x16_s
      (i8x16.shuffle 0 16 1 17 2 18 3 19 0 0 0 0 0 0 0 0
        (v128.load32_zero offset=31 (local.get $b))
        (v128.load32_zero offset=38 (local.get $b)))))

    (local.set $b67_lo (i16x8.extend_low_i8x16_s
      (i8x16.shuffle 0 16 1 17 2 18 3 19 0 0 0 0 0 0 0 0
        (v128.load32_zero offset=42 (local.get $b))
        (v128.load32_zero offset=49 (local.get $b)))))
    (local.set $b67_hi (i16x8.extend_low_i8x16_s
      (i8x16.shuffle 0 16 1 17 2 18 3 19 0 0 0 0 0 0 0 0
        (v128.load32_zero offset=45 (local.get $b))
        (v128.load32_zero offset=52 (local.get $b)))))

    (local.set $b8 (i16x8.extend_low_i8x16_s
      (i8x16.shuffle 0 1 2 3 16 17 18 19 0 0 0 0 0 0 0 0
        (v128.load32_zero offset=56 (local.get $b))
        (v128.load32_zero offset=59 (local.get $b)))))

    (local.set $ar (local.get $a))
    (local.set $ar_end (i32.add (local.get $a) (i32.const 72)))
    (local.set $orow (local.get $out))

    (loop $l_row
      (local.set $a07 (i16x8.extend_low_i8x16_s (v128.load64_zero (local.get $ar))))

      ;; k = 0, 1
      (local.set $s (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $a07) (local.get $a07)))
      (local.set $c_lo (i32x4.dot_i16x8_s (local.get $s) (local.get $b01_lo)))
      (local.set $c_hi (i32x4.dot_i16x8_s (local.get $s) (local.get $b01_hi)))
      ;; k = 2, 3
      (local.set $s (i8x16.shuffle 4 5 6 7 4 5 6 7 4 5 6 7 4 5 6 7 (local.get $a07) (local.get $a07)))
      (local.set $c_lo (i32x4.add (local.get $c_lo) (i32x4.dot_i16x8_s (local.get $s) (local.get $b23_lo))))
      (local.set $c_hi (i32x4.add (local.get $c_hi) (i32x4.dot_i16x8_s (local.get $s) (local.get $b23_hi))))
      ;; k = 4, 5
      (local.set $s (i8x16.shuffle 8 9 10 11 8 9 10 11 8 9 10 11 8 9 10 11 (local.get $a07) (local.get $a07)))
      (local.set $c_lo (i32x4.add (local.get $c_lo) (i32x4.dot_i16x8_s (local.get $s) (local.get $b45_lo))))
      (local.set $c_hi (i32x4.add (local.get $c_hi) (i32x4.dot_i16x8_s (local.get $s) (local.get $b45_hi))))
      ;; k = 6, 7
      (local.set $s (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $a07) (local.get $a07)))
      (local.set $c_lo (i32x4.add (local.get $c_lo) (i32x4.dot_i16x8_s (local.get $s) (local.get $b67_lo))))
      (local.set $c_hi (i32x4.add (local.get $c_hi) (i32x4.dot_i16x8_s (local.get $s) (local.get $b67_hi))))
      ;; k = 8
      (local.set $s (i16x8.splat (i32.load8_s offset=8 (local.get $ar))))
      (local.set $c_lo (i32x4.add (local.get $c_lo) (i32x4.extmul_low_i16x8_s (local.get $s) (local.get $b8))))
      (local.set $c_hi (i32x4.add (local.get $c_hi) (i32x4.extmul_high_i16x8_s (local.get $s) (local.get $b8))))

      (v128.store offset=0 (local.get $orow) (local.get $c_lo))
      (v128.store offset=12 (local.get $orow) (local.get $c_hi))

      (local.set $orow (i32.add (local.get $orow) (i32.const 28)))
      (local.set $ar (i32.add (local.get $ar) (i32.const 9)))
      (br_if $l_row (i32.lt_u (local.get $ar) (local.get $ar_end)))
    )
  )

  ;; ---------------------------------------------------------------------------
  ;; conv_f32: 8x8x3 -> 8x8x4 (k3, s1, p1)
  ;; 8-pixel row-register-blocked f32x4 in strict (ky, kx, c) order.
  ;; Loads each 24-float input row ONCE into 6 v128 registers (r0..r5) and uses
  ;; 1-cycle lane-splat shuffles instead of 66 scalar memory splats per ky.
  ;; ---------------------------------------------------------------------------
  (func (export "conv_f32") (param $input i32) (param $weights i32) (param $out i32) (result i32)
    (local $y i32) (local $ky i32) (local $ky_end i32)
    (local $in_row i32) (local $w_ky i32) (local $orow i32)
    (local $a0 v128) (local $a1 v128) (local $a2 v128) (local $a3 v128)
    (local $a4 v128) (local $a5 v128) (local $a6 v128) (local $a7 v128)
    (local $r0 v128) (local $r1 v128) (local $r2 v128)
    (local $r3 v128) (local $r4 v128) (local $r5 v128)
    (local $wv v128)

    (if (i32.eqz (call $all_finite_f32 (local.get $input) (i32.const 768)))
      (then (return (i32.const 1))))
    (if (i32.eqz (call $all_finite_f32 (local.get $weights) (i32.const 432)))
      (then (return (i32.const 1))))

    (local.set $y (i32.const 0))
    (local.set $orow (local.get $out))

    (loop $l_y
      (local.set $a0 (v128.const f32x4 0.0 0.0 0.0 0.0))
      (local.set $a1 (v128.const f32x4 0.0 0.0 0.0 0.0))
      (local.set $a2 (v128.const f32x4 0.0 0.0 0.0 0.0))
      (local.set $a3 (v128.const f32x4 0.0 0.0 0.0 0.0))
      (local.set $a4 (v128.const f32x4 0.0 0.0 0.0 0.0))
      (local.set $a5 (v128.const f32x4 0.0 0.0 0.0 0.0))
      (local.set $a6 (v128.const f32x4 0.0 0.0 0.0 0.0))
      (local.set $a7 (v128.const f32x4 0.0 0.0 0.0 0.0))

      (local.set $ky (select (i32.const 1) (i32.const 0) (i32.eqz (local.get $y))))
      (local.set $ky_end (select (i32.const 2) (i32.const 3) (i32.eq (local.get $y) (i32.const 7))))

      (loop $l_ky
        (local.set $in_row
          (i32.add (local.get $input)
            (i32.mul (i32.sub (i32.add (local.get $y) (local.get $ky)) (i32.const 1)) (i32.const 96))))
        (local.set $w_ky
          (i32.add (local.get $weights) (i32.mul (local.get $ky) (i32.const 144))))

        ;; Load all 24 floats of input row (ix=0..7, c=0..2) once
        (local.set $r0 (v128.load offset=0 (local.get $in_row)))
        (local.set $r1 (v128.load offset=16 (local.get $in_row)))
        (local.set $r2 (v128.load offset=32 (local.get $in_row)))
        (local.set $r3 (v128.load offset=48 (local.get $in_row)))
        (local.set $r4 (v128.load offset=64 (local.get $in_row)))
        (local.set $r5 (v128.load offset=80 (local.get $in_row)))

        ;; ---- kx = 0 -> x = 1..7 uses ix = 0..6 ----
        ;; c = 0 (indices 0, 3, 6, 9, 12, 15, 18)
        (local.set $wv (v128.load offset=0 (local.get $w_ky)))
        (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $r0) (local.get $r0)) (local.get $wv))))
        (local.set $a2 (f32x4.add (local.get $a2) (f32x4.mul (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $r0) (local.get $r0)) (local.get $wv))))
        (local.set $a3 (f32x4.add (local.get $a3) (f32x4.mul (i8x16.shuffle 8 9 10 11 8 9 10 11 8 9 10 11 8 9 10 11 (local.get $r1) (local.get $r1)) (local.get $wv))))
        (local.set $a4 (f32x4.add (local.get $a4) (f32x4.mul (i8x16.shuffle 4 5 6 7 4 5 6 7 4 5 6 7 4 5 6 7 (local.get $r2) (local.get $r2)) (local.get $wv))))
        (local.set $a5 (f32x4.add (local.get $a5) (f32x4.mul (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $r3) (local.get $r3)) (local.get $wv))))
        (local.set $a6 (f32x4.add (local.get $a6) (f32x4.mul (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $r3) (local.get $r3)) (local.get $wv))))
        (local.set $a7 (f32x4.add (local.get $a7) (f32x4.mul (i8x16.shuffle 8 9 10 11 8 9 10 11 8 9 10 11 8 9 10 11 (local.get $r4) (local.get $r4)) (local.get $wv))))

        ;; c = 1 (indices 1, 4, 7, 10, 13, 16, 19)
        (local.set $wv (v128.load offset=16 (local.get $w_ky)))
        (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (i8x16.shuffle 4 5 6 7 4 5 6 7 4 5 6 7 4 5 6 7 (local.get $r0) (local.get $r0)) (local.get $wv))))
        (local.set $a2 (f32x4.add (local.get $a2) (f32x4.mul (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $r1) (local.get $r1)) (local.get $wv))))
        (local.set $a3 (f32x4.add (local.get $a3) (f32x4.mul (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $r1) (local.get $r1)) (local.get $wv))))
        (local.set $a4 (f32x4.add (local.get $a4) (f32x4.mul (i8x16.shuffle 8 9 10 11 8 9 10 11 8 9 10 11 8 9 10 11 (local.get $r2) (local.get $r2)) (local.get $wv))))
        (local.set $a5 (f32x4.add (local.get $a5) (f32x4.mul (i8x16.shuffle 4 5 6 7 4 5 6 7 4 5 6 7 4 5 6 7 (local.get $r3) (local.get $r3)) (local.get $wv))))
        (local.set $a6 (f32x4.add (local.get $a6) (f32x4.mul (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $r4) (local.get $r4)) (local.get $wv))))
        (local.set $a7 (f32x4.add (local.get $a7) (f32x4.mul (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $r4) (local.get $r4)) (local.get $wv))))

        ;; c = 2 (indices 2, 5, 8, 11, 14, 17, 20)
        (local.set $wv (v128.load offset=32 (local.get $w_ky)))
        (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (i8x16.shuffle 8 9 10 11 8 9 10 11 8 9 10 11 8 9 10 11 (local.get $r0) (local.get $r0)) (local.get $wv))))
        (local.set $a2 (f32x4.add (local.get $a2) (f32x4.mul (i8x16.shuffle 4 5 6 7 4 5 6 7 4 5 6 7 4 5 6 7 (local.get $r1) (local.get $r1)) (local.get $wv))))
        (local.set $a3 (f32x4.add (local.get $a3) (f32x4.mul (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $r2) (local.get $r2)) (local.get $wv))))
        (local.set $a4 (f32x4.add (local.get $a4) (f32x4.mul (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $r2) (local.get $r2)) (local.get $wv))))
        (local.set $a5 (f32x4.add (local.get $a5) (f32x4.mul (i8x16.shuffle 8 9 10 11 8 9 10 11 8 9 10 11 8 9 10 11 (local.get $r3) (local.get $r3)) (local.get $wv))))
        (local.set $a6 (f32x4.add (local.get $a6) (f32x4.mul (i8x16.shuffle 4 5 6 7 4 5 6 7 4 5 6 7 4 5 6 7 (local.get $r4) (local.get $r4)) (local.get $wv))))
        (local.set $a7 (f32x4.add (local.get $a7) (f32x4.mul (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $r5) (local.get $r5)) (local.get $wv))))

        ;; ---- kx = 1 -> x = 0..7 uses ix = 0..7 ----
        ;; c = 0 (indices 0, 3, 6, 9, 12, 15, 18, 21)
        (local.set $wv (v128.load offset=48 (local.get $w_ky)))
        (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $r0) (local.get $r0)) (local.get $wv))))
        (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $r0) (local.get $r0)) (local.get $wv))))
        (local.set $a2 (f32x4.add (local.get $a2) (f32x4.mul (i8x16.shuffle 8 9 10 11 8 9 10 11 8 9 10 11 8 9 10 11 (local.get $r1) (local.get $r1)) (local.get $wv))))
        (local.set $a3 (f32x4.add (local.get $a3) (f32x4.mul (i8x16.shuffle 4 5 6 7 4 5 6 7 4 5 6 7 4 5 6 7 (local.get $r2) (local.get $r2)) (local.get $wv))))
        (local.set $a4 (f32x4.add (local.get $a4) (f32x4.mul (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $r3) (local.get $r3)) (local.get $wv))))
        (local.set $a5 (f32x4.add (local.get $a5) (f32x4.mul (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $r3) (local.get $r3)) (local.get $wv))))
        (local.set $a6 (f32x4.add (local.get $a6) (f32x4.mul (i8x16.shuffle 8 9 10 11 8 9 10 11 8 9 10 11 8 9 10 11 (local.get $r4) (local.get $r4)) (local.get $wv))))
        (local.set $a7 (f32x4.add (local.get $a7) (f32x4.mul (i8x16.shuffle 4 5 6 7 4 5 6 7 4 5 6 7 4 5 6 7 (local.get $r5) (local.get $r5)) (local.get $wv))))

        ;; c = 1 (indices 1, 4, 7, 10, 13, 16, 19, 22)
        (local.set $wv (v128.load offset=64 (local.get $w_ky)))
        (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (i8x16.shuffle 4 5 6 7 4 5 6 7 4 5 6 7 4 5 6 7 (local.get $r0) (local.get $r0)) (local.get $wv))))
        (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $r1) (local.get $r1)) (local.get $wv))))
        (local.set $a2 (f32x4.add (local.get $a2) (f32x4.mul (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $r1) (local.get $r1)) (local.get $wv))))
        (local.set $a3 (f32x4.add (local.get $a3) (f32x4.mul (i8x16.shuffle 8 9 10 11 8 9 10 11 8 9 10 11 8 9 10 11 (local.get $r2) (local.get $r2)) (local.get $wv))))
        (local.set $a4 (f32x4.add (local.get $a4) (f32x4.mul (i8x16.shuffle 4 5 6 7 4 5 6 7 4 5 6 7 4 5 6 7 (local.get $r3) (local.get $r3)) (local.get $wv))))
        (local.set $a5 (f32x4.add (local.get $a5) (f32x4.mul (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $r4) (local.get $r4)) (local.get $wv))))
        (local.set $a6 (f32x4.add (local.get $a6) (f32x4.mul (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $r4) (local.get $r4)) (local.get $wv))))
        (local.set $a7 (f32x4.add (local.get $a7) (f32x4.mul (i8x16.shuffle 8 9 10 11 8 9 10 11 8 9 10 11 8 9 10 11 (local.get $r5) (local.get $r5)) (local.get $wv))))

        ;; c = 2 (indices 2, 5, 8, 11, 14, 17, 20, 23)
        (local.set $wv (v128.load offset=80 (local.get $w_ky)))
        (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (i8x16.shuffle 8 9 10 11 8 9 10 11 8 9 10 11 8 9 10 11 (local.get $r0) (local.get $r0)) (local.get $wv))))
        (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (i8x16.shuffle 4 5 6 7 4 5 6 7 4 5 6 7 4 5 6 7 (local.get $r1) (local.get $r1)) (local.get $wv))))
        (local.set $a2 (f32x4.add (local.get $a2) (f32x4.mul (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $r2) (local.get $r2)) (local.get $wv))))
        (local.set $a3 (f32x4.add (local.get $a3) (f32x4.mul (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $r2) (local.get $r2)) (local.get $wv))))
        (local.set $a4 (f32x4.add (local.get $a4) (f32x4.mul (i8x16.shuffle 8 9 10 11 8 9 10 11 8 9 10 11 8 9 10 11 (local.get $r3) (local.get $r3)) (local.get $wv))))
        (local.set $a5 (f32x4.add (local.get $a5) (f32x4.mul (i8x16.shuffle 4 5 6 7 4 5 6 7 4 5 6 7 4 5 6 7 (local.get $r4) (local.get $r4)) (local.get $wv))))
        (local.set $a6 (f32x4.add (local.get $a6) (f32x4.mul (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $r5) (local.get $r5)) (local.get $wv))))
        (local.set $a7 (f32x4.add (local.get $a7) (f32x4.mul (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $r5) (local.get $r5)) (local.get $wv))))

        ;; ---- kx = 2 -> x = 0..6 uses ix = 1..7 ----
        ;; c = 0 (indices 3, 6, 9, 12, 15, 18, 21)
        (local.set $wv (v128.load offset=96 (local.get $w_ky)))
        (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $r0) (local.get $r0)) (local.get $wv))))
        (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (i8x16.shuffle 8 9 10 11 8 9 10 11 8 9 10 11 8 9 10 11 (local.get $r1) (local.get $r1)) (local.get $wv))))
        (local.set $a2 (f32x4.add (local.get $a2) (f32x4.mul (i8x16.shuffle 4 5 6 7 4 5 6 7 4 5 6 7 4 5 6 7 (local.get $r2) (local.get $r2)) (local.get $wv))))
        (local.set $a3 (f32x4.add (local.get $a3) (f32x4.mul (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $r3) (local.get $r3)) (local.get $wv))))
        (local.set $a4 (f32x4.add (local.get $a4) (f32x4.mul (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $r3) (local.get $r3)) (local.get $wv))))
        (local.set $a5 (f32x4.add (local.get $a5) (f32x4.mul (i8x16.shuffle 8 9 10 11 8 9 10 11 8 9 10 11 8 9 10 11 (local.get $r4) (local.get $r4)) (local.get $wv))))
        (local.set $a6 (f32x4.add (local.get $a6) (f32x4.mul (i8x16.shuffle 4 5 6 7 4 5 6 7 4 5 6 7 4 5 6 7 (local.get $r5) (local.get $r5)) (local.get $wv))))

        ;; c = 1 (indices 4, 7, 10, 13, 16, 19, 22)
        (local.set $wv (v128.load offset=112 (local.get $w_ky)))
        (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $r1) (local.get $r1)) (local.get $wv))))
        (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $r1) (local.get $r1)) (local.get $wv))))
        (local.set $a2 (f32x4.add (local.get $a2) (f32x4.mul (i8x16.shuffle 8 9 10 11 8 9 10 11 8 9 10 11 8 9 10 11 (local.get $r2) (local.get $r2)) (local.get $wv))))
        (local.set $a3 (f32x4.add (local.get $a3) (f32x4.mul (i8x16.shuffle 4 5 6 7 4 5 6 7 4 5 6 7 4 5 6 7 (local.get $r3) (local.get $r3)) (local.get $wv))))
        (local.set $a4 (f32x4.add (local.get $a4) (f32x4.mul (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $r4) (local.get $r4)) (local.get $wv))))
        (local.set $a5 (f32x4.add (local.get $a5) (f32x4.mul (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $r4) (local.get $r4)) (local.get $wv))))
        (local.set $a6 (f32x4.add (local.get $a6) (f32x4.mul (i8x16.shuffle 8 9 10 11 8 9 10 11 8 9 10 11 8 9 10 11 (local.get $r5) (local.get $r5)) (local.get $wv))))

        ;; c = 2 (indices 5, 8, 11, 14, 17, 20, 23)
        (local.set $wv (v128.load offset=128 (local.get $w_ky)))
        (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (i8x16.shuffle 4 5 6 7 4 5 6 7 4 5 6 7 4 5 6 7 (local.get $r1) (local.get $r1)) (local.get $wv))))
        (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $r2) (local.get $r2)) (local.get $wv))))
        (local.set $a2 (f32x4.add (local.get $a2) (f32x4.mul (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $r2) (local.get $r2)) (local.get $wv))))
        (local.set $a3 (f32x4.add (local.get $a3) (f32x4.mul (i8x16.shuffle 8 9 10 11 8 9 10 11 8 9 10 11 8 9 10 11 (local.get $r3) (local.get $r3)) (local.get $wv))))
        (local.set $a4 (f32x4.add (local.get $a4) (f32x4.mul (i8x16.shuffle 4 5 6 7 4 5 6 7 4 5 6 7 4 5 6 7 (local.get $r4) (local.get $r4)) (local.get $wv))))
        (local.set $a5 (f32x4.add (local.get $a5) (f32x4.mul (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $r5) (local.get $r5)) (local.get $wv))))
        (local.set $a6 (f32x4.add (local.get $a6) (f32x4.mul (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $r5) (local.get $r5)) (local.get $wv))))

        (local.set $ky (i32.add (local.get $ky) (i32.const 1)))
        (br_if $l_ky (i32.lt_u (local.get $ky) (local.get $ky_end)))
      )

      (v128.store offset=0 (local.get $orow) (local.get $a0))
      (v128.store offset=16 (local.get $orow) (local.get $a1))
      (v128.store offset=32 (local.get $orow) (local.get $a2))
      (v128.store offset=48 (local.get $orow) (local.get $a3))
      (v128.store offset=64 (local.get $orow) (local.get $a4))
      (v128.store offset=80 (local.get $orow) (local.get $a5))
      (v128.store offset=96 (local.get $orow) (local.get $a6))
      (v128.store offset=112 (local.get $orow) (local.get $a7))

      (local.set $orow (i32.add (local.get $orow) (i32.const 128)))
      (local.set $y (i32.add (local.get $y) (i32.const 1)))
      (br_if $l_y (i32.lt_u (local.get $y) (i32.const 8)))
    )
    (i32.const 0)
  )

  ;; ---------------------------------------------------------------------------
  ;; conv_i8: 8x8x3 i8 -> 8x8x4 i32 (k3, s1, p1)
  ;; 8-pixel row-register-blocked i32x4 Conv using i32x4.mul + i32x4.add (MLA).
  ;; Processes by input channel c=0..2 holding the 3 kx weight vectors in i32x4
  ;; registers so each input byte is loaded and splatted ONCE (24 splats/ky
  ;; instead of 66) and reused across kx=0,1,2 with only 12 live v128 registers.
  ;; ---------------------------------------------------------------------------
  (func (export "conv_i8") (param $input i32) (param $weights i32) (param $out i32)
    (local $y i32) (local $ky i32) (local $ky_end i32)
    (local $in_row i32) (local $w_ky i32) (local $orow i32)
    (local $a0 v128) (local $a1 v128) (local $a2 v128) (local $a3 v128)
    (local $a4 v128) (local $a5 v128) (local $a6 v128) (local $a7 v128)
    (local $w0 v128) (local $w1 v128) (local $w2 v128) (local $s v128)
    (local $t0 v128) (local $t1 v128) (local $t2 v128)

    (local.set $y (i32.const 0))
    (local.set $orow (local.get $out))

    (loop $l_y
      (local.set $a0 (v128.const i32x4 0 0 0 0))
      (local.set $a1 (v128.const i32x4 0 0 0 0))
      (local.set $a2 (v128.const i32x4 0 0 0 0))
      (local.set $a3 (v128.const i32x4 0 0 0 0))
      (local.set $a4 (v128.const i32x4 0 0 0 0))
      (local.set $a5 (v128.const i32x4 0 0 0 0))
      (local.set $a6 (v128.const i32x4 0 0 0 0))
      (local.set $a7 (v128.const i32x4 0 0 0 0))

      (local.set $ky (select (i32.const 1) (i32.const 0) (i32.eqz (local.get $y))))
      (local.set $ky_end (select (i32.const 2) (i32.const 3) (i32.eq (local.get $y) (i32.const 7))))

      (loop $l_ky
        (local.set $in_row
          (i32.add (local.get $input)
            (i32.mul (i32.sub (i32.add (local.get $y) (local.get $ky)) (i32.const 1)) (i32.const 24))))
        (local.set $w_ky
          (i32.add (local.get $weights) (i32.mul (local.get $ky) (i32.const 36))))

        ;; Load kx=0,1,2 weights for c=0 and c=1 via 3 load8x8_s
        (local.set $t0 (v128.load8x8_s offset=0 (local.get $w_ky)))
        (local.set $t1 (v128.load8x8_s offset=12 (local.get $w_ky)))
        (local.set $t2 (v128.load8x8_s offset=24 (local.get $w_ky)))

        ;; ---- c = 0: w0=w[kx=0,c=0], w1=w[kx=1,c=0], w2=w[kx=2,c=0] ----
        (local.set $w0 (i32x4.extend_low_i16x8_s (local.get $t0)))
        (local.set $w1 (i32x4.extend_low_i16x8_s (local.get $t1)))
        (local.set $w2 (i32x4.extend_low_i16x8_s (local.get $t2)))

        (local.set $s (i32x4.splat (i32.load8_s offset=0 (local.get $in_row))))
        (local.set $a0 (i32x4.add (local.get $a0) (i32x4.mul (local.get $s) (local.get $w1))))
        (local.set $a1 (i32x4.add (local.get $a1) (i32x4.mul (local.get $s) (local.get $w0))))

        (local.set $s (i32x4.splat (i32.load8_s offset=3 (local.get $in_row))))
        (local.set $a0 (i32x4.add (local.get $a0) (i32x4.mul (local.get $s) (local.get $w2))))
        (local.set $a1 (i32x4.add (local.get $a1) (i32x4.mul (local.get $s) (local.get $w1))))
        (local.set $a2 (i32x4.add (local.get $a2) (i32x4.mul (local.get $s) (local.get $w0))))

        (local.set $s (i32x4.splat (i32.load8_s offset=6 (local.get $in_row))))
        (local.set $a1 (i32x4.add (local.get $a1) (i32x4.mul (local.get $s) (local.get $w2))))
        (local.set $a2 (i32x4.add (local.get $a2) (i32x4.mul (local.get $s) (local.get $w1))))
        (local.set $a3 (i32x4.add (local.get $a3) (i32x4.mul (local.get $s) (local.get $w0))))

        (local.set $s (i32x4.splat (i32.load8_s offset=9 (local.get $in_row))))
        (local.set $a2 (i32x4.add (local.get $a2) (i32x4.mul (local.get $s) (local.get $w2))))
        (local.set $a3 (i32x4.add (local.get $a3) (i32x4.mul (local.get $s) (local.get $w1))))
        (local.set $a4 (i32x4.add (local.get $a4) (i32x4.mul (local.get $s) (local.get $w0))))

        (local.set $s (i32x4.splat (i32.load8_s offset=12 (local.get $in_row))))
        (local.set $a3 (i32x4.add (local.get $a3) (i32x4.mul (local.get $s) (local.get $w2))))
        (local.set $a4 (i32x4.add (local.get $a4) (i32x4.mul (local.get $s) (local.get $w1))))
        (local.set $a5 (i32x4.add (local.get $a5) (i32x4.mul (local.get $s) (local.get $w0))))

        (local.set $s (i32x4.splat (i32.load8_s offset=15 (local.get $in_row))))
        (local.set $a4 (i32x4.add (local.get $a4) (i32x4.mul (local.get $s) (local.get $w2))))
        (local.set $a5 (i32x4.add (local.get $a5) (i32x4.mul (local.get $s) (local.get $w1))))
        (local.set $a6 (i32x4.add (local.get $a6) (i32x4.mul (local.get $s) (local.get $w0))))

        (local.set $s (i32x4.splat (i32.load8_s offset=18 (local.get $in_row))))
        (local.set $a5 (i32x4.add (local.get $a5) (i32x4.mul (local.get $s) (local.get $w2))))
        (local.set $a6 (i32x4.add (local.get $a6) (i32x4.mul (local.get $s) (local.get $w1))))
        (local.set $a7 (i32x4.add (local.get $a7) (i32x4.mul (local.get $s) (local.get $w0))))

        (local.set $s (i32x4.splat (i32.load8_s offset=21 (local.get $in_row))))
        (local.set $a6 (i32x4.add (local.get $a6) (i32x4.mul (local.get $s) (local.get $w2))))
        (local.set $a7 (i32x4.add (local.get $a7) (i32x4.mul (local.get $s) (local.get $w1))))

        ;; ---- c = 1: w0=w[kx=0,c=1], w1=w[kx=1,c=1], w2=w[kx=2,c=1] ----
        (local.set $w0 (i32x4.extend_high_i16x8_s (local.get $t0)))
        (local.set $w1 (i32x4.extend_high_i16x8_s (local.get $t1)))
        (local.set $w2 (i32x4.extend_high_i16x8_s (local.get $t2)))

        (local.set $s (i32x4.splat (i32.load8_s offset=1 (local.get $in_row))))
        (local.set $a0 (i32x4.add (local.get $a0) (i32x4.mul (local.get $s) (local.get $w1))))
        (local.set $a1 (i32x4.add (local.get $a1) (i32x4.mul (local.get $s) (local.get $w0))))

        (local.set $s (i32x4.splat (i32.load8_s offset=4 (local.get $in_row))))
        (local.set $a0 (i32x4.add (local.get $a0) (i32x4.mul (local.get $s) (local.get $w2))))
        (local.set $a1 (i32x4.add (local.get $a1) (i32x4.mul (local.get $s) (local.get $w1))))
        (local.set $a2 (i32x4.add (local.get $a2) (i32x4.mul (local.get $s) (local.get $w0))))

        (local.set $s (i32x4.splat (i32.load8_s offset=7 (local.get $in_row))))
        (local.set $a1 (i32x4.add (local.get $a1) (i32x4.mul (local.get $s) (local.get $w2))))
        (local.set $a2 (i32x4.add (local.get $a2) (i32x4.mul (local.get $s) (local.get $w1))))
        (local.set $a3 (i32x4.add (local.get $a3) (i32x4.mul (local.get $s) (local.get $w0))))

        (local.set $s (i32x4.splat (i32.load8_s offset=10 (local.get $in_row))))
        (local.set $a2 (i32x4.add (local.get $a2) (i32x4.mul (local.get $s) (local.get $w2))))
        (local.set $a3 (i32x4.add (local.get $a3) (i32x4.mul (local.get $s) (local.get $w1))))
        (local.set $a4 (i32x4.add (local.get $a4) (i32x4.mul (local.get $s) (local.get $w0))))

        (local.set $s (i32x4.splat (i32.load8_s offset=13 (local.get $in_row))))
        (local.set $a3 (i32x4.add (local.get $a3) (i32x4.mul (local.get $s) (local.get $w2))))
        (local.set $a4 (i32x4.add (local.get $a4) (i32x4.mul (local.get $s) (local.get $w1))))
        (local.set $a5 (i32x4.add (local.get $a5) (i32x4.mul (local.get $s) (local.get $w0))))

        (local.set $s (i32x4.splat (i32.load8_s offset=16 (local.get $in_row))))
        (local.set $a4 (i32x4.add (local.get $a4) (i32x4.mul (local.get $s) (local.get $w2))))
        (local.set $a5 (i32x4.add (local.get $a5) (i32x4.mul (local.get $s) (local.get $w1))))
        (local.set $a6 (i32x4.add (local.get $a6) (i32x4.mul (local.get $s) (local.get $w0))))

        (local.set $s (i32x4.splat (i32.load8_s offset=19 (local.get $in_row))))
        (local.set $a5 (i32x4.add (local.get $a5) (i32x4.mul (local.get $s) (local.get $w2))))
        (local.set $a6 (i32x4.add (local.get $a6) (i32x4.mul (local.get $s) (local.get $w1))))
        (local.set $a7 (i32x4.add (local.get $a7) (i32x4.mul (local.get $s) (local.get $w0))))

        (local.set $s (i32x4.splat (i32.load8_s offset=22 (local.get $in_row))))
        (local.set $a6 (i32x4.add (local.get $a6) (i32x4.mul (local.get $s) (local.get $w2))))
        (local.set $a7 (i32x4.add (local.get $a7) (i32x4.mul (local.get $s) (local.get $w1))))

        ;; ---- c = 2: w0=w[kx=0,c=2], w1=w[kx=1,c=2], w2=w[kx=2,c=2] ----
        (local.set $w0 (i32x4.extend_low_i16x8_s (i16x8.extend_low_i8x16_s (v128.load32_zero offset=8 (local.get $w_ky)))))
        (local.set $w1 (i32x4.extend_low_i16x8_s (i16x8.extend_low_i8x16_s (v128.load32_zero offset=20 (local.get $w_ky)))))
        (local.set $w2 (i32x4.extend_low_i16x8_s (i16x8.extend_low_i8x16_s (v128.load32_zero offset=32 (local.get $w_ky)))))

        (local.set $s (i32x4.splat (i32.load8_s offset=2 (local.get $in_row))))
        (local.set $a0 (i32x4.add (local.get $a0) (i32x4.mul (local.get $s) (local.get $w1))))
        (local.set $a1 (i32x4.add (local.get $a1) (i32x4.mul (local.get $s) (local.get $w0))))

        (local.set $s (i32x4.splat (i32.load8_s offset=5 (local.get $in_row))))
        (local.set $a0 (i32x4.add (local.get $a0) (i32x4.mul (local.get $s) (local.get $w2))))
        (local.set $a1 (i32x4.add (local.get $a1) (i32x4.mul (local.get $s) (local.get $w1))))
        (local.set $a2 (i32x4.add (local.get $a2) (i32x4.mul (local.get $s) (local.get $w0))))

        (local.set $s (i32x4.splat (i32.load8_s offset=8 (local.get $in_row))))
        (local.set $a1 (i32x4.add (local.get $a1) (i32x4.mul (local.get $s) (local.get $w2))))
        (local.set $a2 (i32x4.add (local.get $a2) (i32x4.mul (local.get $s) (local.get $w1))))
        (local.set $a3 (i32x4.add (local.get $a3) (i32x4.mul (local.get $s) (local.get $w0))))

        (local.set $s (i32x4.splat (i32.load8_s offset=11 (local.get $in_row))))
        (local.set $a2 (i32x4.add (local.get $a2) (i32x4.mul (local.get $s) (local.get $w2))))
        (local.set $a3 (i32x4.add (local.get $a3) (i32x4.mul (local.get $s) (local.get $w1))))
        (local.set $a4 (i32x4.add (local.get $a4) (i32x4.mul (local.get $s) (local.get $w0))))

        (local.set $s (i32x4.splat (i32.load8_s offset=14 (local.get $in_row))))
        (local.set $a3 (i32x4.add (local.get $a3) (i32x4.mul (local.get $s) (local.get $w2))))
        (local.set $a4 (i32x4.add (local.get $a4) (i32x4.mul (local.get $s) (local.get $w1))))
        (local.set $a5 (i32x4.add (local.get $a5) (i32x4.mul (local.get $s) (local.get $w0))))

        (local.set $s (i32x4.splat (i32.load8_s offset=17 (local.get $in_row))))
        (local.set $a4 (i32x4.add (local.get $a4) (i32x4.mul (local.get $s) (local.get $w2))))
        (local.set $a5 (i32x4.add (local.get $a5) (i32x4.mul (local.get $s) (local.get $w1))))
        (local.set $a6 (i32x4.add (local.get $a6) (i32x4.mul (local.get $s) (local.get $w0))))

        (local.set $s (i32x4.splat (i32.load8_s offset=20 (local.get $in_row))))
        (local.set $a5 (i32x4.add (local.get $a5) (i32x4.mul (local.get $s) (local.get $w2))))
        (local.set $a6 (i32x4.add (local.get $a6) (i32x4.mul (local.get $s) (local.get $w1))))
        (local.set $a7 (i32x4.add (local.get $a7) (i32x4.mul (local.get $s) (local.get $w0))))

        (local.set $s (i32x4.splat (i32.load8_s offset=23 (local.get $in_row))))
        (local.set $a6 (i32x4.add (local.get $a6) (i32x4.mul (local.get $s) (local.get $w2))))
        (local.set $a7 (i32x4.add (local.get $a7) (i32x4.mul (local.get $s) (local.get $w1))))

        (local.set $ky (i32.add (local.get $ky) (i32.const 1)))
        (br_if $l_ky (i32.lt_u (local.get $ky) (local.get $ky_end)))
      )

      (v128.store offset=0 (local.get $orow) (local.get $a0))
      (v128.store offset=16 (local.get $orow) (local.get $a1))
      (v128.store offset=32 (local.get $orow) (local.get $a2))
      (v128.store offset=48 (local.get $orow) (local.get $a3))
      (v128.store offset=64 (local.get $orow) (local.get $a4))
      (v128.store offset=80 (local.get $orow) (local.get $a5))
      (v128.store offset=96 (local.get $orow) (local.get $a6))
      (v128.store offset=112 (local.get $orow) (local.get $a7))

      (local.set $orow (i32.add (local.get $orow) (i32.const 128)))
      (local.set $y (i32.add (local.get $y) (i32.const 1)))
      (br_if $l_y (i32.lt_u (local.get $y) (i32.const 8)))
    )
  )

  ;; ---------------------------------------------------------------------------
  ;; softmax_f32: 8 rows x 16 cols
  ;; Vectorized f32x4 max, 4-way ILP unrolled 8-squaring exp, exact left-to-right
  ;; scalar sum for 0 ULP bit-identity, f32x4 normalization.
  ;; ---------------------------------------------------------------------------
  (func (export "softmax_f32") (param $input i32) (param $out i32) (result i32)
    (local $in i32) (local $in_end i32) (local $o i32)
    (local $v0 v128) (local $v1 v128) (local $v2 v128) (local $v3 v128)
    (local $m v128) (local $vsum v128)
    (local $v_m8 v128) (local $v_zero v128) (local $v_one v128) (local $v_inv256 v128)
    (local $sum f32)

    (if (i32.eqz (call $all_finite_f32 (local.get $input) (i32.const 512)))
      (then (return (i32.const 1))))

    (local.set $v_m8 (v128.const f32x4 -8.0 -8.0 -8.0 -8.0))
    (local.set $v_zero (v128.const f32x4 0.0 0.0 0.0 0.0))
    (local.set $v_one (v128.const f32x4 1.0 1.0 1.0 1.0))
    (local.set $v_inv256 (v128.const f32x4 0.00390625 0.00390625 0.00390625 0.00390625))

    (local.set $in (local.get $input))
    (local.set $in_end (i32.add (local.get $input) (i32.const 512)))
    (local.set $o (local.get $out))

    (loop $l_row
      (local.set $v0 (v128.load offset=0 (local.get $in)))
      (local.set $v1 (v128.load offset=16 (local.get $in)))
      (local.set $v2 (v128.load offset=32 (local.get $in)))
      (local.set $v3 (v128.load offset=48 (local.get $in)))

      (local.set $m (f32x4.pmax (f32x4.pmax (local.get $v0) (local.get $v1))
                                (f32x4.pmax (local.get $v2) (local.get $v3))))
      (local.set $m (f32x4.pmax (local.get $m)
        (i8x16.shuffle 8 9 10 11 12 13 14 15 0 1 2 3 4 5 6 7 (local.get $m) (local.get $m))))
      (local.set $m (f32x4.pmax (local.get $m)
        (i8x16.shuffle 4 5 6 7 0 1 2 3 12 13 14 15 8 9 10 11 (local.get $m) (local.get $m))))

      (local.set $v0 (f32x4.add (local.get $v_one) (f32x4.mul (f32x4.pmin (f32x4.pmax (f32x4.sub (local.get $v0) (local.get $m)) (local.get $v_m8)) (local.get $v_zero)) (local.get $v_inv256))))
      (local.set $v1 (f32x4.add (local.get $v_one) (f32x4.mul (f32x4.pmin (f32x4.pmax (f32x4.sub (local.get $v1) (local.get $m)) (local.get $v_m8)) (local.get $v_zero)) (local.get $v_inv256))))
      (local.set $v2 (f32x4.add (local.get $v_one) (f32x4.mul (f32x4.pmin (f32x4.pmax (f32x4.sub (local.get $v2) (local.get $m)) (local.get $v_m8)) (local.get $v_zero)) (local.get $v_inv256))))
      (local.set $v3 (f32x4.add (local.get $v_one) (f32x4.mul (f32x4.pmin (f32x4.pmax (f32x4.sub (local.get $v3) (local.get $m)) (local.get $v_m8)) (local.get $v_zero)) (local.get $v_inv256))))

      ;; 8 unrolled squarings (4-way ILP)
      (local.set $v0 (f32x4.mul (local.get $v0) (local.get $v0)))
      (local.set $v1 (f32x4.mul (local.get $v1) (local.get $v1)))
      (local.set $v2 (f32x4.mul (local.get $v2) (local.get $v2)))
      (local.set $v3 (f32x4.mul (local.get $v3) (local.get $v3)))

      (local.set $v0 (f32x4.mul (local.get $v0) (local.get $v0)))
      (local.set $v1 (f32x4.mul (local.get $v1) (local.get $v1)))
      (local.set $v2 (f32x4.mul (local.get $v2) (local.get $v2)))
      (local.set $v3 (f32x4.mul (local.get $v3) (local.get $v3)))

      (local.set $v0 (f32x4.mul (local.get $v0) (local.get $v0)))
      (local.set $v1 (f32x4.mul (local.get $v1) (local.get $v1)))
      (local.set $v2 (f32x4.mul (local.get $v2) (local.get $v2)))
      (local.set $v3 (f32x4.mul (local.get $v3) (local.get $v3)))

      (local.set $v0 (f32x4.mul (local.get $v0) (local.get $v0)))
      (local.set $v1 (f32x4.mul (local.get $v1) (local.get $v1)))
      (local.set $v2 (f32x4.mul (local.get $v2) (local.get $v2)))
      (local.set $v3 (f32x4.mul (local.get $v3) (local.get $v3)))

      (local.set $v0 (f32x4.mul (local.get $v0) (local.get $v0)))
      (local.set $v1 (f32x4.mul (local.get $v1) (local.get $v1)))
      (local.set $v2 (f32x4.mul (local.get $v2) (local.get $v2)))
      (local.set $v3 (f32x4.mul (local.get $v3) (local.get $v3)))

      (local.set $v0 (f32x4.mul (local.get $v0) (local.get $v0)))
      (local.set $v1 (f32x4.mul (local.get $v1) (local.get $v1)))
      (local.set $v2 (f32x4.mul (local.get $v2) (local.get $v2)))
      (local.set $v3 (f32x4.mul (local.get $v3) (local.get $v3)))

      (local.set $v0 (f32x4.mul (local.get $v0) (local.get $v0)))
      (local.set $v1 (f32x4.mul (local.get $v1) (local.get $v1)))
      (local.set $v2 (f32x4.mul (local.get $v2) (local.get $v2)))
      (local.set $v3 (f32x4.mul (local.get $v3) (local.get $v3)))

      (local.set $v0 (f32x4.mul (local.get $v0) (local.get $v0)))
      (local.set $v1 (f32x4.mul (local.get $v1) (local.get $v1)))
      (local.set $v2 (f32x4.mul (local.get $v2) (local.get $v2)))
      (local.set $v3 (f32x4.mul (local.get $v3) (local.get $v3)))

      ;; Exact left-to-right scalar sum
      (local.set $sum (f32x4.extract_lane 0 (local.get $v0)))
      (local.set $sum (f32.add (local.get $sum) (f32x4.extract_lane 1 (local.get $v0))))
      (local.set $sum (f32.add (local.get $sum) (f32x4.extract_lane 2 (local.get $v0))))
      (local.set $sum (f32.add (local.get $sum) (f32x4.extract_lane 3 (local.get $v0))))
      (local.set $sum (f32.add (local.get $sum) (f32x4.extract_lane 0 (local.get $v1))))
      (local.set $sum (f32.add (local.get $sum) (f32x4.extract_lane 1 (local.get $v1))))
      (local.set $sum (f32.add (local.get $sum) (f32x4.extract_lane 2 (local.get $v1))))
      (local.set $sum (f32.add (local.get $sum) (f32x4.extract_lane 3 (local.get $v1))))
      (local.set $sum (f32.add (local.get $sum) (f32x4.extract_lane 0 (local.get $v2))))
      (local.set $sum (f32.add (local.get $sum) (f32x4.extract_lane 1 (local.get $v2))))
      (local.set $sum (f32.add (local.get $sum) (f32x4.extract_lane 2 (local.get $v2))))
      (local.set $sum (f32.add (local.get $sum) (f32x4.extract_lane 3 (local.get $v2))))
      (local.set $sum (f32.add (local.get $sum) (f32x4.extract_lane 0 (local.get $v3))))
      (local.set $sum (f32.add (local.get $sum) (f32x4.extract_lane 1 (local.get $v3))))
      (local.set $sum (f32.add (local.get $sum) (f32x4.extract_lane 2 (local.get $v3))))
      (local.set $sum (f32.add (local.get $sum) (f32x4.extract_lane 3 (local.get $v3))))

      ;; All v_i > 0 and sum > 0 strictly, so v_i / sum > 0 (never -0.0)
      (local.set $vsum (f32x4.splat (local.get $sum)))
      (v128.store offset=0 (local.get $o) (f32x4.div (local.get $v0) (local.get $vsum)))
      (v128.store offset=16 (local.get $o) (f32x4.div (local.get $v1) (local.get $vsum)))
      (v128.store offset=32 (local.get $o) (f32x4.div (local.get $v2) (local.get $vsum)))
      (v128.store offset=48 (local.get $o) (f32x4.div (local.get $v3) (local.get $vsum)))

      (local.set $o (i32.add (local.get $o) (i32.const 64)))
      (local.set $in (i32.add (local.get $in) (i32.const 64)))
      (br_if $l_row (i32.lt_u (local.get $in) (local.get $in_end)))
    )
    (i32.const 0)
  )

  ;; ---------------------------------------------------------------------------
  ;; softmax_i8: 8 rows x 16 cols
  ;; Uses i8x16.max_s + i8x16.bitmask + ctz for max_index, v128.const i8x16.swizzle
  ;; LUT (zero static data segments), f32x4 exact normalization, and residual fixup.
  ;; ---------------------------------------------------------------------------
  (func (export "softmax_i8") (param $input i32) (param $out i32)
    (local $in i32) (local $in_end i32) (local $o i32)
    (local $max_idx i32) (local $sum i32) (local $quantized i32) (local $mp i32)
    (local $v_zero v128) (local $v_eight v128) (local $v_lut v128) (local $v_255 v128)
    (local $row v128) (local $m v128) (local $d v128) (local $w_lo_b v128) (local $is_z v128)
    (local $w_lo v128) (local $w_hi v128) (local $w_sum4 v128)
    (local $v_half v128) (local $v_fsum v128)
    (local $q0 v128) (local $q1 v128) (local $q2 v128) (local $q3 v128) (local $qsum v128)

    (local.set $v_zero (v128.const i8x16 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0))
    (local.set $v_eight (v128.const i8x16 8 8 8 8 8 8 8 8 8 8 8 8 8 8 8 8))
    (local.set $v_lut (v128.const i8x16 0 94 35 13 5 2 1 0 0 0 0 0 0 0 0 0))
    (local.set $v_255 (v128.const i32x4 255 255 255 255))

    (local.set $in (local.get $input))
    (local.set $in_end (i32.add (local.get $input) (i32.const 128)))
    (local.set $o (local.get $out))

    (loop $l_row
      (local.set $row (v128.load (local.get $in)))
      (local.set $m (i8x16.max_s (local.get $row)
        (i8x16.shuffle 8 9 10 11 12 13 14 15 0 1 2 3 4 5 6 7 (local.get $row) (local.get $row))))
      (local.set $m (i8x16.max_s (local.get $m)
        (i8x16.shuffle 4 5 6 7 0 1 2 3 12 13 14 15 8 9 10 11 (local.get $m) (local.get $m))))
      (local.set $m (i8x16.max_s (local.get $m)
        (i8x16.shuffle 2 3 0 1 6 7 4 5 10 11 8 9 14 15 12 13 (local.get $m) (local.get $m))))
      (local.set $m (i8x16.max_s (local.get $m)
        (i8x16.shuffle 1 0 3 2 5 4 7 6 9 8 11 10 13 12 15 14 (local.get $m) (local.get $m))))

      (local.set $max_idx (i32.ctz (i8x16.bitmask (i8x16.eq (local.get $row) (local.get $m)))))

      (local.set $d (i8x16.min_u (i8x16.sub (local.get $m) (local.get $row)) (local.get $v_eight)))
      (local.set $w_lo_b (i8x16.swizzle (local.get $v_lut) (local.get $d)))
      (local.set $is_z (i8x16.eq (local.get $d) (local.get $v_zero)))

      ;; Where d == 0: w_lo_b == 0 and is_z == -1 -> 0 - (-1 << 8) = +256
      (local.set $w_lo (i16x8.sub
        (i16x8.extend_low_i8x16_u (local.get $w_lo_b))
        (i16x8.shl (i16x8.extend_low_i8x16_s (local.get $is_z)) (i32.const 8))))
      (local.set $w_hi (i16x8.sub
        (i16x8.extend_high_i8x16_u (local.get $w_lo_b))
        (i16x8.shl (i16x8.extend_high_i8x16_s (local.get $is_z)) (i32.const 8))))

      (local.set $w_sum4 (i32x4.extadd_pairwise_i16x8_u (i16x8.add (local.get $w_lo) (local.get $w_hi))))
      (local.set $w_sum4 (i32x4.add (local.get $w_sum4)
        (i8x16.shuffle 8 9 10 11 12 13 14 15 0 1 2 3 4 5 6 7 (local.get $w_sum4) (local.get $w_sum4))))
      (local.set $sum (i32.add (i32x4.extract_lane 0 (local.get $w_sum4))
                               (i32x4.extract_lane 1 (local.get $w_sum4))))

      (local.set $v_half (i32x4.splat (i32.shr_u (local.get $sum) (i32.const 1))))
      (local.set $v_fsum (f32x4.splat (f32.convert_i32_s (local.get $sum))))

      (local.set $q0 (i32x4.trunc_sat_f32x4_u (f32x4.div
        (f32x4.convert_i32x4_s (i32x4.add (i32x4.mul (i32x4.extend_low_i16x8_u (local.get $w_lo)) (local.get $v_255)) (local.get $v_half)))
        (local.get $v_fsum))))
      (local.set $q1 (i32x4.trunc_sat_f32x4_u (f32x4.div
        (f32x4.convert_i32x4_s (i32x4.add (i32x4.mul (i32x4.extend_high_i16x8_u (local.get $w_lo)) (local.get $v_255)) (local.get $v_half)))
        (local.get $v_fsum))))
      (local.set $q2 (i32x4.trunc_sat_f32x4_u (f32x4.div
        (f32x4.convert_i32x4_s (i32x4.add (i32x4.mul (i32x4.extend_low_i16x8_u (local.get $w_hi)) (local.get $v_255)) (local.get $v_half)))
        (local.get $v_fsum))))
      (local.set $q3 (i32x4.trunc_sat_f32x4_u (f32x4.div
        (f32x4.convert_i32x4_s (i32x4.add (i32x4.mul (i32x4.extend_high_i16x8_u (local.get $w_hi)) (local.get $v_255)) (local.get $v_half)))
        (local.get $v_fsum))))

      (local.set $qsum (i32x4.add (i32x4.add (local.get $q0) (local.get $q1))
                                  (i32x4.add (local.get $q2) (local.get $q3))))
      (local.set $qsum (i32x4.add (local.get $qsum)
        (i8x16.shuffle 8 9 10 11 12 13 14 15 0 1 2 3 4 5 6 7 (local.get $qsum) (local.get $qsum))))
      (local.set $quantized (i32.add (i32x4.extract_lane 0 (local.get $qsum))
                                     (i32x4.extract_lane 1 (local.get $qsum))))

      (v128.store (local.get $o)
        (i8x16.narrow_i16x8_u
          (i16x8.narrow_i32x4_u (local.get $q0) (local.get $q1))
          (i16x8.narrow_i32x4_u (local.get $q2) (local.get $q3))))

      (local.set $mp (i32.add (local.get $o) (local.get $max_idx)))
      (i32.store8 (local.get $mp)
        (i32.sub (i32.add (i32.load8_u (local.get $mp)) (i32.const 255)) (local.get $quantized)))

      (local.set $o (i32.add (local.get $o) (i32.const 16)))
      (local.set $in (i32.add (local.get $in) (i32.const 16)))
      (br_if $l_row (i32.lt_u (local.get $in) (local.get $in_end)))
    )
  )
)
