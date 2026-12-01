(module
  (memory (export "memory") 64 64)

  ;; Track B Raw WAT SIMD128 PolyBench panel (bit-identical, 0 ULP to Track A).
  ;; Kernels: gemm, cholesky, stencil5, jacobi2d (double precision f64 / f64x2).

  ;; PolyBench GEMM: C = beta * C + alpha * A * B in exact i/k/j IEEE-754 order.
  ;; Hoists alpha * A[i, k], unrolls k by 4 to cut C traffic 4x, vectorizes j 4-wide (2 x f64x2).
  (func (export "gemm")
    (param $a i32) (param $b i32) (param $c i32)
    (param $ni i32) (param $nj i32) (param $nk i32)
    (param $alpha f64) (param $beta f64)
    (local $i i32) (local $k i32)
    (local $row_c_bytes i32) (local $row_a_bytes i32) (local $row_b_x4 i32) (local $vec4_bytes i32)
    (local $a_row i32) (local $c_row i32) (local $c_end i32) (local $c_end4 i32)
    (local $ap i32) (local $cp i32) (local $b_row i32)
    (local $b0 i32) (local $b1 i32) (local $b2 i32) (local $b3 i32)
    (local $vbeta v128) (local $va0 v128) (local $va1 v128) (local $va2 v128) (local $va3 v128)
    (local $vc0 v128) (local $vc1 v128)
    (local $as0 f64) (local $as1 f64) (local $as2 f64) (local $as3 f64) (local $s f64)

    (if (i32.or (i32.eqz (local.get $ni)) (i32.eqz (local.get $nj)))
      (then (return)))

    (local.set $row_c_bytes (i32.shl (local.get $nj) (i32.const 3)))
    (local.set $row_a_bytes (i32.shl (local.get $nk) (i32.const 3)))
    (local.set $row_b_x4 (i32.shl (local.get $row_c_bytes) (i32.const 2)))
    (local.set $vec4_bytes (i32.shl (i32.and (local.get $nj) (i32.const -4)) (i32.const 3)))
    (local.set $vbeta (f64x2.splat (local.get $beta)))

    (local.set $a_row (local.get $a))
    (local.set $c_row (local.get $c))
    (local.set $i (i32.const 0))

    (loop $loop_i
      (local.set $c_end (i32.add (local.get $c_row) (local.get $row_c_bytes)))
      (local.set $c_end4 (i32.add (local.get $c_row) (local.get $vec4_bytes)))

      ;; Scale row C[i, 0..nj-1] *= beta using 4-wide f64x2 + 2-wide + scalar tail.
      (local.set $cp (local.get $c_row))
      (if (i32.lt_u (local.get $cp) (local.get $c_end4))
        (then
          (loop $scale4
            (v128.store (local.get $cp)
              (f64x2.mul (v128.load (local.get $cp)) (local.get $vbeta)))
            (v128.store offset=16 (local.get $cp)
              (f64x2.mul (v128.load offset=16 (local.get $cp)) (local.get $vbeta)))
            (local.set $cp (i32.add (local.get $cp) (i32.const 32)))
            (br_if $scale4 (i32.lt_u (local.get $cp) (local.get $c_end4))))))
      (if (i32.le_u (i32.add (local.get $cp) (i32.const 16)) (local.get $c_end))
        (then
          (v128.store (local.get $cp)
            (f64x2.mul (v128.load (local.get $cp)) (local.get $vbeta)))
          (local.set $cp (i32.add (local.get $cp) (i32.const 16)))))
      (if (i32.lt_u (local.get $cp) (local.get $c_end))
        (then
          (f64.store (local.get $cp)
            (f64.mul (f64.load (local.get $cp)) (local.get $beta)))))

      ;; Accumulate k = 0..nk-1 in 4x k-unrolled blocks (preserving exact sequential k order).
      (local.set $k (i32.const 0))
      (local.set $ap (local.get $a_row))
      (local.set $b_row (local.get $b))

      (if (i32.ge_u (local.get $nk) (i32.const 4))
        (then
          (loop $loop_k4
            (local.set $as0 (f64.mul (local.get $alpha) (f64.load (local.get $ap))))
            (local.set $as1 (f64.mul (local.get $alpha) (f64.load offset=8 (local.get $ap))))
            (local.set $as2 (f64.mul (local.get $alpha) (f64.load offset=16 (local.get $ap))))
            (local.set $as3 (f64.mul (local.get $alpha) (f64.load offset=24 (local.get $ap))))
            (local.set $va0 (f64x2.splat (local.get $as0)))
            (local.set $va1 (f64x2.splat (local.get $as1)))
            (local.set $va2 (f64x2.splat (local.get $as2)))
            (local.set $va3 (f64x2.splat (local.get $as3)))

            (local.set $b0 (local.get $b_row))
            (local.set $b1 (i32.add (local.get $b0) (local.get $row_c_bytes)))
            (local.set $b2 (i32.add (local.get $b1) (local.get $row_c_bytes)))
            (local.set $b3 (i32.add (local.get $b2) (local.get $row_c_bytes)))
            (local.set $cp (local.get $c_row))

            ;; 4-wide j loop (2 x f64x2)
            (if (i32.lt_u (local.get $cp) (local.get $c_end4))
              (then
                (loop $j4_k4
                  (local.set $vc0 (v128.load (local.get $cp)))
                  (local.set $vc1 (v128.load offset=16 (local.get $cp)))

                  (local.set $vc0 (f64x2.add (local.get $vc0) (f64x2.mul (local.get $va0) (v128.load (local.get $b0)))))
                  (local.set $vc1 (f64x2.add (local.get $vc1) (f64x2.mul (local.get $va0) (v128.load offset=16 (local.get $b0)))))

                  (local.set $vc0 (f64x2.add (local.get $vc0) (f64x2.mul (local.get $va1) (v128.load (local.get $b1)))))
                  (local.set $vc1 (f64x2.add (local.get $vc1) (f64x2.mul (local.get $va1) (v128.load offset=16 (local.get $b1)))))

                  (local.set $vc0 (f64x2.add (local.get $vc0) (f64x2.mul (local.get $va2) (v128.load (local.get $b2)))))
                  (local.set $vc1 (f64x2.add (local.get $vc1) (f64x2.mul (local.get $va2) (v128.load offset=16 (local.get $b2)))))

                  (local.set $vc0 (f64x2.add (local.get $vc0) (f64x2.mul (local.get $va3) (v128.load (local.get $b3)))))
                  (local.set $vc1 (f64x2.add (local.get $vc1) (f64x2.mul (local.get $va3) (v128.load offset=16 (local.get $b3)))))

                  (v128.store (local.get $cp) (local.get $vc0))
                  (v128.store offset=16 (local.get $cp) (local.get $vc1))

                  (local.set $cp (i32.add (local.get $cp) (i32.const 32)))
                  (local.set $b0 (i32.add (local.get $b0) (i32.const 32)))
                  (local.set $b1 (i32.add (local.get $b1) (i32.const 32)))
                  (local.set $b2 (i32.add (local.get $b2) (i32.const 32)))
                  (local.set $b3 (i32.add (local.get $b3) (i32.const 32)))
                  (br_if $j4_k4 (i32.lt_u (local.get $cp) (local.get $c_end4))))))

            ;; 2-wide j tail
            (if (i32.le_u (i32.add (local.get $cp) (i32.const 16)) (local.get $c_end))
              (then
                (local.set $vc0 (v128.load (local.get $cp)))
                (local.set $vc0 (f64x2.add (local.get $vc0) (f64x2.mul (local.get $va0) (v128.load (local.get $b0)))))
                (local.set $vc0 (f64x2.add (local.get $vc0) (f64x2.mul (local.get $va1) (v128.load (local.get $b1)))))
                (local.set $vc0 (f64x2.add (local.get $vc0) (f64x2.mul (local.get $va2) (v128.load (local.get $b2)))))
                (local.set $vc0 (f64x2.add (local.get $vc0) (f64x2.mul (local.get $va3) (v128.load (local.get $b3)))))
                (v128.store (local.get $cp) (local.get $vc0))
                (local.set $cp (i32.add (local.get $cp) (i32.const 16)))
                (local.set $b0 (i32.add (local.get $b0) (i32.const 16)))
                (local.set $b1 (i32.add (local.get $b1) (i32.const 16)))
                (local.set $b2 (i32.add (local.get $b2) (i32.const 16)))
                (local.set $b3 (i32.add (local.get $b3) (i32.const 16)))))

            ;; 1-wide scalar j tail
            (if (i32.lt_u (local.get $cp) (local.get $c_end))
              (then
                (local.set $s (f64.load (local.get $cp)))
                (local.set $s (f64.add (local.get $s) (f64.mul (local.get $as0) (f64.load (local.get $b0)))))
                (local.set $s (f64.add (local.get $s) (f64.mul (local.get $as1) (f64.load (local.get $b1)))))
                (local.set $s (f64.add (local.get $s) (f64.mul (local.get $as2) (f64.load (local.get $b2)))))
                (local.set $s (f64.add (local.get $s) (f64.mul (local.get $as3) (f64.load (local.get $b3)))))
                (f64.store (local.get $cp) (local.get $s))))

            (local.set $ap (i32.add (local.get $ap) (i32.const 32)))
            (local.set $b_row (i32.add (local.get $b_row) (local.get $row_b_x4)))
            (local.set $k (i32.add (local.get $k) (i32.const 4)))
            (br_if $loop_k4 (i32.le_u (i32.add (local.get $k) (i32.const 4)) (local.get $nk))))))

      ;; Remaining k tail (0..3 iterations)
      (if (i32.lt_u (local.get $k) (local.get $nk))
        (then
          (loop $loop_k1
            (local.set $as0 (f64.mul (local.get $alpha) (f64.load (local.get $ap))))
            (local.set $va0 (f64x2.splat (local.get $as0)))
            (local.set $b0 (local.get $b_row))
            (local.set $cp (local.get $c_row))

            (if (i32.lt_u (local.get $cp) (local.get $c_end4))
              (then
                (loop $j4_k1
                  (v128.store (local.get $cp)
                    (f64x2.add (v128.load (local.get $cp))
                      (f64x2.mul (local.get $va0) (v128.load (local.get $b0)))))
                  (v128.store offset=16 (local.get $cp)
                    (f64x2.add (v128.load offset=16 (local.get $cp))
                      (f64x2.mul (local.get $va0) (v128.load offset=16 (local.get $b0)))))
                  (local.set $cp (i32.add (local.get $cp) (i32.const 32)))
                  (local.set $b0 (i32.add (local.get $b0) (i32.const 32)))
                  (br_if $j4_k1 (i32.lt_u (local.get $cp) (local.get $c_end4))))))

            (if (i32.le_u (i32.add (local.get $cp) (i32.const 16)) (local.get $c_end))
              (then
                (v128.store (local.get $cp)
                  (f64x2.add (v128.load (local.get $cp))
                    (f64x2.mul (local.get $va0) (v128.load (local.get $b0)))))
                (local.set $cp (i32.add (local.get $cp) (i32.const 16)))
                (local.set $b0 (i32.add (local.get $b0) (i32.const 16)))))

            (if (i32.lt_u (local.get $cp) (local.get $c_end))
              (then
                (f64.store (local.get $cp)
                  (f64.add (f64.load (local.get $cp))
                    (f64.mul (local.get $as0) (f64.load (local.get $b0)))))))

            (local.set $ap (i32.add (local.get $ap) (i32.const 8)))
            (local.set $b_row (i32.add (local.get $b_row) (local.get $row_c_bytes)))
            (local.set $k (i32.add (local.get $k) (i32.const 1)))
            (br_if $loop_k1 (i32.lt_u (local.get $k) (local.get $nk))))))

      (local.set $a_row (i32.add (local.get $a_row) (local.get $row_a_bytes)))
      (local.set $c_row (i32.add (local.get $c_row) (local.get $row_c_bytes)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $loop_i (i32.lt_u (local.get $i) (local.get $ni)))))

  ;; In-place lower Cholesky. Returns 0 for a non-positive diagonal, otherwise 1.
  ;; Uses 4-column j-jammed f64x2 SIMD dot products (preserving exact left-to-right k subtraction
  ;; order per cell, 0 ULP), SIMD diagonal dot product, and v128.store upper-triangle zeroing.
  (func (export "cholesky") (param $a i32) (param $n i32) (result i32)
    (local $i i32) (local $j i32) (local $row_bytes i32)
    (local $row_i i32) (local $row_j i32) (local $r0 i32) (local $r1 i32) (local $r2 i32) (local $r3 i32)
    (local $i_off i32) (local $j_off i32) (local $k_off i32) (local $zp i32) (local $z_end i32)
    (local $vzero v128) (local $vsum01 v128) (local $vsum23 v128)
    (local $vi v128) (local $vik0 v128) (local $vik1 v128)
    (local $vr0 v128) (local $vr1 v128) (local $vr2 v128) (local $vr3 v128)
    (local $vp v128)
    (local $sum f64) (local $s0 f64) (local $s1 f64) (local $s2 f64) (local $s3 f64)
    (local $v0 f64) (local $v1 f64) (local $v2 f64) (local $v3 f64) (local $t f64)

    (if (i32.eqz (local.get $n))
      (then (return (i32.const 1))))

    (local.set $row_bytes (i32.shl (local.get $n) (i32.const 3)))
    (local.set $vzero (v128.const i64x2 0 0))
    (local.set $row_i (local.get $a))
    (local.set $i (i32.const 0))

    (loop $loop_i
      ;; Part A: Off-diagonal columns j = 0 .. i - 1
      (local.set $j (i32.const 0))
      (local.set $row_j (local.get $a))

      ;; 4-column jammed f64x2 loop (j is always a multiple of 4 => j_off is a multiple of 32).
      (if (i32.ge_u (local.get $i) (i32.const 4))
        (then
          (loop $loop_j4
            (local.set $j_off (i32.shl (local.get $j) (i32.const 3)))
            (local.set $r0 (local.get $row_j))
            (local.set $r1 (i32.add (local.get $r0) (local.get $row_bytes)))
            (local.set $r2 (i32.add (local.get $r1) (local.get $row_bytes)))
            (local.set $r3 (i32.add (local.get $r2) (local.get $row_bytes)))

            (local.set $vsum01 (v128.load (i32.add (local.get $row_i) (local.get $j_off))))
            (local.set $vsum23 (v128.load offset=16 (i32.add (local.get $row_i) (local.get $j_off))))

            ;; Shared k = 0 .. j-1 in 2-wide k steps (exact left-to-right f64 subtraction per lane).
            (if (local.get $j_off)
              (then
                (local.set $k_off (i32.const 0))
                (loop $loop_k_j4
                  (local.set $vi (v128.load (i32.add (local.get $row_i) (local.get $k_off))))
                  (local.set $vik0
                    (i8x16.shuffle 0 1 2 3 4 5 6 7 0 1 2 3 4 5 6 7 (local.get $vi) (local.get $vi)))
                  (local.set $vik1
                    (i8x16.shuffle 8 9 10 11 12 13 14 15 8 9 10 11 12 13 14 15 (local.get $vi) (local.get $vi)))

                  (local.set $vr0 (v128.load (i32.add (local.get $r0) (local.get $k_off))))
                  (local.set $vr1 (v128.load (i32.add (local.get $r1) (local.get $k_off))))
                  (local.set $vr2 (v128.load (i32.add (local.get $r2) (local.get $k_off))))
                  (local.set $vr3 (v128.load (i32.add (local.get $r3) (local.get $k_off))))

                  ;; Step k (lane 0 of vr0..vr3)
                  (local.set $vsum01
                    (f64x2.sub (local.get $vsum01)
                      (f64x2.mul (local.get $vik0)
                        (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $vr0) (local.get $vr1)))))
                  (local.set $vsum23
                    (f64x2.sub (local.get $vsum23)
                      (f64x2.mul (local.get $vik0)
                        (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $vr2) (local.get $vr3)))))

                  ;; Step k + 1 (lane 1 of vr0..vr3)
                  (local.set $vsum01
                    (f64x2.sub (local.get $vsum01)
                      (f64x2.mul (local.get $vik1)
                        (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $vr0) (local.get $vr1)))))
                  (local.set $vsum23
                    (f64x2.sub (local.get $vsum23)
                      (f64x2.mul (local.get $vik1)
                        (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $vr2) (local.get $vr3)))))

                  (local.set $k_off (i32.add (local.get $k_off) (i32.const 16)))
                  (br_if $loop_k_j4 (i32.lt_u (local.get $k_off) (local.get $j_off))))))

            ;; Complete the 4x4 lower triangle for columns j, j+1, j+2, j+3.
            (local.set $s0 (f64x2.extract_lane 0 (local.get $vsum01)))
            (local.set $s1 (f64x2.extract_lane 1 (local.get $vsum01)))
            (local.set $s2 (f64x2.extract_lane 0 (local.get $vsum23)))
            (local.set $s3 (f64x2.extract_lane 1 (local.get $vsum23)))

            (local.set $v0 (f64.div (local.get $s0) (f64.load (i32.add (local.get $r0) (local.get $j_off)))))
            (f64.store (i32.add (local.get $row_i) (local.get $j_off)) (local.get $v0))

            (local.set $s1
              (f64.sub (local.get $s1)
                (f64.mul (local.get $v0) (f64.load (i32.add (local.get $r1) (local.get $j_off))))))
            (local.set $v1 (f64.div (local.get $s1) (f64.load offset=8 (i32.add (local.get $r1) (local.get $j_off)))))
            (f64.store offset=8 (i32.add (local.get $row_i) (local.get $j_off)) (local.get $v1))

            (local.set $s2
              (f64.sub (local.get $s2)
                (f64.mul (local.get $v0) (f64.load (i32.add (local.get $r2) (local.get $j_off))))))
            (local.set $s2
              (f64.sub (local.get $s2)
                (f64.mul (local.get $v1) (f64.load offset=8 (i32.add (local.get $r2) (local.get $j_off))))))
            (local.set $v2 (f64.div (local.get $s2) (f64.load offset=16 (i32.add (local.get $r2) (local.get $j_off)))))
            (f64.store offset=16 (i32.add (local.get $row_i) (local.get $j_off)) (local.get $v2))

            (local.set $s3
              (f64.sub (local.get $s3)
                (f64.mul (local.get $v0) (f64.load (i32.add (local.get $r3) (local.get $j_off))))))
            (local.set $s3
              (f64.sub (local.get $s3)
                (f64.mul (local.get $v1) (f64.load offset=8 (i32.add (local.get $r3) (local.get $j_off))))))
            (local.set $s3
              (f64.sub (local.get $s3)
                (f64.mul (local.get $v2) (f64.load offset=16 (i32.add (local.get $r3) (local.get $j_off))))))
            (local.set $v3 (f64.div (local.get $s3) (f64.load offset=24 (i32.add (local.get $r3) (local.get $j_off)))))
            (f64.store offset=24 (i32.add (local.get $row_i) (local.get $j_off)) (local.get $v3))

            (local.set $j (i32.add (local.get $j) (i32.const 4)))
            (local.set $row_j (i32.add (local.get $r3) (local.get $row_bytes)))
            (br_if $loop_j4 (i32.le_u (i32.add (local.get $j) (i32.const 4)) (local.get $i))))))

      ;; Remaining 0..3 off-diagonal columns j < i (SIMD f64x2 loads+muls, exact left-to-right sub).
      (if (i32.lt_u (local.get $j) (local.get $i))
        (then
          (loop $loop_j1
            (local.set $j_off (i32.shl (local.get $j) (i32.const 3)))
            (local.set $sum (f64.load (i32.add (local.get $row_i) (local.get $j_off))))
            (local.set $k_off (i32.const 0))
            (if (i32.ge_u (local.get $j_off) (i32.const 16))
              (then
                (loop $loop_k_j1_v2
                  (local.set $vp
                    (f64x2.mul
                      (v128.load (i32.add (local.get $row_i) (local.get $k_off)))
                      (v128.load (i32.add (local.get $row_j) (local.get $k_off)))))
                  (local.set $sum
                    (f64.sub
                      (f64.sub (local.get $sum) (f64x2.extract_lane 0 (local.get $vp)))
                      (f64x2.extract_lane 1 (local.get $vp))))
                  (local.set $k_off (i32.add (local.get $k_off) (i32.const 16)))
                  (br_if $loop_k_j1_v2 (i32.le_u (i32.add (local.get $k_off) (i32.const 16)) (local.get $j_off))))))
            (if (i32.lt_u (local.get $k_off) (local.get $j_off))
              (then
                (local.set $sum
                  (f64.sub (local.get $sum)
                    (f64.mul
                      (f64.load (i32.add (local.get $row_i) (local.get $k_off)))
                      (f64.load (i32.add (local.get $row_j) (local.get $k_off))))))))
            (f64.store (i32.add (local.get $row_i) (local.get $j_off))
              (f64.div (local.get $sum) (f64.load (i32.add (local.get $row_j) (local.get $j_off)))))
            (local.set $j (i32.add (local.get $j) (i32.const 1)))
            (local.set $row_j (i32.add (local.get $row_j) (local.get $row_bytes)))
            (br_if $loop_j1 (i32.lt_u (local.get $j) (local.get $i))))))

      ;; Part B: Diagonal element j == i (SIMD f64x2 loads+squares, exact left-to-right sub).
      (local.set $i_off (i32.shl (local.get $i) (i32.const 3)))
      (local.set $sum (f64.load (i32.add (local.get $row_i) (local.get $i_off))))
      (local.set $k_off (i32.const 0))
      (if (i32.ge_u (local.get $i_off) (i32.const 16))
        (then
          (loop $loop_k_diag_v2
            (local.set $vi (v128.load (i32.add (local.get $row_i) (local.get $k_off))))
            (local.set $vp (f64x2.mul (local.get $vi) (local.get $vi)))
            (local.set $sum
              (f64.sub
                (f64.sub (local.get $sum) (f64x2.extract_lane 0 (local.get $vp)))
                (f64x2.extract_lane 1 (local.get $vp))))
            (local.set $k_off (i32.add (local.get $k_off) (i32.const 16)))
            (br_if $loop_k_diag_v2 (i32.le_u (i32.add (local.get $k_off) (i32.const 16)) (local.get $i_off))))))
      (if (i32.lt_u (local.get $k_off) (local.get $i_off))
        (then
          (local.set $t (f64.load (i32.add (local.get $row_i) (local.get $k_off))))
          (local.set $sum (f64.sub (local.get $sum) (f64.mul (local.get $t) (local.get $t))))))
      (if (f64.le (local.get $sum) (f64.const 0))
        (then (return (i32.const 0))))
      (f64.store (i32.add (local.get $row_i) (local.get $i_off)) (f64.sqrt (local.get $sum)))

      ;; Part C: Canonicalize upper triangle (j = i + 1 .. n - 1) to zero via v128.store.
      (local.set $zp (i32.add (i32.add (local.get $row_i) (local.get $i_off)) (i32.const 8)))
      (local.set $z_end (i32.add (local.get $row_i) (local.get $row_bytes)))
      (if (i32.le_u (i32.add (local.get $zp) (i32.const 32)) (local.get $z_end))
        (then
          (loop $zero4
            (v128.store (local.get $zp) (local.get $vzero))
            (v128.store offset=16 (local.get $zp) (local.get $vzero))
            (local.set $zp (i32.add (local.get $zp) (i32.const 32)))
            (br_if $zero4 (i32.le_u (i32.add (local.get $zp) (i32.const 32)) (local.get $z_end))))))
      (if (i32.le_u (i32.add (local.get $zp) (i32.const 16)) (local.get $z_end))
        (then
          (v128.store (local.get $zp) (local.get $vzero))
          (local.set $zp (i32.add (local.get $zp) (i32.const 16)))))
      (if (i32.lt_u (local.get $zp) (local.get $z_end))
        (then
          (f64.store (local.get $zp) (f64.const 0))))

      (local.set $row_i (i32.add (local.get $row_i) (local.get $row_bytes)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $loop_i (i32.lt_u (local.get $i) (local.get $n))))

    (i32.const 1))

  ;; Five-point stencil sweep: out[i,j] = 0.2 * ((((a[p] + a[p-1]) + a[p+1]) + a[p-n]) + a[p+n]).
  ;; Sliding-window 4-wide (2 x f64x2) inner j loop with incrementing pointers (6 loads / 4 outputs).
  (func $stencil (export "stencil5") (param $a i32) (param $out i32) (param $n i32)
    (local $i i32) (local $i_limit i32)
    (local $row_bytes i32) (local $limit_bytes i32) (local $vec4_bytes i32)
    (local $prev_row i32) (local $curr_row i32) (local $next_row i32) (local $out_row i32)
    (local $pc i32) (local $pp i32) (local $pn i32) (local $po i32) (local $po_end4 i32) (local $po_end i32)
    (local $v02 v128) (local $w0 v128) (local $w1 v128) (local $w2 v128)
    (local $vc0 v128) (local $vc1 v128)

    (if (i32.le_u (local.get $n) (i32.const 2))
      (then (return)))

    (local.set $v02 (v128.const f64x2 0.2 0.2))
    (local.set $row_bytes (i32.shl (local.get $n) (i32.const 3)))
    (local.set $i_limit (i32.sub (local.get $n) (i32.const 1)))
    (local.set $limit_bytes (i32.shl (local.get $i_limit) (i32.const 3)))
    ;; Interior count per row is (n - 2); round down to multiple of 4 elements * 8 bytes.
    (local.set $vec4_bytes
      (i32.shl (i32.and (i32.sub (local.get $n) (i32.const 2)) (i32.const -4)) (i32.const 3)))

    (local.set $prev_row (local.get $a))
    (local.set $curr_row (i32.add (local.get $a) (local.get $row_bytes)))
    (local.set $next_row (i32.add (local.get $curr_row) (local.get $row_bytes)))
    (local.set $out_row (i32.add (local.get $out) (local.get $row_bytes)))
    (local.set $i (i32.const 1))

    (loop $loop_i
      ;; w0 = [curr[0], curr[1]] (always in bounds since n >= 3)
      (local.set $w0 (v128.load (local.get $curr_row)))
      (local.set $pc (i32.add (local.get $curr_row) (i32.const 8)))
      (local.set $pp (i32.add (local.get $prev_row) (i32.const 8)))
      (local.set $pn (i32.add (local.get $next_row) (i32.const 8)))
      (local.set $po (i32.add (local.get $out_row) (i32.const 8)))
      (local.set $po_end4 (i32.add (local.get $po) (local.get $vec4_bytes)))
      (local.set $po_end (i32.add (local.get $out_row) (local.get $limit_bytes)))

      ;; 4-wide sliding-window f64x2 loop: processes [j, j+1, j+2, j+3]
      (if (i32.lt_u (local.get $po) (local.get $po_end4))
        (then
          (loop $loop_j4
            (local.set $w1 (v128.load offset=8 (local.get $pc)))
            (local.set $w2 (v128.load offset=24 (local.get $pc)))

            (local.set $vc0
              (i8x16.shuffle 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 (local.get $w0) (local.get $w1)))
            (local.set $vc1
              (i8x16.shuffle 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 (local.get $w1) (local.get $w2)))

            (v128.store (local.get $po)
              (f64x2.mul (local.get $v02)
                (f64x2.add
                  (f64x2.add
                    (f64x2.add (f64x2.add (local.get $vc0) (local.get $w0)) (local.get $w1))
                    (v128.load (local.get $pp)))
                  (v128.load (local.get $pn)))))

            (v128.store offset=16 (local.get $po)
              (f64x2.mul (local.get $v02)
                (f64x2.add
                  (f64x2.add
                    (f64x2.add (f64x2.add (local.get $vc1) (local.get $w1)) (local.get $w2))
                    (v128.load offset=16 (local.get $pp)))
                  (v128.load offset=16 (local.get $pn)))))

            (local.set $w0 (local.get $w2))
            (local.set $pc (i32.add (local.get $pc) (i32.const 32)))
            (local.set $pp (i32.add (local.get $pp) (i32.const 32)))
            (local.set $pn (i32.add (local.get $pn) (i32.const 32)))
            (local.set $po (i32.add (local.get $po) (i32.const 32)))
            (br_if $loop_j4 (i32.lt_u (local.get $po) (local.get $po_end4))))))

      ;; 2-wide tail
      (if (i32.le_u (i32.add (local.get $po) (i32.const 16)) (local.get $po_end))
        (then
          (local.set $w1 (v128.load offset=8 (local.get $pc)))
          (local.set $vc0
            (i8x16.shuffle 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 (local.get $w0) (local.get $w1)))
          (v128.store (local.get $po)
            (f64x2.mul (local.get $v02)
              (f64x2.add
                (f64x2.add
                  (f64x2.add (f64x2.add (local.get $vc0) (local.get $w0)) (local.get $w1))
                  (v128.load (local.get $pp)))
                (v128.load (local.get $pn)))))
          (local.set $pc (i32.add (local.get $pc) (i32.const 16)))
          (local.set $pp (i32.add (local.get $pp) (i32.const 16)))
          (local.set $pn (i32.add (local.get $pn) (i32.const 16)))
          (local.set $po (i32.add (local.get $po) (i32.const 16)))))

      ;; 1-wide scalar tail
      (if (i32.lt_u (local.get $po) (local.get $po_end))
        (then
          (f64.store (local.get $po)
            (f64.mul (f64.const 0.2)
              (f64.add
                (f64.add
                  (f64.add
                    (f64.add (f64.load (local.get $pc)) (f64.load (i32.sub (local.get $pc) (i32.const 8))))
                    (f64.load offset=8 (local.get $pc)))
                  (f64.load (local.get $pp)))
                (f64.load (local.get $pn)))))))

      (local.set $prev_row (local.get $curr_row))
      (local.set $curr_row (local.get $next_row))
      (local.set $next_row (i32.add (local.get $next_row) (local.get $row_bytes)))
      (local.set $out_row (i32.add (local.get $out_row) (local.get $row_bytes)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $loop_i (i32.lt_u (local.get $i) (local.get $i_limit)))))

  ;; PolyBench Jacobi-2D: A->B then B->A for every registered timestep.
  (func (export "jacobi2d") (param $a i32) (param $b i32) (param $n i32) (param $steps i32)
    (local $t i32)
    (if (i32.eqz (local.get $steps))
      (then (return)))
    (local.set $t (i32.const 0))
    (loop $loop_t
      (call $stencil (local.get $a) (local.get $b) (local.get $n))
      (call $stencil (local.get $b) (local.get $a) (local.get $n))
      (local.set $t (i32.add (local.get $t) (i32.const 1)))
      (br_if $loop_t (i32.lt_u (local.get $t) (local.get $steps)))))
)
