;; media.photo-thumbnail.v1 — Hand-written Track A scalar WAT kernel
;; Photo thumbnail pipeline (640x480 EXIF-6 -> 240x320 Lanczos-3 + unsharp + QOI)
;; Bit-identical to benchmarks/multilang-wasm/media-photo-thumbnail/photo_thumbnail.c
;;
;; Linear Memory Layout (63 pages = 4,128,768 bytes):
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

  ;; Sign-extend low 8 bits to i32 (MVP Wasm 1.0 compatible)
  (func $sext8 (param $v i32) (result i32)
    (i32.shr_s (i32.shl (local.get $v) (i32.const 24)) (i32.const 24)))

  ;; Stage 1: EXIF auto-orient (INPUT_BUF 272 -> ORIENT_BUF 1229072)
  (func $stage_exif_orient (param $width i32) (param $height i32) (param $orient i32)
    (local $sy i32) (local $sx i32) (local $dx i32)
    (local $src_row i32) (local $ow i32) (local $total i32) (local $i i32)

    (if (i32.eq (local.get $orient) (i32.const 6))
      (then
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
    (local.set $i (i32.const 0))
    (if (i32.eq (local.get $orient) (i32.const 3))
      (then
        (loop $l_o3
          (i32.store
            (i32.add (i32.const 1229072)
              (i32.shl (i32.sub (i32.sub (local.get $total) (i32.const 1)) (local.get $i)) (i32.const 2)))
            (i32.load (i32.add (i32.const 272) (i32.shl (local.get $i) (i32.const 2)))))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br_if $l_o3 (i32.lt_u (local.get $i) (local.get $total)))
        )
      )
      (else
        (loop $l_o1
          (i32.store
            (i32.add (i32.const 1229072) (i32.shl (local.get $i) (i32.const 2)))
            (i32.load (i32.add (i32.const 272) (i32.shl (local.get $i) (i32.const 2)))))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br_if $l_o1 (i32.lt_u (local.get $i) (local.get $total)))
        )
      )))

  ;; Stage 2a: Horizontal Q12 6-tap Lanczos-3 (ORIENT_BUF 1229072 -> HORIZ_BUF 2457872)
  (func $stage_lanczos3_horiz (param $ow i32) (param $oh i32) (param $tw i32)
    (local $src_stride i32) (local $dst_stride i32)
    (local $y i32) (local $x i32) (local $c i32)
    (local $s_row i32) (local $d_row i32)
    (local $base i32) (local $ow_m1 i32)
    (local $x0 i32) (local $x1 i32) (local $x2 i32) (local $x3 i32) (local $x4 i32) (local $x5 i32)
    (local $p0 i32) (local $p1 i32) (local $p2 i32) (local $p3 i32) (local $p4 i32) (local $p5 i32)
    (local $dst i32) (local $sum i32)

    (local.set $src_stride (i32.shl (local.get $ow) (i32.const 2)))
    (local.set $dst_stride (i32.shl (local.get $tw) (i32.const 2)))
    (local.set $ow_m1 (i32.sub (local.get $ow) (i32.const 1)))

    (local.set $y (i32.const 0))
    (loop $l_y
      (local.set $s_row (i32.add (i32.const 1229072) (i32.mul (local.get $y) (local.get $src_stride))))
      (local.set $d_row (i32.add (i32.const 2457872) (i32.mul (local.get $y) (local.get $dst_stride))))
      (local.set $x (i32.const 0))
      (loop $l_x
        (local.set $base (i32.shl (local.get $x) (i32.const 1)))
        (local.set $x0 (i32.sub (local.get $base) (i32.const 2)))
        (if (i32.lt_s (local.get $x0) (i32.const 0)) (then (local.set $x0 (i32.const 0))))
        (local.set $x1 (i32.sub (local.get $base) (i32.const 1)))
        (if (i32.lt_s (local.get $x1) (i32.const 0)) (then (local.set $x1 (i32.const 0))))
        (local.set $x2 (local.get $base))
        (local.set $x3 (i32.add (local.get $base) (i32.const 1)))
        (local.set $x4 (i32.add (local.get $base) (i32.const 2)))
        (if (i32.ge_s (local.get $x4) (local.get $ow)) (then (local.set $x4 (local.get $ow_m1))))
        (local.set $x5 (i32.add (local.get $base) (i32.const 3)))
        (if (i32.ge_s (local.get $x5) (local.get $ow)) (then (local.set $x5 (local.get $ow_m1))))

        (local.set $p0 (i32.add (local.get $s_row) (i32.shl (local.get $x0) (i32.const 2))))
        (local.set $p1 (i32.add (local.get $s_row) (i32.shl (local.get $x1) (i32.const 2))))
        (local.set $p2 (i32.add (local.get $s_row) (i32.shl (local.get $x2) (i32.const 2))))
        (local.set $p3 (i32.add (local.get $s_row) (i32.shl (local.get $x3) (i32.const 2))))
        (local.set $p4 (i32.add (local.get $s_row) (i32.shl (local.get $x4) (i32.const 2))))
        (local.set $p5 (i32.add (local.get $s_row) (i32.shl (local.get $x5) (i32.const 2))))
        (local.set $dst (i32.add (local.get $d_row) (i32.shl (local.get $x) (i32.const 2))))

        (local.set $c (i32.const 0))
        (loop $l_c
          (local.set $sum
            (i32.add
              (i32.add
                (i32.mul
                  (i32.add (i32.load8_u (i32.add (local.get $p0) (local.get $c)))
                           (i32.load8_u (i32.add (local.get $p5) (local.get $c))))
                  (i32.const 100))
                (i32.mul
                  (i32.add (i32.load8_u (i32.add (local.get $p1) (local.get $c)))
                           (i32.load8_u (i32.add (local.get $p4) (local.get $c))))
                  (i32.const -557)))
              (i32.mul
                (i32.add (i32.load8_u (i32.add (local.get $p2) (local.get $c)))
                         (i32.load8_u (i32.add (local.get $p3) (local.get $c))))
                (i32.const 2505))))
          (i32.store8
            (i32.add (local.get $dst) (local.get $c))
            (call $clamp255 (i32.shr_s (i32.add (local.get $sum) (i32.const 2048)) (i32.const 12))))
          (local.set $c (i32.add (local.get $c) (i32.const 1)))
          (br_if $l_c (i32.lt_u (local.get $c) (i32.const 4)))
        )

        (local.set $x (i32.add (local.get $x) (i32.const 1)))
        (br_if $l_x (i32.lt_u (local.get $x) (local.get $tw)))
      )
      (local.set $y (i32.add (local.get $y) (i32.const 1)))
      (br_if $l_y (i32.lt_u (local.get $y) (local.get $oh)))
    ))

  ;; Stage 2b: Vertical Q12 6-tap Lanczos-3 (HORIZ_BUF 2457872 -> VERT_BUF 3072272)
  (func $stage_lanczos3_vert (param $tw i32) (param $oh i32) (param $th i32)
    (local $stride i32) (local $oh_m1 i32)
    (local $y i32) (local $i i32) (local $base i32)
    (local $y0 i32) (local $y1 i32) (local $y2 i32) (local $y3 i32) (local $y4 i32) (local $y5 i32)
    (local $r0 i32) (local $r1 i32) (local $r2 i32) (local $r3 i32) (local $r4 i32) (local $r5 i32)
    (local $dst i32) (local $sum i32)

    (local.set $stride (i32.shl (local.get $tw) (i32.const 2)))
    (local.set $oh_m1 (i32.sub (local.get $oh) (i32.const 1)))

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
      (local.set $dst (i32.add (i32.const 3072272) (i32.mul (local.get $y) (local.get $stride))))

      (local.set $i (i32.const 0))
      (loop $l_i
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
        (br_if $l_i (i32.lt_u (local.get $i) (local.get $stride)))
      )

      (local.set $y (i32.add (local.get $y) (i32.const 1)))
      (br_if $l_y (i32.lt_u (local.get $y) (local.get $th)))
    ))

  ;; Stage 3: 3x3 Unsharp-mask sharpen (VERT_BUF 3072272 -> SHARP_BUF 3379472)
  (func $stage_unsharp_mask (param $tw i32) (param $th i32)
    (local $stride i32) (local $tw_m1 i32) (local $th_m1 i32)
    (local $y i32) (local $x i32) (local $c i32)
    (local $ym1 i32) (local $yp1 i32)
    (local $rm1 i32) (local $r0 i32) (local $rp1 i32) (local $dst i32)
    (local $xm1 i32) (local $x0 i32) (local $xp1 i32)
    (local $diag i32) (local $axial i32) (local $acc i32)

    (local.set $stride (i32.shl (local.get $tw) (i32.const 2)))
    (local.set $tw_m1 (i32.sub (local.get $tw) (i32.const 1)))
    (local.set $th_m1 (i32.sub (local.get $th) (i32.const 1)))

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

  ;; Stage 4: Spec-compliant QOI binary encode (SHARP_BUF 3379472 -> OUTPUT_BUF 3686672)
  (func $stage_qoi_encode (param $tw i32) (param $th i32) (result i32)
    (local $pos i32) (local $i i32) (local $pixel_count i32) (local $last_px_idx i32)
    (local $pr i32) (local $pg i32) (local $pb i32) (local $pa i32)
    (local $prev_px i32) (local $run i32)
    (local $off i32) (local $r i32) (local $g i32) (local $b i32) (local $a i32) (local $px i32)
    (local $idx i32) (local $idx_addr i32)
    (local $vr i32) (local $vg i32) (local $vb i32) (local $vg_r i32) (local $vg_b i32)

    ;; Write 14-byte QOI header ("qoif", BE tw, BE th, channels=4, colorspace=0)
    (i32.store8 (i32.const 3686672) (i32.const 0x71))
    (i32.store8 (i32.const 3686673) (i32.const 0x6f))
    (i32.store8 (i32.const 3686674) (i32.const 0x69))
    (i32.store8 (i32.const 3686675) (i32.const 0x66))
    (i32.store8 (i32.const 3686676) (i32.shr_u (local.get $tw) (i32.const 24)))
    (i32.store8 (i32.const 3686677) (i32.shr_u (local.get $tw) (i32.const 16)))
    (i32.store8 (i32.const 3686678) (i32.shr_u (local.get $tw) (i32.const 8)))
    (i32.store8 (i32.const 3686679) (local.get $tw))
    (i32.store8 (i32.const 3686680) (i32.shr_u (local.get $th) (i32.const 24)))
    (i32.store8 (i32.const 3686681) (i32.shr_u (local.get $th) (i32.const 16)))
    (i32.store8 (i32.const 3686682) (i32.shr_u (local.get $th) (i32.const 8)))
    (i32.store8 (i32.const 3686683) (local.get $th))
    (i32.store8 (i32.const 3686684) (i32.const 4))
    (i32.store8 (i32.const 3686685) (i32.const 0))
    (local.set $pos (i32.const 14))

    ;; Zero 64-entry running pixel index at 16..271
    (local.set $i (i32.const 0))
    (loop $l_zero_idx
      (i32.store (i32.add (i32.const 16) (i32.shl (local.get $i) (i32.const 2))) (i32.const 0))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $l_zero_idx (i32.lt_u (local.get $i) (i32.const 64)))
    )

    (local.set $pr (i32.const 0))
    (local.set $pg (i32.const 0))
    (local.set $pb (i32.const 0))
    (local.set $pa (i32.const 255))
    (local.set $prev_px (i32.const 0xff000000))
    (local.set $run (i32.const 0))
    (local.set $pixel_count (i32.mul (local.get $tw) (local.get $th)))
    (local.set $last_px_idx (i32.sub (local.get $pixel_count) (i32.const 1)))

    (local.set $i (i32.const 0))
    (loop $l_px
      (local.set $off (i32.add (i32.const 3379472) (i32.shl (local.get $i) (i32.const 2))))
      (local.set $px (i32.load (local.get $off)))

      (if (i32.eq (local.get $px) (local.get $prev_px))
        (then
          (local.set $run (i32.add (local.get $run) (i32.const 1)))
          (if (i32.or (i32.eq (local.get $run) (i32.const 62)) (i32.eq (local.get $i) (local.get $last_px_idx)))
            (then
              (i32.store8 (i32.add (i32.const 3686672) (local.get $pos))
                (i32.or (i32.const 0xc0) (i32.sub (local.get $run) (i32.const 1))))
              (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
              (local.set $run (i32.const 0))
            ))
        )
        (else
          (if (i32.gt_u (local.get $run) (i32.const 0))
            (then
              (i32.store8 (i32.add (i32.const 3686672) (local.get $pos))
                (i32.or (i32.const 0xc0) (i32.sub (local.get $run) (i32.const 1))))
              (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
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
          (local.set $idx_addr (i32.add (i32.const 16) (i32.shl (local.get $idx) (i32.const 2))))

          (if (i32.eq (i32.load (local.get $idx_addr)) (local.get $px))
            (then
              (i32.store8 (i32.add (i32.const 3686672) (local.get $pos)) (local.get $idx))
              (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
            )
            (else
              (i32.store (local.get $idx_addr) (local.get $px))
              (if (i32.eq (local.get $a) (local.get $pa))
                (then
                  (local.set $vr (call $sext8 (i32.sub (local.get $r) (local.get $pr))))
                  (local.set $vg (call $sext8 (i32.sub (local.get $g) (local.get $pg))))
                  (local.set $vb (call $sext8 (i32.sub (local.get $b) (local.get $pb))))
                  (local.set $vg_r (call $sext8 (i32.sub (local.get $vr) (local.get $vg))))
                  (local.set $vg_b (call $sext8 (i32.sub (local.get $vb) (local.get $vg))))

                  (if (i32.and
                        (i32.and (i32.ge_s (local.get $vr) (i32.const -2)) (i32.le_s (local.get $vr) (i32.const 1)))
                        (i32.and
                          (i32.and (i32.ge_s (local.get $vg) (i32.const -2)) (i32.le_s (local.get $vg) (i32.const 1)))
                          (i32.and (i32.ge_s (local.get $vb) (i32.const -2)) (i32.le_s (local.get $vb) (i32.const 1)))))
                    (then
                      (i32.store8 (i32.add (i32.const 3686672) (local.get $pos))
                        (i32.or
                          (i32.const 0x40)
                          (i32.or
                            (i32.shl (i32.add (local.get $vr) (i32.const 2)) (i32.const 4))
                            (i32.or
                              (i32.shl (i32.add (local.get $vg) (i32.const 2)) (i32.const 2))
                              (i32.add (local.get $vb) (i32.const 2))))))
                      (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
                    )
                    (else
                      (if (i32.and
                            (i32.and (i32.ge_s (local.get $vg) (i32.const -32)) (i32.le_s (local.get $vg) (i32.const 31)))
                            (i32.and
                              (i32.and (i32.ge_s (local.get $vg_r) (i32.const -8)) (i32.le_s (local.get $vg_r) (i32.const 7)))
                              (i32.and (i32.ge_s (local.get $vg_b) (i32.const -8)) (i32.le_s (local.get $vg_b) (i32.const 7)))))
                        (then
                          (i32.store8 (i32.add (i32.const 3686672) (local.get $pos))
                            (i32.or (i32.const 0x80) (i32.add (local.get $vg) (i32.const 32))))
                          (i32.store8 (i32.add (i32.const 3686673) (local.get $pos))
                            (i32.or (i32.shl (i32.add (local.get $vg_r) (i32.const 8)) (i32.const 4))
                                    (i32.add (local.get $vg_b) (i32.const 8))))
                          (local.set $pos (i32.add (local.get $pos) (i32.const 2)))
                        )
                        (else
                          (i32.store8 (i32.add (i32.const 3686672) (local.get $pos)) (i32.const 0xfe))
                          (i32.store8 (i32.add (i32.const 3686673) (local.get $pos)) (local.get $r))
                          (i32.store8 (i32.add (i32.const 3686674) (local.get $pos)) (local.get $g))
                          (i32.store8 (i32.add (i32.const 3686675) (local.get $pos)) (local.get $b))
                          (local.set $pos (i32.add (local.get $pos) (i32.const 4)))
                        ))
                    ))
                )
                (else
                  (i32.store8 (i32.add (i32.const 3686672) (local.get $pos)) (i32.const 0xff))
                  (i32.store8 (i32.add (i32.const 3686673) (local.get $pos)) (local.get $r))
                  (i32.store8 (i32.add (i32.const 3686674) (local.get $pos)) (local.get $g))
                  (i32.store8 (i32.add (i32.const 3686675) (local.get $pos)) (local.get $b))
                  (i32.store8 (i32.add (i32.const 3686676) (local.get $pos)) (local.get $a))
                  (local.set $pos (i32.add (local.get $pos) (i32.const 5)))
                ))
            ))

          (local.set $pr (local.get $r))
          (local.set $pg (local.get $g))
          (local.set $pb (local.get $b))
          (local.set $pa (local.get $a))
          (local.set $prev_px (local.get $px))
        ))

      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $l_px (i32.lt_u (local.get $i) (local.get $pixel_count)))
    )

    ;; 8-byte QOI end marker: 7 x 0x00 + 0x01
    (local.set $i (i32.const 0))
    (loop $l_end
      (i32.store8 (i32.add (i32.const 3686672) (local.get $pos)) (i32.const 0))
      (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $l_end (i32.lt_u (local.get $i) (i32.const 7)))
    )
    (i32.store8 (i32.add (i32.const 3686672) (local.get $pos)) (i32.const 1))
    (i32.add (local.get $pos) (i32.const 1)))

  (func (export "photo_thumbnail") (param $width i32) (param $height i32) (param $orient i32) (result i32)
    (local $ow i32) (local $oh i32) (local $tw i32) (local $th i32)
    (local $encoded_bytes i32) (local $qoi_hash i32) (local $i i32)

    (i32.store (i32.const 0) (i32.const 0))
    (i32.store (i32.const 4) (i32.const 0))
    (i32.store (i32.const 8) (i32.const 0))
    (i32.store (i32.const 12) (i32.const 0))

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

    (local.set $encoded_bytes (call $stage_qoi_encode (local.get $tw) (local.get $th)))
    (local.set $qoi_hash (i32.const 0x811c9dc5))
    (local.set $i (i32.const 0))
    (block $b_hash_done
      (loop $l_hash
        (br_if $b_hash_done (i32.ge_u (local.get $i) (local.get $encoded_bytes)))
        (local.set $qoi_hash
          (i32.mul
            (i32.xor (local.get $qoi_hash) (i32.load8_u (i32.add (i32.const 3686672) (local.get $i))))
            (i32.const 0x01000193)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $l_hash)
      )
    )

    (i32.store (i32.const 0) (local.get $tw))
    (i32.store (i32.const 4) (local.get $th))
    (i32.store (i32.const 8) (local.get $encoded_bytes))
    (i32.store (i32.const 12) (local.get $qoi_hash))
    (local.get $qoi_hash))
)
