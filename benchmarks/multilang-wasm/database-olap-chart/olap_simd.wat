;; olap_simd.wat - Track B handwritten Raw WAT SIMD128 kernel for database-olap-chart
;; Bit-identical to Track A olap.wat across all 560 output words and all 9 telemetry counters.
;; - SIMD128 i8x16.swizzle + i32x4.ge_u 4-row columnar predicate scan with fast zero-mask skip
;;   and 4-row vectorized emit (i8x16.shuffle packing (sort_key ^ desc_xor, row_id) into u64).
;; - Byte-addressed 4-block-interleaved + 2-block-interleaved branchless i64.lt_u/select
;;   ping-pong bottom-up merge sort with bulk memory.copy tails and exact comparison count.
(module
  (memory (export "memory") 16)

  ;; Static memory layout (16-byte aligned, total < 460 KiB inside 1 MiB):
  ;;   INPUT_OFF    = 0      ((8 + 10000*6 + 5*6)*4 = 240152 B)
  ;;     col_region   = 40032
  ;;     col_category = 80032
  ;;     col_units    = 160032
  ;;     col_revenue  = 200032
  ;;     query_start  = 240032
  ;;   RESULT_OFF   = 245760 (560*4 = 2240 B)
  ;;   PAIRS_A_OFF  = 262144 (10000*8 = 80000 B)
  ;;   PAIRS_B_OFF  = 360448 (10000*8 = 80000 B)
  ;;   COUNTERS_OFF = 458752 (9*4 = 36 B)
  ;;   COUNT_OFF    = 458816 (16*4 = 64 B)
  ;;   UNITS_OFF    = 458880 (16*8 = 128 B)
  ;;   REVENUE_OFF  = 459008 (16*8 = 128 B)
  ;;   REGLUT_OFF   = 459136 (16 B)
  ;;   CATLUT_OFF   = 459152 (16 B)

  (func (export "input_ptr") (result i32) (i32.const 0))
  (func (export "result_ptr") (result i32) (i32.const 245760))
  (func (export "counter") (param $idx i32) (result i32)
    (if (result i32) (i32.lt_u (local.get $idx) (i32.const 9))
      (then (i32.load offset=458752 (i32.shl (local.get $idx) (i32.const 2))))
      (else (i32.const 0))
    )
  )

  ;; Byte-addressed 4-way/2-way/1-way branchless ping-pong bottom-up merge sort on packed u64 pairs.
  ;; Returns (sorted_base_ptr, exact_comparison_count).
  (func $stable_sort_u64 (param $length i32) (result i32 i32)
    (local $src i32) (local $dst i32) (local $tmp i32)
    (local $lenB i32) (local $comps i32)
    (local $wB i32) (local $stepB i32) (local $step2B i32) (local $step4B i32)
    (local $leftB i32)
    (local $i0 i32) (local $m0 i32) (local $j0 i32) (local $r0 i32) (local $o0 i32) (local $o0s i32)
    (local $i1 i32) (local $m1 i32) (local $j1 i32) (local $r1 i32) (local $o1 i32) (local $o1s i32)
    (local $i2 i32) (local $m2 i32) (local $j2 i32) (local $r2 i32) (local $o2 i32) (local $o2s i32)
    (local $i3 i32) (local $m3 i32) (local $j3 i32) (local $r3 i32) (local $o3 i32) (local $o3s i32)
    (local $a0 i64) (local $b0 i64) (local $a1 i64) (local $b1 i64)
    (local $a2 i64) (local $b2 i64) (local $a3 i64) (local $b3 i64)
    (local $t0 i32) (local $t1 i32) (local $t2 i32) (local $t3 i32)
    (local $s0 i32) (local $s1 i32) (local $s2 i32) (local $s3 i32)
    (local $p i32) (local $q i32) (local $end i32)

    (local.set $src (i32.const 262144))
    (local.set $dst (i32.const 360448))
    (if (i32.le_u (local.get $length) (i32.const 1))
      (then (return (local.get $src) (i32.const 0)))
    )

    (local.set $lenB (i32.shl (local.get $length) (i32.const 3)))
    (local.set $comps (i32.shr_u (local.get $length) (i32.const 1)))

    ;; Specialized width = 1 pass (8-byte elements): 2-pair unrolled branchless compare-swap
    (local.set $p (local.get $src))
    (local.set $q (local.get $dst))
    (local.set $end (i32.add (local.get $src) (i32.and (local.get $lenB) (i32.const -32))))
    (block $w1_4_done
      (loop $w1_4_loop
        (br_if $w1_4_done (i32.ge_u (local.get $p) (local.get $end)))
        (local.set $a0 (i64.load offset=0  (local.get $p)))
        (local.set $b0 (i64.load offset=8  (local.get $p)))
        (local.set $a1 (i64.load offset=16 (local.get $p)))
        (local.set $b1 (i64.load offset=24 (local.get $p)))
        (local.set $t0 (i64.lt_u (local.get $a0) (local.get $b0)))
        (local.set $t1 (i64.lt_u (local.get $a1) (local.get $b1)))
        (i64.store offset=0  (local.get $q) (select (local.get $a0) (local.get $b0) (local.get $t0)))
        (i64.store offset=8  (local.get $q) (select (local.get $b0) (local.get $a0) (local.get $t0)))
        (i64.store offset=16 (local.get $q) (select (local.get $a1) (local.get $b1) (local.get $t1)))
        (i64.store offset=24 (local.get $q) (select (local.get $b1) (local.get $a1) (local.get $t1)))
        (local.set $p (i32.add (local.get $p) (i32.const 32)))
        (local.set $q (i32.add (local.get $q) (i32.const 32)))
        (br $w1_4_loop)
      )
    )
    (local.set $end (i32.add (local.get $src) (i32.and (local.get $lenB) (i32.const -16))))
    (if (i32.lt_u (local.get $p) (local.get $end))
      (then
        (local.set $a0 (i64.load offset=0 (local.get $p)))
        (local.set $b0 (i64.load offset=8 (local.get $p)))
        (local.set $t0 (i64.lt_u (local.get $a0) (local.get $b0)))
        (i64.store offset=0 (local.get $q) (select (local.get $a0) (local.get $b0) (local.get $t0)))
        (i64.store offset=8 (local.get $q) (select (local.get $b0) (local.get $a0) (local.get $t0)))
        (local.set $p (i32.add (local.get $p) (i32.const 16)))
        (local.set $q (i32.add (local.get $q) (i32.const 16)))
      )
    )
    (if (i32.lt_u (local.get $p) (i32.add (local.get $src) (local.get $lenB)))
      (then (i64.store (local.get $q) (i64.load (local.get $p))))
    )
    (local.set $tmp (local.get $src)) (local.set $src (local.get $dst)) (local.set $dst (local.get $tmp))

    ;; Remaining passes: wB = 16, 32, 64, ... bytes (< lenB)
    (local.set $wB (i32.const 16))
    (block $pass_done
      (loop $pass_loop
        (br_if $pass_done (i32.ge_u (local.get $wB) (local.get $lenB)))
        (local.set $stepB (i32.shl (local.get $wB) (i32.const 1)))
        (local.set $step2B (i32.shl (local.get $stepB) (i32.const 1)))
        (local.set $step4B (i32.shl (local.get $stepB) (i32.const 2)))
        (local.set $leftB (i32.const 0))

        ;; 4-block-interleaved branchless merge
        (block $m4_done
          (loop $m4_loop
            (br_if $m4_done (i32.gt_u (i32.add (local.get $leftB) (local.get $step4B)) (local.get $lenB)))

            (local.set $i0 (i32.add (local.get $src) (local.get $leftB)))
            (local.set $m0 (i32.add (local.get $i0) (local.get $wB)))
            (local.set $j0 (local.get $m0))
            (local.set $r0 (i32.add (local.get $i0) (local.get $stepB)))
            (local.set $o0 (local.tee $o0s (i32.add (local.get $dst) (local.get $leftB))))

            (local.set $i1 (local.get $r0))
            (local.set $m1 (i32.add (local.get $i1) (local.get $wB)))
            (local.set $j1 (local.get $m1))
            (local.set $r1 (i32.add (local.get $i1) (local.get $stepB)))
            (local.set $o1 (local.tee $o1s (i32.add (local.get $o0s) (local.get $stepB))))

            (local.set $i2 (local.get $r1))
            (local.set $m2 (i32.add (local.get $i2) (local.get $wB)))
            (local.set $j2 (local.get $m2))
            (local.set $r2 (i32.add (local.get $i2) (local.get $stepB)))
            (local.set $o2 (local.tee $o2s (i32.add (local.get $o1s) (local.get $stepB))))

            (local.set $i3 (local.get $r2))
            (local.set $m3 (i32.add (local.get $i3) (local.get $wB)))
            (local.set $j3 (local.get $m3))
            (local.set $r3 (i32.add (local.get $i3) (local.get $stepB)))
            (local.set $o3 (local.tee $o3s (i32.add (local.get $o2s) (local.get $stepB))))

            ;; Simultaneous 4-way branchless step
            (block $w4_done
              (loop $w4_loop
                (br_if $w4_done
                  (i32.or
                    (i32.or (i32.or (i32.ge_u (local.get $i0) (local.get $m0)) (i32.ge_u (local.get $j0) (local.get $r0)))
                            (i32.or (i32.ge_u (local.get $i1) (local.get $m1)) (i32.ge_u (local.get $j1) (local.get $r1))))
                    (i32.or (i32.or (i32.ge_u (local.get $i2) (local.get $m2)) (i32.ge_u (local.get $j2) (local.get $r2)))
                            (i32.or (i32.ge_u (local.get $i3) (local.get $m3)) (i32.ge_u (local.get $j3) (local.get $r3))))
                  )
                )
                (local.set $a0 (i64.load (local.get $i0))) (local.set $b0 (i64.load (local.get $j0)))
                (local.set $a1 (i64.load (local.get $i1))) (local.set $b1 (i64.load (local.get $j1)))
                (local.set $a2 (i64.load (local.get $i2))) (local.set $b2 (i64.load (local.get $j2)))
                (local.set $a3 (i64.load (local.get $i3))) (local.set $b3 (i64.load (local.get $j3)))

                (local.set $t0 (i64.lt_u (local.get $a0) (local.get $b0)))
                (local.set $t1 (i64.lt_u (local.get $a1) (local.get $b1)))
                (local.set $t2 (i64.lt_u (local.get $a2) (local.get $b2)))
                (local.set $t3 (i64.lt_u (local.get $a3) (local.get $b3)))

                (i64.store (local.get $o0) (select (local.get $a0) (local.get $b0) (local.get $t0)))
                (local.set $s0 (i32.shl (local.get $t0) (i32.const 3)))
                (local.set $i0 (i32.add (local.get $i0) (local.get $s0)))
                (local.set $j0 (i32.add (local.get $j0) (i32.xor (local.get $s0) (i32.const 8))))
                (local.set $o0 (i32.add (local.get $o0) (i32.const 8)))

                (i64.store (local.get $o1) (select (local.get $a1) (local.get $b1) (local.get $t1)))
                (local.set $s1 (i32.shl (local.get $t1) (i32.const 3)))
                (local.set $i1 (i32.add (local.get $i1) (local.get $s1)))
                (local.set $j1 (i32.add (local.get $j1) (i32.xor (local.get $s1) (i32.const 8))))
                (local.set $o1 (i32.add (local.get $o1) (i32.const 8)))

                (i64.store (local.get $o2) (select (local.get $a2) (local.get $b2) (local.get $t2)))
                (local.set $s2 (i32.shl (local.get $t2) (i32.const 3)))
                (local.set $i2 (i32.add (local.get $i2) (local.get $s2)))
                (local.set $j2 (i32.add (local.get $j2) (i32.xor (local.get $s2) (i32.const 8))))
                (local.set $o2 (i32.add (local.get $o2) (i32.const 8)))

                (i64.store (local.get $o3) (select (local.get $a3) (local.get $b3) (local.get $t3)))
                (local.set $s3 (i32.shl (local.get $t3) (i32.const 3)))
                (local.set $i3 (i32.add (local.get $i3) (local.get $s3)))
                (local.set $j3 (i32.add (local.get $j3) (i32.xor (local.get $s3) (i32.const 8))))
                (local.set $o3 (i32.add (local.get $o3) (i32.const 8)))
                (br $w4_loop)
              )
            )

            ;; Finish each of the 4 blocks individually
            (block $d0 (loop $l0
              (br_if $d0 (i32.or (i32.ge_u (local.get $i0) (local.get $m0)) (i32.ge_u (local.get $j0) (local.get $r0))))
              (local.set $a0 (i64.load (local.get $i0))) (local.set $b0 (i64.load (local.get $j0)))
              (local.set $t0 (i64.lt_u (local.get $a0) (local.get $b0)))
              (i64.store (local.get $o0) (select (local.get $a0) (local.get $b0) (local.get $t0)))
              (local.set $s0 (i32.shl (local.get $t0) (i32.const 3)))
              (local.set $i0 (i32.add (local.get $i0) (local.get $s0)))
              (local.set $j0 (i32.add (local.get $j0) (i32.xor (local.get $s0) (i32.const 8))))
              (local.set $o0 (i32.add (local.get $o0) (i32.const 8)))
              (br $l0)
            ))
            (block $d1 (loop $l1
              (br_if $d1 (i32.or (i32.ge_u (local.get $i1) (local.get $m1)) (i32.ge_u (local.get $j1) (local.get $r1))))
              (local.set $a1 (i64.load (local.get $i1))) (local.set $b1 (i64.load (local.get $j1)))
              (local.set $t1 (i64.lt_u (local.get $a1) (local.get $b1)))
              (i64.store (local.get $o1) (select (local.get $a1) (local.get $b1) (local.get $t1)))
              (local.set $s1 (i32.shl (local.get $t1) (i32.const 3)))
              (local.set $i1 (i32.add (local.get $i1) (local.get $s1)))
              (local.set $j1 (i32.add (local.get $j1) (i32.xor (local.get $s1) (i32.const 8))))
              (local.set $o1 (i32.add (local.get $o1) (i32.const 8)))
              (br $l1)
            ))
            (block $d2 (loop $l2
              (br_if $d2 (i32.or (i32.ge_u (local.get $i2) (local.get $m2)) (i32.ge_u (local.get $j2) (local.get $r2))))
              (local.set $a2 (i64.load (local.get $i2))) (local.set $b2 (i64.load (local.get $j2)))
              (local.set $t2 (i64.lt_u (local.get $a2) (local.get $b2)))
              (i64.store (local.get $o2) (select (local.get $a2) (local.get $b2) (local.get $t2)))
              (local.set $s2 (i32.shl (local.get $t2) (i32.const 3)))
              (local.set $i2 (i32.add (local.get $i2) (local.get $s2)))
              (local.set $j2 (i32.add (local.get $j2) (i32.xor (local.get $s2) (i32.const 8))))
              (local.set $o2 (i32.add (local.get $o2) (i32.const 8)))
              (br $l2)
            ))
            (block $d3 (loop $l3
              (br_if $d3 (i32.or (i32.ge_u (local.get $i3) (local.get $m3)) (i32.ge_u (local.get $j3) (local.get $r3))))
              (local.set $a3 (i64.load (local.get $i3))) (local.set $b3 (i64.load (local.get $j3)))
              (local.set $t3 (i64.lt_u (local.get $a3) (local.get $b3)))
              (i64.store (local.get $o3) (select (local.get $a3) (local.get $b3) (local.get $t3)))
              (local.set $s3 (i32.shl (local.get $t3) (i32.const 3)))
              (local.set $i3 (i32.add (local.get $i3) (local.get $s3)))
              (local.set $j3 (i32.add (local.get $j3) (i32.xor (local.get $s3) (i32.const 8))))
              (local.set $o3 (i32.add (local.get $o3) (i32.const 8)))
              (br $l3)
            ))

            (local.set $comps
              (i32.add (local.get $comps)
                (i32.shr_u
                  (i32.add
                    (i32.add (i32.sub (local.get $o0) (local.get $o0s)) (i32.sub (local.get $o1) (local.get $o1s)))
                    (i32.add (i32.sub (local.get $o2) (local.get $o2s)) (i32.sub (local.get $o3) (local.get $o3s)))
                  )
                  (i32.const 3)
                )
              )
            )

            (if (i32.lt_u (local.get $i0) (local.get $m0))
              (then (memory.copy (local.get $o0) (local.get $i0) (i32.sub (local.get $m0) (local.get $i0))))
              (else (if (i32.lt_u (local.get $j0) (local.get $r0))
                (then (memory.copy (local.get $o0) (local.get $j0) (i32.sub (local.get $r0) (local.get $j0))))))
            )
            (if (i32.lt_u (local.get $i1) (local.get $m1))
              (then (memory.copy (local.get $o1) (local.get $i1) (i32.sub (local.get $m1) (local.get $i1))))
              (else (if (i32.lt_u (local.get $j1) (local.get $r1))
                (then (memory.copy (local.get $o1) (local.get $j1) (i32.sub (local.get $r1) (local.get $j1))))))
            )
            (if (i32.lt_u (local.get $i2) (local.get $m2))
              (then (memory.copy (local.get $o2) (local.get $i2) (i32.sub (local.get $m2) (local.get $i2))))
              (else (if (i32.lt_u (local.get $j2) (local.get $r2))
                (then (memory.copy (local.get $o2) (local.get $j2) (i32.sub (local.get $r2) (local.get $j2))))))
            )
            (if (i32.lt_u (local.get $i3) (local.get $m3))
              (then (memory.copy (local.get $o3) (local.get $i3) (i32.sub (local.get $m3) (local.get $i3))))
              (else (if (i32.lt_u (local.get $j3) (local.get $r3))
                (then (memory.copy (local.get $o3) (local.get $j3) (i32.sub (local.get $r3) (local.get $j3))))))
            )

            (local.set $leftB (i32.add (local.get $leftB) (local.get $step4B)))
            (br $m4_loop)
          )
        )

        ;; 2-block-interleaved merge tail
        (block $m2_done
          (loop $m2_loop
            (br_if $m2_done (i32.gt_u (i32.add (local.get $leftB) (local.get $step2B)) (local.get $lenB)))
            (local.set $i0 (i32.add (local.get $src) (local.get $leftB)))
            (local.set $m0 (i32.add (local.get $i0) (local.get $wB)))
            (local.set $j0 (local.get $m0))
            (local.set $r0 (i32.add (local.get $i0) (local.get $stepB)))
            (local.set $o0 (local.tee $o0s (i32.add (local.get $dst) (local.get $leftB))))

            (local.set $i1 (local.get $r0))
            (local.set $m1 (i32.add (local.get $i1) (local.get $wB)))
            (local.set $j1 (local.get $m1))
            (local.set $r1 (i32.add (local.get $i1) (local.get $stepB)))
            (local.set $o1 (local.tee $o1s (i32.add (local.get $o0s) (local.get $stepB))))

            (block $w2_done
              (loop $w2_loop
                (br_if $w2_done
                  (i32.or (i32.or (i32.ge_u (local.get $i0) (local.get $m0)) (i32.ge_u (local.get $j0) (local.get $r0)))
                          (i32.or (i32.ge_u (local.get $i1) (local.get $m1)) (i32.ge_u (local.get $j1) (local.get $r1))))
                )
                (local.set $a0 (i64.load (local.get $i0))) (local.set $b0 (i64.load (local.get $j0)))
                (local.set $a1 (i64.load (local.get $i1))) (local.set $b1 (i64.load (local.get $j1)))
                (local.set $t0 (i64.lt_u (local.get $a0) (local.get $b0)))
                (local.set $t1 (i64.lt_u (local.get $a1) (local.get $b1)))
                (i64.store (local.get $o0) (select (local.get $a0) (local.get $b0) (local.get $t0)))
                (local.set $s0 (i32.shl (local.get $t0) (i32.const 3)))
                (local.set $i0 (i32.add (local.get $i0) (local.get $s0)))
                (local.set $j0 (i32.add (local.get $j0) (i32.xor (local.get $s0) (i32.const 8))))
                (local.set $o0 (i32.add (local.get $o0) (i32.const 8)))

                (i64.store (local.get $o1) (select (local.get $a1) (local.get $b1) (local.get $t1)))
                (local.set $s1 (i32.shl (local.get $t1) (i32.const 3)))
                (local.set $i1 (i32.add (local.get $i1) (local.get $s1)))
                (local.set $j1 (i32.add (local.get $j1) (i32.xor (local.get $s1) (i32.const 8))))
                (local.set $o1 (i32.add (local.get $o1) (i32.const 8)))
                (br $w2_loop)
              )
            )
            (block $d20 (loop $l20
              (br_if $d20 (i32.or (i32.ge_u (local.get $i0) (local.get $m0)) (i32.ge_u (local.get $j0) (local.get $r0))))
              (local.set $a0 (i64.load (local.get $i0))) (local.set $b0 (i64.load (local.get $j0)))
              (local.set $t0 (i64.lt_u (local.get $a0) (local.get $b0)))
              (i64.store (local.get $o0) (select (local.get $a0) (local.get $b0) (local.get $t0)))
              (local.set $s0 (i32.shl (local.get $t0) (i32.const 3)))
              (local.set $i0 (i32.add (local.get $i0) (local.get $s0)))
              (local.set $j0 (i32.add (local.get $j0) (i32.xor (local.get $s0) (i32.const 8))))
              (local.set $o0 (i32.add (local.get $o0) (i32.const 8)))
              (br $l20)
            ))
            (block $d21 (loop $l21
              (br_if $d21 (i32.or (i32.ge_u (local.get $i1) (local.get $m1)) (i32.ge_u (local.get $j1) (local.get $r1))))
              (local.set $a1 (i64.load (local.get $i1))) (local.set $b1 (i64.load (local.get $j1)))
              (local.set $t1 (i64.lt_u (local.get $a1) (local.get $b1)))
              (i64.store (local.get $o1) (select (local.get $a1) (local.get $b1) (local.get $t1)))
              (local.set $s1 (i32.shl (local.get $t1) (i32.const 3)))
              (local.set $i1 (i32.add (local.get $i1) (local.get $s1)))
              (local.set $j1 (i32.add (local.get $j1) (i32.xor (local.get $s1) (i32.const 8))))
              (local.set $o1 (i32.add (local.get $o1) (i32.const 8)))
              (br $l21)
            ))
            (local.set $comps
              (i32.add (local.get $comps)
                (i32.shr_u (i32.add (i32.sub (local.get $o0) (local.get $o0s)) (i32.sub (local.get $o1) (local.get $o1s))) (i32.const 3))
              )
            )
            (if (i32.lt_u (local.get $i0) (local.get $m0))
              (then (memory.copy (local.get $o0) (local.get $i0) (i32.sub (local.get $m0) (local.get $i0))))
              (else (if (i32.lt_u (local.get $j0) (local.get $r0))
                (then (memory.copy (local.get $o0) (local.get $j0) (i32.sub (local.get $r0) (local.get $j0))))))
            )
            (if (i32.lt_u (local.get $i1) (local.get $m1))
              (then (memory.copy (local.get $o1) (local.get $i1) (i32.sub (local.get $m1) (local.get $i1))))
              (else (if (i32.lt_u (local.get $j1) (local.get $r1))
                (then (memory.copy (local.get $o1) (local.get $j1) (i32.sub (local.get $r1) (local.get $j1))))))
            )
            (local.set $leftB (i32.add (local.get $leftB) (local.get $step2B)))
            (br $m2_loop)
          )
        )

        ;; Final 1-block tail
        (block $m1_done
          (loop $m1_loop
            (br_if $m1_done (i32.ge_u (local.get $leftB) (local.get $lenB)))
            (local.set $m0 (i32.add (local.get $leftB) (local.get $wB)))
            (if (i32.ge_u (local.get $m0) (local.get $lenB))
              (then
                (memory.copy (i32.add (local.get $dst) (local.get $leftB)) (i32.add (local.get $src) (local.get $leftB)) (i32.sub (local.get $lenB) (local.get $leftB)))
                (br $m1_done)
              )
            )
            (local.set $r0 (i32.add (local.get $leftB) (local.get $stepB)))
            (if (i32.gt_u (local.get $r0) (local.get $lenB)) (then (local.set $r0 (local.get $lenB))))
            (local.set $i0 (i32.add (local.get $src) (local.get $leftB)))
            (local.set $m0 (i32.add (local.get $src) (local.get $m0)))
            (local.set $j0 (local.get $m0))
            (local.set $r0 (i32.add (local.get $src) (local.get $r0)))
            (local.set $o0 (local.tee $o0s (i32.add (local.get $dst) (local.get $leftB))))
            (block $d10 (loop $l10
              (br_if $d10 (i32.or (i32.ge_u (local.get $i0) (local.get $m0)) (i32.ge_u (local.get $j0) (local.get $r0))))
              (local.set $a0 (i64.load (local.get $i0))) (local.set $b0 (i64.load (local.get $j0)))
              (local.set $t0 (i64.lt_u (local.get $a0) (local.get $b0)))
              (i64.store (local.get $o0) (select (local.get $a0) (local.get $b0) (local.get $t0)))
              (local.set $s0 (i32.shl (local.get $t0) (i32.const 3)))
              (local.set $i0 (i32.add (local.get $i0) (local.get $s0)))
              (local.set $j0 (i32.add (local.get $j0) (i32.xor (local.get $s0) (i32.const 8))))
              (local.set $o0 (i32.add (local.get $o0) (i32.const 8)))
              (br $l10)
            ))
            (local.set $comps (i32.add (local.get $comps) (i32.shr_u (i32.sub (local.get $o0) (local.get $o0s)) (i32.const 3))))
            (if (i32.lt_u (local.get $i0) (local.get $m0))
              (then (memory.copy (local.get $o0) (local.get $i0) (i32.sub (local.get $m0) (local.get $i0))))
              (else (if (i32.lt_u (local.get $j0) (local.get $r0))
                (then (memory.copy (local.get $o0) (local.get $j0) (i32.sub (local.get $r0) (local.get $j0))))))
            )
            (local.set $leftB (i32.add (local.get $leftB) (local.get $stepB)))
            (br $m1_loop)
          )
        )

        (local.set $tmp (local.get $src)) (local.set $src (local.get $dst)) (local.set $dst (local.get $tmp))
        (local.set $wB (local.get $stepB))
        (br $pass_loop)
      )
    )

    (local.get $src) (local.get $comps)
  )

  (func (export "run") (param $byte_length i32) (result i32)
    (local $q i32) (local $qp i32) (local $b i32)
    (local $reg_mask i32) (local $cat_mask i32) (local $min_units i32)
    (local $descending i32) (local $sort_col i32) (local $revision i32)
    (local $desc_xor i32) (local $col_key i32)
    (local $row i32) (local $rowB i32) (local $matched i32) (local $pairP i32)
    (local $filter_digest i32) (local $mask i32) (local $lane i32) (local $r i32) (local $rB i32)
    (local $cat i32) (local $cat4 i32) (local $cat8 i32)
    (local $sorted i32) (local $comps i32) (local $out i32) (local $i i32)
    (local $u64v i64)

    (local $reg_lut v128) (local $cat_lut v128)
    (local $v_min_units v128) (local $v_desc_xor v128)
    (local $v_row v128) (local $v_four v128)
    (local $v_reg v128) (local $v_cat v128) (local $v_amt v128) (local $v_k v128)
    (local $m_rc v128) (local $m_all v128)

    ;; Validate header (expected byte_length = 240152)
    (if
      (i32.or
        (i32.or (i32.ne (local.get $byte_length) (i32.const 240152))
                (i32.ne (i32.load offset=0 (i32.const 0)) (i32.const 0x50414c4f)))
        (i32.or
          (i32.or (i32.ne (i32.load offset=4 (i32.const 0)) (i32.const 1))
                  (i32.ne (i32.load offset=8 (i32.const 0)) (i32.const 10000)))
          (i32.or
            (i32.or (i32.ne (i32.load offset=12 (i32.const 0)) (i32.const 5))
                    (i32.ne (i32.load offset=16 (i32.const 0)) (i32.const 16)))
            (i32.or
              (i32.or (i32.ne (i32.load offset=20 (i32.const 0)) (i32.const 8))
                      (i32.ne (i32.load offset=24 (i32.const 0)) (i32.const 6)))
              (i32.ne (i32.load offset=28 (i32.const 0)) (i32.const 6))
            )
          )
        )
      )
      (then (return (i32.const 0)))
    )

    ;; Initialize telemetry counters at 458752
    (i32.store offset=458752 (i32.const 0) (i32.const 5))
    (i32.store offset=458756 (i32.const 0) (i32.const 0))
    (i32.store offset=458760 (i32.const 0) (i32.const 0))
    (i32.store offset=458764 (i32.const 0) (i32.const 0))
    (i32.store offset=458768 (i32.const 0) (i32.const 0))
    (i32.store offset=458772 (i32.const 0) (i32.const 0))
    (i32.store offset=458776 (i32.const 0) (i32.const 80))
    (i32.store offset=458780 (i32.const 0) (i32.const 40))
    (i32.store offset=458784 (i32.const 0) (i32.const 560))

    (local.set $v_four (v128.const i32x4 4 4 4 4))
    (local.set $q (i32.const 0))
    (block $q_done
      (loop $q_loop
        (br_if $q_done (i32.ge_u (local.get $q) (i32.const 5)))
        (local.set $qp (i32.add (i32.const 240032) (i32.mul (local.get $q) (i32.const 24))))
        (local.set $reg_mask   (i32.load offset=0  (local.get $qp)))
        (local.set $cat_mask   (i32.load offset=4  (local.get $qp)))
        (local.set $min_units  (i32.load offset=8  (local.get $qp)))
        (local.set $descending (i32.load offset=12 (local.get $qp)))
        (local.set $sort_col   (i32.load offset=16 (local.get $qp)))
        (local.set $revision   (i32.load offset=20 (local.get $qp)))

        ;; Zero category aggregates (64 + 128 + 128 = 320 bytes at 458816)
        (memory.fill (i32.const 458816) (i32.const 0) (i32.const 320))

        ;; Build 16-byte swizzle LUTs for region & category
        (local.set $b (i32.const 0))
        (block $lut_done
          (loop $lut_loop
            (br_if $lut_done (i32.ge_u (local.get $b) (i32.const 16)))
            (i32.store8 offset=459136 (local.get $b)
              (select (i32.const 255) (i32.const 0)
                (i32.and (i32.lt_u (local.get $b) (i32.const 8))
                         (i32.and (i32.shr_u (local.get $reg_mask) (local.get $b)) (i32.const 1)))
              )
            )
            (i32.store8 offset=459152 (local.get $b)
              (select (i32.const 255) (i32.const 0)
                (i32.and (i32.shr_u (local.get $cat_mask) (local.get $b)) (i32.const 1))
              )
            )
            (local.set $b (i32.add (local.get $b) (i32.const 1)))
            (br $lut_loop)
          )
        )

        (local.set $reg_lut (v128.load offset=459136 (i32.const 0)))
        (local.set $cat_lut (v128.load offset=459152 (i32.const 0)))
        (local.set $v_min_units (i32x4.splat (local.get $min_units)))
        (local.set $desc_xor (select (i32.const -1) (i32.const 0) (local.get $descending)))
        (local.set $v_desc_xor (i32x4.splat (local.get $desc_xor)))
        (local.set $col_key (select (i32.const 200032) (i32.const 160032) (i32.eqz (local.get $sort_col))))

        (local.set $matched (i32.const 0))
        (local.set $pairP (i32.const 262144))
        (local.set $filter_digest (i32.const 0x811c9dc5))
        (local.set $v_row (v128.const i32x4 0 1 2 3))

        ;; 4-row SIMD128 columnar predicate scan
        (local.set $row (i32.const 0))
        (local.set $rowB (i32.const 0))
        (block $scan_done
          (loop $scan_loop
            (br_if $scan_done (i32.ge_u (local.get $row) (i32.const 10000)))

            (local.set $v_reg (v128.load offset=40032  (local.get $rowB)))
            (local.set $v_cat (v128.load offset=80032  (local.get $rowB)))
            (local.set $v_amt (v128.load offset=160032 (local.get $rowB)))

            (local.set $m_rc
              (v128.and
                (i8x16.swizzle (local.get $reg_lut) (local.get $v_reg))
                (i8x16.swizzle (local.get $cat_lut) (local.get $v_cat))
              )
            )
            (local.set $m_all
              (v128.and
                (i32x4.shl (local.get $m_rc) (i32.const 24))
                (i32x4.ge_u (local.get $v_amt) (local.get $v_min_units))
              )
            )
            (local.set $mask (i32x4.bitmask (local.get $m_all)))

            (if (local.get $mask)
              (then
                (if (i32.eq (local.get $mask) (i32.const 15))
                  (then
                    ;; Fast all-4-match vectorized emit
                    (local.set $v_k (v128.xor (v128.load (i32.add (local.get $col_key) (local.get $rowB))) (local.get $v_desc_xor)))
                    (v128.store offset=0  (local.get $pairP) (i8x16.shuffle 0 1 2 3 16 17 18 19 4 5 6 7 20 21 22 23 (local.get $v_row) (local.get $v_k)))
                    (v128.store offset=16 (local.get $pairP) (i8x16.shuffle 8 9 10 11 24 25 26 27 12 13 14 15 28 29 30 31 (local.get $v_row) (local.get $v_k)))
                    (local.set $pairP (i32.add (local.get $pairP) (i32.const 32)))
                    (local.set $matched (i32.add (local.get $matched) (i32.const 4)))

                    (local.set $filter_digest (i32.mul (i32.xor (local.get $filter_digest) (local.get $row)) (i32.const 0x01000193)))
                    (local.set $filter_digest (i32.mul (i32.xor (local.get $filter_digest) (i32.add (local.get $row) (i32.const 1))) (i32.const 0x01000193)))
                    (local.set $filter_digest (i32.mul (i32.xor (local.get $filter_digest) (i32.add (local.get $row) (i32.const 2))) (i32.const 0x01000193)))
                    (local.set $filter_digest (i32.mul (i32.xor (local.get $filter_digest) (i32.add (local.get $row) (i32.const 3))) (i32.const 0x01000193)))

                    ;; Update category bins for all 4 rows
                    (local.set $cat (i32x4.extract_lane 0 (local.get $v_cat)))
                    (local.set $cat4 (i32.shl (local.get $cat) (i32.const 2)))
                    (local.set $cat8 (i32.shl (local.get $cat) (i32.const 3)))
                    (i32.store offset=458816 (local.get $cat4) (i32.add (i32.load offset=458816 (local.get $cat4)) (i32.const 1)))
                    (i64.store offset=458880 (local.get $cat8) (i64.add (i64.load offset=458880 (local.get $cat8)) (i64.extend_i32_u (i32x4.extract_lane 0 (local.get $v_amt)))))
                    (i64.store offset=459008 (local.get $cat8) (i64.add (i64.load offset=459008 (local.get $cat8)) (i64.load32_u offset=200032 (local.get $rowB))))

                    (local.set $cat (i32x4.extract_lane 1 (local.get $v_cat)))
                    (local.set $cat4 (i32.shl (local.get $cat) (i32.const 2)))
                    (local.set $cat8 (i32.shl (local.get $cat) (i32.const 3)))
                    (i32.store offset=458816 (local.get $cat4) (i32.add (i32.load offset=458816 (local.get $cat4)) (i32.const 1)))
                    (i64.store offset=458880 (local.get $cat8) (i64.add (i64.load offset=458880 (local.get $cat8)) (i64.extend_i32_u (i32x4.extract_lane 1 (local.get $v_amt)))))
                    (i64.store offset=459008 (local.get $cat8) (i64.add (i64.load offset=459008 (local.get $cat8)) (i64.load32_u offset=200036 (local.get $rowB))))

                    (local.set $cat (i32x4.extract_lane 2 (local.get $v_cat)))
                    (local.set $cat4 (i32.shl (local.get $cat) (i32.const 2)))
                    (local.set $cat8 (i32.shl (local.get $cat) (i32.const 3)))
                    (i32.store offset=458816 (local.get $cat4) (i32.add (i32.load offset=458816 (local.get $cat4)) (i32.const 1)))
                    (i64.store offset=458880 (local.get $cat8) (i64.add (i64.load offset=458880 (local.get $cat8)) (i64.extend_i32_u (i32x4.extract_lane 2 (local.get $v_amt)))))
                    (i64.store offset=459008 (local.get $cat8) (i64.add (i64.load offset=459008 (local.get $cat8)) (i64.load32_u offset=200040 (local.get $rowB))))

                    (local.set $cat (i32x4.extract_lane 3 (local.get $v_cat)))
                    (local.set $cat4 (i32.shl (local.get $cat) (i32.const 2)))
                    (local.set $cat8 (i32.shl (local.get $cat) (i32.const 3)))
                    (i32.store offset=458816 (local.get $cat4) (i32.add (i32.load offset=458816 (local.get $cat4)) (i32.const 1)))
                    (i64.store offset=458880 (local.get $cat8) (i64.add (i64.load offset=458880 (local.get $cat8)) (i64.extend_i32_u (i32x4.extract_lane 3 (local.get $v_amt)))))
                    (i64.store offset=459008 (local.get $cat8) (i64.add (i64.load offset=459008 (local.get $cat8)) (i64.load32_u offset=200044 (local.get $rowB))))
                  )
                  (else
                    ;; Partial match: ctz bit-scan
                    (loop $bit_loop
                      (local.set $lane (i32.ctz (local.get $mask)))
                      (local.set $mask (i32.and (local.get $mask) (i32.sub (local.get $mask) (i32.const 1))))
                      (local.set $r (i32.add (local.get $row) (local.get $lane)))
                      (local.set $rB (i32.shl (local.get $r) (i32.const 2)))

                      (i32.store offset=0 (local.get $pairP) (local.get $r))
                      (i32.store offset=4 (local.get $pairP) (i32.xor (i32.load (i32.add (local.get $col_key) (local.get $rB))) (local.get $desc_xor)))
                      (local.set $pairP (i32.add (local.get $pairP) (i32.const 8)))
                      (local.set $matched (i32.add (local.get $matched) (i32.const 1)))

                      (local.set $filter_digest (i32.mul (i32.xor (local.get $filter_digest) (local.get $r)) (i32.const 0x01000193)))
                      (local.set $cat (i32.load offset=80032 (local.get $rB)))
                      (local.set $cat4 (i32.shl (local.get $cat) (i32.const 2)))
                      (local.set $cat8 (i32.shl (local.get $cat) (i32.const 3)))
                      (i32.store offset=458816 (local.get $cat4) (i32.add (i32.load offset=458816 (local.get $cat4)) (i32.const 1)))
                      (i64.store offset=458880 (local.get $cat8) (i64.add (i64.load offset=458880 (local.get $cat8)) (i64.load32_u offset=160032 (local.get $rB))))
                      (i64.store offset=459008 (local.get $cat8) (i64.add (i64.load offset=459008 (local.get $cat8)) (i64.load32_u offset=200032 (local.get $rB))))
                      (br_if $bit_loop (local.get $mask))
                    )
                  )
                )
              )
            )

            (local.set $v_row (i32x4.add (local.get $v_row) (local.get $v_four)))
            (local.set $rowB (i32.add (local.get $rowB) (i32.const 16)))
            (local.set $row (i32.add (local.get $row) (i32.const 4)))
            (br $scan_loop)
          )
        )

        (call $stable_sort_u64 (local.get $matched))
        (local.set $comps)
        (local.set $sorted)

        ;; Accumulate counters
        (i32.store offset=458756 (i32.const 0) (i32.add (i32.load offset=458756 (i32.const 0)) (i32.const 10000)))
        (i32.store offset=458760 (i32.const 0) (i32.add (i32.load offset=458760 (i32.const 0)) (i32.const 30000)))
        (i32.store offset=458764 (i32.const 0) (i32.add (i32.load offset=458764 (i32.const 0)) (local.get $matched)))
        (i32.store offset=458768 (i32.const 0) (i32.add (i32.load offset=458768 (i32.const 0)) (local.get $comps)))
        (i32.store offset=458772 (i32.const 0) (i32.add (i32.load offset=458772 (i32.const 0)) (local.get $matched)))

        ;; Emit 112 output words for query q at RESULT_OFF + q * 448
        (local.set $out (i32.add (i32.const 245760) (i32.mul (local.get $q) (i32.const 448))))
        (i32.store offset=0  (local.get $out) (local.get $q))
        (i32.store offset=4  (local.get $out) (local.get $matched))
        (i32.store offset=8  (local.get $out) (local.get $sort_col))
        (i32.store offset=12 (local.get $out) (local.get $descending))
        (i32.store offset=16 (local.get $out) (local.get $filter_digest))
        (i32.store offset=20 (local.get $out) (i32.const 8))
        (i32.store offset=24 (local.get $out) (i32.const 16))
        (i32.store offset=28 (local.get $out) (local.get $revision))
        (local.set $out (i32.add (local.get $out) (i32.const 32)))

        (local.set $i (i32.const 0))
        (block $top_done
          (loop $top_loop
            (br_if $top_done (i32.ge_u (local.get $i) (i32.const 8)))
            (local.set $r (i32.load (i32.add (local.get $sorted) (i32.shl (local.get $i) (i32.const 3)))))
            (local.set $rB (i32.shl (local.get $r) (i32.const 2)))
            (i32.store offset=0 (local.get $out) (local.get $r))
            (i32.store offset=4 (local.get $out) (i32.load offset=160032 (local.get $rB)))
            (i32.store offset=8 (local.get $out) (i32.load offset=200032 (local.get $rB)))
            (local.set $out (i32.add (local.get $out) (i32.const 12)))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (br $top_loop)
          )
        )

        (local.set $b (i32.const 0))
        (block $cat_done
          (loop $cat_loop
            (br_if $cat_done (i32.ge_u (local.get $b) (i32.const 16)))
            (local.set $cat4 (i32.shl (local.get $b) (i32.const 2)))
            (local.set $cat8 (i32.shl (local.get $b) (i32.const 3)))
            (i32.store offset=0 (local.get $out) (i32.load offset=458816 (local.get $cat4)))
            (local.set $u64v (i64.load offset=458880 (local.get $cat8)))
            (i32.store offset=4 (local.get $out) (i32.wrap_i64 (local.get $u64v)))
            (i32.store offset=8 (local.get $out) (i32.wrap_i64 (i64.shr_u (local.get $u64v) (i64.const 32))))
            (local.set $u64v (i64.load offset=459008 (local.get $cat8)))
            (i32.store offset=12 (local.get $out) (i32.wrap_i64 (local.get $u64v)))
            (i32.store offset=16 (local.get $out) (i32.wrap_i64 (i64.shr_u (local.get $u64v) (i64.const 32))))
            (local.set $out (i32.add (local.get $out) (i32.const 20)))
            (local.set $b (i32.add (local.get $b) (i32.const 1)))
            (br $cat_loop)
          )
        )

        (local.set $q (i32.add (local.get $q) (i32.const 1)))
        (br $q_loop)
      )
    )
    (i32.const 560)
  )
)
