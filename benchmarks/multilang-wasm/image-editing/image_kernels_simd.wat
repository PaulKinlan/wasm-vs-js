(module
  (memory (export "memory") 1 1)

  ;; Track B Raw WAT SIMD128 image-editing kernels (bit-identical to Track A).
  ;; Fixed page-0 ABI layout (bytes):
  ;;   SRC = 0, OUT = 16384, MASK / LUMA = 32768,
  ;;   STACK / HORIZ = 36864, COUNTERS (9 x u32) = 49152.

  (func (export "flood_fill")
    (param $width i32) (param $height i32) (param $seed_x i32) (param $seed_y i32)
    (local $seed_index i32) (local $seed_px i32)
    (local $vseed v128) (local $vthresh v128) (local $vhi v128) (local $vlo v128) (local $vpx v128)
    (local $sp i32) (local $max_sp i32)
    (local $stack_pops i32) (local $changed i32) (local $ntests i32)
    (local $total i32) (local $last_row i32) (local $w_m1 i32)
    (local $inner_rows i32) (local $inner_cols i32)
    (local $idx i32) (local $off i32) (local $x i32) (local $n i32) (local $packed i32)
    (local $ops_reads i32)

    ;; seed_index = seed_y * width + seed_x; seed_px = src32[seed_index]
    (local.set $seed_index
      (i32.add (i32.mul (local.get $seed_y) (local.get $width)) (local.get $seed_x)))
    (local.set $seed_px
      (i32.load (i32.shl (local.get $seed_index) (i32.const 2))))

    ;; Early exit if seed already equals replacement RGBA (34, 139, 230, 191) = 0xbfe68b22
    (if (i32.eq (local.get $seed_px) (i32.const -1075410142))
      (then
        (i32.store (i32.const 49152) (i32.const 4))
        (i32.store (i32.const 49156) (i32.const 4))
        (v128.store (i32.const 49160) (v128.const i64x2 0 0))
        (i64.store (i32.const 49176) (i64.const 0))
        (i32.store (i32.const 49184) (i32.const 0))
        (return)))

    ;; Precompute u8x16 saturating bounds [seed - 12, seed + 12] for branchless 4-channel check.
    (local.set $vseed (i32x4.splat (local.get $seed_px)))
    (local.set $vthresh (v128.const i8x16 12 12 12 12 12 12 12 12 12 12 12 12 12 12 12 12))
    (local.set $vhi (i8x16.add_sat_u (local.get $vseed) (local.get $vthresh)))
    (local.set $vlo (i8x16.sub_sat_u (local.get $vseed) (local.get $vthresh)))

    ;; Mark seed visited and push onto byte-addressed stack at 36864.
    (i32.store8 offset=32768 (local.get $seed_index) (i32.const 1))
    (local.set $sp (i32.const 36868))
    (local.set $max_sp (i32.const 36868))

    (local.set $total (i32.mul (local.get $width) (local.get $height)))
    (local.set $last_row (i32.sub (local.get $total) (local.get $width)))
    (local.set $w_m1 (i32.sub (local.get $width) (i32.const 1)))
    (local.set $inner_rows
      (select
        (i32.sub (local.get $total) (i32.shl (local.get $width) (i32.const 1)))
        (i32.const 0)
        (i32.gt_u (local.get $height) (i32.const 2))))
    (local.set $inner_cols
      (select
        (i32.sub (local.get $width) (i32.const 2))
        (i32.const 0)
        (i32.gt_u (local.get $width) (i32.const 2))))

    (if (i32.eqz (i32.and (local.get $width) (local.get $w_m1)))
      (then
        ;; Fast path: power-of-2 width (x = idx & (width - 1), zero div/mod).
        ;; Top-of-stack pixel stays in register $idx; memory stack [36864..$sp) holds deferred items.
        (local.set $sp (i32.const 36864))
        (local.set $idx (local.get $seed_index))
        (block $pow2_done
          (loop $pow2_loop
            (local.set $stack_pops (i32.add (local.get $stack_pops) (i32.const 1)))
            (local.set $off (i32.shl (local.get $idx) (i32.const 2)))

            (local.set $vpx (v128.load32_zero (local.get $off)))
            (if (i32.eqz
                  (i32x4.extract_lane 0
                    (v128.or
                      (i8x16.sub_sat_u (local.get $vpx) (local.get $vhi))
                      (i8x16.sub_sat_u (local.get $vlo) (local.get $vpx)))))
              (then
                (i32.store offset=16384 (local.get $off) (i32.const -1075410142))
                (local.set $changed (i32.add (local.get $changed) (i32.const 1)))
                (local.set $x (i32.and (local.get $idx) (local.get $w_m1)))

                (if (i32.and
                      (i32.lt_u (i32.sub (local.get $idx) (local.get $width)) (local.get $inner_rows))
                      (i32.lt_u (i32.sub (local.get $x) (i32.const 1)) (local.get $inner_cols)))
                  (then
                    ;; Interior fast path: all 4 neighbors strictly in bounds.
                    (local.set $ntests (i32.add (local.get $ntests) (i32.const 4)))
                    ;; Up: idx - width
                    (local.set $n (i32.sub (local.get $idx) (local.get $width)))
                    (if (i32.eqz (i32.load8_u offset=32768 (local.get $n)))
                      (then
                        (i32.store8 offset=32768 (local.get $n) (i32.const 1))
                        (i32.store (local.get $sp) (local.get $n))
                        (local.set $sp (i32.add (local.get $sp) (i32.const 4)))))
                    ;; Right: idx + 1
                    (if (i32.eqz (i32.load8_u offset=32769 (local.get $idx)))
                      (then
                        (i32.store8 offset=32769 (local.get $idx) (i32.const 1))
                        (i32.store (local.get $sp) (i32.add (local.get $idx) (i32.const 1)))
                        (local.set $sp (i32.add (local.get $sp) (i32.const 4)))))
                    ;; Down: idx + width
                    (local.set $n (i32.add (local.get $idx) (local.get $width)))
                    (if (i32.eqz (i32.load8_u offset=32768 (local.get $n)))
                      (then
                        (i32.store8 offset=32768 (local.get $n) (i32.const 1))
                        (i32.store (local.get $sp) (local.get $n))
                        (local.set $sp (i32.add (local.get $sp) (i32.const 4)))))
                    ;; Left: idx - 1 (last DFS push -> continue directly in $idx without stack round-trip)
                    (if (i32.eqz (i32.load8_u offset=32767 (local.get $idx)))
                      (then
                        (i32.store8 offset=32767 (local.get $idx) (i32.const 1))
                        (local.set $idx (i32.sub (local.get $idx) (i32.const 1)))
                        (local.set $n (i32.add (local.get $sp) (i32.const 4)))
                        (local.set $max_sp
                          (select (local.get $n) (local.get $max_sp)
                            (i32.gt_u (local.get $n) (local.get $max_sp))))
                        (br $pow2_loop))))
                  (else
                    ;; Border path.
                    (if (i32.ge_u (local.get $idx) (local.get $width))
                      (then
                        (local.set $ntests (i32.add (local.get $ntests) (i32.const 1)))
                        (local.set $n (i32.sub (local.get $idx) (local.get $width)))
                        (if (i32.eqz (i32.load8_u offset=32768 (local.get $n)))
                          (then
                            (i32.store8 offset=32768 (local.get $n) (i32.const 1))
                            (i32.store (local.get $sp) (local.get $n))
                            (local.set $sp (i32.add (local.get $sp) (i32.const 4)))))))
                    (if (i32.lt_u (local.get $x) (local.get $w_m1))
                      (then
                        (local.set $ntests (i32.add (local.get $ntests) (i32.const 1)))
                        (if (i32.eqz (i32.load8_u offset=32769 (local.get $idx)))
                          (then
                            (i32.store8 offset=32769 (local.get $idx) (i32.const 1))
                            (i32.store (local.get $sp) (i32.add (local.get $idx) (i32.const 1)))
                            (local.set $sp (i32.add (local.get $sp) (i32.const 4)))))))
                    (if (i32.lt_u (local.get $idx) (local.get $last_row))
                      (then
                        (local.set $ntests (i32.add (local.get $ntests) (i32.const 1)))
                        (local.set $n (i32.add (local.get $idx) (local.get $width)))
                        (if (i32.eqz (i32.load8_u offset=32768 (local.get $n)))
                          (then
                            (i32.store8 offset=32768 (local.get $n) (i32.const 1))
                            (i32.store (local.get $sp) (local.get $n))
                            (local.set $sp (i32.add (local.get $sp) (i32.const 4)))))))
                    (if (local.get $x)
                      (then
                        (local.set $ntests (i32.add (local.get $ntests) (i32.const 1)))
                        (local.set $n (i32.sub (local.get $idx) (i32.const 1)))
                        (if (i32.eqz (i32.load8_u offset=32768 (local.get $n)))
                          (then
                            (i32.store8 offset=32768 (local.get $n) (i32.const 1))
                            (i32.store (local.get $sp) (local.get $n))
                            (local.set $sp (i32.add (local.get $sp) (i32.const 4)))))))))

                (local.set $max_sp
                  (select (local.get $sp) (local.get $max_sp)
                    (i32.gt_u (local.get $sp) (local.get $max_sp))))))

            (br_if $pow2_done (i32.eq (local.get $sp) (i32.const 36864)))
            (local.set $sp (i32.sub (local.get $sp) (i32.const 4)))
            (local.set $idx (i32.load (local.get $sp)))
            (br $pow2_loop))))
      (else
        ;; General width path: stack stores packed (idx << 16) | x, zero div/mod.
        (i32.store (i32.const 36864)
          (i32.or (i32.shl (local.get $seed_index) (i32.const 16)) (local.get $seed_x)))
        (loop $gen_loop
          (local.set $sp (i32.sub (local.get $sp) (i32.const 4)))
          (local.set $packed (i32.load (local.get $sp)))
          (local.set $idx (i32.shr_u (local.get $packed) (i32.const 16)))
          (local.set $x (i32.and (local.get $packed) (i32.const 65535)))
          (local.set $stack_pops (i32.add (local.get $stack_pops) (i32.const 1)))
          (local.set $off (i32.shl (local.get $idx) (i32.const 2)))

          (local.set $vpx (v128.load32_zero (local.get $off)))
          (if (i32.eqz
                (i32x4.extract_lane 0
                  (v128.or
                    (i8x16.sub_sat_u (local.get $vpx) (local.get $vhi))
                    (i8x16.sub_sat_u (local.get $vlo) (local.get $vpx)))))
            (then
              (i32.store offset=16384 (local.get $off) (i32.const -1075410142))
              (local.set $changed (i32.add (local.get $changed) (i32.const 1)))

              (if (i32.ge_u (local.get $idx) (local.get $width))
                (then
                  (local.set $ntests (i32.add (local.get $ntests) (i32.const 1)))
                  (local.set $n (i32.sub (local.get $idx) (local.get $width)))
                  (if (i32.eqz (i32.load8_u offset=32768 (local.get $n)))
                    (then
                      (i32.store8 offset=32768 (local.get $n) (i32.const 1))
                      (i32.store (local.get $sp)
                        (i32.or (i32.shl (local.get $n) (i32.const 16)) (local.get $x)))
                      (local.set $sp (i32.add (local.get $sp) (i32.const 4)))))))
              (if (i32.lt_u (local.get $x) (local.get $w_m1))
                (then
                  (local.set $ntests (i32.add (local.get $ntests) (i32.const 1)))
                  (local.set $n (i32.add (local.get $idx) (i32.const 1)))
                  (if (i32.eqz (i32.load8_u offset=32768 (local.get $n)))
                    (then
                      (i32.store8 offset=32768 (local.get $n) (i32.const 1))
                      (i32.store (local.get $sp)
                        (i32.or
                          (i32.shl (local.get $n) (i32.const 16))
                          (i32.add (local.get $x) (i32.const 1))))
                      (local.set $sp (i32.add (local.get $sp) (i32.const 4)))))))
              (if (i32.lt_u (local.get $idx) (local.get $last_row))
                (then
                  (local.set $ntests (i32.add (local.get $ntests) (i32.const 1)))
                  (local.set $n (i32.add (local.get $idx) (local.get $width)))
                  (if (i32.eqz (i32.load8_u offset=32768 (local.get $n)))
                    (then
                      (i32.store8 offset=32768 (local.get $n) (i32.const 1))
                      (i32.store (local.get $sp)
                        (i32.or (i32.shl (local.get $n) (i32.const 16)) (local.get $x)))
                      (local.set $sp (i32.add (local.get $sp) (i32.const 4)))))))
              (if (local.get $x)
                (then
                  (local.set $ntests (i32.add (local.get $ntests) (i32.const 1)))
                  (local.set $n (i32.sub (local.get $idx) (i32.const 1)))
                  (if (i32.eqz (i32.load8_u offset=32768 (local.get $n)))
                    (then
                      (i32.store8 offset=32768 (local.get $n) (i32.const 1))
                      (i32.store (local.get $sp)
                        (i32.or
                          (i32.shl (local.get $n) (i32.const 16))
                          (i32.sub (local.get $x) (i32.const 1))))
                      (local.set $sp (i32.add (local.get $sp) (i32.const 4)))))))

              (local.set $max_sp
                (select (local.get $sp) (local.get $max_sp)
                  (i32.gt_u (local.get $sp) (local.get $max_sp))))))

          (br_if $gen_loop (i32.ne (local.get $sp) (i32.const 36864))))))

    ;; Write exact 9 ABI counters at 49152 using algebraic identities.
    ;; stack_pushes == stack_pops == visited_pixels
    (local.set $ops_reads
      (i32.add
        (i32.add (i32.const 4) (i32.shl (local.get $stack_pops) (i32.const 3)))
        (local.get $ntests)))
    (i32.store (i32.const 49152) (local.get $ops_reads))
    (i32.store (i32.const 49156) (local.get $ops_reads))
    (i32.store (i32.const 49160)
      (i32.add
        (i32.mul (local.get $stack_pops) (i32.const 5))
        (i32.shl (local.get $changed) (i32.const 2))))
    (i32.store (i32.const 49164) (local.get $stack_pops))
    (i32.store (i32.const 49168) (local.get $changed))
    (i32.store (i32.const 49172) (local.get $ntests))
    (i32.store (i32.const 49176) (local.get $stack_pops))
    (i32.store (i32.const 49180) (local.get $stack_pops))
    (i32.store (i32.const 49184)
      (i32.shr_u (i32.sub (local.get $max_sp) (i32.const 36864)) (i32.const 2))))

  ;; Helper: Vertical [1, 2, 1] + alpha-preserving RGBA write over a contiguous span of `count` pixels.
  ;; tptr/mptr/bptr point into HORIZ (u16), sptr points into SRC (u8, OUT = sptr + 16384).
  (func $vertical_span
    (param $tptr i32) (param $mptr i32) (param $bptr i32) (param $sptr i32) (param $count i32)
    (local $k8 v128) (local $vm v128) (local $val v128) (local $s0 v128) (local $s1 v128)
    (local $end_vec i32) (local $end_all i32) (local $v i32)

    (local.set $k8 (v128.const i16x8 8 8 8 8 8 8 8 8))
    (local.set $end_all (i32.add (local.get $sptr) (i32.shl (local.get $count) (i32.const 2))))
    (local.set $end_vec
      (i32.add (local.get $sptr) (i32.shl (i32.and (local.get $count) (i32.const -8)) (i32.const 2))))

    (if (i32.lt_u (local.get $sptr) (local.get $end_vec))
      (then
        (loop $v8
          (local.set $vm (v128.load (local.get $mptr)))
          (local.set $val
            (i16x8.shr_u
              (i16x8.add
                (i16x8.add (v128.load (local.get $tptr)) (v128.load (local.get $bptr)))
                (i16x8.add (i16x8.add (local.get $vm) (local.get $vm)) (local.get $k8)))
              (i32.const 4)))
          (local.set $s0 (v128.load (local.get $sptr)))
          (local.set $s1 (v128.load offset=16 (local.get $sptr)))
          (v128.store offset=16384 (local.get $sptr)
            (i8x16.shuffle 0 0 0 19 2 2 2 23 4 4 4 27 6 6 6 31 (local.get $val) (local.get $s0)))
          (v128.store offset=16400 (local.get $sptr)
            (i8x16.shuffle 8 8 8 19 10 10 10 23 12 12 12 27 14 14 14 31 (local.get $val) (local.get $s1)))

          (local.set $tptr (i32.add (local.get $tptr) (i32.const 16)))
          (local.set $mptr (i32.add (local.get $mptr) (i32.const 16)))
          (local.set $bptr (i32.add (local.get $bptr) (i32.const 16)))
          (local.set $sptr (i32.add (local.get $sptr) (i32.const 32)))
          (br_if $v8 (i32.lt_u (local.get $sptr) (local.get $end_vec))))))

    (if (i32.lt_u (local.get $sptr) (local.get $end_all))
      (then
        (loop $v1
          (local.set $v
            (i32.shr_u
              (i32.add
                (i32.add
                  (i32.add (i32.load16_u (local.get $tptr)) (i32.shl (i32.load16_u (local.get $mptr)) (i32.const 1)))
                  (i32.load16_u (local.get $bptr)))
                (i32.const 8))
              (i32.const 4)))
          (i32.store offset=16384 (local.get $sptr)
            (i32.or
              (i32.mul (local.get $v) (i32.const 65793))
              (i32.and (i32.load (local.get $sptr)) (i32.const -16777216))))
          (local.set $tptr (i32.add (local.get $tptr) (i32.const 2)))
          (local.set $mptr (i32.add (local.get $mptr) (i32.const 2)))
          (local.set $bptr (i32.add (local.get $bptr) (i32.const 2)))
          (local.set $sptr (i32.add (local.get $sptr) (i32.const 4)))
          (br_if $v1 (i32.lt_u (local.get $sptr) (local.get $end_all)))))))

  (func (export "luma_gaussian_pipeline") (param $width i32) (param $height i32)
    (local $pixels i32) (local $i i32) (local $p i32) (local $vec_end i32)
    (local $k77 v128) (local $k150 v128) (local $k29 v128) (local $k128 v128)
    (local $p0 v128) (local $p1 v128) (local $p2 v128) (local $p3 v128)
    (local $rb0 v128) (local $rb1 v128) (local $ga0 v128) (local $ga1 v128)
    (local $vr v128) (local $vg v128) (local $vb v128)
    (local $s0 v128) (local $s1 v128)
    (local $y i32) (local $lrow i32) (local $hrow i32) (local $row_hbytes i32)
    (local $lp i32) (local $hp i32) (local $lp_end i32) (local $tail_off i32)
    (local $vm v128) (local $vl v128) (local $vrh v128)
    (local $x i32) (local $w_m1 i32) (local $last_h i32)

    (local.set $pixels (i32.mul (local.get $width) (local.get $height)))
    (if (i32.eqz (local.get $pixels))
      (then
        (v128.store (i32.const 49152) (v128.const i64x2 0 0))
        (v128.store (i32.const 49168) (v128.const i64x2 0 0))
        (i32.store (i32.const 49184) (i32.const 0))
        (return)))

    ;; Pass 1: Integer luma (77*R + 150*G + 29*B + 128) >> 8
    ;; 16 pixels/iter using uzp1/uzp2 deinterleave + i16x8.extmul_low/high_i8x16_u + uzp2 high-byte pack.
    (local.set $k77  (v128.const i8x16 77 77 77 77 77 77 77 77 77 77 77 77 77 77 77 77))
    (local.set $k150 (v128.const i8x16 150 150 150 150 150 150 150 150 150 150 150 150 150 150 150 150))
    (local.set $k29  (v128.const i8x16 29 29 29 29 29 29 29 29 29 29 29 29 29 29 29 29))
    (local.set $k128 (v128.const i16x8 128 128 128 128 128 128 128 128))

    (local.set $vec_end (i32.and (local.get $pixels) (i32.const -16)))
    (if (local.get $vec_end)
      (then
        (loop $luma16
          (local.set $p0 (v128.load (local.get $p)))
          (local.set $p1 (v128.load offset=16 (local.get $p)))
          (local.set $p2 (v128.load offset=32 (local.get $p)))
          (local.set $p3 (v128.load offset=48 (local.get $p)))

          (local.set $rb0 (i8x16.shuffle 0 2 4 6 8 10 12 14 16 18 20 22 24 26 28 30 (local.get $p0) (local.get $p1)))
          (local.set $rb1 (i8x16.shuffle 0 2 4 6 8 10 12 14 16 18 20 22 24 26 28 30 (local.get $p2) (local.get $p3)))
          (local.set $ga0 (i8x16.shuffle 1 3 5 7 9 11 13 15 17 19 21 23 25 27 29 31 (local.get $p0) (local.get $p1)))
          (local.set $ga1 (i8x16.shuffle 1 3 5 7 9 11 13 15 17 19 21 23 25 27 29 31 (local.get $p2) (local.get $p3)))

          (local.set $vr (i8x16.shuffle 0 2 4 6 8 10 12 14 16 18 20 22 24 26 28 30 (local.get $rb0) (local.get $rb1)))
          (local.set $vb (i8x16.shuffle 1 3 5 7 9 11 13 15 17 19 21 23 25 27 29 31 (local.get $rb0) (local.get $rb1)))
          (local.set $vg (i8x16.shuffle 0 2 4 6 8 10 12 14 16 18 20 22 24 26 28 30 (local.get $ga0) (local.get $ga1)))

          (local.set $s0
            (i16x8.add
              (i16x8.add
                (i16x8.extmul_low_i8x16_u (local.get $vr) (local.get $k77))
                (i16x8.extmul_low_i8x16_u (local.get $vg) (local.get $k150)))
              (i16x8.add
                (i16x8.extmul_low_i8x16_u (local.get $vb) (local.get $k29))
                (local.get $k128))))

          (local.set $s1
            (i16x8.add
              (i16x8.add
                (i16x8.extmul_high_i8x16_u (local.get $vr) (local.get $k77))
                (i16x8.extmul_high_i8x16_u (local.get $vg) (local.get $k150)))
              (i16x8.add
                (i16x8.extmul_high_i8x16_u (local.get $vb) (local.get $k29))
                (local.get $k128))))

          (v128.store offset=32768 (local.get $i)
            (i8x16.shuffle 1 3 5 7 9 11 13 15 17 19 21 23 25 27 29 31 (local.get $s0) (local.get $s1)))

          (local.set $p (i32.add (local.get $p) (i32.const 64)))
          (local.set $i (i32.add (local.get $i) (i32.const 16)))
          (br_if $luma16 (i32.lt_u (local.get $i) (local.get $vec_end))))))

    (if (i32.lt_u (local.get $i) (local.get $pixels))
      (then
        (loop $luma1
          (i32.store8 offset=32768 (local.get $i)
            (i32.shr_u
              (i32.add
                (i32.add
                  (i32.add
                    (i32.mul (i32.load8_u (local.get $p)) (i32.const 77))
                    (i32.mul (i32.load8_u offset=1 (local.get $p)) (i32.const 150)))
                  (i32.mul (i32.load8_u offset=2 (local.get $p)) (i32.const 29)))
                (i32.const 128))
              (i32.const 8)))
          (local.set $p (i32.add (local.get $p) (i32.const 4)))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br_if $luma1 (i32.lt_u (local.get $i) (local.get $pixels))))))

    ;; Pass 2: Horizontal [1, 2, 1] per row with clamped borders.
    ;; 8 pixels/iter using v128.load8x8_u + boundary shuffles for width >= 9.
    (local.set $lrow (i32.const 32768))
    (local.set $hrow (i32.const 36864))
    (local.set $row_hbytes (i32.shl (local.get $width) (i32.const 1)))

    (if (i32.ge_u (local.get $width) (i32.const 9))
      (then
        (local.set $tail_off (i32.shl (i32.sub (local.get $width) (i32.const 8)) (i32.const 1)))
        (local.set $y (i32.const 0))
        (loop $hrow_vec
          ;; First 8 pixels [0..7] with left clamp.
          (local.set $vm (v128.load8x8_u (local.get $lrow)))
          (local.set $vl (i8x16.shuffle 0 1 0 1 2 3 4 5 6 7 8 9 10 11 12 13 (local.get $vm) (local.get $vm)))
          (local.set $vrh (v128.load8x8_u offset=1 (local.get $lrow)))
          (v128.store (local.get $hrow)
            (i16x8.add (i16x8.add (local.get $vl) (local.get $vrh)) (i16x8.add (local.get $vm) (local.get $vm))))

          ;; Interior 8-pixel chunks: x = 8; x + 8 < width; x += 8
          (local.set $lp (i32.add (local.get $lrow) (i32.const 7)))
          (local.set $lp_end (i32.sub (i32.add (local.get $lrow) (local.get $width)) (i32.const 9)))
          (local.set $hp (i32.add (local.get $hrow) (i32.const 16)))
          (if (i32.lt_u (local.get $lp) (local.get $lp_end))
            (then
              (loop $hmid8
                (local.set $vl (v128.load8x8_u (local.get $lp)))
                (local.set $vm (v128.load8x8_u offset=1 (local.get $lp)))
                (local.set $vrh (v128.load8x8_u offset=2 (local.get $lp)))
                (v128.store (local.get $hp)
                  (i16x8.add (i16x8.add (local.get $vl) (local.get $vrh)) (i16x8.add (local.get $vm) (local.get $vm))))
                (local.set $lp (i32.add (local.get $lp) (i32.const 8)))
                (local.set $hp (i32.add (local.get $hp) (i32.const 16)))
                (br_if $hmid8 (i32.lt_u (local.get $lp) (local.get $lp_end))))))

          ;; Tail 8 pixels [width-8..width-1] with right clamp.
          (local.set $vl (v128.load8x8_u (local.get $lp_end)))
          (local.set $vm (v128.load8x8_u offset=1 (local.get $lp_end)))
          (local.set $vrh (i8x16.shuffle 2 3 4 5 6 7 8 9 10 11 12 13 14 15 14 15 (local.get $vm) (local.get $vm)))
          (v128.store (i32.add (local.get $hrow) (local.get $tail_off))
            (i16x8.add (i16x8.add (local.get $vl) (local.get $vrh)) (i16x8.add (local.get $vm) (local.get $vm))))

          (local.set $lrow (i32.add (local.get $lrow) (local.get $width)))
          (local.set $hrow (i32.add (local.get $hrow) (local.get $row_hbytes)))
          (local.set $y (i32.add (local.get $y) (i32.const 1)))
          (br_if $hrow_vec (i32.lt_u (local.get $y) (local.get $height)))))
      (else
        ;; Scalar horizontal fallback for narrow widths (1..8).
        (local.set $w_m1 (i32.sub (local.get $width) (i32.const 1)))
        (local.set $y (i32.const 0))
        (loop $hrow_small
          (if (i32.eq (local.get $width) (i32.const 1))
            (then
              (i32.store16 (local.get $hrow)
                (i32.shl (i32.load8_u (local.get $lrow)) (i32.const 2))))
            (else
              (i32.store16 (local.get $hrow)
                (i32.add
                  (i32.mul (i32.load8_u (local.get $lrow)) (i32.const 3))
                  (i32.load8_u offset=1 (local.get $lrow))))
              (local.set $x (i32.const 1))
              (if (i32.lt_u (local.get $x) (local.get $w_m1))
                (then
                  (loop $hsmall_mid
                    (i32.store16 (i32.add (local.get $hrow) (i32.shl (local.get $x) (i32.const 1)))
                      (i32.add
                        (i32.add
                          (i32.load8_u (i32.sub (i32.add (local.get $lrow) (local.get $x)) (i32.const 1)))
                          (i32.shl (i32.load8_u (i32.add (local.get $lrow) (local.get $x))) (i32.const 1)))
                        (i32.load8_u (i32.add (i32.add (local.get $lrow) (local.get $x)) (i32.const 1)))))
                    (local.set $x (i32.add (local.get $x) (i32.const 1)))
                    (br_if $hsmall_mid (i32.lt_u (local.get $x) (local.get $w_m1))))))
              (i32.store16 (i32.add (local.get $hrow) (i32.shl (local.get $w_m1) (i32.const 1)))
                (i32.add
                  (i32.load8_u (i32.sub (i32.add (local.get $lrow) (local.get $w_m1)) (i32.const 1)))
                  (i32.mul (i32.load8_u (i32.add (local.get $lrow) (local.get $w_m1))) (i32.const 3))))))
          (local.set $lrow (i32.add (local.get $lrow) (local.get $width)))
          (local.set $hrow (i32.add (local.get $hrow) (local.get $row_hbytes)))
          (local.set $y (i32.add (local.get $y) (i32.const 1)))
          (br_if $hrow_small (i32.lt_u (local.get $y) (local.get $height))))))

    ;; Pass 3: Vertical [1, 2, 1] + alpha-preserving RGBA write.
    ;; Split into top row, flat contiguous interior span (rows 1..height-2), and bottom row.
    (if (i32.eq (local.get $height) (i32.const 1))
      (then
        (call $vertical_span
          (i32.const 36864) (i32.const 36864) (i32.const 36864) (i32.const 0) (local.get $width)))
      (else
        ;; Row 0: top=row0, mid=row0, bot=row1
        (call $vertical_span
          (i32.const 36864)
          (i32.const 36864)
          (i32.add (i32.const 36864) (local.get $row_hbytes))
          (i32.const 0)
          (local.get $width))
        ;; Interior rows 1..height-2 in one flat contiguous SIMD sweep
        (if (i32.gt_u (local.get $height) (i32.const 2))
          (then
            (call $vertical_span
              (i32.const 36864)
              (i32.add (i32.const 36864) (local.get $row_hbytes))
              (i32.add (i32.const 36864) (i32.shl (local.get $row_hbytes) (i32.const 1)))
              (i32.shl (local.get $width) (i32.const 2))
              (i32.mul (i32.sub (local.get $height) (i32.const 2)) (local.get $width)))))
        ;; Last row: top=row(h-2), mid=row(h-1), bot=row(h-1)
        (local.set $last_h
          (i32.add (i32.const 36864)
            (i32.mul (i32.sub (local.get $height) (i32.const 1)) (local.get $row_hbytes))))
        (call $vertical_span
          (i32.sub (local.get $last_h) (local.get $row_hbytes))
          (local.get $last_h)
          (local.get $last_h)
          (i32.shl (i32.mul (i32.sub (local.get $height) (i32.const 1)) (local.get $width)) (i32.const 2))
          (local.get $width))))

    ;; Write exact 9 ABI counters at 49152.
    (i32.store (i32.const 49152) (i32.mul (local.get $pixels) (i32.const 19)))
    (i32.store (i32.const 49156) (i32.mul (local.get $pixels) (i32.const 13)))
    (i32.store (i32.const 49160) (i32.mul (local.get $pixels) (i32.const 7)))
    (i32.store (i32.const 49164) (local.get $pixels))
    (v128.store (i32.const 49168) (v128.const i64x2 0 0))
    (i32.store (i32.const 49184) (i32.const 0)))
)
