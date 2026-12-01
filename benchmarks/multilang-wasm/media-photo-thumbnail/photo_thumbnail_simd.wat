;; media.photo-thumbnail.v1 - Hand-written Track B SIMD128 WAT kernel
;; Photo thumbnail pipeline (640x480 EXIF-6 -> 240x320 Lanczos-3 + unsharp + QOI)
;; 100% bit-identical to photo_thumbnail.wat and photo_thumbnail.c
;;
;; Linear Memory Layout (63 pages = 4,128,768 bytes, all buffers 16-byte aligned):
;;   0       .. 15      : RESULT_BUF  (4 x u32 = 16 bytes)
;;   16      .. 271     : QOI_INDEX   (64 x u32 = 256 bytes)
;;   272     .. 1229071 : INPUT_BUF   (640*480*4 = 1,228,800 bytes)
;;   1229072 .. 2457871 : ORIENT_BUF  (640*480*4 = 1,228,800 bytes)
;;   2457872 .. 3072271 : HORIZ_BUF   (320*480*4 = 614,400 bytes)
;;   3072272 .. 3379471 : VERT_BUF    (320*240*4 = 307,200 bytes)
;;   3379472 .. 3686671 : SHARP_BUF   (320*240*4 = 307,200 bytes)
;;   3686672 .. 4070703 : OUTPUT_BUF  (76800*5 + 32 = 384,032 bytes)

(module
  (memory (export "memory") 63)

  (func (export "get_input_ptr") (result i32)
    (i32.const 272))

  (func (export "get_output_ptr") (result i32)
    (i32.const 3686672))

  (func (export "get_result_ptr") (result i32)
    (i32.const 0))

  (func $clamp255 (param $v i32) (result i32)
    (if (i32.lt_s (local.get $v) (i32.const 0))
      (then (return (i32.const 0))))
    (if (i32.gt_s (local.get $v) (i32.const 255))
      (then (return (i32.const 255))))
    (local.get $v))

  ;; Stage 1: EXIF auto-orient (INPUT_BUF 272 -> ORIENT_BUF 1229072)
  ;; EXIF-6 uses cache-strip-mined 4x4 v128 SIMD128 transpose with forward destination writes.
  (func $stage_exif_orient (param $width i32) (param $height i32) (param $orient i32)
    (local $src_stride i32) (local $dst_stride i32)
    (local $src_stride2 i32) (local $src_stride3 i32) (local $src_stride4 i32)
    (local $dst_stride2 i32) (local $dst_stride3 i32) (local $dst_stride4 i32)
    (local $bx i32) (local $bx_end i32) (local $sx i32) (local $sy i32)
    (local $dx i32) (local $ow i32) (local $src_row i32)
    (local $s_base i32) (local $d_base i32) (local $s_p i32) (local $d_p i32)
    (local $total i32) (local $s_end i32)
    (local $r0 v128) (local $r1 v128) (local $r2 v128) (local $r3 v128)
    (local $t0 v128) (local $t1 v128) (local $t2 v128) (local $t3 v128)

    (if (i32.eq (local.get $orient) (i32.const 6))
      (then
        (if (i32.eqz (i32.and (i32.or (local.get $width) (local.get $height)) (i32.const 3)))
          (then
            (local.set $src_stride (i32.shl (local.get $width) (i32.const 2)))
            (local.set $dst_stride (i32.shl (local.get $height) (i32.const 2)))
            (local.set $src_stride2 (i32.shl (local.get $src_stride) (i32.const 1)))
            (local.set $src_stride3 (i32.add (local.get $src_stride2) (local.get $src_stride)))
            (local.set $src_stride4 (i32.shl (local.get $src_stride) (i32.const 2)))
            (local.set $dst_stride2 (i32.shl (local.get $dst_stride) (i32.const 1)))
            (local.set $dst_stride3 (i32.add (local.get $dst_stride2) (local.get $dst_stride)))
            (local.set $dst_stride4 (i32.shl (local.get $dst_stride) (i32.const 2)))

            ;; Strip-mine bx in 16-pixel (64-byte) strips so destination writes stay hot in L1D
            ;; and sweep sy downward so destination dx sweeps sequentially forward.
            (local.set $bx (i32.const 0))
            (loop $l_bx
              (local.set $bx_end (i32.add (local.get $bx) (i32.const 16)))
              (if (i32.gt_u (local.get $bx_end) (local.get $width))
                (then (local.set $bx_end (local.get $width))))

              (local.set $sy (i32.sub (local.get $height) (i32.const 4)))
              (local.set $s_base
                (i32.add (i32.const 272)
                  (i32.add (i32.mul (local.get $sy) (local.get $src_stride))
                           (i32.shl (local.get $bx) (i32.const 2)))))
              (local.set $d_base
                (i32.add (i32.const 1229072)
                  (i32.mul (local.get $bx) (local.get $dst_stride))))

              (loop $l_sy
                (local.set $s_p (local.get $s_base))
                (local.set $d_p (local.get $d_base))
                (local.set $sx (local.get $bx))
                (loop $l_sx
                  (local.set $r0 (v128.load align=16 (local.get $s_p)))
                  (local.set $r1 (v128.load align=16 (i32.add (local.get $s_p) (local.get $src_stride))))
                  (local.set $r2 (v128.load align=16 (i32.add (local.get $s_p) (local.get $src_stride2))))
                  (local.set $r3 (v128.load align=16 (i32.add (local.get $s_p) (local.get $src_stride3))))

                  (local.set $t0 (i8x16.shuffle 0 1 2 3 16 17 18 19 4 5 6 7 20 21 22 23 (local.get $r3) (local.get $r2)))
                  (local.set $t1 (i8x16.shuffle 0 1 2 3 16 17 18 19 4 5 6 7 20 21 22 23 (local.get $r1) (local.get $r0)))
                  (local.set $t2 (i8x16.shuffle 8 9 10 11 24 25 26 27 12 13 14 15 28 29 30 31 (local.get $r3) (local.get $r2)))
                  (local.set $t3 (i8x16.shuffle 8 9 10 11 24 25 26 27 12 13 14 15 28 29 30 31 (local.get $r1) (local.get $r0)))

                  (v128.store align=16 (local.get $d_p)
                    (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $t0) (local.get $t1)))
                  (v128.store align=16 (i32.add (local.get $d_p) (local.get $dst_stride))
                    (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $t0) (local.get $t1)))
                  (v128.store align=16 (i32.add (local.get $d_p) (local.get $dst_stride2))
                    (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $t2) (local.get $t3)))
                  (v128.store align=16 (i32.add (local.get $d_p) (local.get $dst_stride3))
                    (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $t2) (local.get $t3)))

                  (local.set $s_p (i32.add (local.get $s_p) (i32.const 16)))
                  (local.set $d_p (i32.add (local.get $d_p) (local.get $dst_stride4)))
                  (local.set $sx (i32.add (local.get $sx) (i32.const 4)))
                  (br_if $l_sx (i32.lt_u (local.get $sx) (local.get $bx_end)))
                )

                (local.set $s_base (i32.sub (local.get $s_base) (local.get $src_stride4)))
                (local.set $d_base (i32.add (local.get $d_base) (i32.const 16)))
                (local.set $sy (i32.sub (local.get $sy) (i32.const 4)))
                (br_if $l_sy (i32.ge_s (local.get $sy) (i32.const 0)))
              )

              (local.set $bx (local.get $bx_end))
              (br_if $l_bx (i32.lt_u (local.get $bx) (local.get $width)))
            )
            (return)
          ))

        ;; Scalar fallback for orient == 6 when width or height not divisible by 4
        (local.set $ow (local.get $height))
        (local.set $sy (i32.const 0))
        (loop $l_sy6
          (local.set $dx (i32.sub (i32.sub (local.get $height) (i32.const 1)) (local.get $sy)))
          (local.set $src_row (i32.mul (local.get $sy) (local.get $width)))
          (local.set $sx (i32.const 0))
          (loop $l_sx6
            (i32.store
              (i32.add (i32.const 1229072)
                (i32.shl (i32.add (i32.mul (local.get $sx) (local.get $ow)) (local.get $dx)) (i32.const 2)))
              (i32.load
                (i32.add (i32.const 272)
                  (i32.shl (i32.add (local.get $src_row) (local.get $sx)) (i32.const 2)))))
            (local.set $sx (i32.add (local.get $sx) (i32.const 1)))
            (br_if $l_sx6 (i32.lt_u (local.get $sx) (local.get $width)))
          )
          (local.set $sy (i32.add (local.get $sy) (i32.const 1)))
          (br_if $l_sy6 (i32.lt_u (local.get $sy) (local.get $height)))
        )
        (return)
      ))

    (if (i32.eq (local.get $orient) (i32.const 8))
      (then
        (local.set $ow (local.get $height))
        (local.set $sy (i32.const 0))
        (loop $l_sy8
          (local.set $src_row (i32.mul (local.get $sy) (local.get $width)))
          (local.set $sx (i32.const 0))
          (loop $l_sx8
            (i32.store
              (i32.add (i32.const 1229072)
                (i32.shl
                  (i32.add
                    (i32.mul (i32.sub (i32.sub (local.get $width) (i32.const 1)) (local.get $sx)) (local.get $ow))
                    (local.get $sy))
                  (i32.const 2)))
              (i32.load
                (i32.add (i32.const 272)
                  (i32.shl (i32.add (local.get $src_row) (local.get $sx)) (i32.const 2)))))
            (local.set $sx (i32.add (local.get $sx) (i32.const 1)))
            (br_if $l_sx8 (i32.lt_u (local.get $sx) (local.get $width)))
          )
          (local.set $sy (i32.add (local.get $sy) (i32.const 1)))
          (br_if $l_sy8 (i32.lt_u (local.get $sy) (local.get $height)))
        )
        (return)
      ))

    (local.set $total (i32.mul (local.get $width) (local.get $height)))
    (if (i32.eq (local.get $orient) (i32.const 3))
      (then
        ;; 180-deg flip using SIMD128 4-pixel reverse (total always divisible by 4 since w,h even)
        (local.set $s_p (i32.const 272))
        (local.set $s_end (i32.add (i32.const 272) (i32.shl (local.get $total) (i32.const 2))))
        (local.set $d_p (i32.sub (i32.add (i32.const 1229072) (i32.shl (local.get $total) (i32.const 2))) (i32.const 16)))
        (loop $l_o3_simd
          (local.set $r0 (v128.load align=16 (local.get $s_p)))
          (v128.store align=16 (local.get $d_p)
            (i8x16.shuffle 12 13 14 15 8 9 10 11 4 5 6 7 0 1 2 3 (local.get $r0) (local.get $r0)))
          (local.set $s_p (i32.add (local.get $s_p) (i32.const 16)))
          (local.set $d_p (i32.sub (local.get $d_p) (i32.const 16)))
          (br_if $l_o3_simd (i32.lt_u (local.get $s_p) (local.get $s_end)))
        )
      )
      (else
        ;; Identity copy via SIMD128 16-byte copy (total always divisible by 4 since w,h even)
        (local.set $s_p (i32.const 272))
        (local.set $s_end (i32.add (i32.const 272) (i32.shl (local.get $total) (i32.const 2))))
        (local.set $d_p (i32.const 1229072))
        (loop $l_o1_simd
          (v128.store align=16 (local.get $d_p) (v128.load align=16 (local.get $s_p)))
          (local.set $s_p (i32.add (local.get $s_p) (i32.const 16)))
          (local.set $d_p (i32.add (local.get $d_p) (i32.const 16)))
          (br_if $l_o1_simd (i32.lt_u (local.get $s_p) (local.get $s_end)))
        )
      )))

  ;; Stage 2a: Horizontal Q12 6-tap Lanczos-3 (ORIENT_BUF 1229072 -> HORIZ_BUF 2457872)
  ;; Processes 4 output RGBA pixels (16 bytes) per SIMD128 interior iteration using
  ;; sliding 2-load deinterleave shuffles and linear smlal-fusable extmul chains,
  ;; plus SIMD128 border and tail paths.
  (func $stage_lanczos3_horiz (param $ow i32) (param $oh i32) (param $tw i32)
    (local $src_stride i32) (local $dst_stride i32)
    (local $y i32) (local $x i32) (local $tw_m1 i32) (local $x_vec_end i32)
    (local $s_row i32) (local $d_row i32) (local $s_ptr i32) (local $d_ptr i32)
    (local $v_w0 v128) (local $v_w1 v128) (local $v_w2 v128) (local $v_w01 v128) (local $v_bias v128)
    (local $vA v128) (local $vB v128) (local $vC v128)
    (local $b0 v128) (local $b1 v128) (local $b2 v128) (local $b3 v128) (local $b4 v128) (local $b5 v128)
    (local $s05 v128) (local $s14 v128) (local $s23 v128)
    (local $q0 v128) (local $q1 v128) (local $lo16 v128) (local $hi16 v128)
    (local $u01 v128) (local $u23 v128) (local $u45 v128) (local $u33 v128)

    (local.set $src_stride (i32.shl (local.get $ow) (i32.const 2)))
    (local.set $dst_stride (i32.shl (local.get $tw) (i32.const 2)))
    (local.set $tw_m1 (i32.sub (local.get $tw) (i32.const 1)))
    (local.set $x_vec_end (i32.sub (local.get $tw) (i32.const 4)))

    (local.set $v_w0 (v128.const i16x8 100 100 100 100 100 100 100 100))
    (local.set $v_w1 (v128.const i16x8 -557 -557 -557 -557 -557 -557 -557 -557))
    (local.set $v_w2 (v128.const i16x8 2505 2505 2505 2505 2505 2505 2505 2505))
    (local.set $v_w01 (v128.const i16x8 100 100 100 100 -557 -557 -557 -557))
    (local.set $v_bias (v128.const i32x4 2048 2048 2048 2048))

    (local.set $s_row (i32.const 1229072))
    (local.set $d_row (i32.const 2457872))
    (local.set $y (i32.const 0))

    (loop $l_y
      ;; Border x = 0: taps [p0, p0, p0, p1, p2, p3]; also primes vA for interior loop
      (local.set $vA (v128.load align=4 (local.get $s_row)))
      (local.set $u01 (i16x8.extend_low_i8x16_u (local.get $vA)))
      (local.set $u23 (i16x8.extend_high_i8x16_u (local.get $vA)))
      (local.set $s05
        (i16x8.add
          (i8x16.shuffle 0 1 2 3 4 5 6 7 0 1 2 3 4 5 6 7 (local.get $u01) (local.get $u01))
          (i8x16.shuffle 8 9 10 11 12 13 14 15 0 1 2 3 4 5 6 7 (local.get $u23) (local.get $u23))))
      (local.set $s23
        (i16x8.add
          (local.get $u01)
          (i8x16.shuffle 8 9 10 11 12 13 14 15 0 1 2 3 4 5 6 7 (local.get $u01) (local.get $u01))))
      (local.set $q0
        (i32x4.shr_s
          (i32x4.add
            (i32x4.add
              (i32x4.add
                (local.get $v_bias)
                (i32x4.extmul_low_i16x8_s (local.get $s05) (local.get $v_w01)))
              (i32x4.extmul_high_i16x8_s (local.get $s05) (local.get $v_w01)))
            (i32x4.extmul_low_i16x8_s (local.get $s23) (local.get $v_w2)))
          (i32.const 12)))
      (local.set $lo16 (i16x8.narrow_i32x4_s (local.get $q0) (local.get $q0)))
      (v128.store32_lane align=4 0 (local.get $d_row)
        (i8x16.narrow_i16x8_u (local.get $lo16) (local.get $lo16)))

      (local.set $x (i32.const 1))
      (local.set $s_ptr (local.get $s_row))
      (local.set $d_ptr (i32.add (local.get $d_row) (i32.const 4)))

      ;; Interior 4-pixel SIMD128 loop: x = 1 .. tw - 5 (step 4)
      (if (i32.lt_s (local.get $x) (local.get $x_vec_end))
        (then
          (loop $l_x4
            (local.set $vB (v128.load offset=16 align=4 (local.get $s_ptr)))
            (local.set $vC (v128.load offset=32 align=4 (local.get $s_ptr)))

            (local.set $b0 (i8x16.shuffle 0 1 2 3 8 9 10 11 16 17 18 19 24 25 26 27 (local.get $vA) (local.get $vB)))
            (local.set $b1 (i8x16.shuffle 4 5 6 7 12 13 14 15 20 21 22 23 28 29 30 31 (local.get $vA) (local.get $vB)))
            (local.set $b4 (i8x16.shuffle 0 1 2 3 8 9 10 11 16 17 18 19 24 25 26 27 (local.get $vB) (local.get $vC)))
            (local.set $b5 (i8x16.shuffle 4 5 6 7 12 13 14 15 20 21 22 23 28 29 30 31 (local.get $vB) (local.get $vC)))
            (local.set $b2 (i8x16.shuffle 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 (local.get $b0) (local.get $vC)))
            (local.set $b3 (i8x16.shuffle 4 5 6 7 8 9 10 11 12 13 14 15 20 21 22 23 (local.get $b1) (local.get $vC)))
            (local.set $vA (local.get $vC))

            ;; Low 2 pixels (8 bytes)
            (local.set $s05 (i16x8.add (i16x8.extend_low_i8x16_u (local.get $b0)) (i16x8.extend_low_i8x16_u (local.get $b5))))
            (local.set $s14 (i16x8.add (i16x8.extend_low_i8x16_u (local.get $b1)) (i16x8.extend_low_i8x16_u (local.get $b4))))
            (local.set $s23 (i16x8.add (i16x8.extend_low_i8x16_u (local.get $b2)) (i16x8.extend_low_i8x16_u (local.get $b3))))
            (local.set $q0
              (i32x4.shr_s
                (i32x4.add
                  (i32x4.add
                    (i32x4.add
                      (local.get $v_bias)
                      (i32x4.extmul_low_i16x8_s (local.get $s05) (local.get $v_w0)))
                    (i32x4.extmul_low_i16x8_s (local.get $s14) (local.get $v_w1)))
                  (i32x4.extmul_low_i16x8_s (local.get $s23) (local.get $v_w2)))
                (i32.const 12)))
            (local.set $q1
              (i32x4.shr_s
                (i32x4.add
                  (i32x4.add
                    (i32x4.add
                      (local.get $v_bias)
                      (i32x4.extmul_high_i16x8_s (local.get $s05) (local.get $v_w0)))
                    (i32x4.extmul_high_i16x8_s (local.get $s14) (local.get $v_w1)))
                  (i32x4.extmul_high_i16x8_s (local.get $s23) (local.get $v_w2)))
                (i32.const 12)))
            (local.set $lo16 (i16x8.narrow_i32x4_s (local.get $q0) (local.get $q1)))

            ;; High 2 pixels (8 bytes)
            (local.set $s05 (i16x8.add (i16x8.extend_high_i8x16_u (local.get $b0)) (i16x8.extend_high_i8x16_u (local.get $b5))))
            (local.set $s14 (i16x8.add (i16x8.extend_high_i8x16_u (local.get $b1)) (i16x8.extend_high_i8x16_u (local.get $b4))))
            (local.set $s23 (i16x8.add (i16x8.extend_high_i8x16_u (local.get $b2)) (i16x8.extend_high_i8x16_u (local.get $b3))))
            (local.set $q0
              (i32x4.shr_s
                (i32x4.add
                  (i32x4.add
                    (i32x4.add
                      (local.get $v_bias)
                      (i32x4.extmul_low_i16x8_s (local.get $s05) (local.get $v_w0)))
                    (i32x4.extmul_low_i16x8_s (local.get $s14) (local.get $v_w1)))
                  (i32x4.extmul_low_i16x8_s (local.get $s23) (local.get $v_w2)))
                (i32.const 12)))
            (local.set $q1
              (i32x4.shr_s
                (i32x4.add
                  (i32x4.add
                    (i32x4.add
                      (local.get $v_bias)
                      (i32x4.extmul_high_i16x8_s (local.get $s05) (local.get $v_w0)))
                    (i32x4.extmul_high_i16x8_s (local.get $s14) (local.get $v_w1)))
                  (i32x4.extmul_high_i16x8_s (local.get $s23) (local.get $v_w2)))
                (i32.const 12)))
            (local.set $hi16 (i16x8.narrow_i32x4_s (local.get $q0) (local.get $q1)))

            (v128.store align=4 (local.get $d_ptr) (i8x16.narrow_i16x8_u (local.get $lo16) (local.get $hi16)))

            (local.set $s_ptr (i32.add (local.get $s_ptr) (i32.const 32)))
            (local.set $d_ptr (i32.add (local.get $d_ptr) (i32.const 16)))
            (local.set $x (i32.add (local.get $x) (i32.const 4)))
            (br_if $l_x4 (i32.lt_s (local.get $x) (local.get $x_vec_end)))
          )
        ))

      ;; Remaining interior pixels (0..3 pixels): 4-channel SIMD128
      (if (i32.lt_u (local.get $x) (local.get $tw_m1))
        (then
          (loop $l_x1
            (local.set $vB (v128.load align=4 (local.get $s_ptr)))
            (local.set $vC (v128.load64_zero offset=16 align=4 (local.get $s_ptr)))
            (local.set $u01 (i16x8.extend_low_i8x16_u (local.get $vB)))
            (local.set $u23 (i16x8.extend_high_i8x16_u (local.get $vB)))
            (local.set $u45 (i16x8.extend_low_i8x16_u (local.get $vC)))
            (local.set $s05
              (i16x8.add (local.get $u01)
                (i8x16.shuffle 8 9 10 11 12 13 14 15 0 1 2 3 4 5 6 7 (local.get $u45) (local.get $u45))))
            (local.set $s23
              (i16x8.add (local.get $u23)
                (i8x16.shuffle 8 9 10 11 12 13 14 15 0 1 2 3 4 5 6 7 (local.get $u23) (local.get $u23))))
            (local.set $q0
              (i32x4.shr_s
                (i32x4.add
                  (i32x4.add
                    (i32x4.add
                      (local.get $v_bias)
                      (i32x4.extmul_low_i16x8_s (local.get $s05) (local.get $v_w01)))
                    (i32x4.extmul_high_i16x8_s (local.get $s05) (local.get $v_w01)))
                  (i32x4.extmul_low_i16x8_s (local.get $s23) (local.get $v_w2)))
                (i32.const 12)))
            (local.set $lo16 (i16x8.narrow_i32x4_s (local.get $q0) (local.get $q0)))
            (v128.store32_lane align=4 0 (local.get $d_ptr)
              (i8x16.narrow_i16x8_u (local.get $lo16) (local.get $lo16)))

            (local.set $s_ptr (i32.add (local.get $s_ptr) (i32.const 8)))
            (local.set $d_ptr (i32.add (local.get $d_ptr) (i32.const 4)))
            (local.set $x (i32.add (local.get $x) (i32.const 1)))
            (br_if $l_x1 (i32.lt_u (local.get $x) (local.get $tw_m1)))
          )
        ))

      ;; Border x = tw - 1: taps [ow-4, ow-3, ow-2, ow-1, ow-1, ow-1]
      (local.set $vB (v128.load align=4 (local.get $s_ptr)))
      (local.set $u01 (i16x8.extend_low_i8x16_u (local.get $vB)))
      (local.set $u23 (i16x8.extend_high_i8x16_u (local.get $vB)))
      (local.set $u33 (i8x16.shuffle 8 9 10 11 12 13 14 15 8 9 10 11 12 13 14 15 (local.get $u23) (local.get $u23)))
      (local.set $s05 (i16x8.add (local.get $u01) (local.get $u33)))
      (local.set $s23 (i16x8.add (local.get $u23) (local.get $u33)))
      (local.set $q0
        (i32x4.shr_s
          (i32x4.add
            (i32x4.add
              (i32x4.add
                (local.get $v_bias)
                (i32x4.extmul_low_i16x8_s (local.get $s05) (local.get $v_w01)))
              (i32x4.extmul_high_i16x8_s (local.get $s05) (local.get $v_w01)))
            (i32x4.extmul_low_i16x8_s (local.get $s23) (local.get $v_w2)))
          (i32.const 12)))
      (local.set $lo16 (i16x8.narrow_i32x4_s (local.get $q0) (local.get $q0)))
      (v128.store32_lane align=4 0 (local.get $d_ptr)
        (i8x16.narrow_i16x8_u (local.get $lo16) (local.get $lo16)))

      (local.set $s_row (i32.add (local.get $s_row) (local.get $src_stride)))
      (local.set $d_row (i32.add (local.get $d_row) (local.get $dst_stride)))
      (local.set $y (i32.add (local.get $y) (i32.const 1)))
      (br_if $l_y (i32.lt_u (local.get $y) (local.get $oh)))
    ))

  ;; Stage 2b: Vertical Q12 6-tap Lanczos-3 (HORIZ_BUF 2457872 -> VERT_BUF 3072272)
  ;; Processes 16 bytes (4 RGBA pixels) per SIMD128 iteration with linear smlal-fusable extmul chains.
  (func $stage_lanczos3_vert (param $tw i32) (param $oh i32) (param $th i32)
    (local $stride i32) (local $oh_m1 i32) (local $vec_end i32)
    (local $y i32) (local $i i32) (local $base i32)
    (local $y0 i32) (local $y1 i32) (local $y2 i32) (local $y3 i32) (local $y4 i32) (local $y5 i32)
    (local $r0 i32) (local $r1 i32) (local $r2 i32) (local $r3 i32) (local $r4 i32) (local $r5 i32)
    (local $dst i32) (local $sum i32)
    (local $v_w0 v128) (local $v_w1 v128) (local $v_w2 v128) (local $v_bias v128)
    (local $b0 v128) (local $b1 v128) (local $b2 v128) (local $b3 v128) (local $b4 v128) (local $b5 v128)
    (local $s05 v128) (local $s14 v128) (local $s23 v128)
    (local $q0 v128) (local $q1 v128) (local $lo16 v128) (local $hi16 v128)

    (local.set $stride (i32.shl (local.get $tw) (i32.const 2)))
    (local.set $oh_m1 (i32.sub (local.get $oh) (i32.const 1)))
    (local.set $vec_end (i32.and (local.get $stride) (i32.const -16)))

    (local.set $v_w0 (v128.const i16x8 100 100 100 100 100 100 100 100))
    (local.set $v_w1 (v128.const i16x8 -557 -557 -557 -557 -557 -557 -557 -557))
    (local.set $v_w2 (v128.const i16x8 2505 2505 2505 2505 2505 2505 2505 2505))
    (local.set $v_bias (v128.const i32x4 2048 2048 2048 2048))

    (local.set $dst (i32.const 3072272))
    (local.set $y (i32.const 0))
    (loop $l_y
      (local.set $base (i32.shl (local.get $y) (i32.const 1)))
      (local.set $y0 (i32.sub (local.get $base) (i32.const 2)))
      (if (i32.lt_s (local.get $y0) (i32.const 0)) (then (local.set $y0 (i32.const 0))))
      (local.set $y1 (i32.sub (local.get $base) (i32.const 1)))
      (if (i32.lt_s (local.get $y1) (i32.const 0)) (then (local.set $y1 (i32.const 0))))
      (local.set $y2 (local.get $base))
      (local.set $y3 (i32.add (local.get $base) (i32.const 1)))
      (local.set $y4 (i32.add (local.get $base) (i32.const 2)))
      (if (i32.ge_s (local.get $y4) (local.get $oh)) (then (local.set $y4 (local.get $oh_m1))))
      (local.set $y5 (i32.add (local.get $base) (i32.const 3)))
      (if (i32.ge_s (local.get $y5) (local.get $oh)) (then (local.set $y5 (local.get $oh_m1))))

      (local.set $r0 (i32.add (i32.const 2457872) (i32.mul (local.get $y0) (local.get $stride))))
      (local.set $r1 (i32.add (i32.const 2457872) (i32.mul (local.get $y1) (local.get $stride))))
      (local.set $r2 (i32.add (i32.const 2457872) (i32.mul (local.get $y2) (local.get $stride))))
      (local.set $r3 (i32.add (i32.const 2457872) (i32.mul (local.get $y3) (local.get $stride))))
      (local.set $r4 (i32.add (i32.const 2457872) (i32.mul (local.get $y4) (local.get $stride))))
      (local.set $r5 (i32.add (i32.const 2457872) (i32.mul (local.get $y5) (local.get $stride))))

      (local.set $i (i32.const 0))
      (if (local.get $vec_end)
        (then
          (loop $l_vec
            (local.set $b0 (v128.load align=4 (i32.add (local.get $r0) (local.get $i))))
            (local.set $b1 (v128.load align=4 (i32.add (local.get $r1) (local.get $i))))
            (local.set $b2 (v128.load align=4 (i32.add (local.get $r2) (local.get $i))))
            (local.set $b3 (v128.load align=4 (i32.add (local.get $r3) (local.get $i))))
            (local.set $b4 (v128.load align=4 (i32.add (local.get $r4) (local.get $i))))
            (local.set $b5 (v128.load align=4 (i32.add (local.get $r5) (local.get $i))))

            (local.set $s05 (i16x8.add (i16x8.extend_low_i8x16_u (local.get $b0)) (i16x8.extend_low_i8x16_u (local.get $b5))))
            (local.set $s14 (i16x8.add (i16x8.extend_low_i8x16_u (local.get $b1)) (i16x8.extend_low_i8x16_u (local.get $b4))))
            (local.set $s23 (i16x8.add (i16x8.extend_low_i8x16_u (local.get $b2)) (i16x8.extend_low_i8x16_u (local.get $b3))))
            (local.set $q0
              (i32x4.shr_s
                (i32x4.add
                  (i32x4.add
                    (i32x4.add
                      (local.get $v_bias)
                      (i32x4.extmul_low_i16x8_s (local.get $s05) (local.get $v_w0)))
                    (i32x4.extmul_low_i16x8_s (local.get $s14) (local.get $v_w1)))
                  (i32x4.extmul_low_i16x8_s (local.get $s23) (local.get $v_w2)))
                (i32.const 12)))
            (local.set $q1
              (i32x4.shr_s
                (i32x4.add
                  (i32x4.add
                    (i32x4.add
                      (local.get $v_bias)
                      (i32x4.extmul_high_i16x8_s (local.get $s05) (local.get $v_w0)))
                    (i32x4.extmul_high_i16x8_s (local.get $s14) (local.get $v_w1)))
                  (i32x4.extmul_high_i16x8_s (local.get $s23) (local.get $v_w2)))
                (i32.const 12)))
            (local.set $lo16 (i16x8.narrow_i32x4_s (local.get $q0) (local.get $q1)))

            (local.set $s05 (i16x8.add (i16x8.extend_high_i8x16_u (local.get $b0)) (i16x8.extend_high_i8x16_u (local.get $b5))))
            (local.set $s14 (i16x8.add (i16x8.extend_high_i8x16_u (local.get $b1)) (i16x8.extend_high_i8x16_u (local.get $b4))))
            (local.set $s23 (i16x8.add (i16x8.extend_high_i8x16_u (local.get $b2)) (i16x8.extend_high_i8x16_u (local.get $b3))))
            (local.set $q0
              (i32x4.shr_s
                (i32x4.add
                  (i32x4.add
                    (i32x4.add
                      (local.get $v_bias)
                      (i32x4.extmul_low_i16x8_s (local.get $s05) (local.get $v_w0)))
                    (i32x4.extmul_low_i16x8_s (local.get $s14) (local.get $v_w1)))
                  (i32x4.extmul_low_i16x8_s (local.get $s23) (local.get $v_w2)))
                (i32.const 12)))
            (local.set $q1
              (i32x4.shr_s
                (i32x4.add
                  (i32x4.add
                    (i32x4.add
                      (local.get $v_bias)
                      (i32x4.extmul_high_i16x8_s (local.get $s05) (local.get $v_w0)))
                    (i32x4.extmul_high_i16x8_s (local.get $s14) (local.get $v_w1)))
                  (i32x4.extmul_high_i16x8_s (local.get $s23) (local.get $v_w2)))
                (i32.const 12)))
            (local.set $hi16 (i16x8.narrow_i32x4_s (local.get $q0) (local.get $q1)))

            (v128.store align=4 (i32.add (local.get $dst) (local.get $i))
              (i8x16.narrow_i16x8_u (local.get $lo16) (local.get $hi16)))

            (local.set $i (i32.add (local.get $i) (i32.const 16)))
            (br_if $l_vec (i32.lt_u (local.get $i) (local.get $vec_end)))
          )
        ))

      ;; Scalar tail if stride is not a multiple of 16
      (if (i32.lt_u (local.get $i) (local.get $stride))
        (then
          (loop $l_tail
            (local.set $sum
              (i32.add
                (i32.add
                  (i32.mul
                    (i32.add (i32.load8_u (i32.add (local.get $r0) (local.get $i)))
                             (i32.load8_u (i32.add (local.get $r5) (local.get $i))))
                    (i32.const 100))
                  (i32.mul
                    (i32.add (i32.load8_u (i32.add (local.get $r1) (local.get $i)))
                             (i32.load8_u (i32.add (local.get $r4) (local.get $i))))
                    (i32.const -557)))
                (i32.mul
                  (i32.add (i32.load8_u (i32.add (local.get $r2) (local.get $i)))
                           (i32.load8_u (i32.add (local.get $r3) (local.get $i))))
                  (i32.const 2505))))
            (i32.store8
              (i32.add (local.get $dst) (local.get $i))
              (call $clamp255 (i32.shr_s (i32.add (local.get $sum) (i32.const 2048)) (i32.const 12))))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (br_if $l_tail (i32.lt_u (local.get $i) (local.get $stride)))
          )
        ))

      (local.set $dst (i32.add (local.get $dst) (local.get $stride)))
      (local.set $y (i32.add (local.get $y) (i32.const 1)))
      (br_if $l_y (i32.lt_u (local.get $y) (local.get $th)))
    ))

  ;; Stage 3: 3x3 Unsharp-mask sharpen (VERT_BUF 3072272 -> SHARP_BUF 3379472)
  ;; Kernel: [-1,-2,-1; -2,28,-2; -1,-2,-1] / 16 across all 4 RGBA channels.
  ;; Pipelined column-sum SIMD128: 3 aligned loads per 16 bytes, zero multiplies via 32*m - 2*ca.
  (func $stage_unsharp_mask (param $tw i32) (param $th i32)
    (local $stride i32) (local $tw_m1 i32) (local $th_m1 i32)
    (local $y i32) (local $x i32) (local $c i32) (local $i i32)
    (local $ym1 i32) (local $yp1 i32)
    (local $rm1 i32) (local $r0 i32) (local $rp1 i32) (local $dst i32) (local $d_ptr i32)
    (local $xm1 i32) (local $x0 i32) (local $xp1 i32)
    (local $diag i32) (local $axial i32) (local $acc i32)
    (local $v_bias8 v128)
    (local $vt v128) (local $vm v128) (local $vb v128)
    (local $m_lo v128) (local $ca_lo v128) (local $base_lo v128)
    (local $m_hi v128) (local $ca_hi v128) (local $base_hi v128)
    (local $edge v128) (local $mid v128)
    (local $prev_res_lo v128) (local $prev_hi_partial v128) (local $prev_ca_hi v128)

    (local.set $stride (i32.shl (local.get $tw) (i32.const 2)))
    (local.set $tw_m1 (i32.sub (local.get $tw) (i32.const 1)))
    (local.set $th_m1 (i32.sub (local.get $th) (i32.const 1)))

    ;; Fast SIMD128 pipelined column-sum path when tw is divisible by 4 (and >= 4)
    (if (i32.eqz (i32.and (local.get $tw) (i32.const 3)))
      (then
        (local.set $v_bias8 (v128.const i16x8 8 8 8 8 8 8 8 8))
        (local.set $dst (i32.const 3379472))
        (local.set $y (i32.const 0))

        (loop $l_y_simd
          (local.set $ym1 (select (i32.sub (local.get $y) (i32.const 1)) (i32.const 0) (i32.gt_u (local.get $y) (i32.const 0))))
          (local.set $yp1 (select (i32.add (local.get $y) (i32.const 1)) (local.get $th_m1) (i32.lt_u (i32.add (local.get $y) (i32.const 1)) (local.get $th))))
          (local.set $rm1 (i32.add (i32.const 3072272) (i32.mul (local.get $ym1) (local.get $stride))))
          (local.set $r0  (i32.add (i32.const 3072272) (i32.mul (local.get $y) (local.get $stride))))
          (local.set $rp1 (i32.add (i32.const 3072272) (i32.mul (local.get $yp1) (local.get $stride))))

          ;; Prologue: chunk i = 0 (pixels 0..3) with left-border clamp
          (local.set $vt (v128.load align=16 (local.get $rm1)))
          (local.set $vm (v128.load align=16 (local.get $r0)))
          (local.set $vb (v128.load align=16 (local.get $rp1)))

          (local.set $m_lo (i16x8.extend_low_i8x16_u (local.get $vm)))
          (local.set $ca_lo
            (i16x8.add
              (i16x8.add (i16x8.extend_low_i8x16_u (local.get $vt)) (i16x8.extend_low_i8x16_u (local.get $vb)))
              (i16x8.shl (local.get $m_lo) (i32.const 1))))
          (local.set $base_lo
            (i16x8.add
              (i16x8.sub
                (i16x8.shl (local.get $m_lo) (i32.const 5))
                (i16x8.shl (local.get $ca_lo) (i32.const 1)))
              (local.get $v_bias8)))

          (local.set $m_hi (i16x8.extend_high_i8x16_u (local.get $vm)))
          (local.set $ca_hi
            (i16x8.add
              (i16x8.add (i16x8.extend_high_i8x16_u (local.get $vt)) (i16x8.extend_high_i8x16_u (local.get $vb)))
              (i16x8.shl (local.get $m_hi) (i32.const 1))))
          (local.set $base_hi
            (i16x8.add
              (i16x8.sub
                (i16x8.shl (local.get $m_hi) (i32.const 5))
                (i16x8.shl (local.get $ca_hi) (i32.const 1)))
              (local.get $v_bias8)))

          (local.set $edge (i8x16.shuffle 0 1 2 3 4 5 6 7 0 1 2 3 4 5 6 7 (local.get $ca_lo) (local.get $ca_lo)))
          (local.set $mid  (i8x16.shuffle 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 (local.get $ca_lo) (local.get $ca_hi)))
          (local.set $prev_res_lo
            (i16x8.shr_s (i16x8.sub (i16x8.sub (local.get $base_lo) (local.get $edge)) (local.get $mid)) (i32.const 4)))
          (local.set $prev_hi_partial (i16x8.sub (local.get $base_hi) (local.get $mid)))
          (local.set $prev_ca_hi (local.get $ca_hi))

          (local.set $d_ptr (local.get $dst))
          (local.set $i (i32.const 16))
          (if (i32.lt_u (local.get $i) (local.get $stride))
            (then
              (loop $l_i_simd
                (local.set $vt (v128.load align=16 (i32.add (local.get $rm1) (local.get $i))))
                (local.set $vm (v128.load align=16 (i32.add (local.get $r0)  (local.get $i))))
                (local.set $vb (v128.load align=16 (i32.add (local.get $rp1) (local.get $i))))

                (local.set $m_lo (i16x8.extend_low_i8x16_u (local.get $vm)))
                (local.set $ca_lo
                  (i16x8.add
                    (i16x8.add (i16x8.extend_low_i8x16_u (local.get $vt)) (i16x8.extend_low_i8x16_u (local.get $vb)))
                    (i16x8.shl (local.get $m_lo) (i32.const 1))))
                (local.set $base_lo
                  (i16x8.add
                    (i16x8.sub
                      (i16x8.shl (local.get $m_lo) (i32.const 5))
                      (i16x8.shl (local.get $ca_lo) (i32.const 1)))
                    (local.get $v_bias8)))

                ;; Complete previous 4-pixel chunk and store
                (local.set $edge (i8x16.shuffle 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 (local.get $prev_ca_hi) (local.get $ca_lo)))
                (v128.store align=16 (local.get $d_ptr)
                  (i8x16.narrow_i16x8_u
                    (local.get $prev_res_lo)
                    (i16x8.shr_s (i16x8.sub (local.get $prev_hi_partial) (local.get $edge)) (i32.const 4))))

                (local.set $m_hi (i16x8.extend_high_i8x16_u (local.get $vm)))
                (local.set $ca_hi
                  (i16x8.add
                    (i16x8.add (i16x8.extend_high_i8x16_u (local.get $vt)) (i16x8.extend_high_i8x16_u (local.get $vb)))
                    (i16x8.shl (local.get $m_hi) (i32.const 1))))
                (local.set $base_hi
                  (i16x8.add
                    (i16x8.sub
                      (i16x8.shl (local.get $m_hi) (i32.const 5))
                      (i16x8.shl (local.get $ca_hi) (i32.const 1)))
                    (local.get $v_bias8)))

                (local.set $mid (i8x16.shuffle 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 (local.get $ca_lo) (local.get $ca_hi)))
                (local.set $prev_res_lo
                  (i16x8.shr_s (i16x8.sub (i16x8.sub (local.get $base_lo) (local.get $edge)) (local.get $mid)) (i32.const 4)))
                (local.set $prev_hi_partial (i16x8.sub (local.get $base_hi) (local.get $mid)))
                (local.set $prev_ca_hi (local.get $ca_hi))

                (local.set $d_ptr (i32.add (local.get $d_ptr) (i32.const 16)))
                (local.set $i (i32.add (local.get $i) (i32.const 16)))
                (br_if $l_i_simd (i32.lt_u (local.get $i) (local.get $stride)))
              )
            ))

          ;; Epilogue: complete last 4-pixel chunk with right-border clamp
          (local.set $edge (i8x16.shuffle 8 9 10 11 12 13 14 15 8 9 10 11 12 13 14 15 (local.get $prev_ca_hi) (local.get $prev_ca_hi)))
          (v128.store align=16 (local.get $d_ptr)
            (i8x16.narrow_i16x8_u
              (local.get $prev_res_lo)
              (i16x8.shr_s (i16x8.sub (local.get $prev_hi_partial) (local.get $edge)) (i32.const 4))))

          (local.set $dst (i32.add (local.get $dst) (local.get $stride)))
          (local.set $y (i32.add (local.get $y) (i32.const 1)))
          (br_if $l_y_simd (i32.lt_u (local.get $y) (local.get $th)))
        )
        (return)
      ))

    ;; Scalar fallback when tw is not divisible by 4
    (local.set $y (i32.const 0))
    (loop $l_y
      (local.set $ym1 (select (i32.sub (local.get $y) (i32.const 1)) (i32.const 0) (i32.gt_u (local.get $y) (i32.const 0))))
      (local.set $yp1 (select (i32.add (local.get $y) (i32.const 1)) (local.get $th_m1) (i32.lt_u (i32.add (local.get $y) (i32.const 1)) (local.get $th))))
      (local.set $rm1 (i32.add (i32.const 3072272) (i32.mul (local.get $ym1) (local.get $stride))))
      (local.set $r0  (i32.add (i32.const 3072272) (i32.mul (local.get $y) (local.get $stride))))
      (local.set $rp1 (i32.add (i32.const 3072272) (i32.mul (local.get $yp1) (local.get $stride))))
      (local.set $dst (i32.add (i32.const 3379472) (i32.mul (local.get $y) (local.get $stride))))

      (local.set $x (i32.const 0))
      (loop $l_x
        (local.set $xm1 (i32.shl (select (i32.sub (local.get $x) (i32.const 1)) (i32.const 0) (i32.gt_u (local.get $x) (i32.const 0))) (i32.const 2)))
        (local.set $x0  (i32.shl (local.get $x) (i32.const 2)))
        (local.set $xp1 (i32.shl (select (i32.add (local.get $x) (i32.const 1)) (local.get $tw_m1) (i32.lt_u (i32.add (local.get $x) (i32.const 1)) (local.get $tw))) (i32.const 2)))

        (local.set $c (i32.const 0))
        (loop $l_c
          (local.set $diag
            (i32.add
              (i32.add (i32.load8_u (i32.add (local.get $rm1) (i32.add (local.get $xm1) (local.get $c))))
                       (i32.load8_u (i32.add (local.get $rm1) (i32.add (local.get $xp1) (local.get $c)))))
              (i32.add (i32.load8_u (i32.add (local.get $rp1) (i32.add (local.get $xm1) (local.get $c))))
                       (i32.load8_u (i32.add (local.get $rp1) (i32.add (local.get $xp1) (local.get $c)))))))
          (local.set $axial
            (i32.add
              (i32.add (i32.load8_u (i32.add (local.get $rm1) (i32.add (local.get $x0) (local.get $c))))
                       (i32.load8_u (i32.add (local.get $rp1) (i32.add (local.get $x0) (local.get $c)))))
              (i32.add (i32.load8_u (i32.add (local.get $r0)  (i32.add (local.get $xm1) (local.get $c))))
                       (i32.load8_u (i32.add (local.get $r0)  (i32.add (local.get $xp1) (local.get $c)))))))
          (local.set $acc
            (i32.sub
              (i32.sub
                (i32.mul (i32.load8_u (i32.add (local.get $r0) (i32.add (local.get $x0) (local.get $c)))) (i32.const 28))
                (i32.shl (local.get $axial) (i32.const 1)))
              (local.get $diag)))
          (i32.store8
            (i32.add (local.get $dst) (i32.add (local.get $x0) (local.get $c)))
            (call $clamp255 (i32.shr_s (i32.add (local.get $acc) (i32.const 8)) (i32.const 4))))
          (local.set $c (i32.add (local.get $c) (i32.const 1)))
          (br_if $l_c (i32.lt_u (local.get $c) (i32.const 4)))
        )

        (local.set $x (i32.add (local.get $x) (i32.const 1)))
        (br_if $l_x (i32.lt_u (local.get $x) (local.get $tw)))
      )
      (local.set $y (i32.add (local.get $y) (i32.const 1)))
      (br_if $l_y (i32.lt_u (local.get $y) (local.get $th)))
    ))

  ;; Stage 4: Spec-compliant QOI binary encode with fused streaming FNV-1a
  ;; SIMD128 256-byte hash table zeroing, single-i32 pixel loads, direct running output pointer,
  ;; unsigned range-biased LUMA/DIFF checks, packed multi-byte stores, and inline FNV-1a
  ;; overlapping hash latency with QOI pixel decoding/branching (zero second read pass).
  (func $stage_qoi_encode_and_hash (param $tw i32) (param $th i32) (result i32)
    (local $src_ptr i32) (local $src_end i32) (local $out_ptr i32)
    (local $pr i32) (local $pg i32) (local $pb i32) (local $pa i32)
    (local $prev_px i32) (local $run i32)
    (local $px i32) (local $r i32) (local $g i32) (local $b i32) (local $a i32)
    (local $idx i32) (local $idx_off i32)
    (local $dr i32) (local $dg i32) (local $db i32)
    (local $dr2 i32) (local $dg2 i32) (local $db2 i32)
    (local $dg32 i32) (local $dgr8 i32) (local $dgb8 i32)
    (local $b0 i32) (local $b1 i32) (local $h i32)
    (local $v_zero v128)

    ;; Write 14-byte QOI header ("qoif", BE tw, BE th, channels=4, colorspace=0)
    ;; Start FNV-1a at precomputed state after "qoif" = 0x754ce572
    (i32.store align=4 (i32.const 3686672) (i32.const 0x66696f71))
    (local.set $h (i32.const 0x754ce572))

    (local.set $b0 (i32.shr_u (local.get $tw) (i32.const 24)))
    (i32.store8 (i32.const 3686676) (local.get $b0))
    (local.set $h (i32.mul (i32.xor (local.get $h) (local.get $b0)) (i32.const 0x01000193)))
    (local.set $b0 (i32.and (i32.shr_u (local.get $tw) (i32.const 16)) (i32.const 0xff)))
    (i32.store8 (i32.const 3686677) (local.get $b0))
    (local.set $h (i32.mul (i32.xor (local.get $h) (local.get $b0)) (i32.const 0x01000193)))
    (local.set $b0 (i32.and (i32.shr_u (local.get $tw) (i32.const 8)) (i32.const 0xff)))
    (i32.store8 (i32.const 3686678) (local.get $b0))
    (local.set $h (i32.mul (i32.xor (local.get $h) (local.get $b0)) (i32.const 0x01000193)))
    (local.set $b0 (i32.and (local.get $tw) (i32.const 0xff)))
    (i32.store8 (i32.const 3686679) (local.get $b0))
    (local.set $h (i32.mul (i32.xor (local.get $h) (local.get $b0)) (i32.const 0x01000193)))

    (local.set $b0 (i32.shr_u (local.get $th) (i32.const 24)))
    (i32.store8 (i32.const 3686680) (local.get $b0))
    (local.set $h (i32.mul (i32.xor (local.get $h) (local.get $b0)) (i32.const 0x01000193)))
    (local.set $b0 (i32.and (i32.shr_u (local.get $th) (i32.const 16)) (i32.const 0xff)))
    (i32.store8 (i32.const 3686681) (local.get $b0))
    (local.set $h (i32.mul (i32.xor (local.get $h) (local.get $b0)) (i32.const 0x01000193)))
    (local.set $b0 (i32.and (i32.shr_u (local.get $th) (i32.const 8)) (i32.const 0xff)))
    (i32.store8 (i32.const 3686682) (local.get $b0))
    (local.set $h (i32.mul (i32.xor (local.get $h) (local.get $b0)) (i32.const 0x01000193)))
    (local.set $b0 (i32.and (local.get $th) (i32.const 0xff)))
    (i32.store8 (i32.const 3686683) (local.get $b0))
    (local.set $h (i32.mul (i32.xor (local.get $h) (local.get $b0)) (i32.const 0x01000193)))

    (i32.store16 align=2 (i32.const 3686684) (i32.const 4))
    (local.set $h (i32.mul (i32.xor (local.get $h) (i32.const 4)) (i32.const 0x01000193)))
    (local.set $h (i32.mul (local.get $h) (i32.const 0x01000193)))

    ;; Zero 64-entry running pixel index (256 bytes at 16..271) with 16 SIMD stores
    (local.set $v_zero (v128.const i32x4 0 0 0 0))
    (v128.store align=16 (i32.const 16)  (local.get $v_zero))
    (v128.store align=16 (i32.const 32)  (local.get $v_zero))
    (v128.store align=16 (i32.const 48)  (local.get $v_zero))
    (v128.store align=16 (i32.const 64)  (local.get $v_zero))
    (v128.store align=16 (i32.const 80)  (local.get $v_zero))
    (v128.store align=16 (i32.const 96)  (local.get $v_zero))
    (v128.store align=16 (i32.const 112) (local.get $v_zero))
    (v128.store align=16 (i32.const 128) (local.get $v_zero))
    (v128.store align=16 (i32.const 144) (local.get $v_zero))
    (v128.store align=16 (i32.const 160) (local.get $v_zero))
    (v128.store align=16 (i32.const 176) (local.get $v_zero))
    (v128.store align=16 (i32.const 192) (local.get $v_zero))
    (v128.store align=16 (i32.const 208) (local.get $v_zero))
    (v128.store align=16 (i32.const 224) (local.get $v_zero))
    (v128.store align=16 (i32.const 240) (local.get $v_zero))
    (v128.store align=16 (i32.const 256) (local.get $v_zero))

    (local.set $pr (i32.const 0))
    (local.set $pg (i32.const 0))
    (local.set $pb (i32.const 0))
    (local.set $pa (i32.const 255))
    (local.set $prev_px (i32.const 0xff000000))
    (local.set $run (i32.const 0))

    (local.set $src_ptr (i32.const 3379472))
    (local.set $src_end
      (i32.add (i32.const 3379472) (i32.shl (i32.mul (local.get $tw) (local.get $th)) (i32.const 2))))
    (local.set $out_ptr (i32.const 3686686))

    (loop $l_px
      (local.set $px (i32.load align=4 (local.get $src_ptr)))
      (if (i32.eq (local.get $px) (local.get $prev_px))
        (then
          (local.set $run (i32.add (local.get $run) (i32.const 1)))
          (if (i32.eq (local.get $run) (i32.const 62))
            (then
              (i32.store8 (local.get $out_ptr) (i32.const 0xfd))
              (local.set $out_ptr (i32.add (local.get $out_ptr) (i32.const 1)))
              (local.set $h (i32.mul (i32.xor (local.get $h) (i32.const 0xfd)) (i32.const 0x01000193)))
              (local.set $run (i32.const 0))
            ))
        )
        (else
          (if (local.get $run)
            (then
              (local.set $b0 (i32.or (i32.const 0xc0) (i32.sub (local.get $run) (i32.const 1))))
              (i32.store8 (local.get $out_ptr) (local.get $b0))
              (local.set $out_ptr (i32.add (local.get $out_ptr) (i32.const 1)))
              (local.set $h (i32.mul (i32.xor (local.get $h) (local.get $b0)) (i32.const 0x01000193)))
              (local.set $run (i32.const 0))
            ))

          (local.set $r (i32.and (local.get $px) (i32.const 0xff)))
          (local.set $g (i32.and (i32.shr_u (local.get $px) (i32.const 8)) (i32.const 0xff)))
          (local.set $b (i32.and (i32.shr_u (local.get $px) (i32.const 16)) (i32.const 0xff)))
          (local.set $a (i32.shr_u (local.get $px) (i32.const 24)))

          (local.set $idx
            (i32.and
              (i32.add
                (i32.add (i32.mul (local.get $r) (i32.const 3)) (i32.mul (local.get $g) (i32.const 5)))
                (i32.add (i32.mul (local.get $b) (i32.const 7)) (i32.mul (local.get $a) (i32.const 11))))
              (i32.const 63)))
          (local.set $idx_off (i32.shl (local.get $idx) (i32.const 2)))

          (if (i32.eq (i32.load offset=16 align=4 (local.get $idx_off)) (local.get $px))
            (then
              (i32.store8 (local.get $out_ptr) (local.get $idx))
              (local.set $out_ptr (i32.add (local.get $out_ptr) (i32.const 1)))
              (local.set $h (i32.mul (i32.xor (local.get $h) (local.get $idx)) (i32.const 0x01000193)))
            )
            (else
              (i32.store offset=16 align=4 (local.get $idx_off) (local.get $px))
              (if (i32.eq (local.get $a) (local.get $pa))
                (then
                  (local.set $dr (i32.sub (local.get $r) (local.get $pr)))
                  (local.set $dg (i32.sub (local.get $g) (local.get $pg)))
                  (local.set $db (i32.sub (local.get $b) (local.get $pb)))

                  (local.set $dg32 (i32.and (i32.add (local.get $dg) (i32.const 32)) (i32.const 0xff)))
                  (local.set $dgr8 (i32.and (i32.add (i32.sub (local.get $dr) (local.get $dg)) (i32.const 8)) (i32.const 0xff)))
                  (local.set $dgb8 (i32.and (i32.add (i32.sub (local.get $db) (local.get $dg)) (i32.const 8)) (i32.const 0xff)))

                  (if (i32.eqz
                        (i32.or
                          (i32.and (i32.or (local.get $dgr8) (local.get $dgb8)) (i32.const 0xf0))
                          (i32.and (local.get $dg32) (i32.const 0xc0))))
                    (then
                      (local.set $dr2 (i32.and (i32.add (local.get $dr) (i32.const 2)) (i32.const 0xff)))
                      (local.set $dg2 (i32.and (i32.add (local.get $dg) (i32.const 2)) (i32.const 0xff)))
                      (local.set $db2 (i32.and (i32.add (local.get $db) (i32.const 2)) (i32.const 0xff)))
                      (if (i32.lt_u (i32.or (i32.or (local.get $dr2) (local.get $dg2)) (local.get $db2)) (i32.const 4))
                        (then
                          (local.set $b0
                            (i32.or (i32.const 0x40)
                              (i32.or (i32.shl (local.get $dr2) (i32.const 4))
                                (i32.or (i32.shl (local.get $dg2) (i32.const 2)) (local.get $db2)))))
                          (i32.store8 (local.get $out_ptr) (local.get $b0))
                          (local.set $out_ptr (i32.add (local.get $out_ptr) (i32.const 1)))
                          (local.set $h (i32.mul (i32.xor (local.get $h) (local.get $b0)) (i32.const 0x01000193)))
                        )
                        (else
                          (local.set $b0 (i32.or (i32.const 0x80) (local.get $dg32)))
                          (local.set $b1 (i32.or (i32.shl (local.get $dgr8) (i32.const 4)) (local.get $dgb8)))
                          (i32.store16 align=1 (local.get $out_ptr)
                            (i32.or (local.get $b0) (i32.shl (local.get $b1) (i32.const 8))))
                          (local.set $out_ptr (i32.add (local.get $out_ptr) (i32.const 2)))
                          (local.set $h (i32.mul (i32.xor (local.get $h) (local.get $b0)) (i32.const 0x01000193)))
                          (local.set $h (i32.mul (i32.xor (local.get $h) (local.get $b1)) (i32.const 0x01000193)))
                        ))
                    )
                    (else
                      (i32.store align=1 (local.get $out_ptr)
                        (i32.or (i32.shl (local.get $px) (i32.const 8)) (i32.const 0xfe)))
                      (local.set $out_ptr (i32.add (local.get $out_ptr) (i32.const 4)))
                      (local.set $h (i32.mul (i32.xor (local.get $h) (i32.const 0xfe)) (i32.const 0x01000193)))
                      (local.set $h (i32.mul (i32.xor (local.get $h) (local.get $r)) (i32.const 0x01000193)))
                      (local.set $h (i32.mul (i32.xor (local.get $h) (local.get $g)) (i32.const 0x01000193)))
                      (local.set $h (i32.mul (i32.xor (local.get $h) (local.get $b)) (i32.const 0x01000193)))
                    ))
                )
                (else
                  (i32.store8 (local.get $out_ptr) (i32.const 0xff))
                  (i32.store offset=1 align=1 (local.get $out_ptr) (local.get $px))
                  (local.set $out_ptr (i32.add (local.get $out_ptr) (i32.const 5)))
                  (local.set $h (i32.mul (i32.xor (local.get $h) (i32.const 0xff)) (i32.const 0x01000193)))
                  (local.set $h (i32.mul (i32.xor (local.get $h) (local.get $r)) (i32.const 0x01000193)))
                  (local.set $h (i32.mul (i32.xor (local.get $h) (local.get $g)) (i32.const 0x01000193)))
                  (local.set $h (i32.mul (i32.xor (local.get $h) (local.get $b)) (i32.const 0x01000193)))
                  (local.set $h (i32.mul (i32.xor (local.get $h) (local.get $a)) (i32.const 0x01000193)))
                ))
            ))

          (local.set $pr (local.get $r))
          (local.set $pg (local.get $g))
          (local.set $pb (local.get $b))
          (local.set $pa (local.get $a))
          (local.set $prev_px (local.get $px))
        ))

      (local.set $src_ptr (i32.add (local.get $src_ptr) (i32.const 4)))
      (br_if $l_px (i32.lt_u (local.get $src_ptr) (local.get $src_end)))
    )

    ;; Flush any trailing run at end of stream
    (if (local.get $run)
      (then
        (local.set $b0 (i32.or (i32.const 0xc0) (i32.sub (local.get $run) (i32.const 1))))
        (i32.store8 (local.get $out_ptr) (local.get $b0))
        (local.set $out_ptr (i32.add (local.get $out_ptr) (i32.const 1)))
        (local.set $h (i32.mul (i32.xor (local.get $h) (local.get $b0)) (i32.const 0x01000193)))
      ))

    ;; 8-byte QOI end marker: 7 x 0x00 + 0x01
    ;; Exact FNV-1a fold: ((h * P^7) ^ 1) * P where P^7 mod 2^32 = 0x34555cfb
    (i64.store align=1 (local.get $out_ptr) (i64.const 0x0100000000000000))
    (local.set $h
      (i32.mul
        (i32.xor (i32.mul (local.get $h) (i32.const 0x34555cfb)) (i32.const 1))
        (i32.const 0x01000193)))

    (i32.store (i32.const 8) (i32.sub (i32.add (local.get $out_ptr) (i32.const 8)) (i32.const 3686672)))
    (local.get $h))

  (func (export "photo_thumbnail") (param $width i32) (param $height i32) (param $orient i32) (result i32)
    (local $ow i32) (local $oh i32) (local $tw i32) (local $th i32) (local $qoi_hash i32)

    (v128.store align=16 (i32.const 0) (v128.const i32x4 0 0 0 0))

    (if (i32.or
          (i32.or (i32.lt_u (local.get $width) (i32.const 4)) (i32.lt_u (local.get $height) (i32.const 4)))
          (i32.or (i32.and (local.get $width) (i32.const 1)) (i32.and (local.get $height) (i32.const 1))))
      (then (return (i32.const 0))))
    (if (i32.gt_u (i32.mul (local.get $width) (local.get $height)) (i32.const 307200))
      (then (return (i32.const 0))))

    (call $stage_exif_orient (local.get $width) (local.get $height) (local.get $orient))

    (if (i32.or (i32.eq (local.get $orient) (i32.const 6)) (i32.eq (local.get $orient) (i32.const 8)))
      (then
        (local.set $ow (local.get $height))
        (local.set $oh (local.get $width))
      )
      (else
        (local.set $ow (local.get $width))
        (local.set $oh (local.get $height))
      ))

    (local.set $tw (i32.shr_u (local.get $ow) (i32.const 1)))
    (local.set $th (i32.shr_u (local.get $oh) (i32.const 1)))

    (call $stage_lanczos3_horiz (local.get $ow) (local.get $oh) (local.get $tw))
    (call $stage_lanczos3_vert (local.get $tw) (local.get $oh) (local.get $th))
    (call $stage_unsharp_mask (local.get $tw) (local.get $th))

    (local.set $qoi_hash (call $stage_qoi_encode_and_hash (local.get $tw) (local.get $th)))
    (i32.store (i32.const 0) (local.get $tw))
    (i32.store (i32.const 4) (local.get $th))
    (i32.store (i32.const 12) (local.get $qoi_hash))
    (local.get $qoi_hash))
)
