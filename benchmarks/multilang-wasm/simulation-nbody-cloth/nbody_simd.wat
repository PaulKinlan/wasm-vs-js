;; simulation.nbody-cloth.v1 - Hand-written WebAssembly SIMD128 (wat-simd) kernel
;; Bit-identical (0 ULP) to Track A WAT / C / JS oracle.
;; - Precomputes gm[j] = gravity * mass[j] into out scratch buffer using f64x2.
;; - Exploits Newton's 3rd law symmetry (i < j) with 2-outer-i x 4-inner-j (2x unrolled
;;   f64x2) register blocking:
;;     * Halves pairwise f64x2.sqrt / f64x2.div counts while keeping peak live NEON
;;       registers (~25) strictly spill-free with zero coordinate-splat shuffles inside
;;       the hot inner j loop (pre-splatted via v128.load64_splat per outer pair).
;;     * Inlines the intra-block (i, i+1) pair directly into packed f64x2 accumulators
;;       (sx01, sy01, sz01) with zero function-call overhead or intermediate stores.
;;     * Uses transpose shuffles (trn1/trn2) for strictly ascending j, j+1 summation
;;       with zero f64x2.extract_lane instructions, preserving strict ascending neighbor
;;       accumulation order 0..k-1, k+1..n-1 for every body k.
;; - Vectorized f64x2 leapfrog KDK integration + final contiguous [px..vz] copy to out.
;; - Zero static data segments, zero imports, 256 pages linear memory (16,777,216 bytes).

(module
  (memory (export "memory") 256)

  ;; Scalar symmetric pair update for odd-N trailing body (i < j).
  (func $pair_scalar
    (param $io i32) (param $jo i32)
    (param $gm i32) (param $px i32) (param $py i32) (param $pz i32)
    (param $ax i32) (param $ay i32) (param $az i32)
    (param $soft2 f64)
    (local $dx f64) (local $dy f64) (local $dz f64)
    (local $inv f64) (local $sc_ij f64) (local $sc_ji f64)
    (local $ai i32) (local $aj i32)

    (local.set $dx
      (f64.sub
        (f64.load (i32.add (local.get $px) (local.get $jo)))
        (f64.load (i32.add (local.get $px) (local.get $io)))))
    (local.set $dy
      (f64.sub
        (f64.load (i32.add (local.get $py) (local.get $jo)))
        (f64.load (i32.add (local.get $py) (local.get $io)))))
    (local.set $dz
      (f64.sub
        (f64.load (i32.add (local.get $pz) (local.get $jo)))
        (f64.load (i32.add (local.get $pz) (local.get $io)))))

    (local.set $inv
      (f64.div
        (f64.const 1.0)
        (f64.sqrt
          (f64.add
            (f64.add
              (f64.add
                (f64.mul (local.get $dx) (local.get $dx))
                (f64.mul (local.get $dy) (local.get $dy)))
              (f64.mul (local.get $dz) (local.get $dz)))
            (local.get $soft2)))))

    (local.set $sc_ij
      (f64.mul
        (f64.mul
          (f64.mul (f64.load (i32.add (local.get $gm) (local.get $jo))) (local.get $inv))
          (local.get $inv))
        (local.get $inv)))
    (local.set $sc_ji
      (f64.mul
        (f64.mul
          (f64.mul (f64.load (i32.add (local.get $gm) (local.get $io))) (local.get $inv))
          (local.get $inv))
        (local.get $inv)))

    (local.set $ai (i32.add (local.get $ax) (local.get $io)))
    (f64.store (local.get $ai) (f64.add (f64.load (local.get $ai)) (f64.mul (local.get $dx) (local.get $sc_ij))))
    (local.set $ai (i32.add (local.get $ay) (local.get $io)))
    (f64.store (local.get $ai) (f64.add (f64.load (local.get $ai)) (f64.mul (local.get $dy) (local.get $sc_ij))))
    (local.set $ai (i32.add (local.get $az) (local.get $io)))
    (f64.store (local.get $ai) (f64.add (f64.load (local.get $ai)) (f64.mul (local.get $dz) (local.get $sc_ij))))

    (local.set $aj (i32.add (local.get $ax) (local.get $jo)))
    (f64.store (local.get $aj) (f64.sub (f64.load (local.get $aj)) (f64.mul (local.get $dx) (local.get $sc_ji))))
    (local.set $aj (i32.add (local.get $ay) (local.get $jo)))
    (f64.store (local.get $aj) (f64.sub (f64.load (local.get $aj)) (f64.mul (local.get $dy) (local.get $sc_ji))))
    (local.set $aj (i32.add (local.get $az) (local.get $jo)))
    (f64.store (local.get $aj) (f64.sub (f64.load (local.get $aj)) (f64.mul (local.get $dz) (local.get $sc_ji)))))

  ;; Pairwise gravitational accelerations: Newton's 3rd law + 2x4 f64x2 register blocking.
  (func $compute_accelerations
    (param $gm i32) (param $px i32) (param $py i32) (param $pz i32)
    (param $ax i32) (param $ay i32) (param $az i32)
    (param $n i32) (param $soft2 f64)
    (local $nBytes i32) (local $n2Bytes i32)
    (local $io i32) (local $jo i32)
    (local $axj_p i32) (local $ayj_p i32) (local $azj_p i32)
    (local $v_zero v128) (local $v_one v128) (local $v_soft2 v128)
    ;; Outer 2-body packed accumulators [i+0, i+1]
    (local $sx01 v128) (local $sy01 v128) (local $sz01 v128)
    ;; Outer 2-body pre-splatted coordinates and gm
    (local $x0 v128) (local $y0 v128) (local $z0 v128) (local $g0 v128)
    (local $x1 v128) (local $y1 v128) (local $z1 v128) (local $g1 v128)
    ;; Inner j, j+1 loads & temporaries
    (local $pxj v128) (local $pyj v128) (local $pzj v128) (local $gmj v128)
    (local $dx0 v128) (local $dy0 v128) (local $dz0 v128)
    (local $dx1 v128) (local $dy1 v128) (local $dz1 v128)
    (local $inv0 v128) (local $inv1 v128)
    (local $sc_ij0 v128) (local $sc_ji0 v128)
    (local $sc_ij1 v128) (local $sc_ji1 v128)
    (local $t0 v128) (local $t1 v128)
    ;; Intra-block (i, i+1) scalar temporaries
    (local $sdx f64) (local $sdy f64) (local $sdz f64)
    (local $sinv f64) (local $s0 f64) (local $s1 f64)

    (local.set $nBytes (i32.shl (local.get $n) (i32.const 3)))
    (local.set $n2Bytes (i32.and (local.get $nBytes) (i32.const -16)))
    (local.set $v_zero (v128.const f64x2 0.0 0.0))
    (local.set $v_one (v128.const f64x2 1.0 1.0))
    (local.set $v_soft2 (f64x2.splat (local.get $soft2)))

    ;; Zero ax, ay, az
    (local.set $io (i32.const 0))
    (block $z_done
      (loop $z_loop
        (br_if $z_done (i32.ge_u (local.get $io) (local.get $n2Bytes)))
        (v128.store align=8 (i32.add (local.get $ax) (local.get $io)) (local.get $v_zero))
        (v128.store align=8 (i32.add (local.get $ay) (local.get $io)) (local.get $v_zero))
        (v128.store align=8 (i32.add (local.get $az) (local.get $io)) (local.get $v_zero))
        (local.set $io (i32.add (local.get $io) (i32.const 16)))
        (br $z_loop)))
    (if (i32.lt_u (local.get $io) (local.get $nBytes))
      (then
        (f64.store (i32.add (local.get $ax) (local.get $io)) (f64.const 0.0))
        (f64.store (i32.add (local.get $ay) (local.get $io)) (f64.const 0.0))
        (f64.store (i32.add (local.get $az) (local.get $io)) (f64.const 0.0))))

    ;; Outer loop: pairs (i, i+1) for i = 0, 2, ..., (n & ~1) - 2
    (local.set $io (i32.const 0))
    (block $i2_done
      (loop $i2_loop
        (br_if $i2_done (i32.ge_u (local.get $io) (local.get $n2Bytes)))

        ;; Pre-splat outer body coordinates and gm (zero shuffles in inner j loop)
        (local.set $x0 (v128.load64_splat offset=0 (i32.add (local.get $px) (local.get $io))))
        (local.set $x1 (v128.load64_splat offset=8 (i32.add (local.get $px) (local.get $io))))
        (local.set $y0 (v128.load64_splat offset=0 (i32.add (local.get $py) (local.get $io))))
        (local.set $y1 (v128.load64_splat offset=8 (i32.add (local.get $py) (local.get $io))))
        (local.set $z0 (v128.load64_splat offset=0 (i32.add (local.get $pz) (local.get $io))))
        (local.set $z1 (v128.load64_splat offset=8 (i32.add (local.get $pz) (local.get $io))))
        (local.set $g0 (v128.load64_splat offset=0 (i32.add (local.get $gm) (local.get $io))))
        (local.set $g1 (v128.load64_splat offset=8 (i32.add (local.get $gm) (local.get $io))))

        ;; Inline symmetric intra-block pair (i, i+1) directly into packed sx01/sy01/sz01
        (local.set $sdx (f64.sub (f64x2.extract_lane 0 (local.get $x1)) (f64x2.extract_lane 0 (local.get $x0))))
        (local.set $sdy (f64.sub (f64x2.extract_lane 0 (local.get $y1)) (f64x2.extract_lane 0 (local.get $y0))))
        (local.set $sdz (f64.sub (f64x2.extract_lane 0 (local.get $z1)) (f64x2.extract_lane 0 (local.get $z0))))
        (local.set $sinv
          (f64.div (f64.const 1.0)
            (f64.sqrt
              (f64.add
                (f64.add
                  (f64.add (f64.mul (local.get $sdx) (local.get $sdx)) (f64.mul (local.get $sdy) (local.get $sdy)))
                  (f64.mul (local.get $sdz) (local.get $sdz)))
                (local.get $soft2)))))
        (local.set $s0 (f64.mul (f64.mul (f64.mul (f64x2.extract_lane 0 (local.get $g1)) (local.get $sinv)) (local.get $sinv)) (local.get $sinv)))
        (local.set $s1 (f64.neg (f64.mul (f64.mul (f64.mul (f64x2.extract_lane 0 (local.get $g0)) (local.get $sinv)) (local.get $sinv)) (local.get $sinv))))
        (local.set $t0 (f64x2.replace_lane 1 (f64x2.splat (local.get $s0)) (local.get $s1)))

        (local.set $sx01
          (f64x2.add
            (v128.load align=8 (i32.add (local.get $ax) (local.get $io)))
            (f64x2.mul (f64x2.splat (local.get $sdx)) (local.get $t0))))
        (local.set $sy01
          (f64x2.add
            (v128.load align=8 (i32.add (local.get $ay) (local.get $io)))
            (f64x2.mul (f64x2.splat (local.get $sdy)) (local.get $t0))))
        (local.set $sz01
          (f64x2.add
            (v128.load align=8 (i32.add (local.get $az) (local.get $io)))
            (f64x2.mul (f64x2.splat (local.get $sdz)) (local.get $t0))))

        ;; Inner j loop unrolled 2x (4 bodies = 32 bytes per iteration)
        (local.set $jo (i32.add (local.get $io) (i32.const 16)))
        (block $j4_done
          (loop $j4_loop
            (br_if $j4_done (i32.gt_u (i32.add (local.get $jo) (i32.const 32)) (local.get $n2Bytes)))

            ;; ---- First j-pair: (j, j+1) at offset=0 ----
            (local.set $pxj (v128.load offset=0 align=8 (i32.add (local.get $px) (local.get $jo))))
            (local.set $pyj (v128.load offset=0 align=8 (i32.add (local.get $py) (local.get $jo))))
            (local.set $pzj (v128.load offset=0 align=8 (i32.add (local.get $pz) (local.get $jo))))
            (local.set $gmj (v128.load offset=0 align=8 (i32.add (local.get $gm) (local.get $jo))))

            (local.set $dx0 (f64x2.sub (local.get $pxj) (local.get $x0)))
            (local.set $dy0 (f64x2.sub (local.get $pyj) (local.get $y0)))
            (local.set $dz0 (f64x2.sub (local.get $pzj) (local.get $z0)))
            (local.set $dx1 (f64x2.sub (local.get $pxj) (local.get $x1)))
            (local.set $dy1 (f64x2.sub (local.get $pyj) (local.get $y1)))
            (local.set $dz1 (f64x2.sub (local.get $pzj) (local.get $z1)))

            (local.set $inv0
              (f64x2.div (local.get $v_one)
                (f64x2.sqrt
                  (f64x2.add
                    (f64x2.add
                      (f64x2.add (f64x2.mul (local.get $dx0) (local.get $dx0)) (f64x2.mul (local.get $dy0) (local.get $dy0)))
                      (f64x2.mul (local.get $dz0) (local.get $dz0)))
                    (local.get $v_soft2)))))
            (local.set $inv1
              (f64x2.div (local.get $v_one)
                (f64x2.sqrt
                  (f64x2.add
                    (f64x2.add
                      (f64x2.add (f64x2.mul (local.get $dx1) (local.get $dx1)) (f64x2.mul (local.get $dy1) (local.get $dy1)))
                      (f64x2.mul (local.get $dz1) (local.get $dz1)))
                    (local.get $v_soft2)))))

            (local.set $sc_ij0 (f64x2.mul (f64x2.mul (f64x2.mul (local.get $gmj) (local.get $inv0)) (local.get $inv0)) (local.get $inv0)))
            (local.set $sc_ji0 (f64x2.mul (f64x2.mul (f64x2.mul (local.get $g0) (local.get $inv0)) (local.get $inv0)) (local.get $inv0)))
            (local.set $sc_ij1 (f64x2.mul (f64x2.mul (f64x2.mul (local.get $gmj) (local.get $inv1)) (local.get $inv1)) (local.get $inv1)))
            (local.set $sc_ji1 (f64x2.mul (f64x2.mul (f64x2.mul (local.get $g1) (local.get $inv1)) (local.get $inv1)) (local.get $inv1)))

            (local.set $t0 (f64x2.mul (local.get $dx0) (local.get $sc_ij0)))
            (local.set $t1 (f64x2.mul (local.get $dx1) (local.get $sc_ij1)))
            (local.set $sx01
              (f64x2.add
                (f64x2.add (local.get $sx01)
                  (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $t0) (local.get $t1)))
                (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $t0) (local.get $t1))))
            (local.set $axj_p (i32.add (local.get $ax) (local.get $jo)))
            (v128.store offset=0 align=8 (local.get $axj_p)
              (f64x2.sub
                (f64x2.sub (v128.load offset=0 align=8 (local.get $axj_p)) (f64x2.mul (local.get $dx0) (local.get $sc_ji0)))
                (f64x2.mul (local.get $dx1) (local.get $sc_ji1))))

            (local.set $t0 (f64x2.mul (local.get $dy0) (local.get $sc_ij0)))
            (local.set $t1 (f64x2.mul (local.get $dy1) (local.get $sc_ij1)))
            (local.set $sy01
              (f64x2.add
                (f64x2.add (local.get $sy01)
                  (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $t0) (local.get $t1)))
                (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $t0) (local.get $t1))))
            (local.set $ayj_p (i32.add (local.get $ay) (local.get $jo)))
            (v128.store offset=0 align=8 (local.get $ayj_p)
              (f64x2.sub
                (f64x2.sub (v128.load offset=0 align=8 (local.get $ayj_p)) (f64x2.mul (local.get $dy0) (local.get $sc_ji0)))
                (f64x2.mul (local.get $dy1) (local.get $sc_ji1))))

            (local.set $t0 (f64x2.mul (local.get $dz0) (local.get $sc_ij0)))
            (local.set $t1 (f64x2.mul (local.get $dz1) (local.get $sc_ij1)))
            (local.set $sz01
              (f64x2.add
                (f64x2.add (local.get $sz01)
                  (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $t0) (local.get $t1)))
                (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $t0) (local.get $t1))))
            (local.set $azj_p (i32.add (local.get $az) (local.get $jo)))
            (v128.store offset=0 align=8 (local.get $azj_p)
              (f64x2.sub
                (f64x2.sub (v128.load offset=0 align=8 (local.get $azj_p)) (f64x2.mul (local.get $dz0) (local.get $sc_ji0)))
                (f64x2.mul (local.get $dz1) (local.get $sc_ji1))))

            ;; ---- Second j-pair: (j+2, j+3) at offset=16 ----
            (local.set $pxj (v128.load offset=16 align=8 (i32.add (local.get $px) (local.get $jo))))
            (local.set $pyj (v128.load offset=16 align=8 (i32.add (local.get $py) (local.get $jo))))
            (local.set $pzj (v128.load offset=16 align=8 (i32.add (local.get $pz) (local.get $jo))))
            (local.set $gmj (v128.load offset=16 align=8 (i32.add (local.get $gm) (local.get $jo))))

            (local.set $dx0 (f64x2.sub (local.get $pxj) (local.get $x0)))
            (local.set $dy0 (f64x2.sub (local.get $pyj) (local.get $y0)))
            (local.set $dz0 (f64x2.sub (local.get $pzj) (local.get $z0)))
            (local.set $dx1 (f64x2.sub (local.get $pxj) (local.get $x1)))
            (local.set $dy1 (f64x2.sub (local.get $pyj) (local.get $y1)))
            (local.set $dz1 (f64x2.sub (local.get $pzj) (local.get $z1)))

            (local.set $inv0
              (f64x2.div (local.get $v_one)
                (f64x2.sqrt
                  (f64x2.add
                    (f64x2.add
                      (f64x2.add (f64x2.mul (local.get $dx0) (local.get $dx0)) (f64x2.mul (local.get $dy0) (local.get $dy0)))
                      (f64x2.mul (local.get $dz0) (local.get $dz0)))
                    (local.get $v_soft2)))))
            (local.set $inv1
              (f64x2.div (local.get $v_one)
                (f64x2.sqrt
                  (f64x2.add
                    (f64x2.add
                      (f64x2.add (f64x2.mul (local.get $dx1) (local.get $dx1)) (f64x2.mul (local.get $dy1) (local.get $dy1)))
                      (f64x2.mul (local.get $dz1) (local.get $dz1)))
                    (local.get $v_soft2)))))

            (local.set $sc_ij0 (f64x2.mul (f64x2.mul (f64x2.mul (local.get $gmj) (local.get $inv0)) (local.get $inv0)) (local.get $inv0)))
            (local.set $sc_ji0 (f64x2.mul (f64x2.mul (f64x2.mul (local.get $g0) (local.get $inv0)) (local.get $inv0)) (local.get $inv0)))
            (local.set $sc_ij1 (f64x2.mul (f64x2.mul (f64x2.mul (local.get $gmj) (local.get $inv1)) (local.get $inv1)) (local.get $inv1)))
            (local.set $sc_ji1 (f64x2.mul (f64x2.mul (f64x2.mul (local.get $g1) (local.get $inv1)) (local.get $inv1)) (local.get $inv1)))

            (local.set $t0 (f64x2.mul (local.get $dx0) (local.get $sc_ij0)))
            (local.set $t1 (f64x2.mul (local.get $dx1) (local.get $sc_ij1)))
            (local.set $sx01
              (f64x2.add
                (f64x2.add (local.get $sx01)
                  (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $t0) (local.get $t1)))
                (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $t0) (local.get $t1))))
            (v128.store offset=16 align=8 (local.get $axj_p)
              (f64x2.sub
                (f64x2.sub (v128.load offset=16 align=8 (local.get $axj_p)) (f64x2.mul (local.get $dx0) (local.get $sc_ji0)))
                (f64x2.mul (local.get $dx1) (local.get $sc_ji1))))

            (local.set $t0 (f64x2.mul (local.get $dy0) (local.get $sc_ij0)))
            (local.set $t1 (f64x2.mul (local.get $dy1) (local.get $sc_ij1)))
            (local.set $sy01
              (f64x2.add
                (f64x2.add (local.get $sy01)
                  (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $t0) (local.get $t1)))
                (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $t0) (local.get $t1))))
            (v128.store offset=16 align=8 (local.get $ayj_p)
              (f64x2.sub
                (f64x2.sub (v128.load offset=16 align=8 (local.get $ayj_p)) (f64x2.mul (local.get $dy0) (local.get $sc_ji0)))
                (f64x2.mul (local.get $dy1) (local.get $sc_ji1))))

            (local.set $t0 (f64x2.mul (local.get $dz0) (local.get $sc_ij0)))
            (local.set $t1 (f64x2.mul (local.get $dz1) (local.get $sc_ij1)))
            (local.set $sz01
              (f64x2.add
                (f64x2.add (local.get $sz01)
                  (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $t0) (local.get $t1)))
                (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $t0) (local.get $t1))))
            (v128.store offset=16 align=8 (local.get $azj_p)
              (f64x2.sub
                (f64x2.sub (v128.load offset=16 align=8 (local.get $azj_p)) (f64x2.mul (local.get $dz0) (local.get $sc_ji0)))
                (f64x2.mul (local.get $dz1) (local.get $sc_ji1))))

            (local.set $jo (i32.add (local.get $jo) (i32.const 32)))
            (br $j4_loop)))

        ;; Optional remaining single j-pair (at most 16 bytes left before n2Bytes)
        (if (i32.lt_u (local.get $jo) (local.get $n2Bytes))
          (then
            (local.set $pxj (v128.load align=8 (i32.add (local.get $px) (local.get $jo))))
            (local.set $pyj (v128.load align=8 (i32.add (local.get $py) (local.get $jo))))
            (local.set $pzj (v128.load align=8 (i32.add (local.get $pz) (local.get $jo))))
            (local.set $gmj (v128.load align=8 (i32.add (local.get $gm) (local.get $jo))))

            (local.set $dx0 (f64x2.sub (local.get $pxj) (local.get $x0)))
            (local.set $dy0 (f64x2.sub (local.get $pyj) (local.get $y0)))
            (local.set $dz0 (f64x2.sub (local.get $pzj) (local.get $z0)))
            (local.set $dx1 (f64x2.sub (local.get $pxj) (local.get $x1)))
            (local.set $dy1 (f64x2.sub (local.get $pyj) (local.get $y1)))
            (local.set $dz1 (f64x2.sub (local.get $pzj) (local.get $z1)))

            (local.set $inv0
              (f64x2.div (local.get $v_one)
                (f64x2.sqrt
                  (f64x2.add
                    (f64x2.add
                      (f64x2.add (f64x2.mul (local.get $dx0) (local.get $dx0)) (f64x2.mul (local.get $dy0) (local.get $dy0)))
                      (f64x2.mul (local.get $dz0) (local.get $dz0)))
                    (local.get $v_soft2)))))
            (local.set $inv1
              (f64x2.div (local.get $v_one)
                (f64x2.sqrt
                  (f64x2.add
                    (f64x2.add
                      (f64x2.add (f64x2.mul (local.get $dx1) (local.get $dx1)) (f64x2.mul (local.get $dy1) (local.get $dy1)))
                      (f64x2.mul (local.get $dz1) (local.get $dz1)))
                    (local.get $v_soft2)))))

            (local.set $sc_ij0 (f64x2.mul (f64x2.mul (f64x2.mul (local.get $gmj) (local.get $inv0)) (local.get $inv0)) (local.get $inv0)))
            (local.set $sc_ji0 (f64x2.mul (f64x2.mul (f64x2.mul (local.get $g0) (local.get $inv0)) (local.get $inv0)) (local.get $inv0)))
            (local.set $sc_ij1 (f64x2.mul (f64x2.mul (f64x2.mul (local.get $gmj) (local.get $inv1)) (local.get $inv1)) (local.get $inv1)))
            (local.set $sc_ji1 (f64x2.mul (f64x2.mul (f64x2.mul (local.get $g1) (local.get $inv1)) (local.get $inv1)) (local.get $inv1)))

            (local.set $t0 (f64x2.mul (local.get $dx0) (local.get $sc_ij0)))
            (local.set $t1 (f64x2.mul (local.get $dx1) (local.get $sc_ij1)))
            (local.set $sx01
              (f64x2.add
                (f64x2.add (local.get $sx01)
                  (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $t0) (local.get $t1)))
                (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $t0) (local.get $t1))))
            (local.set $axj_p (i32.add (local.get $ax) (local.get $jo)))
            (v128.store align=8 (local.get $axj_p)
              (f64x2.sub
                (f64x2.sub (v128.load align=8 (local.get $axj_p)) (f64x2.mul (local.get $dx0) (local.get $sc_ji0)))
                (f64x2.mul (local.get $dx1) (local.get $sc_ji1))))

            (local.set $t0 (f64x2.mul (local.get $dy0) (local.get $sc_ij0)))
            (local.set $t1 (f64x2.mul (local.get $dy1) (local.get $sc_ij1)))
            (local.set $sy01
              (f64x2.add
                (f64x2.add (local.get $sy01)
                  (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $t0) (local.get $t1)))
                (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $t0) (local.get $t1))))
            (local.set $ayj_p (i32.add (local.get $ay) (local.get $jo)))
            (v128.store align=8 (local.get $ayj_p)
              (f64x2.sub
                (f64x2.sub (v128.load align=8 (local.get $ayj_p)) (f64x2.mul (local.get $dy0) (local.get $sc_ji0)))
                (f64x2.mul (local.get $dy1) (local.get $sc_ji1))))

            (local.set $t0 (f64x2.mul (local.get $dz0) (local.get $sc_ij0)))
            (local.set $t1 (f64x2.mul (local.get $dz1) (local.get $sc_ij1)))
            (local.set $sz01
              (f64x2.add
                (f64x2.add (local.get $sz01)
                  (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $t0) (local.get $t1)))
                (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $t0) (local.get $t1))))
            (local.set $azj_p (i32.add (local.get $az) (local.get $jo)))
            (v128.store align=8 (local.get $azj_p)
              (f64x2.sub
                (f64x2.sub (v128.load align=8 (local.get $azj_p)) (f64x2.mul (local.get $dz0) (local.get $sc_ji0)))
                (f64x2.mul (local.get $dz1) (local.get $sc_ji1))))

            (local.set $jo (i32.add (local.get $jo) (i32.const 16)))))

        ;; Write back outer accumulators before odd-N trailing body
        (v128.store align=8 (i32.add (local.get $ax) (local.get $io)) (local.get $sx01))
        (v128.store align=8 (i32.add (local.get $ay) (local.get $io)) (local.get $sy01))
        (v128.store align=8 (i32.add (local.get $az) (local.get $io)) (local.get $sz01))

        ;; Odd-N trailing body j = n - 1
        (if (i32.lt_u (local.get $jo) (local.get $nBytes))
          (then
            (call $pair_scalar (local.get $io) (local.get $jo)
              (local.get $gm) (local.get $px) (local.get $py) (local.get $pz)
              (local.get $ax) (local.get $ay) (local.get $az) (local.get $soft2))
            (call $pair_scalar (i32.add (local.get $io) (i32.const 8)) (local.get $jo)
              (local.get $gm) (local.get $px) (local.get $py) (local.get $pz)
              (local.get $ax) (local.get $ay) (local.get $az) (local.get $soft2))))

        (local.set $io (i32.add (local.get $io) (i32.const 16)))
        (br $i2_loop))))

  ;; Vectorized f64 copy helper (v128 + odd scalar tail)
  (func $copy_f64 (param $dst i32) (param $src i32) (param $nBytes i32)
    (local $n2Bytes i32) (local $o i32)
    (local.set $n2Bytes (i32.and (local.get $nBytes) (i32.const -16)))
    (local.set $o (i32.const 0))
    (block $done
      (loop $loop
        (br_if $done (i32.ge_u (local.get $o) (local.get $n2Bytes)))
        (v128.store align=8 (i32.add (local.get $dst) (local.get $o))
          (v128.load align=8 (i32.add (local.get $src) (local.get $o))))
        (local.set $o (i32.add (local.get $o) (i32.const 16)))
        (br $loop)))
    (if (i32.lt_u (local.get $o) (local.get $nBytes))
      (then
        (f64.store (i32.add (local.get $dst) (local.get $o))
          (f64.load (i32.add (local.get $src) (local.get $o)))))))

  ;; Primary entrypoint: 16-param ABI matching Track A nbody_step_wat.wasm
  (func (export "nbody_step")
    (param $mass i32) (param $px i32) (param $py i32) (param $pz i32)
    (param $vx i32) (param $vy i32) (param $vz i32)
    (param $ax i32) (param $ay i32) (param $az i32)
    (param $out i32)
    (param $count i32) (param $steps i32)
    (param $dt f64) (param $gravity f64) (param $soft2 f64)
    (local $nBytes i32) (local $n2Bytes i32) (local $o i32) (local $step i32)
    (local $v_dt v128) (local $v_half v128) (local $v_grav v128)
    (local $nvx v128) (local $nvy v128) (local $nvz v128)
    (local $sv f64) (local $dst i32)

    (if (i32.eqz (local.get $count)) (then (return)))

    (local.set $nBytes (i32.shl (local.get $count) (i32.const 3)))
    (local.set $n2Bytes (i32.and (local.get $nBytes) (i32.const -16)))
    (local.set $v_dt (f64x2.splat (local.get $dt)))
    (local.set $v_half (v128.const f64x2 0.5 0.5))
    (local.set $v_grav (f64x2.splat (local.get $gravity)))

    ;; Precompute gm[i] = gravity * mass[i] into out[0..count-1]
    (local.set $o (i32.const 0))
    (block $gm_done
      (loop $gm_loop
        (br_if $gm_done (i32.ge_u (local.get $o) (local.get $n2Bytes)))
        (v128.store align=8 (i32.add (local.get $out) (local.get $o))
          (f64x2.mul (local.get $v_grav) (v128.load align=8 (i32.add (local.get $mass) (local.get $o)))))
        (local.set $o (i32.add (local.get $o) (i32.const 16)))
        (br $gm_loop)))
    (if (i32.lt_u (local.get $o) (local.get $nBytes))
      (then
        (f64.store (i32.add (local.get $out) (local.get $o))
          (f64.mul (local.get $gravity) (f64.load (i32.add (local.get $mass) (local.get $o)))))))

    ;; Initial accelerations
    (call $compute_accelerations
      (local.get $out) (local.get $px) (local.get $py) (local.get $pz)
      (local.get $ax) (local.get $ay) (local.get $az)
      (local.get $count) (local.get $soft2))

    ;; Leapfrog KDK timestep loop
    (local.set $step (i32.const 0))
    (block $steps_done
      (loop $steps_loop
        (br_if $steps_done (i32.ge_u (local.get $step) (local.get $steps)))

        ;; Half-kick + drift: v += (a * dt) * 0.5; p += v * dt
        (local.set $o (i32.const 0))
        (block $kd_done
          (loop $kd_loop
            (br_if $kd_done (i32.ge_u (local.get $o) (local.get $n2Bytes)))
            (local.set $nvx
              (f64x2.add
                (v128.load align=8 (i32.add (local.get $vx) (local.get $o)))
                (f64x2.mul
                  (f64x2.mul (v128.load align=8 (i32.add (local.get $ax) (local.get $o))) (local.get $v_dt))
                  (local.get $v_half))))
            (local.set $nvy
              (f64x2.add
                (v128.load align=8 (i32.add (local.get $vy) (local.get $o)))
                (f64x2.mul
                  (f64x2.mul (v128.load align=8 (i32.add (local.get $ay) (local.get $o))) (local.get $v_dt))
                  (local.get $v_half))))
            (local.set $nvz
              (f64x2.add
                (v128.load align=8 (i32.add (local.get $vz) (local.get $o)))
                (f64x2.mul
                  (f64x2.mul (v128.load align=8 (i32.add (local.get $az) (local.get $o))) (local.get $v_dt))
                  (local.get $v_half))))
            (v128.store align=8 (i32.add (local.get $vx) (local.get $o)) (local.get $nvx))
            (v128.store align=8 (i32.add (local.get $vy) (local.get $o)) (local.get $nvy))
            (v128.store align=8 (i32.add (local.get $vz) (local.get $o)) (local.get $nvz))
            (v128.store align=8 (i32.add (local.get $px) (local.get $o))
              (f64x2.add (v128.load align=8 (i32.add (local.get $px) (local.get $o))) (f64x2.mul (local.get $nvx) (local.get $v_dt))))
            (v128.store align=8 (i32.add (local.get $py) (local.get $o))
              (f64x2.add (v128.load align=8 (i32.add (local.get $py) (local.get $o))) (f64x2.mul (local.get $nvy) (local.get $v_dt))))
            (v128.store align=8 (i32.add (local.get $pz) (local.get $o))
              (f64x2.add (v128.load align=8 (i32.add (local.get $pz) (local.get $o))) (f64x2.mul (local.get $nvz) (local.get $v_dt))))
            (local.set $o (i32.add (local.get $o) (i32.const 16)))
            (br $kd_loop)))
        (if (i32.lt_u (local.get $o) (local.get $nBytes))
          (then
            (local.set $sv
              (f64.add (f64.load (i32.add (local.get $vx) (local.get $o)))
                (f64.mul (f64.mul (f64.load (i32.add (local.get $ax) (local.get $o))) (local.get $dt)) (f64.const 0.5))))
            (f64.store (i32.add (local.get $vx) (local.get $o)) (local.get $sv))
            (f64.store (i32.add (local.get $px) (local.get $o))
              (f64.add (f64.load (i32.add (local.get $px) (local.get $o))) (f64.mul (local.get $sv) (local.get $dt))))
            (local.set $sv
              (f64.add (f64.load (i32.add (local.get $vy) (local.get $o)))
                (f64.mul (f64.mul (f64.load (i32.add (local.get $ay) (local.get $o))) (local.get $dt)) (f64.const 0.5))))
            (f64.store (i32.add (local.get $vy) (local.get $o)) (local.get $sv))
            (f64.store (i32.add (local.get $py) (local.get $o))
              (f64.add (f64.load (i32.add (local.get $py) (local.get $o))) (f64.mul (local.get $sv) (local.get $dt))))
            (local.set $sv
              (f64.add (f64.load (i32.add (local.get $vz) (local.get $o)))
                (f64.mul (f64.mul (f64.load (i32.add (local.get $az) (local.get $o))) (local.get $dt)) (f64.const 0.5))))
            (f64.store (i32.add (local.get $vz) (local.get $o)) (local.get $sv))
            (f64.store (i32.add (local.get $pz) (local.get $o))
              (f64.add (f64.load (i32.add (local.get $pz) (local.get $o))) (f64.mul (local.get $sv) (local.get $dt))))))

        ;; Recompute accelerations at drifted positions
        (call $compute_accelerations
          (local.get $out) (local.get $px) (local.get $py) (local.get $pz)
          (local.get $ax) (local.get $ay) (local.get $az)
          (local.get $count) (local.get $soft2))

        ;; Second half-kick: v += (a * dt) * 0.5
        (local.set $o (i32.const 0))
        (block $k2_done
          (loop $k2_loop
            (br_if $k2_done (i32.ge_u (local.get $o) (local.get $n2Bytes)))
            (v128.store align=8 (i32.add (local.get $vx) (local.get $o))
              (f64x2.add
                (v128.load align=8 (i32.add (local.get $vx) (local.get $o)))
                (f64x2.mul
                  (f64x2.mul (v128.load align=8 (i32.add (local.get $ax) (local.get $o))) (local.get $v_dt))
                  (local.get $v_half))))
            (v128.store align=8 (i32.add (local.get $vy) (local.get $o))
              (f64x2.add
                (v128.load align=8 (i32.add (local.get $vy) (local.get $o)))
                (f64x2.mul
                  (f64x2.mul (v128.load align=8 (i32.add (local.get $ay) (local.get $o))) (local.get $v_dt))
                  (local.get $v_half))))
            (v128.store align=8 (i32.add (local.get $vz) (local.get $o))
              (f64x2.add
                (v128.load align=8 (i32.add (local.get $vz) (local.get $o)))
                (f64x2.mul
                  (f64x2.mul (v128.load align=8 (i32.add (local.get $az) (local.get $o))) (local.get $v_dt))
                  (local.get $v_half))))
            (local.set $o (i32.add (local.get $o) (i32.const 16)))
            (br $k2_loop)))
        (if (i32.lt_u (local.get $o) (local.get $nBytes))
          (then
            (f64.store (i32.add (local.get $vx) (local.get $o))
              (f64.add (f64.load (i32.add (local.get $vx) (local.get $o)))
                (f64.mul (f64.mul (f64.load (i32.add (local.get $ax) (local.get $o))) (local.get $dt)) (f64.const 0.5))))
            (f64.store (i32.add (local.get $vy) (local.get $o))
              (f64.add (f64.load (i32.add (local.get $vy) (local.get $o)))
                (f64.mul (f64.mul (f64.load (i32.add (local.get $ay) (local.get $o))) (local.get $dt)) (f64.const 0.5))))
            (f64.store (i32.add (local.get $vz) (local.get $o))
              (f64.add (f64.load (i32.add (local.get $vz) (local.get $o)))
                (f64.mul (f64.mul (f64.load (i32.add (local.get $az) (local.get $o))) (local.get $dt)) (f64.const 0.5))))))

        (local.set $step (i32.add (local.get $step) (i32.const 1)))
        (br $steps_loop)))

    ;; Copy final [px, py, pz, vx, vy, vz] contiguously into out
    (local.set $dst (local.get $out))
    (call $copy_f64 (local.get $dst) (local.get $px) (local.get $nBytes))
    (local.set $dst (i32.add (local.get $dst) (local.get $nBytes)))
    (call $copy_f64 (local.get $dst) (local.get $py) (local.get $nBytes))
    (local.set $dst (i32.add (local.get $dst) (local.get $nBytes)))
    (call $copy_f64 (local.get $dst) (local.get $pz) (local.get $nBytes))
    (local.set $dst (i32.add (local.get $dst) (local.get $nBytes)))
    (call $copy_f64 (local.get $dst) (local.get $vx) (local.get $nBytes))
    (local.set $dst (i32.add (local.get $dst) (local.get $nBytes)))
    (call $copy_f64 (local.get $dst) (local.get $vy) (local.get $nBytes))
    (local.set $dst (i32.add (local.get $dst) (local.get $nBytes)))
    (call $copy_f64 (local.get $dst) (local.get $vz) (local.get $nBytes)))
)
