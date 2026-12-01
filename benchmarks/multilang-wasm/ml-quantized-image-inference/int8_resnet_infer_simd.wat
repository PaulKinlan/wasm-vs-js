;; ml.quantized-image-inference.v1 - Hand-written Track B Raw WAT SIMD128 kernel
;; Quantized int8 ResNet CNN inference (200 images, 16x16x3, Conv1 + ResBlock + GAP + Dense)
;; Bit-identical to Track A (digest 0x41786798, all 2,212 result words).
;;
;; Linear Memory Layout (3 pages = 196,608 bytes, matching Track A):
;;   0      .. 8847   : result_buf  (2,212 x u32 = 8,848 bytes)
;;   8848   .. 10383  : weights_buf (1,536 bytes)
;;   10384  .. 10895  : feat_a      (512 bytes: 8x8x8 int8)
;;   10896  .. 11407  : feat_b      (512 bytes: 8x8x8 int8)
;;   11408  .. 11919  : feat_c      (512 bytes: unused, GAP fused into Conv2b)
;;   11920  .. 11951  : gap_buf     (32 bytes: unused, kept in v128 register)
;;   12032  .. 165631 : input_buf   (200 x 768 = 153,600 bytes)
;;   165632 .. 166495 : w1_repack   (864 bytes: Conv1 weights [ky][ic][kx][oc] i32)
;;   166496 .. 168799 : w2a_repack  (2,304 bytes: Conv2a weights [ky][ic][kx][oc] i32)
;;   168800 .. 171103 : w2b_repack  (2,304 bytes: Conv2b weights [ky][ic][kx][oc] i32)
;;   171104 .. 171263 : dense_w_i16 (160 bytes: Dense weights [oc=10][ic=8] i16)

(module
  (memory (export "memory") 3)

  (func (export "get_input_ptr") (result i32)
    (i32.const 12032))

  (func (export "get_weights_ptr") (result i32)
    (i32.const 8848))

  (func (export "get_result_ptr") (result i32)
    (i32.const 0))

  ;; ---------------------------------------------------------------------------
  ;; Repack Conv weights from [ky=3][kx=3][ic=IC][oc=8] i8
  ;; to contiguous [ky=3][ic=IC][kx=3][oc=8] i32 once per batch call.
  ;; ---------------------------------------------------------------------------
  (func $repack_conv_w (param $src i32) (param $dst i32) (param $num_ic i32)
    (local $ky i32) (local $kx i32) (local $ic i32)
    (local $s i32) (local $d i32) (local $w16 v128)
    (local $ky_src_stride i32) (local $kx_src_stride i32) (local $ky_dst_stride i32)

    (local.set $kx_src_stride (i32.shl (local.get $num_ic) (i32.const 3)))
    (local.set $ky_src_stride (i32.mul (local.get $kx_src_stride) (i32.const 3)))
    (local.set $ky_dst_stride (i32.mul (local.get $num_ic) (i32.const 96)))

    (local.set $ky (i32.const 0))
    (loop $l_ky
      (local.set $ic (i32.const 0))
      (loop $l_ic
        (local.set $kx (i32.const 0))
        (loop $l_kx
          (local.set $s
            (i32.add (local.get $src)
              (i32.add
                (i32.mul (local.get $ky) (local.get $ky_src_stride))
                (i32.add
                  (i32.mul (local.get $kx) (local.get $kx_src_stride))
                  (i32.shl (local.get $ic) (i32.const 3))))))
          (local.set $d
            (i32.add (local.get $dst)
              (i32.add
                (i32.mul (local.get $ky) (local.get $ky_dst_stride))
                (i32.add
                  (i32.mul (local.get $ic) (i32.const 96))
                  (i32.shl (local.get $kx) (i32.const 5))))))
          (local.set $w16 (v128.load8x8_s (local.get $s)))
          (v128.store offset=0 (local.get $d) (i32x4.extend_low_i16x8_s (local.get $w16)))
          (v128.store offset=16 (local.get $d) (i32x4.extend_high_i16x8_s (local.get $w16)))

          (local.set $kx (i32.add (local.get $kx) (i32.const 1)))
          (br_if $l_kx (i32.lt_u (local.get $kx) (i32.const 3)))
        )
        (local.set $ic (i32.add (local.get $ic) (i32.const 1)))
        (br_if $l_ic (i32.lt_u (local.get $ic) (local.get $num_ic)))
      )
      (local.set $ky (i32.add (local.get $ky) (i32.const 1)))
      (br_if $l_ky (i32.lt_u (local.get $ky) (i32.const 3)))
    )
  )

  ;; ---------------------------------------------------------------------------
  ;; Conv1: 16x16x3 -> 8x8x8, 3x3 stride 2, pad 1, + bias + >>8 + ReLU [0,127]
  ;; 8-pixel row-register-blocked i32x4 (a0_lo..a7_hi = 16 accumulators).
  ;; Processes each (ky, ic) slice streaming ix=0..15 once (16 splats -> 23 taps)
  ;; with hoisted bias vectors and branchless bounds (only oy=0 skips ky=0).
  ;; Packs 2 pixels (16 bytes) per v128.store into feat_a.
  ;; ---------------------------------------------------------------------------
  (func $conv1_3x3_s2_simd (param $img i32) (param $w_repack i32) (param $b_ptr i32) (param $out i32)
    (local $oy i32) (local $ky i32) (local $ic i32)
    (local $in_row i32) (local $wp i32) (local $orow i32)
    (local $b_lo v128) (local $b_hi v128)
    (local $a0_lo v128) (local $a0_hi v128)
    (local $a1_lo v128) (local $a1_hi v128)
    (local $a2_lo v128) (local $a2_hi v128)
    (local $a3_lo v128) (local $a3_hi v128)
    (local $a4_lo v128) (local $a4_hi v128)
    (local $a5_lo v128) (local $a5_hi v128)
    (local $a6_lo v128) (local $a6_hi v128)
    (local $a7_lo v128) (local $a7_hi v128)
    (local $w0_lo v128) (local $w0_hi v128)
    (local $w1_lo v128) (local $w1_hi v128)
    (local $w2_lo v128) (local $w2_hi v128)
    (local $s v128)

    (local.set $s (v128.load8x8_s (local.get $b_ptr)))
    (local.set $b_lo (i32x4.shl (i32x4.extend_low_i16x8_s (local.get $s)) (i32.const 4)))
    (local.set $b_hi (i32x4.shl (i32x4.extend_high_i16x8_s (local.get $s)) (i32.const 4)))

    (local.set $oy (i32.const 0))
    (local.set $orow (local.get $out))

    (loop $l_oy
      (local.set $a0_lo (local.get $b_lo)) (local.set $a0_hi (local.get $b_hi))
      (local.set $a1_lo (local.get $b_lo)) (local.set $a1_hi (local.get $b_hi))
      (local.set $a2_lo (local.get $b_lo)) (local.set $a2_hi (local.get $b_hi))
      (local.set $a3_lo (local.get $b_lo)) (local.set $a3_hi (local.get $b_hi))
      (local.set $a4_lo (local.get $b_lo)) (local.set $a4_hi (local.get $b_hi))
      (local.set $a5_lo (local.get $b_lo)) (local.set $a5_hi (local.get $b_hi))
      (local.set $a6_lo (local.get $b_lo)) (local.set $a6_hi (local.get $b_hi))
      (local.set $a7_lo (local.get $b_lo)) (local.set $a7_hi (local.get $b_hi))

      (local.set $ky (select (i32.const 1) (i32.const 0) (i32.eqz (local.get $oy))))
      (loop $l_ky
        (local.set $in_row
          (i32.add (local.get $img)
            (i32.mul (i32.sub (i32.add (i32.shl (local.get $oy) (i32.const 1)) (local.get $ky)) (i32.const 1)) (i32.const 48))))
        (local.set $wp (i32.add (local.get $w_repack) (i32.mul (local.get $ky) (i32.const 288))))

        (local.set $ic (i32.const 0))
        (loop $l_ic
          (local.set $w0_lo (v128.load offset=0 (local.get $wp)))
          (local.set $w0_hi (v128.load offset=16 (local.get $wp)))
          (local.set $w1_lo (v128.load offset=32 (local.get $wp)))
          (local.set $w1_hi (v128.load offset=48 (local.get $wp)))
          (local.set $w2_lo (v128.load offset=64 (local.get $wp)))
          (local.set $w2_hi (v128.load offset=80 (local.get $wp)))

          ;; ix = 0 -> a0(kx=1)
          (local.set $s (i32x4.splat (i32.load8_s offset=0 (local.get $in_row))))
          (local.set $a0_lo (i32x4.add (local.get $a0_lo) (i32x4.mul (local.get $s) (local.get $w1_lo))))
          (local.set $a0_hi (i32x4.add (local.get $a0_hi) (i32x4.mul (local.get $s) (local.get $w1_hi))))
          ;; ix = 1 -> a0(kx=2), a1(kx=0)
          (local.set $s (i32x4.splat (i32.load8_s offset=3 (local.get $in_row))))
          (local.set $a0_lo (i32x4.add (local.get $a0_lo) (i32x4.mul (local.get $s) (local.get $w2_lo))))
          (local.set $a0_hi (i32x4.add (local.get $a0_hi) (i32x4.mul (local.get $s) (local.get $w2_hi))))
          (local.set $a1_lo (i32x4.add (local.get $a1_lo) (i32x4.mul (local.get $s) (local.get $w0_lo))))
          (local.set $a1_hi (i32x4.add (local.get $a1_hi) (i32x4.mul (local.get $s) (local.get $w0_hi))))
          ;; ix = 2 -> a1(kx=1)
          (local.set $s (i32x4.splat (i32.load8_s offset=6 (local.get $in_row))))
          (local.set $a1_lo (i32x4.add (local.get $a1_lo) (i32x4.mul (local.get $s) (local.get $w1_lo))))
          (local.set $a1_hi (i32x4.add (local.get $a1_hi) (i32x4.mul (local.get $s) (local.get $w1_hi))))
          ;; ix = 3 -> a1(kx=2), a2(kx=0)
          (local.set $s (i32x4.splat (i32.load8_s offset=9 (local.get $in_row))))
          (local.set $a1_lo (i32x4.add (local.get $a1_lo) (i32x4.mul (local.get $s) (local.get $w2_lo))))
          (local.set $a1_hi (i32x4.add (local.get $a1_hi) (i32x4.mul (local.get $s) (local.get $w2_hi))))
          (local.set $a2_lo (i32x4.add (local.get $a2_lo) (i32x4.mul (local.get $s) (local.get $w0_lo))))
          (local.set $a2_hi (i32x4.add (local.get $a2_hi) (i32x4.mul (local.get $s) (local.get $w0_hi))))
          ;; ix = 4 -> a2(kx=1)
          (local.set $s (i32x4.splat (i32.load8_s offset=12 (local.get $in_row))))
          (local.set $a2_lo (i32x4.add (local.get $a2_lo) (i32x4.mul (local.get $s) (local.get $w1_lo))))
          (local.set $a2_hi (i32x4.add (local.get $a2_hi) (i32x4.mul (local.get $s) (local.get $w1_hi))))
          ;; ix = 5 -> a2(kx=2), a3(kx=0)
          (local.set $s (i32x4.splat (i32.load8_s offset=15 (local.get $in_row))))
          (local.set $a2_lo (i32x4.add (local.get $a2_lo) (i32x4.mul (local.get $s) (local.get $w2_lo))))
          (local.set $a2_hi (i32x4.add (local.get $a2_hi) (i32x4.mul (local.get $s) (local.get $w2_hi))))
          (local.set $a3_lo (i32x4.add (local.get $a3_lo) (i32x4.mul (local.get $s) (local.get $w0_lo))))
          (local.set $a3_hi (i32x4.add (local.get $a3_hi) (i32x4.mul (local.get $s) (local.get $w0_hi))))
          ;; ix = 6 -> a3(kx=1)
          (local.set $s (i32x4.splat (i32.load8_s offset=18 (local.get $in_row))))
          (local.set $a3_lo (i32x4.add (local.get $a3_lo) (i32x4.mul (local.get $s) (local.get $w1_lo))))
          (local.set $a3_hi (i32x4.add (local.get $a3_hi) (i32x4.mul (local.get $s) (local.get $w1_hi))))
          ;; ix = 7 -> a3(kx=2), a4(kx=0)
          (local.set $s (i32x4.splat (i32.load8_s offset=21 (local.get $in_row))))
          (local.set $a3_lo (i32x4.add (local.get $a3_lo) (i32x4.mul (local.get $s) (local.get $w2_lo))))
          (local.set $a3_hi (i32x4.add (local.get $a3_hi) (i32x4.mul (local.get $s) (local.get $w2_hi))))
          (local.set $a4_lo (i32x4.add (local.get $a4_lo) (i32x4.mul (local.get $s) (local.get $w0_lo))))
          (local.set $a4_hi (i32x4.add (local.get $a4_hi) (i32x4.mul (local.get $s) (local.get $w0_hi))))
          ;; ix = 8 -> a4(kx=1)
          (local.set $s (i32x4.splat (i32.load8_s offset=24 (local.get $in_row))))
          (local.set $a4_lo (i32x4.add (local.get $a4_lo) (i32x4.mul (local.get $s) (local.get $w1_lo))))
          (local.set $a4_hi (i32x4.add (local.get $a4_hi) (i32x4.mul (local.get $s) (local.get $w1_hi))))
          ;; ix = 9 -> a4(kx=2), a5(kx=0)
          (local.set $s (i32x4.splat (i32.load8_s offset=27 (local.get $in_row))))
          (local.set $a4_lo (i32x4.add (local.get $a4_lo) (i32x4.mul (local.get $s) (local.get $w2_lo))))
          (local.set $a4_hi (i32x4.add (local.get $a4_hi) (i32x4.mul (local.get $s) (local.get $w2_hi))))
          (local.set $a5_lo (i32x4.add (local.get $a5_lo) (i32x4.mul (local.get $s) (local.get $w0_lo))))
          (local.set $a5_hi (i32x4.add (local.get $a5_hi) (i32x4.mul (local.get $s) (local.get $w0_hi))))
          ;; ix = 10 -> a5(kx=1)
          (local.set $s (i32x4.splat (i32.load8_s offset=30 (local.get $in_row))))
          (local.set $a5_lo (i32x4.add (local.get $a5_lo) (i32x4.mul (local.get $s) (local.get $w1_lo))))
          (local.set $a5_hi (i32x4.add (local.get $a5_hi) (i32x4.mul (local.get $s) (local.get $w1_hi))))
          ;; ix = 11 -> a5(kx=2), a6(kx=0)
          (local.set $s (i32x4.splat (i32.load8_s offset=33 (local.get $in_row))))
          (local.set $a5_lo (i32x4.add (local.get $a5_lo) (i32x4.mul (local.get $s) (local.get $w2_lo))))
          (local.set $a5_hi (i32x4.add (local.get $a5_hi) (i32x4.mul (local.get $s) (local.get $w2_hi))))
          (local.set $a6_lo (i32x4.add (local.get $a6_lo) (i32x4.mul (local.get $s) (local.get $w0_lo))))
          (local.set $a6_hi (i32x4.add (local.get $a6_hi) (i32x4.mul (local.get $s) (local.get $w0_hi))))
          ;; ix = 12 -> a6(kx=1)
          (local.set $s (i32x4.splat (i32.load8_s offset=36 (local.get $in_row))))
          (local.set $a6_lo (i32x4.add (local.get $a6_lo) (i32x4.mul (local.get $s) (local.get $w1_lo))))
          (local.set $a6_hi (i32x4.add (local.get $a6_hi) (i32x4.mul (local.get $s) (local.get $w1_hi))))
          ;; ix = 13 -> a6(kx=2), a7(kx=0)
          (local.set $s (i32x4.splat (i32.load8_s offset=39 (local.get $in_row))))
          (local.set $a6_lo (i32x4.add (local.get $a6_lo) (i32x4.mul (local.get $s) (local.get $w2_lo))))
          (local.set $a6_hi (i32x4.add (local.get $a6_hi) (i32x4.mul (local.get $s) (local.get $w2_hi))))
          (local.set $a7_lo (i32x4.add (local.get $a7_lo) (i32x4.mul (local.get $s) (local.get $w0_lo))))
          (local.set $a7_hi (i32x4.add (local.get $a7_hi) (i32x4.mul (local.get $s) (local.get $w0_hi))))
          ;; ix = 14 -> a7(kx=1)
          (local.set $s (i32x4.splat (i32.load8_s offset=42 (local.get $in_row))))
          (local.set $a7_lo (i32x4.add (local.get $a7_lo) (i32x4.mul (local.get $s) (local.get $w1_lo))))
          (local.set $a7_hi (i32x4.add (local.get $a7_hi) (i32x4.mul (local.get $s) (local.get $w1_hi))))
          ;; ix = 15 -> a7(kx=2)
          (local.set $s (i32x4.splat (i32.load8_s offset=45 (local.get $in_row))))
          (local.set $a7_lo (i32x4.add (local.get $a7_lo) (i32x4.mul (local.get $s) (local.get $w2_lo))))
          (local.set $a7_hi (i32x4.add (local.get $a7_hi) (i32x4.mul (local.get $s) (local.get $w2_hi))))

          (local.set $in_row (i32.add (local.get $in_row) (i32.const 1)))
          (local.set $wp (i32.add (local.get $wp) (i32.const 96)))
          (local.set $ic (i32.add (local.get $ic) (i32.const 1)))
          (br_if $l_ic (i32.lt_u (local.get $ic) (i32.const 3)))
        )

        (local.set $ky (i32.add (local.get $ky) (i32.const 1)))
        (br_if $l_ky (i32.lt_u (local.get $ky) (i32.const 3)))
      )

      ;; Requantize (>> 8), saturate to [-128, 127], ReLU max_s(0) -> [0, 127],
      ;; packing 2 pixels (16 bytes) per v128.store.
      (local.set $s (v128.const i8x16 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0))
      (v128.store offset=0 (local.get $orow)
        (i8x16.max_s
          (i8x16.narrow_i16x8_s
            (i16x8.narrow_i32x4_s (i32x4.shr_s (local.get $a0_lo) (i32.const 8)) (i32x4.shr_s (local.get $a0_hi) (i32.const 8)))
            (i16x8.narrow_i32x4_s (i32x4.shr_s (local.get $a1_lo) (i32.const 8)) (i32x4.shr_s (local.get $a1_hi) (i32.const 8))))
          (local.get $s)))
      (v128.store offset=16 (local.get $orow)
        (i8x16.max_s
          (i8x16.narrow_i16x8_s
            (i16x8.narrow_i32x4_s (i32x4.shr_s (local.get $a2_lo) (i32.const 8)) (i32x4.shr_s (local.get $a2_hi) (i32.const 8)))
            (i16x8.narrow_i32x4_s (i32x4.shr_s (local.get $a3_lo) (i32.const 8)) (i32x4.shr_s (local.get $a3_hi) (i32.const 8))))
          (local.get $s)))
      (v128.store offset=32 (local.get $orow)
        (i8x16.max_s
          (i8x16.narrow_i16x8_s
            (i16x8.narrow_i32x4_s (i32x4.shr_s (local.get $a4_lo) (i32.const 8)) (i32x4.shr_s (local.get $a4_hi) (i32.const 8)))
            (i16x8.narrow_i32x4_s (i32x4.shr_s (local.get $a5_lo) (i32.const 8)) (i32x4.shr_s (local.get $a5_hi) (i32.const 8))))
          (local.get $s)))
      (v128.store offset=48 (local.get $orow)
        (i8x16.max_s
          (i8x16.narrow_i16x8_s
            (i16x8.narrow_i32x4_s (i32x4.shr_s (local.get $a6_lo) (i32.const 8)) (i32x4.shr_s (local.get $a6_hi) (i32.const 8)))
            (i16x8.narrow_i32x4_s (i32x4.shr_s (local.get $a7_lo) (i32.const 8)) (i32x4.shr_s (local.get $a7_hi) (i32.const 8))))
          (local.get $s)))

      (local.set $orow (i32.add (local.get $orow) (i32.const 64)))
      (local.set $oy (i32.add (local.get $oy) (i32.const 1)))
      (br_if $l_oy (i32.lt_u (local.get $oy) (i32.const 8)))
    )
  )

  ;; ---------------------------------------------------------------------------
  ;; Conv2a: 8x8x8 -> 8x8x8, 3x3 stride 1, pad 1, + bias + >>8 + ReLU [0,127]
  ;; 8-pixel row-register-blocked i32x4 (a0_lo..a7_hi = 16 accumulators).
  ;; Hoists bias vectors and ky padding bounds, skips all zero-border taps,
  ;; streams 8 ReLU input bytes per (ky, ic) slice once (8 splats -> 44 MLA .4S).
  ;; ---------------------------------------------------------------------------
  (func $conv2a_3x3_s1_simd (param $src i32) (param $w_repack i32) (param $b_ptr i32) (param $out i32)
    (local $oy i32) (local $ky i32) (local $ky_end i32) (local $ic i32)
    (local $in_row i32) (local $wp i32) (local $orow i32)
    (local $b_lo v128) (local $b_hi v128)
    (local $a0_lo v128) (local $a0_hi v128)
    (local $a1_lo v128) (local $a1_hi v128)
    (local $a2_lo v128) (local $a2_hi v128)
    (local $a3_lo v128) (local $a3_hi v128)
    (local $a4_lo v128) (local $a4_hi v128)
    (local $a5_lo v128) (local $a5_hi v128)
    (local $a6_lo v128) (local $a6_hi v128)
    (local $a7_lo v128) (local $a7_hi v128)
    (local $w0_lo v128) (local $w0_hi v128)
    (local $w1_lo v128) (local $w1_hi v128)
    (local $w2_lo v128) (local $w2_hi v128)
    (local $s v128)

    (local.set $s (v128.load8x8_s (local.get $b_ptr)))
    (local.set $b_lo (i32x4.shl (i32x4.extend_low_i16x8_s (local.get $s)) (i32.const 4)))
    (local.set $b_hi (i32x4.shl (i32x4.extend_high_i16x8_s (local.get $s)) (i32.const 4)))

    (local.set $oy (i32.const 0))
    (local.set $orow (local.get $out))

    (loop $l_oy
      (local.set $a0_lo (local.get $b_lo)) (local.set $a0_hi (local.get $b_hi))
      (local.set $a1_lo (local.get $b_lo)) (local.set $a1_hi (local.get $b_hi))
      (local.set $a2_lo (local.get $b_lo)) (local.set $a2_hi (local.get $b_hi))
      (local.set $a3_lo (local.get $b_lo)) (local.set $a3_hi (local.get $b_hi))
      (local.set $a4_lo (local.get $b_lo)) (local.set $a4_hi (local.get $b_hi))
      (local.set $a5_lo (local.get $b_lo)) (local.set $a5_hi (local.get $b_hi))
      (local.set $a6_lo (local.get $b_lo)) (local.set $a6_hi (local.get $b_hi))
      (local.set $a7_lo (local.get $b_lo)) (local.set $a7_hi (local.get $b_hi))

      (local.set $ky (select (i32.const 1) (i32.const 0) (i32.eqz (local.get $oy))))
      (local.set $ky_end (select (i32.const 2) (i32.const 3) (i32.eq (local.get $oy) (i32.const 7))))

      (loop $l_ky
        (local.set $in_row
          (i32.add (local.get $src)
            (i32.shl (i32.sub (i32.add (local.get $oy) (local.get $ky)) (i32.const 1)) (i32.const 6))))
        (local.set $wp (i32.add (local.get $w_repack) (i32.mul (local.get $ky) (i32.const 768))))

        (local.set $ic (i32.const 0))
        (loop $l_ic
          (local.set $w0_lo (v128.load offset=0 (local.get $wp)))
          (local.set $w0_hi (v128.load offset=16 (local.get $wp)))
          (local.set $w1_lo (v128.load offset=32 (local.get $wp)))
          (local.set $w1_hi (v128.load offset=48 (local.get $wp)))
          (local.set $w2_lo (v128.load offset=64 (local.get $wp)))
          (local.set $w2_hi (v128.load offset=80 (local.get $wp)))

          ;; ix = 0 -> a0(w1), a1(w0)
          (local.set $s (i32x4.splat (i32.load8_u offset=0 (local.get $in_row))))
          (local.set $a0_lo (i32x4.add (local.get $a0_lo) (i32x4.mul (local.get $s) (local.get $w1_lo))))
          (local.set $a0_hi (i32x4.add (local.get $a0_hi) (i32x4.mul (local.get $s) (local.get $w1_hi))))
          (local.set $a1_lo (i32x4.add (local.get $a1_lo) (i32x4.mul (local.get $s) (local.get $w0_lo))))
          (local.set $a1_hi (i32x4.add (local.get $a1_hi) (i32x4.mul (local.get $s) (local.get $w0_hi))))
          ;; ix = 1 -> a0(w2), a1(w1), a2(w0)
          (local.set $s (i32x4.splat (i32.load8_u offset=8 (local.get $in_row))))
          (local.set $a0_lo (i32x4.add (local.get $a0_lo) (i32x4.mul (local.get $s) (local.get $w2_lo))))
          (local.set $a0_hi (i32x4.add (local.get $a0_hi) (i32x4.mul (local.get $s) (local.get $w2_hi))))
          (local.set $a1_lo (i32x4.add (local.get $a1_lo) (i32x4.mul (local.get $s) (local.get $w1_lo))))
          (local.set $a1_hi (i32x4.add (local.get $a1_hi) (i32x4.mul (local.get $s) (local.get $w1_hi))))
          (local.set $a2_lo (i32x4.add (local.get $a2_lo) (i32x4.mul (local.get $s) (local.get $w0_lo))))
          (local.set $a2_hi (i32x4.add (local.get $a2_hi) (i32x4.mul (local.get $s) (local.get $w0_hi))))
          ;; ix = 2 -> a1(w2), a2(w1), a3(w0)
          (local.set $s (i32x4.splat (i32.load8_u offset=16 (local.get $in_row))))
          (local.set $a1_lo (i32x4.add (local.get $a1_lo) (i32x4.mul (local.get $s) (local.get $w2_lo))))
          (local.set $a1_hi (i32x4.add (local.get $a1_hi) (i32x4.mul (local.get $s) (local.get $w2_hi))))
          (local.set $a2_lo (i32x4.add (local.get $a2_lo) (i32x4.mul (local.get $s) (local.get $w1_lo))))
          (local.set $a2_hi (i32x4.add (local.get $a2_hi) (i32x4.mul (local.get $s) (local.get $w1_hi))))
          (local.set $a3_lo (i32x4.add (local.get $a3_lo) (i32x4.mul (local.get $s) (local.get $w0_lo))))
          (local.set $a3_hi (i32x4.add (local.get $a3_hi) (i32x4.mul (local.get $s) (local.get $w0_hi))))
          ;; ix = 3 -> a2(w2), a3(w1), a4(w0)
          (local.set $s (i32x4.splat (i32.load8_u offset=24 (local.get $in_row))))
          (local.set $a2_lo (i32x4.add (local.get $a2_lo) (i32x4.mul (local.get $s) (local.get $w2_lo))))
          (local.set $a2_hi (i32x4.add (local.get $a2_hi) (i32x4.mul (local.get $s) (local.get $w2_hi))))
          (local.set $a3_lo (i32x4.add (local.get $a3_lo) (i32x4.mul (local.get $s) (local.get $w1_lo))))
          (local.set $a3_hi (i32x4.add (local.get $a3_hi) (i32x4.mul (local.get $s) (local.get $w1_hi))))
          (local.set $a4_lo (i32x4.add (local.get $a4_lo) (i32x4.mul (local.get $s) (local.get $w0_lo))))
          (local.set $a4_hi (i32x4.add (local.get $a4_hi) (i32x4.mul (local.get $s) (local.get $w0_hi))))
          ;; ix = 4 -> a3(w2), a4(w1), a5(w0)
          (local.set $s (i32x4.splat (i32.load8_u offset=32 (local.get $in_row))))
          (local.set $a3_lo (i32x4.add (local.get $a3_lo) (i32x4.mul (local.get $s) (local.get $w2_lo))))
          (local.set $a3_hi (i32x4.add (local.get $a3_hi) (i32x4.mul (local.get $s) (local.get $w2_hi))))
          (local.set $a4_lo (i32x4.add (local.get $a4_lo) (i32x4.mul (local.get $s) (local.get $w1_lo))))
          (local.set $a4_hi (i32x4.add (local.get $a4_hi) (i32x4.mul (local.get $s) (local.get $w1_hi))))
          (local.set $a5_lo (i32x4.add (local.get $a5_lo) (i32x4.mul (local.get $s) (local.get $w0_lo))))
          (local.set $a5_hi (i32x4.add (local.get $a5_hi) (i32x4.mul (local.get $s) (local.get $w0_hi))))
          ;; ix = 5 -> a4(w2), a5(w1), a6(w0)
          (local.set $s (i32x4.splat (i32.load8_u offset=40 (local.get $in_row))))
          (local.set $a4_lo (i32x4.add (local.get $a4_lo) (i32x4.mul (local.get $s) (local.get $w2_lo))))
          (local.set $a4_hi (i32x4.add (local.get $a4_hi) (i32x4.mul (local.get $s) (local.get $w2_hi))))
          (local.set $a5_lo (i32x4.add (local.get $a5_lo) (i32x4.mul (local.get $s) (local.get $w1_lo))))
          (local.set $a5_hi (i32x4.add (local.get $a5_hi) (i32x4.mul (local.get $s) (local.get $w1_hi))))
          (local.set $a6_lo (i32x4.add (local.get $a6_lo) (i32x4.mul (local.get $s) (local.get $w0_lo))))
          (local.set $a6_hi (i32x4.add (local.get $a6_hi) (i32x4.mul (local.get $s) (local.get $w0_hi))))
          ;; ix = 6 -> a5(w2), a6(w1), a7(w0)
          (local.set $s (i32x4.splat (i32.load8_u offset=48 (local.get $in_row))))
          (local.set $a5_lo (i32x4.add (local.get $a5_lo) (i32x4.mul (local.get $s) (local.get $w2_lo))))
          (local.set $a5_hi (i32x4.add (local.get $a5_hi) (i32x4.mul (local.get $s) (local.get $w2_hi))))
          (local.set $a6_lo (i32x4.add (local.get $a6_lo) (i32x4.mul (local.get $s) (local.get $w1_lo))))
          (local.set $a6_hi (i32x4.add (local.get $a6_hi) (i32x4.mul (local.get $s) (local.get $w1_hi))))
          (local.set $a7_lo (i32x4.add (local.get $a7_lo) (i32x4.mul (local.get $s) (local.get $w0_lo))))
          (local.set $a7_hi (i32x4.add (local.get $a7_hi) (i32x4.mul (local.get $s) (local.get $w0_hi))))
          ;; ix = 7 -> a6(w2), a7(w1)
          (local.set $s (i32x4.splat (i32.load8_u offset=56 (local.get $in_row))))
          (local.set $a6_lo (i32x4.add (local.get $a6_lo) (i32x4.mul (local.get $s) (local.get $w2_lo))))
          (local.set $a6_hi (i32x4.add (local.get $a6_hi) (i32x4.mul (local.get $s) (local.get $w2_hi))))
          (local.set $a7_lo (i32x4.add (local.get $a7_lo) (i32x4.mul (local.get $s) (local.get $w1_lo))))
          (local.set $a7_hi (i32x4.add (local.get $a7_hi) (i32x4.mul (local.get $s) (local.get $w1_hi))))

          (local.set $in_row (i32.add (local.get $in_row) (i32.const 1)))
          (local.set $wp (i32.add (local.get $wp) (i32.const 96)))
          (local.set $ic (i32.add (local.get $ic) (i32.const 1)))
          (br_if $l_ic (i32.lt_u (local.get $ic) (i32.const 8)))
        )

        (local.set $ky (i32.add (local.get $ky) (i32.const 1)))
        (br_if $l_ky (i32.lt_u (local.get $ky) (local.get $ky_end)))
      )

      (local.set $s (v128.const i8x16 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0))
      (v128.store offset=0 (local.get $orow)
        (i8x16.max_s
          (i8x16.narrow_i16x8_s
            (i16x8.narrow_i32x4_s (i32x4.shr_s (local.get $a0_lo) (i32.const 8)) (i32x4.shr_s (local.get $a0_hi) (i32.const 8)))
            (i16x8.narrow_i32x4_s (i32x4.shr_s (local.get $a1_lo) (i32.const 8)) (i32x4.shr_s (local.get $a1_hi) (i32.const 8))))
          (local.get $s)))
      (v128.store offset=16 (local.get $orow)
        (i8x16.max_s
          (i8x16.narrow_i16x8_s
            (i16x8.narrow_i32x4_s (i32x4.shr_s (local.get $a2_lo) (i32.const 8)) (i32x4.shr_s (local.get $a2_hi) (i32.const 8)))
            (i16x8.narrow_i32x4_s (i32x4.shr_s (local.get $a3_lo) (i32.const 8)) (i32x4.shr_s (local.get $a3_hi) (i32.const 8))))
          (local.get $s)))
      (v128.store offset=32 (local.get $orow)
        (i8x16.max_s
          (i8x16.narrow_i16x8_s
            (i16x8.narrow_i32x4_s (i32x4.shr_s (local.get $a4_lo) (i32.const 8)) (i32x4.shr_s (local.get $a4_hi) (i32.const 8)))
            (i16x8.narrow_i32x4_s (i32x4.shr_s (local.get $a5_lo) (i32.const 8)) (i32x4.shr_s (local.get $a5_hi) (i32.const 8))))
          (local.get $s)))
      (v128.store offset=48 (local.get $orow)
        (i8x16.max_s
          (i8x16.narrow_i16x8_s
            (i16x8.narrow_i32x4_s (i32x4.shr_s (local.get $a6_lo) (i32.const 8)) (i32x4.shr_s (local.get $a6_hi) (i32.const 8)))
            (i16x8.narrow_i32x4_s (i32x4.shr_s (local.get $a7_lo) (i32.const 8)) (i32x4.shr_s (local.get $a7_hi) (i32.const 8))))
          (local.get $s)))

      (local.set $orow (i32.add (local.get $orow) (i32.const 64)))
      (local.set $oy (i32.add (local.get $oy) (i32.const 1)))
      (br_if $l_oy (i32.lt_u (local.get $oy) (i32.const 8)))
    )
  )

  ;; ---------------------------------------------------------------------------
  ;; Conv2b + Residual Skip + ReLU + Fused Global Average Pool:
  ;; Computes 8x8x8 Conv2b + skip(feat_a) + ReLU[0,127] and folds directly
  ;; into an i16x8 GAP sum register (max 64 * 127 = 8,128 <= 32,767), returning
  ;; gap_vec = gap_sum >> 6 directly in v128 with zero feat_c memory traffic.
  ;; ---------------------------------------------------------------------------
  (func $conv2b_skip_gap_simd (param $src i32) (param $skip i32) (param $w_repack i32) (param $b_ptr i32) (result v128)
    (local $oy i32) (local $ky i32) (local $ky_end i32) (local $ic i32)
    (local $in_row i32) (local $wp i32) (local $skrow i32)
    (local $b_lo v128) (local $b_hi v128)
    (local $a0_lo v128) (local $a0_hi v128)
    (local $a1_lo v128) (local $a1_hi v128)
    (local $a2_lo v128) (local $a2_hi v128)
    (local $a3_lo v128) (local $a3_hi v128)
    (local $a4_lo v128) (local $a4_hi v128)
    (local $a5_lo v128) (local $a5_hi v128)
    (local $a6_lo v128) (local $a6_hi v128)
    (local $a7_lo v128) (local $a7_hi v128)
    (local $w0_lo v128) (local $w0_hi v128)
    (local $w1_lo v128) (local $w1_hi v128)
    (local $w2_lo v128) (local $w2_hi v128)
    (local $s v128) (local $sk2 v128) (local $gap_sum v128)
    (local $v_zero v128) (local $v_127 v128)

    (local.set $s (v128.load8x8_s (local.get $b_ptr)))
    (local.set $b_lo (i32x4.shl (i32x4.extend_low_i16x8_s (local.get $s)) (i32.const 4)))
    (local.set $b_hi (i32x4.shl (i32x4.extend_high_i16x8_s (local.get $s)) (i32.const 4)))

    (local.set $gap_sum (v128.const i16x8 0 0 0 0 0 0 0 0))
    (local.set $oy (i32.const 0))
    (local.set $skrow (local.get $skip))

    (loop $l_oy
      (local.set $a0_lo (local.get $b_lo)) (local.set $a0_hi (local.get $b_hi))
      (local.set $a1_lo (local.get $b_lo)) (local.set $a1_hi (local.get $b_hi))
      (local.set $a2_lo (local.get $b_lo)) (local.set $a2_hi (local.get $b_hi))
      (local.set $a3_lo (local.get $b_lo)) (local.set $a3_hi (local.get $b_hi))
      (local.set $a4_lo (local.get $b_lo)) (local.set $a4_hi (local.get $b_hi))
      (local.set $a5_lo (local.get $b_lo)) (local.set $a5_hi (local.get $b_hi))
      (local.set $a6_lo (local.get $b_lo)) (local.set $a6_hi (local.get $b_hi))
      (local.set $a7_lo (local.get $b_lo)) (local.set $a7_hi (local.get $b_hi))

      (local.set $ky (select (i32.const 1) (i32.const 0) (i32.eqz (local.get $oy))))
      (local.set $ky_end (select (i32.const 2) (i32.const 3) (i32.eq (local.get $oy) (i32.const 7))))

      (loop $l_ky
        (local.set $in_row
          (i32.add (local.get $src)
            (i32.shl (i32.sub (i32.add (local.get $oy) (local.get $ky)) (i32.const 1)) (i32.const 6))))
        (local.set $wp (i32.add (local.get $w_repack) (i32.mul (local.get $ky) (i32.const 768))))

        (local.set $ic (i32.const 0))
        (loop $l_ic
          (local.set $w0_lo (v128.load offset=0 (local.get $wp)))
          (local.set $w0_hi (v128.load offset=16 (local.get $wp)))
          (local.set $w1_lo (v128.load offset=32 (local.get $wp)))
          (local.set $w1_hi (v128.load offset=48 (local.get $wp)))
          (local.set $w2_lo (v128.load offset=64 (local.get $wp)))
          (local.set $w2_hi (v128.load offset=80 (local.get $wp)))

          ;; ix = 0 -> a0(w1), a1(w0)
          (local.set $s (i32x4.splat (i32.load8_u offset=0 (local.get $in_row))))
          (local.set $a0_lo (i32x4.add (local.get $a0_lo) (i32x4.mul (local.get $s) (local.get $w1_lo))))
          (local.set $a0_hi (i32x4.add (local.get $a0_hi) (i32x4.mul (local.get $s) (local.get $w1_hi))))
          (local.set $a1_lo (i32x4.add (local.get $a1_lo) (i32x4.mul (local.get $s) (local.get $w0_lo))))
          (local.set $a1_hi (i32x4.add (local.get $a1_hi) (i32x4.mul (local.get $s) (local.get $w0_hi))))
          ;; ix = 1 -> a0(w2), a1(w1), a2(w0)
          (local.set $s (i32x4.splat (i32.load8_u offset=8 (local.get $in_row))))
          (local.set $a0_lo (i32x4.add (local.get $a0_lo) (i32x4.mul (local.get $s) (local.get $w2_lo))))
          (local.set $a0_hi (i32x4.add (local.get $a0_hi) (i32x4.mul (local.get $s) (local.get $w2_hi))))
          (local.set $a1_lo (i32x4.add (local.get $a1_lo) (i32x4.mul (local.get $s) (local.get $w1_lo))))
          (local.set $a1_hi (i32x4.add (local.get $a1_hi) (i32x4.mul (local.get $s) (local.get $w1_hi))))
          (local.set $a2_lo (i32x4.add (local.get $a2_lo) (i32x4.mul (local.get $s) (local.get $w0_lo))))
          (local.set $a2_hi (i32x4.add (local.get $a2_hi) (i32x4.mul (local.get $s) (local.get $w0_hi))))
          ;; ix = 2 -> a1(w2), a2(w1), a3(w0)
          (local.set $s (i32x4.splat (i32.load8_u offset=16 (local.get $in_row))))
          (local.set $a1_lo (i32x4.add (local.get $a1_lo) (i32x4.mul (local.get $s) (local.get $w2_lo))))
          (local.set $a1_hi (i32x4.add (local.get $a1_hi) (i32x4.mul (local.get $s) (local.get $w2_hi))))
          (local.set $a2_lo (i32x4.add (local.get $a2_lo) (i32x4.mul (local.get $s) (local.get $w1_lo))))
          (local.set $a2_hi (i32x4.add (local.get $a2_hi) (i32x4.mul (local.get $s) (local.get $w1_hi))))
          (local.set $a3_lo (i32x4.add (local.get $a3_lo) (i32x4.mul (local.get $s) (local.get $w0_lo))))
          (local.set $a3_hi (i32x4.add (local.get $a3_hi) (i32x4.mul (local.get $s) (local.get $w0_hi))))
          ;; ix = 3 -> a2(w2), a3(w1), a4(w0)
          (local.set $s (i32x4.splat (i32.load8_u offset=24 (local.get $in_row))))
          (local.set $a2_lo (i32x4.add (local.get $a2_lo) (i32x4.mul (local.get $s) (local.get $w2_lo))))
          (local.set $a2_hi (i32x4.add (local.get $a2_hi) (i32x4.mul (local.get $s) (local.get $w2_hi))))
          (local.set $a3_lo (i32x4.add (local.get $a3_lo) (i32x4.mul (local.get $s) (local.get $w1_lo))))
          (local.set $a3_hi (i32x4.add (local.get $a3_hi) (i32x4.mul (local.get $s) (local.get $w1_hi))))
          (local.set $a4_lo (i32x4.add (local.get $a4_lo) (i32x4.mul (local.get $s) (local.get $w0_lo))))
          (local.set $a4_hi (i32x4.add (local.get $a4_hi) (i32x4.mul (local.get $s) (local.get $w0_hi))))
          ;; ix = 4 -> a3(w2), a4(w1), a5(w0)
          (local.set $s (i32x4.splat (i32.load8_u offset=32 (local.get $in_row))))
          (local.set $a3_lo (i32x4.add (local.get $a3_lo) (i32x4.mul (local.get $s) (local.get $w2_lo))))
          (local.set $a3_hi (i32x4.add (local.get $a3_hi) (i32x4.mul (local.get $s) (local.get $w2_hi))))
          (local.set $a4_lo (i32x4.add (local.get $a4_lo) (i32x4.mul (local.get $s) (local.get $w1_lo))))
          (local.set $a4_hi (i32x4.add (local.get $a4_hi) (i32x4.mul (local.get $s) (local.get $w1_hi))))
          (local.set $a5_lo (i32x4.add (local.get $a5_lo) (i32x4.mul (local.get $s) (local.get $w0_lo))))
          (local.set $a5_hi (i32x4.add (local.get $a5_hi) (i32x4.mul (local.get $s) (local.get $w0_hi))))
          ;; ix = 5 -> a4(w2), a5(w1), a6(w0)
          (local.set $s (i32x4.splat (i32.load8_u offset=40 (local.get $in_row))))
          (local.set $a4_lo (i32x4.add (local.get $a4_lo) (i32x4.mul (local.get $s) (local.get $w2_lo))))
          (local.set $a4_hi (i32x4.add (local.get $a4_hi) (i32x4.mul (local.get $s) (local.get $w2_hi))))
          (local.set $a5_lo (i32x4.add (local.get $a5_lo) (i32x4.mul (local.get $s) (local.get $w1_lo))))
          (local.set $a5_hi (i32x4.add (local.get $a5_hi) (i32x4.mul (local.get $s) (local.get $w1_hi))))
          (local.set $a6_lo (i32x4.add (local.get $a6_lo) (i32x4.mul (local.get $s) (local.get $w0_lo))))
          (local.set $a6_hi (i32x4.add (local.get $a6_hi) (i32x4.mul (local.get $s) (local.get $w0_hi))))
          ;; ix = 6 -> a5(w2), a6(w1), a7(w0)
          (local.set $s (i32x4.splat (i32.load8_u offset=48 (local.get $in_row))))
          (local.set $a5_lo (i32x4.add (local.get $a5_lo) (i32x4.mul (local.get $s) (local.get $w2_lo))))
          (local.set $a5_hi (i32x4.add (local.get $a5_hi) (i32x4.mul (local.get $s) (local.get $w2_hi))))
          (local.set $a6_lo (i32x4.add (local.get $a6_lo) (i32x4.mul (local.get $s) (local.get $w1_lo))))
          (local.set $a6_hi (i32x4.add (local.get $a6_hi) (i32x4.mul (local.get $s) (local.get $w1_hi))))
          (local.set $a7_lo (i32x4.add (local.get $a7_lo) (i32x4.mul (local.get $s) (local.get $w0_lo))))
          (local.set $a7_hi (i32x4.add (local.get $a7_hi) (i32x4.mul (local.get $s) (local.get $w0_hi))))
          ;; ix = 7 -> a6(w2), a7(w1)
          (local.set $s (i32x4.splat (i32.load8_u offset=56 (local.get $in_row))))
          (local.set $a6_lo (i32x4.add (local.get $a6_lo) (i32x4.mul (local.get $s) (local.get $w2_lo))))
          (local.set $a6_hi (i32x4.add (local.get $a6_hi) (i32x4.mul (local.get $s) (local.get $w2_hi))))
          (local.set $a7_lo (i32x4.add (local.get $a7_lo) (i32x4.mul (local.get $s) (local.get $w1_lo))))
          (local.set $a7_hi (i32x4.add (local.get $a7_hi) (i32x4.mul (local.get $s) (local.get $w1_hi))))

          (local.set $in_row (i32.add (local.get $in_row) (i32.const 1)))
          (local.set $wp (i32.add (local.get $wp) (i32.const 96)))
          (local.set $ic (i32.add (local.get $ic) (i32.const 1)))
          (br_if $l_ic (i32.lt_u (local.get $ic) (i32.const 8)))
        )

        (local.set $ky (i32.add (local.get $ky) (i32.const 1)))
        (br_if $l_ky (i32.lt_u (local.get $ky) (local.get $ky_end)))
      )

      ;; Add residual skip (4 x 16-byte loads for 8 pixels), clamp [0, 127], fold into gap_sum
      (local.set $v_zero (v128.const i16x8 0 0 0 0 0 0 0 0))
      (local.set $v_127 (v128.const i16x8 127 127 127 127 127 127 127 127))

      (local.set $sk2 (v128.load offset=0 (local.get $skrow)))
      (local.set $s (i16x8.extend_low_i8x16_s (local.get $sk2)))
      (local.set $gap_sum (i16x8.add (local.get $gap_sum)
        (i16x8.min_s (i16x8.max_s
          (i16x8.narrow_i32x4_s
            (i32x4.add (i32x4.shr_s (local.get $a0_lo) (i32.const 8)) (i32x4.extend_low_i16x8_s (local.get $s)))
            (i32x4.add (i32x4.shr_s (local.get $a0_hi) (i32.const 8)) (i32x4.extend_high_i16x8_s (local.get $s))))
          (local.get $v_zero)) (local.get $v_127))))
      (local.set $s (i16x8.extend_high_i8x16_s (local.get $sk2)))
      (local.set $gap_sum (i16x8.add (local.get $gap_sum)
        (i16x8.min_s (i16x8.max_s
          (i16x8.narrow_i32x4_s
            (i32x4.add (i32x4.shr_s (local.get $a1_lo) (i32.const 8)) (i32x4.extend_low_i16x8_s (local.get $s)))
            (i32x4.add (i32x4.shr_s (local.get $a1_hi) (i32.const 8)) (i32x4.extend_high_i16x8_s (local.get $s))))
          (local.get $v_zero)) (local.get $v_127))))

      (local.set $sk2 (v128.load offset=16 (local.get $skrow)))
      (local.set $s (i16x8.extend_low_i8x16_s (local.get $sk2)))
      (local.set $gap_sum (i16x8.add (local.get $gap_sum)
        (i16x8.min_s (i16x8.max_s
          (i16x8.narrow_i32x4_s
            (i32x4.add (i32x4.shr_s (local.get $a2_lo) (i32.const 8)) (i32x4.extend_low_i16x8_s (local.get $s)))
            (i32x4.add (i32x4.shr_s (local.get $a2_hi) (i32.const 8)) (i32x4.extend_high_i16x8_s (local.get $s))))
          (local.get $v_zero)) (local.get $v_127))))
      (local.set $s (i16x8.extend_high_i8x16_s (local.get $sk2)))
      (local.set $gap_sum (i16x8.add (local.get $gap_sum)
        (i16x8.min_s (i16x8.max_s
          (i16x8.narrow_i32x4_s
            (i32x4.add (i32x4.shr_s (local.get $a3_lo) (i32.const 8)) (i32x4.extend_low_i16x8_s (local.get $s)))
            (i32x4.add (i32x4.shr_s (local.get $a3_hi) (i32.const 8)) (i32x4.extend_high_i16x8_s (local.get $s))))
          (local.get $v_zero)) (local.get $v_127))))

      (local.set $sk2 (v128.load offset=32 (local.get $skrow)))
      (local.set $s (i16x8.extend_low_i8x16_s (local.get $sk2)))
      (local.set $gap_sum (i16x8.add (local.get $gap_sum)
        (i16x8.min_s (i16x8.max_s
          (i16x8.narrow_i32x4_s
            (i32x4.add (i32x4.shr_s (local.get $a4_lo) (i32.const 8)) (i32x4.extend_low_i16x8_s (local.get $s)))
            (i32x4.add (i32x4.shr_s (local.get $a4_hi) (i32.const 8)) (i32x4.extend_high_i16x8_s (local.get $s))))
          (local.get $v_zero)) (local.get $v_127))))
      (local.set $s (i16x8.extend_high_i8x16_s (local.get $sk2)))
      (local.set $gap_sum (i16x8.add (local.get $gap_sum)
        (i16x8.min_s (i16x8.max_s
          (i16x8.narrow_i32x4_s
            (i32x4.add (i32x4.shr_s (local.get $a5_lo) (i32.const 8)) (i32x4.extend_low_i16x8_s (local.get $s)))
            (i32x4.add (i32x4.shr_s (local.get $a5_hi) (i32.const 8)) (i32x4.extend_high_i16x8_s (local.get $s))))
          (local.get $v_zero)) (local.get $v_127))))

      (local.set $sk2 (v128.load offset=48 (local.get $skrow)))
      (local.set $s (i16x8.extend_low_i8x16_s (local.get $sk2)))
      (local.set $gap_sum (i16x8.add (local.get $gap_sum)
        (i16x8.min_s (i16x8.max_s
          (i16x8.narrow_i32x4_s
            (i32x4.add (i32x4.shr_s (local.get $a6_lo) (i32.const 8)) (i32x4.extend_low_i16x8_s (local.get $s)))
            (i32x4.add (i32x4.shr_s (local.get $a6_hi) (i32.const 8)) (i32x4.extend_high_i16x8_s (local.get $s))))
          (local.get $v_zero)) (local.get $v_127))))
      (local.set $s (i16x8.extend_high_i8x16_s (local.get $sk2)))
      (local.set $gap_sum (i16x8.add (local.get $gap_sum)
        (i16x8.min_s (i16x8.max_s
          (i16x8.narrow_i32x4_s
            (i32x4.add (i32x4.shr_s (local.get $a7_lo) (i32.const 8)) (i32x4.extend_low_i16x8_s (local.get $s)))
            (i32x4.add (i32x4.shr_s (local.get $a7_hi) (i32.const 8)) (i32x4.extend_high_i16x8_s (local.get $s))))
          (local.get $v_zero)) (local.get $v_127))))

      (local.set $skrow (i32.add (local.get $skrow) (i32.const 64)))
      (local.set $oy (i32.add (local.get $oy) (i32.const 1)))
      (br_if $l_oy (i32.lt_u (local.get $oy) (i32.const 8)))
    )

    ;; Return GAP average: gap_sum >> 6 (8 x i16 in [0, 127])
    (i16x8.shr_s (local.get $gap_sum) (i32.const 6))
  )

  ;; ---------------------------------------------------------------------------
  ;; Helper: fold 4-byte LE i32 logit into FNV-1a digest
  ;; ---------------------------------------------------------------------------
  (func $fnv1a_i32 (param $h i32) (param $v i32) (result i32)
    (local.set $h (i32.mul (i32.xor (local.get $h) (i32.and (local.get $v) (i32.const 0xff))) (i32.const 0x01000193)))
    (local.set $h (i32.mul (i32.xor (local.get $h) (i32.and (i32.shr_u (local.get $v) (i32.const 8)) (i32.const 0xff))) (i32.const 0x01000193)))
    (local.set $h (i32.mul (i32.xor (local.get $h) (i32.and (i32.shr_u (local.get $v) (i32.const 16)) (i32.const 0xff))) (i32.const 0x01000193)))
    (i32.mul (i32.xor (local.get $h) (i32.shr_u (local.get $v) (i32.const 24))) (i32.const 0x01000193)))

  ;; ---------------------------------------------------------------------------
  ;; Main exported entrypoint: int8_resnet_infer(num_images) -> FNV-1a digest
  ;; ---------------------------------------------------------------------------
  (func (export "int8_resnet_infer") (param $num_images i32) (result i32)
    (local $img i32) (local $oc i32) (local $acc i32)
    (local $best_class i32) (local $best_logit i32)
    (local $logit_base i32) (local $digest i32) (local $cnt_addr i32)
    (local $gap_vec v128)
    (local $d0 v128) (local $d1 v128) (local $d2 v128) (local $d3 v128)
    (local $s01 v128) (local $s23 v128)
    (local $db03 v128) (local $db47 v128) (local $db8 i32) (local $db9 i32)
    (local $l03 v128) (local $l47 v128)

    ;; Clamp num_images to MAX_IMAGES (200)
    (if (i32.gt_u (local.get $num_images) (i32.const 200))
      (then (local.set $num_images (i32.const 200))))

    ;; Initialize result_buf header: digest=0, count=num_images, classCounts[0..9]=0
    (i32.store offset=0 (i32.const 0) (i32.const 0))
    (i32.store offset=4 (i32.const 0) (local.get $num_images))
    (v128.store offset=8 (i32.const 0) (v128.const i32x4 0 0 0 0))
    (v128.store offset=24 (i32.const 0) (v128.const i32x4 0 0 0 0))
    (i64.store offset=40 (i32.const 0) (i64.const 0))

    ;; Repack Conv1, Conv2a, Conv2b weights to [ky][ic][kx][oc] i32 ONCE per call
    (call $repack_conv_w (i32.const 8848) (i32.const 165632) (i32.const 3))
    (call $repack_conv_w (i32.const 9072) (i32.const 166496) (i32.const 8))
    (call $repack_conv_w (i32.const 9656) (i32.const 168800) (i32.const 8))

    ;; Pre-widen Dense weights (10 x 8 i8 -> 10 x i16x8 at 171104) & Dense biases ONCE
    (local.set $oc (i32.const 0))
    (loop $l_pack_dense
      (v128.store
        (i32.add (i32.const 171104) (i32.shl (local.get $oc) (i32.const 4)))
        (v128.load8x8_s (i32.add (i32.const 10240) (i32.shl (local.get $oc) (i32.const 3)))))
      (local.set $oc (i32.add (local.get $oc) (i32.const 1)))
      (br_if $l_pack_dense (i32.lt_u (local.get $oc) (i32.const 10)))
    )
    (local.set $d0 (v128.load8x8_s (i32.const 10320)))
    (local.set $db03 (i32x4.shl (i32x4.extend_low_i16x8_s (local.get $d0)) (i32.const 4)))
    (local.set $db47 (i32x4.shl (i32x4.extend_high_i16x8_s (local.get $d0)) (i32.const 4)))
    (local.set $db8 (i32.shl (i32.load8_s offset=8 (i32.const 10320)) (i32.const 4)))
    (local.set $db9 (i32.shl (i32.load8_s offset=9 (i32.const 10320)) (i32.const 4)))

    (local.set $digest (i32.const 0x811c9dc5))
    (local.set $img (i32.const 0))
    (local.set $logit_base (i32.const 848)) ;; (12 + 200) * 4

    (block $b_done
      (loop $l_img
        (br_if $b_done (i32.ge_u (local.get $img) (local.get $num_images)))

        ;; Conv1: 16x16x3 -> feat_a (10384)
        (call $conv1_3x3_s2_simd
          (i32.add (i32.const 12032) (i32.mul (local.get $img) (i32.const 768)))
          (i32.const 165632)
          (i32.const 9064)
          (i32.const 10384))

        ;; Conv2a: feat_a -> feat_b (10896)
        (call $conv2a_3x3_s1_simd
          (i32.const 10384)
          (i32.const 166496)
          (i32.const 9648)
          (i32.const 10896))

        ;; Conv2b + residual skip(feat_a) + fused GAP -> gap_vec (i16x8)
        (local.set $gap_vec
          (call $conv2b_skip_gap_simd
            (i32.const 10896)
            (i32.const 10384)
            (i32.const 168800)
            (i32.const 10232)))

        ;; Vectorized Dense (8 -> 10) via batched 4-class i32x4.dot_i16x8_s + 4x4 hsum
        ;; Classes 0..3
        (local.set $d0 (i32x4.dot_i16x8_s (local.get $gap_vec) (v128.load offset=0 (i32.const 171104))))
        (local.set $d1 (i32x4.dot_i16x8_s (local.get $gap_vec) (v128.load offset=16 (i32.const 171104))))
        (local.set $d2 (i32x4.dot_i16x8_s (local.get $gap_vec) (v128.load offset=32 (i32.const 171104))))
        (local.set $d3 (i32x4.dot_i16x8_s (local.get $gap_vec) (v128.load offset=48 (i32.const 171104))))
        (local.set $s01 (i32x4.add
          (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $d0) (local.get $d1))
          (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $d0) (local.get $d1))))
        (local.set $s23 (i32x4.add
          (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $d2) (local.get $d3))
          (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $d2) (local.get $d3))))
        (local.set $l03 (i32x4.add (local.get $db03) (i32x4.add
          (i8x16.shuffle 0 1 2 3 8 9 10 11 16 17 18 19 24 25 26 27 (local.get $s01) (local.get $s23))
          (i8x16.shuffle 4 5 6 7 12 13 14 15 20 21 22 23 28 29 30 31 (local.get $s01) (local.get $s23)))))
        (v128.store offset=0 (local.get $logit_base) (local.get $l03))

        ;; Classes 4..7
        (local.set $d0 (i32x4.dot_i16x8_s (local.get $gap_vec) (v128.load offset=64 (i32.const 171104))))
        (local.set $d1 (i32x4.dot_i16x8_s (local.get $gap_vec) (v128.load offset=80 (i32.const 171104))))
        (local.set $d2 (i32x4.dot_i16x8_s (local.get $gap_vec) (v128.load offset=96 (i32.const 171104))))
        (local.set $d3 (i32x4.dot_i16x8_s (local.get $gap_vec) (v128.load offset=112 (i32.const 171104))))
        (local.set $s01 (i32x4.add
          (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $d0) (local.get $d1))
          (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $d0) (local.get $d1))))
        (local.set $s23 (i32x4.add
          (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $d2) (local.get $d3))
          (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $d2) (local.get $d3))))
        (local.set $l47 (i32x4.add (local.get $db47) (i32x4.add
          (i8x16.shuffle 0 1 2 3 8 9 10 11 16 17 18 19 24 25 26 27 (local.get $s01) (local.get $s23))
          (i8x16.shuffle 4 5 6 7 12 13 14 15 20 21 22 23 28 29 30 31 (local.get $s01) (local.get $s23)))))
        (v128.store offset=16 (local.get $logit_base) (local.get $l47))

        ;; Classes 8..9
        (local.set $d0 (i32x4.dot_i16x8_s (local.get $gap_vec) (v128.load offset=128 (i32.const 171104))))
        (local.set $d1 (i32x4.dot_i16x8_s (local.get $gap_vec) (v128.load offset=144 (i32.const 171104))))
        (local.set $s01 (i32x4.add
          (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $d0) (local.get $d1))
          (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $d0) (local.get $d1))))
        (local.set $acc (i32.add (local.get $db8) (i32.add (i32x4.extract_lane 0 (local.get $s01)) (i32x4.extract_lane 1 (local.get $s01)))))
        (i32.store offset=32 (local.get $logit_base) (local.get $acc))
        (local.set $acc (i32.add (local.get $db9) (i32.add (i32x4.extract_lane 2 (local.get $s01)) (i32x4.extract_lane 3 (local.get $s01)))))
        (i32.store offset=36 (local.get $logit_base) (local.get $acc))

        ;; Argmax + FNV-1a digest over all 10 logits
        (local.set $best_class (i32.const 0))
        (local.set $best_logit (i32x4.extract_lane 0 (local.get $l03)))
        (local.set $digest (call $fnv1a_i32 (local.get $digest) (local.get $best_logit)))

        (local.set $acc (i32x4.extract_lane 1 (local.get $l03)))
        (local.set $digest (call $fnv1a_i32 (local.get $digest) (local.get $acc)))
        (if (i32.gt_s (local.get $acc) (local.get $best_logit)) (then (local.set $best_logit (local.get $acc)) (local.set $best_class (i32.const 1))))

        (local.set $acc (i32x4.extract_lane 2 (local.get $l03)))
        (local.set $digest (call $fnv1a_i32 (local.get $digest) (local.get $acc)))
        (if (i32.gt_s (local.get $acc) (local.get $best_logit)) (then (local.set $best_logit (local.get $acc)) (local.set $best_class (i32.const 2))))

        (local.set $acc (i32x4.extract_lane 3 (local.get $l03)))
        (local.set $digest (call $fnv1a_i32 (local.get $digest) (local.get $acc)))
        (if (i32.gt_s (local.get $acc) (local.get $best_logit)) (then (local.set $best_logit (local.get $acc)) (local.set $best_class (i32.const 3))))

        (local.set $acc (i32x4.extract_lane 0 (local.get $l47)))
        (local.set $digest (call $fnv1a_i32 (local.get $digest) (local.get $acc)))
        (if (i32.gt_s (local.get $acc) (local.get $best_logit)) (then (local.set $best_logit (local.get $acc)) (local.set $best_class (i32.const 4))))

        (local.set $acc (i32x4.extract_lane 1 (local.get $l47)))
        (local.set $digest (call $fnv1a_i32 (local.get $digest) (local.get $acc)))
        (if (i32.gt_s (local.get $acc) (local.get $best_logit)) (then (local.set $best_logit (local.get $acc)) (local.set $best_class (i32.const 5))))

        (local.set $acc (i32x4.extract_lane 2 (local.get $l47)))
        (local.set $digest (call $fnv1a_i32 (local.get $digest) (local.get $acc)))
        (if (i32.gt_s (local.get $acc) (local.get $best_logit)) (then (local.set $best_logit (local.get $acc)) (local.set $best_class (i32.const 6))))

        (local.set $acc (i32x4.extract_lane 3 (local.get $l47)))
        (local.set $digest (call $fnv1a_i32 (local.get $digest) (local.get $acc)))
        (if (i32.gt_s (local.get $acc) (local.get $best_logit)) (then (local.set $best_logit (local.get $acc)) (local.set $best_class (i32.const 7))))

        (local.set $acc (i32.load offset=32 (local.get $logit_base)))
        (local.set $digest (call $fnv1a_i32 (local.get $digest) (local.get $acc)))
        (if (i32.gt_s (local.get $acc) (local.get $best_logit)) (then (local.set $best_logit (local.get $acc)) (local.set $best_class (i32.const 8))))

        (local.set $acc (i32.load offset=36 (local.get $logit_base)))
        (local.set $digest (call $fnv1a_i32 (local.get $digest) (local.get $acc)))
        (if (i32.gt_s (local.get $acc) (local.get $best_logit)) (then (local.set $best_logit (local.get $acc)) (local.set $best_class (i32.const 9))))

        ;; result_buf[12 + img] = best_class; result_buf[2 + best_class] += 1
        (i32.store (i32.shl (i32.add (i32.const 12) (local.get $img)) (i32.const 2)) (local.get $best_class))
        (local.set $cnt_addr (i32.shl (i32.add (i32.const 2) (local.get $best_class)) (i32.const 2)))
        (i32.store (local.get $cnt_addr) (i32.add (i32.load (local.get $cnt_addr)) (i32.const 1)))

        (local.set $digest (i32.mul (i32.xor (local.get $digest) (local.get $best_class)) (i32.const 0x01000193)))

        (local.set $logit_base (i32.add (local.get $logit_base) (i32.const 40)))
        (local.set $img (i32.add (local.get $img) (i32.const 1)))
        (br $l_img)
      )
    )

    (i32.store (i32.const 0) (local.get $digest))
    (local.get $digest))
)
