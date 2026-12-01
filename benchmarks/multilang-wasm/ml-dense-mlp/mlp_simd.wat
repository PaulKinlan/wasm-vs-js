;; ml.dense-mlp.v1 - Hand-written WebAssembly SIMD128 (wat-simd) kernel
;; Bit-identical (0 ULP) to Track A WAT / C / JS oracle.
;; - Register-blocked 4x16 f32x4 GEMM in strict ascending i = 0..W-1 order
;;   with 4x i-unrolling via v128.load of x[bi..bi+3][i..i+3] and lane-splat
;;   i8x16.shuffle, plus 4x4, 4x1, 1x4, and 1x1 edge-shape tails.
;; - 4-chain ILP f64x2 GELU-tanh (8 elements/iter) with exact degree-12 Horner
;;   polynomial, bit-shifted 2^k scaling, NaN/saturation guards, and +0.0
;;   signed-zero normalization.
;; - Zero static data segments (all constants via v128.const / scalar consts),
;;   zero imports, 256 pages linear memory (16,777,216 bytes).

(module
  (memory (export "memory") 256)

  ;; Scalar exact frozen exp(x) for fallback / tail elements.
  (func $frozen_exp_scalar (param $x f64) (result f64)
    (local $k f64) (local $r f64) (local $p f64)
    (if (f64.ne (local.get $x) (local.get $x)) (then (return (local.get $x))))
    (if (f64.gt (local.get $x) (f64.const 709.7827)) (then (return (f64.const inf))))
    (if (f64.lt (local.get $x) (f64.const -708.39)) (then (return (f64.const 0.0))))
    (local.set $k
      (f64.floor
        (f64.add
          (f64.div (local.get $x) (f64.const 0.6931471805599453))
          (f64.const 0.5))))
    (local.set $r
      (f64.sub
        (local.get $x)
        (f64.mul (local.get $k) (f64.const 0.6931471805599453))))
    (local.set $p (f64.const 0.00000000208767569878681))
    (local.set $p (f64.add (f64.mul (local.get $p) (local.get $r)) (f64.const 0.000000025052108385441718)))
    (local.set $p (f64.add (f64.mul (local.get $p) (local.get $r)) (f64.const 0.0000002755731922398589)))
    (local.set $p (f64.add (f64.mul (local.get $p) (local.get $r)) (f64.const 0.0000027557319223985893)))
    (local.set $p (f64.add (f64.mul (local.get $p) (local.get $r)) (f64.const 0.0000248015873015873)))
    (local.set $p (f64.add (f64.mul (local.get $p) (local.get $r)) (f64.const 0.0001984126984126984)))
    (local.set $p (f64.add (f64.mul (local.get $p) (local.get $r)) (f64.const 0.001388888888888889)))
    (local.set $p (f64.add (f64.mul (local.get $p) (local.get $r)) (f64.const 0.008333333333333333)))
    (local.set $p (f64.add (f64.mul (local.get $p) (local.get $r)) (f64.const 0.041666666666666664)))
    (local.set $p (f64.add (f64.mul (local.get $p) (local.get $r)) (f64.const 0.16666666666666666)))
    (local.set $p (f64.add (f64.mul (local.get $p) (local.get $r)) (f64.const 0.5)))
    (local.set $p (f64.add (f64.mul (local.get $p) (local.get $r)) (f64.const 1.0)))
    (local.set $p (f64.add (f64.mul (local.get $p) (local.get $r)) (f64.const 1.0)))
    (f64.mul
      (local.get $p)
      (f64.reinterpret_i64
        (i64.shl
          (i64.extend_i32_u
            (i32.add (i32.trunc_sat_f64_s (local.get $k)) (i32.const 1023)))
          (i64.const 52)))))

  ;; Scalar exact frozen GELU-tanh(p) in f64.
  (func $gelu_frozen_scalar (param $p f64) (result f64)
    (local $inner f64) (local $t f64)
    (local.set $inner
      (f64.mul
        (f64.const 0.7978845608028654)
        (f64.add
          (local.get $p)
          (f64.mul
            (f64.const 0.044715)
            (f64.mul (f64.mul (local.get $p) (local.get $p)) (local.get $p))))))
    (if (f64.ne (local.get $inner) (local.get $inner))
      (then (local.set $t (local.get $inner)))
      (else
        (if (f64.ge (local.get $inner) (f64.const 9.011))
          (then (local.set $t (f64.const 1.0)))
          (else
            (if (f64.le (local.get $inner) (f64.const -9.011))
              (then (local.set $t (f64.const -1.0)))
              (else
                (local.set $t
                  (f64.sub
                    (f64.const 1.0)
                    (f64.div
                      (f64.const 2.0)
                      (f64.add
                        (call $frozen_exp_scalar (f64.mul (f64.const 2.0) (local.get $inner)))
                        (f64.const 1.0)))))))))))
    (f64.mul
      (f64.mul (f64.const 0.5) (local.get $p))
      (f64.add (f64.const 1.0) (local.get $t))))

  ;; Fast f64x2 GELU for a single pair known to satisfy |inner| < 9.011 in both lanes.
  (func $gelu_f64x2_fast (param $p v128) (param $inner v128) (result v128)
    (local $x v128) (local $k v128) (local $r v128)
    (local $poly v128) (local $pow2k v128) (local $t v128)
    (local.set $x (f64x2.mul (v128.const f64x2 2.0 2.0) (local.get $inner)))
    (local.set $k
      (f64x2.floor
        (f64x2.add
          (f64x2.div (local.get $x) (v128.const f64x2 0.6931471805599453 0.6931471805599453))
          (v128.const f64x2 0.5 0.5))))
    (local.set $r
      (f64x2.sub
        (local.get $x)
        (f64x2.mul (local.get $k) (v128.const f64x2 0.6931471805599453 0.6931471805599453))))
    (local.set $poly (v128.const f64x2 0.00000000208767569878681 0.00000000208767569878681))
    (local.set $poly (f64x2.add (f64x2.mul (local.get $poly) (local.get $r)) (v128.const f64x2 0.000000025052108385441718 0.000000025052108385441718)))
    (local.set $poly (f64x2.add (f64x2.mul (local.get $poly) (local.get $r)) (v128.const f64x2 0.0000002755731922398589 0.0000002755731922398589)))
    (local.set $poly (f64x2.add (f64x2.mul (local.get $poly) (local.get $r)) (v128.const f64x2 0.0000027557319223985893 0.0000027557319223985893)))
    (local.set $poly (f64x2.add (f64x2.mul (local.get $poly) (local.get $r)) (v128.const f64x2 0.0000248015873015873 0.0000248015873015873)))
    (local.set $poly (f64x2.add (f64x2.mul (local.get $poly) (local.get $r)) (v128.const f64x2 0.0001984126984126984 0.0001984126984126984)))
    (local.set $poly (f64x2.add (f64x2.mul (local.get $poly) (local.get $r)) (v128.const f64x2 0.001388888888888889 0.001388888888888889)))
    (local.set $poly (f64x2.add (f64x2.mul (local.get $poly) (local.get $r)) (v128.const f64x2 0.008333333333333333 0.008333333333333333)))
    (local.set $poly (f64x2.add (f64x2.mul (local.get $poly) (local.get $r)) (v128.const f64x2 0.041666666666666664 0.041666666666666664)))
    (local.set $poly (f64x2.add (f64x2.mul (local.get $poly) (local.get $r)) (v128.const f64x2 0.16666666666666666 0.16666666666666666)))
    (local.set $poly (f64x2.add (f64x2.mul (local.get $poly) (local.get $r)) (v128.const f64x2 0.5 0.5)))
    (local.set $poly (f64x2.add (f64x2.mul (local.get $poly) (local.get $r)) (v128.const f64x2 1.0 1.0)))
    (local.set $poly (f64x2.add (f64x2.mul (local.get $poly) (local.get $r)) (v128.const f64x2 1.0 1.0)))
    (local.set $pow2k
      (i64x2.shl
        (i64x2.extend_low_i32x4_u
          (i32x4.add
            (i32x4.trunc_sat_f64x2_s_zero (local.get $k))
            (v128.const i32x4 1023 1023 0 0)))
        (i32.const 52)))
    (local.set $t
      (f64x2.sub
        (v128.const f64x2 1.0 1.0)
        (f64x2.div
          (v128.const f64x2 2.0 2.0)
          (f64x2.add
            (f64x2.mul (local.get $poly) (local.get $pow2k))
            (v128.const f64x2 1.0 1.0)))))
    (f64x2.mul
      (f64x2.mul (v128.const f64x2 0.5 0.5) (local.get $p))
      (f64x2.add (v128.const f64x2 1.0 1.0) (local.get $t))))

  ;; Fallback helper for a single f64x2 lane pair in slow path.
  (func $gelu_f64x2_checked (param $p v128) (param $in v128) (param $mask v128) (result v128)
    (if (result v128) (i64x2.all_true (local.get $mask))
      (then (call $gelu_f64x2_fast (local.get $p) (local.get $in)))
      (else
        (f64x2.replace_lane 1
          (f64x2.splat (call $gelu_frozen_scalar (f64x2.extract_lane 0 (local.get $p))))
          (call $gelu_frozen_scalar (f64x2.extract_lane 1 (local.get $p)))))))

  ;; In-place vectorized GELU-tanh (4-chain ILP = 8 elements/iter + scalar tail).
  (func $gelu_f32 (export "gelu_f32") (param $ptr i32) (param $len i32)
    (local $p i32) (local $end8 i32) (local $end i32)
    (local $v_c0 v128) (local $v_c1 v128) (local $v_lim v128)
    (local $v_ln2 v128) (local $v_half v128) (local $v_one v128)
    (local $v_two v128) (local $v_bias v128) (local $v_zero v128)
    (local $fa v128) (local $fb v128)
    (local $p0 v128) (local $p1 v128) (local $p2 v128) (local $p3 v128)
    (local $in0 v128) (local $in1 v128) (local $in2 v128) (local $in3 v128)
    (local $m0 v128) (local $m1 v128) (local $m2 v128) (local $m3 v128)
    (local $x0 v128) (local $x1 v128) (local $x2 v128) (local $x3 v128)
    (local $k0 v128) (local $k1 v128) (local $k2 v128) (local $k3 v128)
    (local $r0 v128) (local $r1 v128) (local $r2 v128) (local $r3 v128)
    (local $poly0 v128) (local $poly1 v128) (local $poly2 v128) (local $poly3 v128)
    (local $vc v128)
    (local $res0 v128) (local $res1 v128) (local $res2 v128) (local $res3 v128)
    (local $d0 v128) (local $d1 v128) (local $d2 v128) (local $d3 v128)

    (local.set $v_c0 (v128.const f64x2 0.7978845608028654 0.7978845608028654))
    (local.set $v_c1 (v128.const f64x2 0.044715 0.044715))
    (local.set $v_lim (v128.const f64x2 9.011 9.011))
    (local.set $v_ln2 (v128.const f64x2 0.6931471805599453 0.6931471805599453))
    (local.set $v_half (v128.const f64x2 0.5 0.5))
    (local.set $v_one (v128.const f64x2 1.0 1.0))
    (local.set $v_two (v128.const f64x2 2.0 2.0))
    (local.set $v_bias (v128.const i32x4 1023 1023 0 0))
    (local.set $v_zero (v128.const f32x4 0.0 0.0 0.0 0.0))

    (local.set $p (local.get $ptr))
    (local.set $end8
      (i32.add
        (local.get $ptr)
        (i32.shl (i32.and (local.get $len) (i32.const -8)) (i32.const 2))))
    (local.set $end
      (i32.add (local.get $ptr) (i32.shl (local.get $len) (i32.const 2))))

    (block $vec_done
      (loop $vec_loop
        (br_if $vec_done (i32.ge_u (local.get $p) (local.get $end8)))
        (local.set $fa (v128.load offset=0 align=4 (local.get $p)))
        (local.set $fb (v128.load offset=16 align=4 (local.get $p)))

        (local.set $p0 (f64x2.promote_low_f32x4 (local.get $fa)))
        (local.set $p1
          (f64x2.promote_low_f32x4
            (i8x16.shuffle 8 9 10 11 12 13 14 15 8 9 10 11 12 13 14 15
              (local.get $fa) (local.get $fa))))
        (local.set $p2 (f64x2.promote_low_f32x4 (local.get $fb)))
        (local.set $p3
          (f64x2.promote_low_f32x4
            (i8x16.shuffle 8 9 10 11 12 13 14 15 8 9 10 11 12 13 14 15
              (local.get $fb) (local.get $fb))))

        (local.set $in0
          (f64x2.mul (local.get $v_c0)
            (f64x2.add (local.get $p0)
              (f64x2.mul (local.get $v_c1)
                (f64x2.mul (f64x2.mul (local.get $p0) (local.get $p0)) (local.get $p0))))))
        (local.set $in1
          (f64x2.mul (local.get $v_c0)
            (f64x2.add (local.get $p1)
              (f64x2.mul (local.get $v_c1)
                (f64x2.mul (f64x2.mul (local.get $p1) (local.get $p1)) (local.get $p1))))))
        (local.set $in2
          (f64x2.mul (local.get $v_c0)
            (f64x2.add (local.get $p2)
              (f64x2.mul (local.get $v_c1)
                (f64x2.mul (f64x2.mul (local.get $p2) (local.get $p2)) (local.get $p2))))))
        (local.set $in3
          (f64x2.mul (local.get $v_c0)
            (f64x2.add (local.get $p3)
              (f64x2.mul (local.get $v_c1)
                (f64x2.mul (f64x2.mul (local.get $p3) (local.get $p3)) (local.get $p3))))))

        (local.set $m0 (f64x2.lt (f64x2.abs (local.get $in0)) (local.get $v_lim)))
        (local.set $m1 (f64x2.lt (f64x2.abs (local.get $in1)) (local.get $v_lim)))
        (local.set $m2 (f64x2.lt (f64x2.abs (local.get $in2)) (local.get $v_lim)))
        (local.set $m3 (f64x2.lt (f64x2.abs (local.get $in3)) (local.get $v_lim)))

        (if
          (i64x2.all_true
            (v128.and
              (v128.and (local.get $m0) (local.get $m1))
              (v128.and (local.get $m2) (local.get $m3))))
          (then
            (local.set $x0 (f64x2.mul (local.get $v_two) (local.get $in0)))
            (local.set $x1 (f64x2.mul (local.get $v_two) (local.get $in1)))
            (local.set $x2 (f64x2.mul (local.get $v_two) (local.get $in2)))
            (local.set $x3 (f64x2.mul (local.get $v_two) (local.get $in3)))

            (local.set $k0 (f64x2.floor (f64x2.add (f64x2.div (local.get $x0) (local.get $v_ln2)) (local.get $v_half))))
            (local.set $k1 (f64x2.floor (f64x2.add (f64x2.div (local.get $x1) (local.get $v_ln2)) (local.get $v_half))))
            (local.set $k2 (f64x2.floor (f64x2.add (f64x2.div (local.get $x2) (local.get $v_ln2)) (local.get $v_half))))
            (local.set $k3 (f64x2.floor (f64x2.add (f64x2.div (local.get $x3) (local.get $v_ln2)) (local.get $v_half))))

            (local.set $r0 (f64x2.sub (local.get $x0) (f64x2.mul (local.get $k0) (local.get $v_ln2))))
            (local.set $r1 (f64x2.sub (local.get $x1) (f64x2.mul (local.get $k1) (local.get $v_ln2))))
            (local.set $r2 (f64x2.sub (local.get $x2) (f64x2.mul (local.get $k2) (local.get $v_ln2))))
            (local.set $r3 (f64x2.sub (local.get $x3) (f64x2.mul (local.get $k3) (local.get $v_ln2))))

            ;; Precompute 2^k into $k0..$k3 while polynomial runs
            (local.set $k0 (i64x2.shl (i64x2.extend_low_i32x4_u (i32x4.add (i32x4.trunc_sat_f64x2_s_zero (local.get $k0)) (local.get $v_bias))) (i32.const 52)))
            (local.set $k1 (i64x2.shl (i64x2.extend_low_i32x4_u (i32x4.add (i32x4.trunc_sat_f64x2_s_zero (local.get $k1)) (local.get $v_bias))) (i32.const 52)))
            (local.set $k2 (i64x2.shl (i64x2.extend_low_i32x4_u (i32x4.add (i32x4.trunc_sat_f64x2_s_zero (local.get $k2)) (local.get $v_bias))) (i32.const 52)))
            (local.set $k3 (i64x2.shl (i64x2.extend_low_i32x4_u (i32x4.add (i32x4.trunc_sat_f64x2_s_zero (local.get $k3)) (local.get $v_bias))) (i32.const 52)))

            (local.set $poly0 (v128.const f64x2 0.00000000208767569878681 0.00000000208767569878681))
            (local.set $poly1 (local.get $poly0))
            (local.set $poly2 (local.get $poly0))
            (local.set $poly3 (local.get $poly0))

            ;; Degree-12 Horner stages interleaved across 4 independent chains
            (local.set $vc (v128.const f64x2 0.000000025052108385441718 0.000000025052108385441718))
            (local.set $poly0 (f64x2.add (f64x2.mul (local.get $poly0) (local.get $r0)) (local.get $vc)))
            (local.set $poly1 (f64x2.add (f64x2.mul (local.get $poly1) (local.get $r1)) (local.get $vc)))
            (local.set $poly2 (f64x2.add (f64x2.mul (local.get $poly2) (local.get $r2)) (local.get $vc)))
            (local.set $poly3 (f64x2.add (f64x2.mul (local.get $poly3) (local.get $r3)) (local.get $vc)))

            (local.set $vc (v128.const f64x2 0.0000002755731922398589 0.0000002755731922398589))
            (local.set $poly0 (f64x2.add (f64x2.mul (local.get $poly0) (local.get $r0)) (local.get $vc)))
            (local.set $poly1 (f64x2.add (f64x2.mul (local.get $poly1) (local.get $r1)) (local.get $vc)))
            (local.set $poly2 (f64x2.add (f64x2.mul (local.get $poly2) (local.get $r2)) (local.get $vc)))
            (local.set $poly3 (f64x2.add (f64x2.mul (local.get $poly3) (local.get $r3)) (local.get $vc)))

            (local.set $vc (v128.const f64x2 0.0000027557319223985893 0.0000027557319223985893))
            (local.set $poly0 (f64x2.add (f64x2.mul (local.get $poly0) (local.get $r0)) (local.get $vc)))
            (local.set $poly1 (f64x2.add (f64x2.mul (local.get $poly1) (local.get $r1)) (local.get $vc)))
            (local.set $poly2 (f64x2.add (f64x2.mul (local.get $poly2) (local.get $r2)) (local.get $vc)))
            (local.set $poly3 (f64x2.add (f64x2.mul (local.get $poly3) (local.get $r3)) (local.get $vc)))

            (local.set $vc (v128.const f64x2 0.0000248015873015873 0.0000248015873015873))
            (local.set $poly0 (f64x2.add (f64x2.mul (local.get $poly0) (local.get $r0)) (local.get $vc)))
            (local.set $poly1 (f64x2.add (f64x2.mul (local.get $poly1) (local.get $r1)) (local.get $vc)))
            (local.set $poly2 (f64x2.add (f64x2.mul (local.get $poly2) (local.get $r2)) (local.get $vc)))
            (local.set $poly3 (f64x2.add (f64x2.mul (local.get $poly3) (local.get $r3)) (local.get $vc)))

            (local.set $vc (v128.const f64x2 0.0001984126984126984 0.0001984126984126984))
            (local.set $poly0 (f64x2.add (f64x2.mul (local.get $poly0) (local.get $r0)) (local.get $vc)))
            (local.set $poly1 (f64x2.add (f64x2.mul (local.get $poly1) (local.get $r1)) (local.get $vc)))
            (local.set $poly2 (f64x2.add (f64x2.mul (local.get $poly2) (local.get $r2)) (local.get $vc)))
            (local.set $poly3 (f64x2.add (f64x2.mul (local.get $poly3) (local.get $r3)) (local.get $vc)))

            (local.set $vc (v128.const f64x2 0.001388888888888889 0.001388888888888889))
            (local.set $poly0 (f64x2.add (f64x2.mul (local.get $poly0) (local.get $r0)) (local.get $vc)))
            (local.set $poly1 (f64x2.add (f64x2.mul (local.get $poly1) (local.get $r1)) (local.get $vc)))
            (local.set $poly2 (f64x2.add (f64x2.mul (local.get $poly2) (local.get $r2)) (local.get $vc)))
            (local.set $poly3 (f64x2.add (f64x2.mul (local.get $poly3) (local.get $r3)) (local.get $vc)))

            (local.set $vc (v128.const f64x2 0.008333333333333333 0.008333333333333333))
            (local.set $poly0 (f64x2.add (f64x2.mul (local.get $poly0) (local.get $r0)) (local.get $vc)))
            (local.set $poly1 (f64x2.add (f64x2.mul (local.get $poly1) (local.get $r1)) (local.get $vc)))
            (local.set $poly2 (f64x2.add (f64x2.mul (local.get $poly2) (local.get $r2)) (local.get $vc)))
            (local.set $poly3 (f64x2.add (f64x2.mul (local.get $poly3) (local.get $r3)) (local.get $vc)))

            (local.set $vc (v128.const f64x2 0.041666666666666664 0.041666666666666664))
            (local.set $poly0 (f64x2.add (f64x2.mul (local.get $poly0) (local.get $r0)) (local.get $vc)))
            (local.set $poly1 (f64x2.add (f64x2.mul (local.get $poly1) (local.get $r1)) (local.get $vc)))
            (local.set $poly2 (f64x2.add (f64x2.mul (local.get $poly2) (local.get $r2)) (local.get $vc)))
            (local.set $poly3 (f64x2.add (f64x2.mul (local.get $poly3) (local.get $r3)) (local.get $vc)))

            (local.set $vc (v128.const f64x2 0.16666666666666666 0.16666666666666666))
            (local.set $poly0 (f64x2.add (f64x2.mul (local.get $poly0) (local.get $r0)) (local.get $vc)))
            (local.set $poly1 (f64x2.add (f64x2.mul (local.get $poly1) (local.get $r1)) (local.get $vc)))
            (local.set $poly2 (f64x2.add (f64x2.mul (local.get $poly2) (local.get $r2)) (local.get $vc)))
            (local.set $poly3 (f64x2.add (f64x2.mul (local.get $poly3) (local.get $r3)) (local.get $vc)))

            (local.set $poly0 (f64x2.add (f64x2.mul (local.get $poly0) (local.get $r0)) (local.get $v_half)))
            (local.set $poly1 (f64x2.add (f64x2.mul (local.get $poly1) (local.get $r1)) (local.get $v_half)))
            (local.set $poly2 (f64x2.add (f64x2.mul (local.get $poly2) (local.get $r2)) (local.get $v_half)))
            (local.set $poly3 (f64x2.add (f64x2.mul (local.get $poly3) (local.get $r3)) (local.get $v_half)))

            (local.set $poly0 (f64x2.add (f64x2.mul (local.get $poly0) (local.get $r0)) (local.get $v_one)))
            (local.set $poly1 (f64x2.add (f64x2.mul (local.get $poly1) (local.get $r1)) (local.get $v_one)))
            (local.set $poly2 (f64x2.add (f64x2.mul (local.get $poly2) (local.get $r2)) (local.get $v_one)))
            (local.set $poly3 (f64x2.add (f64x2.mul (local.get $poly3) (local.get $r3)) (local.get $v_one)))

            (local.set $poly0 (f64x2.add (f64x2.mul (local.get $poly0) (local.get $r0)) (local.get $v_one)))
            (local.set $poly1 (f64x2.add (f64x2.mul (local.get $poly1) (local.get $r1)) (local.get $v_one)))
            (local.set $poly2 (f64x2.add (f64x2.mul (local.get $poly2) (local.get $r2)) (local.get $v_one)))
            (local.set $poly3 (f64x2.add (f64x2.mul (local.get $poly3) (local.get $r3)) (local.get $v_one)))

            ;; tanh = 1 - 2 / (poly * 2^k + 1); gelu = (0.5 * p) * (1 + tanh)
            (local.set $poly0 (f64x2.sub (local.get $v_one) (f64x2.div (local.get $v_two) (f64x2.add (f64x2.mul (local.get $poly0) (local.get $k0)) (local.get $v_one)))))
            (local.set $poly1 (f64x2.sub (local.get $v_one) (f64x2.div (local.get $v_two) (f64x2.add (f64x2.mul (local.get $poly1) (local.get $k1)) (local.get $v_one)))))
            (local.set $poly2 (f64x2.sub (local.get $v_one) (f64x2.div (local.get $v_two) (f64x2.add (f64x2.mul (local.get $poly2) (local.get $k2)) (local.get $v_one)))))
            (local.set $poly3 (f64x2.sub (local.get $v_one) (f64x2.div (local.get $v_two) (f64x2.add (f64x2.mul (local.get $poly3) (local.get $k3)) (local.get $v_one)))))

            (local.set $res0 (f64x2.mul (f64x2.mul (local.get $v_half) (local.get $p0)) (f64x2.add (local.get $v_one) (local.get $poly0))))
            (local.set $res1 (f64x2.mul (f64x2.mul (local.get $v_half) (local.get $p1)) (f64x2.add (local.get $v_one) (local.get $poly1))))
            (local.set $res2 (f64x2.mul (f64x2.mul (local.get $v_half) (local.get $p2)) (f64x2.add (local.get $v_one) (local.get $poly2))))
            (local.set $res3 (f64x2.mul (f64x2.mul (local.get $v_half) (local.get $p3)) (f64x2.add (local.get $v_one) (local.get $poly3)))))
          (else
            (local.set $res0 (call $gelu_f64x2_checked (local.get $p0) (local.get $in0) (local.get $m0)))
            (local.set $res1 (call $gelu_f64x2_checked (local.get $p1) (local.get $in1) (local.get $m1)))
            (local.set $res2 (call $gelu_f64x2_checked (local.get $p2) (local.get $in2) (local.get $m2)))
            (local.set $res3 (call $gelu_f64x2_checked (local.get $p3) (local.get $in3) (local.get $m3)))))

        (local.set $d0 (f32x4.demote_f64x2_zero (local.get $res0)))
        (local.set $d1 (f32x4.demote_f64x2_zero (local.get $res1)))
        (local.set $d2 (f32x4.demote_f64x2_zero (local.get $res2)))
        (local.set $d3 (f32x4.demote_f64x2_zero (local.get $res3)))

        (v128.store offset=0 align=4 (local.get $p)
          (f32x4.add
            (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23
              (local.get $d0) (local.get $d1))
            (local.get $v_zero)))
        (v128.store offset=16 align=4 (local.get $p)
          (f32x4.add
            (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23
              (local.get $d2) (local.get $d3))
            (local.get $v_zero)))

        (local.set $p (i32.add (local.get $p) (i32.const 32)))
        (br $vec_loop)))

    ;; Scalar tail for len % 8 remaining elements
    (block $tail_done
      (loop $tail_loop
        (br_if $tail_done (i32.ge_u (local.get $p) (local.get $end)))
        (f32.store (local.get $p)
          (f32.add
            (f32.demote_f64 (call $gelu_frozen_scalar (f64.promote_f32 (f32.load (local.get $p)))))
            (f32.const 0.0)))
        (local.set $p (i32.add (local.get $p) (i32.const 4)))
        (br $tail_loop))))

  ;; Strict f32 register-blocked 4x16 SIMD128 GEMM in ascending i = 0..width-1 order.
  (func $linear_f32 (export "linear_f32")
    (param $x i32) (param $w i32) (param $bias i32) (param $y i32)
    (param $batch i32) (param $width i32)
    (local $rowBytes i32) (local $w4Bytes i32)
    (local $bi i32) (local $o i32) (local $oBytes i32)
    (local $x0 i32) (local $x1 i32) (local $x2 i32) (local $x3 i32)
    (local $y0 i32) (local $y1 i32) (local $y2 i32) (local $y3 i32)
    (local $x0p i32) (local $x1p i32) (local $x2p i32) (local $x3p i32)
    (local $x0End4 i32) (local $x0End i32)
    (local $wp i32) (local $bp i32)
    (local $vZero v128)
    (local $b0 v128) (local $b1 v128) (local $b2 v128) (local $b3 v128)
    (local $c00 v128) (local $c01 v128) (local $c02 v128) (local $c03 v128)
    (local $c10 v128) (local $c11 v128) (local $c12 v128) (local $c13 v128)
    (local $c20 v128) (local $c21 v128) (local $c22 v128) (local $c23 v128)
    (local $c30 v128) (local $c31 v128) (local $c32 v128) (local $c33 v128)
    (local $r0 v128) (local $r1 v128) (local $r2 v128) (local $r3 v128)
    (local $w0 v128) (local $w1 v128) (local $w2 v128) (local $w3 v128)
    (local $vx v128)
    (local $sb f32) (local $s0 f32) (local $s1 f32) (local $s2 f32) (local $s3 f32) (local $sw f32)

    (if (i32.eqz (local.get $batch)) (then (return)))
    (if (i32.eqz (local.get $width)) (then (return)))

    (local.set $rowBytes (i32.shl (local.get $width) (i32.const 2)))
    (local.set $w4Bytes (i32.shl (i32.and (local.get $width) (i32.const -4)) (i32.const 2)))
    (local.set $vZero (v128.const f32x4 0.0 0.0 0.0 0.0))

    ;; Main 4-batch-row loop: bi + 4 <= batch
    (local.set $bi (i32.const 0))
    (local.set $x0 (local.get $x))
    (local.set $y0 (local.get $y))
    (block $bi4_done
      (loop $bi4_loop
        (br_if $bi4_done (i32.gt_u (i32.add (local.get $bi) (i32.const 4)) (local.get $batch)))
        (local.set $x1 (i32.add (local.get $x0) (local.get $rowBytes)))
        (local.set $x2 (i32.add (local.get $x1) (local.get $rowBytes)))
        (local.set $x3 (i32.add (local.get $x2) (local.get $rowBytes)))
        (local.set $y1 (i32.add (local.get $y0) (local.get $rowBytes)))
        (local.set $y2 (i32.add (local.get $y1) (local.get $rowBytes)))
        (local.set $y3 (i32.add (local.get $y2) (local.get $rowBytes)))
        (local.set $x0End4 (i32.add (local.get $x0) (local.get $w4Bytes)))
        (local.set $x0End (i32.add (local.get $x0) (local.get $rowBytes)))

        ;; 4x16 register-blocked f32x4 tile: o + 16 <= width
        (local.set $o (i32.const 0))
        (block $o16_done
          (loop $o16_loop
            (br_if $o16_done (i32.gt_u (i32.add (local.get $o) (i32.const 16)) (local.get $width)))
            (local.set $oBytes (i32.shl (local.get $o) (i32.const 2)))
            (local.set $bp (i32.add (local.get $bias) (local.get $oBytes)))

            (local.set $b0 (v128.load offset=0 align=4 (local.get $bp)))
            (local.set $b1 (v128.load offset=16 align=4 (local.get $bp)))
            (local.set $b2 (v128.load offset=32 align=4 (local.get $bp)))
            (local.set $b3 (v128.load offset=48 align=4 (local.get $bp)))

            (local.set $c00 (local.get $b0)) (local.set $c01 (local.get $b1))
            (local.set $c02 (local.get $b2)) (local.set $c03 (local.get $b3))
            (local.set $c10 (local.get $b0)) (local.set $c11 (local.get $b1))
            (local.set $c12 (local.get $b2)) (local.set $c13 (local.get $b3))
            (local.set $c20 (local.get $b0)) (local.set $c21 (local.get $b1))
            (local.set $c22 (local.get $b2)) (local.set $c23 (local.get $b3))
            (local.set $c30 (local.get $b0)) (local.set $c31 (local.get $b1))
            (local.set $c32 (local.get $b2)) (local.set $c33 (local.get $b3))

            (local.set $wp (i32.add (local.get $w) (local.get $oBytes)))
            (local.set $x0p (local.get $x0))
            (local.set $x1p (local.get $x1))
            (local.set $x2p (local.get $x2))
            (local.set $x3p (local.get $x3))

            ;; 4x unrolled i loop: strict ascending i = 0, 1, 2, 3...
            (block $i4_done
              (loop $i4_loop
                (br_if $i4_done (i32.ge_u (local.get $x0p) (local.get $x0End4)))
                (local.set $r0 (v128.load align=4 (local.get $x0p)))
                (local.set $r1 (v128.load align=4 (local.get $x1p)))
                (local.set $r2 (v128.load align=4 (local.get $x2p)))
                (local.set $r3 (v128.load align=4 (local.get $x3p)))

                ;; Step k = 0 (lane 0)
                (local.set $w0 (v128.load offset=0 align=4 (local.get $wp)))
                (local.set $w1 (v128.load offset=16 align=4 (local.get $wp)))
                (local.set $w2 (v128.load offset=32 align=4 (local.get $wp)))
                (local.set $w3 (v128.load offset=48 align=4 (local.get $wp)))
                (local.set $vx (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $r0) (local.get $r0)))
                (local.set $c00 (f32x4.add (local.get $c00) (f32x4.mul (local.get $vx) (local.get $w0))))
                (local.set $c01 (f32x4.add (local.get $c01) (f32x4.mul (local.get $vx) (local.get $w1))))
                (local.set $c02 (f32x4.add (local.get $c02) (f32x4.mul (local.get $vx) (local.get $w2))))
                (local.set $c03 (f32x4.add (local.get $c03) (f32x4.mul (local.get $vx) (local.get $w3))))
                (local.set $vx (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $r1) (local.get $r1)))
                (local.set $c10 (f32x4.add (local.get $c10) (f32x4.mul (local.get $vx) (local.get $w0))))
                (local.set $c11 (f32x4.add (local.get $c11) (f32x4.mul (local.get $vx) (local.get $w1))))
                (local.set $c12 (f32x4.add (local.get $c12) (f32x4.mul (local.get $vx) (local.get $w2))))
                (local.set $c13 (f32x4.add (local.get $c13) (f32x4.mul (local.get $vx) (local.get $w3))))
                (local.set $vx (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $r2) (local.get $r2)))
                (local.set $c20 (f32x4.add (local.get $c20) (f32x4.mul (local.get $vx) (local.get $w0))))
                (local.set $c21 (f32x4.add (local.get $c21) (f32x4.mul (local.get $vx) (local.get $w1))))
                (local.set $c22 (f32x4.add (local.get $c22) (f32x4.mul (local.get $vx) (local.get $w2))))
                (local.set $c23 (f32x4.add (local.get $c23) (f32x4.mul (local.get $vx) (local.get $w3))))
                (local.set $vx (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $r3) (local.get $r3)))
                (local.set $c30 (f32x4.add (local.get $c30) (f32x4.mul (local.get $vx) (local.get $w0))))
                (local.set $c31 (f32x4.add (local.get $c31) (f32x4.mul (local.get $vx) (local.get $w1))))
                (local.set $c32 (f32x4.add (local.get $c32) (f32x4.mul (local.get $vx) (local.get $w2))))
                (local.set $c33 (f32x4.add (local.get $c33) (f32x4.mul (local.get $vx) (local.get $w3))))
                (local.set $wp (i32.add (local.get $wp) (local.get $rowBytes)))

                ;; Step k = 1 (lane 1)
                (local.set $w0 (v128.load offset=0 align=4 (local.get $wp)))
                (local.set $w1 (v128.load offset=16 align=4 (local.get $wp)))
                (local.set $w2 (v128.load offset=32 align=4 (local.get $wp)))
                (local.set $w3 (v128.load offset=48 align=4 (local.get $wp)))
                (local.set $vx (i8x16.shuffle 4 5 6 7 4 5 6 7 4 5 6 7 4 5 6 7 (local.get $r0) (local.get $r0)))
                (local.set $c00 (f32x4.add (local.get $c00) (f32x4.mul (local.get $vx) (local.get $w0))))
                (local.set $c01 (f32x4.add (local.get $c01) (f32x4.mul (local.get $vx) (local.get $w1))))
                (local.set $c02 (f32x4.add (local.get $c02) (f32x4.mul (local.get $vx) (local.get $w2))))
                (local.set $c03 (f32x4.add (local.get $c03) (f32x4.mul (local.get $vx) (local.get $w3))))
                (local.set $vx (i8x16.shuffle 4 5 6 7 4 5 6 7 4 5 6 7 4 5 6 7 (local.get $r1) (local.get $r1)))
                (local.set $c10 (f32x4.add (local.get $c10) (f32x4.mul (local.get $vx) (local.get $w0))))
                (local.set $c11 (f32x4.add (local.get $c11) (f32x4.mul (local.get $vx) (local.get $w1))))
                (local.set $c12 (f32x4.add (local.get $c12) (f32x4.mul (local.get $vx) (local.get $w2))))
                (local.set $c13 (f32x4.add (local.get $c13) (f32x4.mul (local.get $vx) (local.get $w3))))
                (local.set $vx (i8x16.shuffle 4 5 6 7 4 5 6 7 4 5 6 7 4 5 6 7 (local.get $r2) (local.get $r2)))
                (local.set $c20 (f32x4.add (local.get $c20) (f32x4.mul (local.get $vx) (local.get $w0))))
                (local.set $c21 (f32x4.add (local.get $c21) (f32x4.mul (local.get $vx) (local.get $w1))))
                (local.set $c22 (f32x4.add (local.get $c22) (f32x4.mul (local.get $vx) (local.get $w2))))
                (local.set $c23 (f32x4.add (local.get $c23) (f32x4.mul (local.get $vx) (local.get $w3))))
                (local.set $vx (i8x16.shuffle 4 5 6 7 4 5 6 7 4 5 6 7 4 5 6 7 (local.get $r3) (local.get $r3)))
                (local.set $c30 (f32x4.add (local.get $c30) (f32x4.mul (local.get $vx) (local.get $w0))))
                (local.set $c31 (f32x4.add (local.get $c31) (f32x4.mul (local.get $vx) (local.get $w1))))
                (local.set $c32 (f32x4.add (local.get $c32) (f32x4.mul (local.get $vx) (local.get $w2))))
                (local.set $c33 (f32x4.add (local.get $c33) (f32x4.mul (local.get $vx) (local.get $w3))))
                (local.set $wp (i32.add (local.get $wp) (local.get $rowBytes)))

                ;; Step k = 2 (lane 2)
                (local.set $w0 (v128.load offset=0 align=4 (local.get $wp)))
                (local.set $w1 (v128.load offset=16 align=4 (local.get $wp)))
                (local.set $w2 (v128.load offset=32 align=4 (local.get $wp)))
                (local.set $w3 (v128.load offset=48 align=4 (local.get $wp)))
                (local.set $vx (i8x16.shuffle 8 9 10 11 8 9 10 11 8 9 10 11 8 9 10 11 (local.get $r0) (local.get $r0)))
                (local.set $c00 (f32x4.add (local.get $c00) (f32x4.mul (local.get $vx) (local.get $w0))))
                (local.set $c01 (f32x4.add (local.get $c01) (f32x4.mul (local.get $vx) (local.get $w1))))
                (local.set $c02 (f32x4.add (local.get $c02) (f32x4.mul (local.get $vx) (local.get $w2))))
                (local.set $c03 (f32x4.add (local.get $c03) (f32x4.mul (local.get $vx) (local.get $w3))))
                (local.set $vx (i8x16.shuffle 8 9 10 11 8 9 10 11 8 9 10 11 8 9 10 11 (local.get $r1) (local.get $r1)))
                (local.set $c10 (f32x4.add (local.get $c10) (f32x4.mul (local.get $vx) (local.get $w0))))
                (local.set $c11 (f32x4.add (local.get $c11) (f32x4.mul (local.get $vx) (local.get $w1))))
                (local.set $c12 (f32x4.add (local.get $c12) (f32x4.mul (local.get $vx) (local.get $w2))))
                (local.set $c13 (f32x4.add (local.get $c13) (f32x4.mul (local.get $vx) (local.get $w3))))
                (local.set $vx (i8x16.shuffle 8 9 10 11 8 9 10 11 8 9 10 11 8 9 10 11 (local.get $r2) (local.get $r2)))
                (local.set $c20 (f32x4.add (local.get $c20) (f32x4.mul (local.get $vx) (local.get $w0))))
                (local.set $c21 (f32x4.add (local.get $c21) (f32x4.mul (local.get $vx) (local.get $w1))))
                (local.set $c22 (f32x4.add (local.get $c22) (f32x4.mul (local.get $vx) (local.get $w2))))
                (local.set $c23 (f32x4.add (local.get $c23) (f32x4.mul (local.get $vx) (local.get $w3))))
                (local.set $vx (i8x16.shuffle 8 9 10 11 8 9 10 11 8 9 10 11 8 9 10 11 (local.get $r3) (local.get $r3)))
                (local.set $c30 (f32x4.add (local.get $c30) (f32x4.mul (local.get $vx) (local.get $w0))))
                (local.set $c31 (f32x4.add (local.get $c31) (f32x4.mul (local.get $vx) (local.get $w1))))
                (local.set $c32 (f32x4.add (local.get $c32) (f32x4.mul (local.get $vx) (local.get $w2))))
                (local.set $c33 (f32x4.add (local.get $c33) (f32x4.mul (local.get $vx) (local.get $w3))))
                (local.set $wp (i32.add (local.get $wp) (local.get $rowBytes)))

                ;; Step k = 3 (lane 3)
                (local.set $w0 (v128.load offset=0 align=4 (local.get $wp)))
                (local.set $w1 (v128.load offset=16 align=4 (local.get $wp)))
                (local.set $w2 (v128.load offset=32 align=4 (local.get $wp)))
                (local.set $w3 (v128.load offset=48 align=4 (local.get $wp)))
                (local.set $vx (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $r0) (local.get $r0)))
                (local.set $c00 (f32x4.add (local.get $c00) (f32x4.mul (local.get $vx) (local.get $w0))))
                (local.set $c01 (f32x4.add (local.get $c01) (f32x4.mul (local.get $vx) (local.get $w1))))
                (local.set $c02 (f32x4.add (local.get $c02) (f32x4.mul (local.get $vx) (local.get $w2))))
                (local.set $c03 (f32x4.add (local.get $c03) (f32x4.mul (local.get $vx) (local.get $w3))))
                (local.set $vx (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $r1) (local.get $r1)))
                (local.set $c10 (f32x4.add (local.get $c10) (f32x4.mul (local.get $vx) (local.get $w0))))
                (local.set $c11 (f32x4.add (local.get $c11) (f32x4.mul (local.get $vx) (local.get $w1))))
                (local.set $c12 (f32x4.add (local.get $c12) (f32x4.mul (local.get $vx) (local.get $w2))))
                (local.set $c13 (f32x4.add (local.get $c13) (f32x4.mul (local.get $vx) (local.get $w3))))
                (local.set $vx (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $r2) (local.get $r2)))
                (local.set $c20 (f32x4.add (local.get $c20) (f32x4.mul (local.get $vx) (local.get $w0))))
                (local.set $c21 (f32x4.add (local.get $c21) (f32x4.mul (local.get $vx) (local.get $w1))))
                (local.set $c22 (f32x4.add (local.get $c22) (f32x4.mul (local.get $vx) (local.get $w2))))
                (local.set $c23 (f32x4.add (local.get $c23) (f32x4.mul (local.get $vx) (local.get $w3))))
                (local.set $vx (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $r3) (local.get $r3)))
                (local.set $c30 (f32x4.add (local.get $c30) (f32x4.mul (local.get $vx) (local.get $w0))))
                (local.set $c31 (f32x4.add (local.get $c31) (f32x4.mul (local.get $vx) (local.get $w1))))
                (local.set $c32 (f32x4.add (local.get $c32) (f32x4.mul (local.get $vx) (local.get $w2))))
                (local.set $c33 (f32x4.add (local.get $c33) (f32x4.mul (local.get $vx) (local.get $w3))))
                (local.set $wp (i32.add (local.get $wp) (local.get $rowBytes)))

                (local.set $x0p (i32.add (local.get $x0p) (i32.const 16)))
                (local.set $x1p (i32.add (local.get $x1p) (i32.const 16)))
                (local.set $x2p (i32.add (local.get $x2p) (i32.const 16)))
                (local.set $x3p (i32.add (local.get $x3p) (i32.const 16)))
                (br $i4_loop)))

            ;; Remainder i loop for width % 4
            (block $i1_done
              (loop $i1_loop
                (br_if $i1_done (i32.ge_u (local.get $x0p) (local.get $x0End)))
                (local.set $w0 (v128.load offset=0 align=4 (local.get $wp)))
                (local.set $w1 (v128.load offset=16 align=4 (local.get $wp)))
                (local.set $w2 (v128.load offset=32 align=4 (local.get $wp)))
                (local.set $w3 (v128.load offset=48 align=4 (local.get $wp)))
                (local.set $vx (v128.load32_splat (local.get $x0p)))
                (local.set $c00 (f32x4.add (local.get $c00) (f32x4.mul (local.get $vx) (local.get $w0))))
                (local.set $c01 (f32x4.add (local.get $c01) (f32x4.mul (local.get $vx) (local.get $w1))))
                (local.set $c02 (f32x4.add (local.get $c02) (f32x4.mul (local.get $vx) (local.get $w2))))
                (local.set $c03 (f32x4.add (local.get $c03) (f32x4.mul (local.get $vx) (local.get $w3))))
                (local.set $vx (v128.load32_splat (local.get $x1p)))
                (local.set $c10 (f32x4.add (local.get $c10) (f32x4.mul (local.get $vx) (local.get $w0))))
                (local.set $c11 (f32x4.add (local.get $c11) (f32x4.mul (local.get $vx) (local.get $w1))))
                (local.set $c12 (f32x4.add (local.get $c12) (f32x4.mul (local.get $vx) (local.get $w2))))
                (local.set $c13 (f32x4.add (local.get $c13) (f32x4.mul (local.get $vx) (local.get $w3))))
                (local.set $vx (v128.load32_splat (local.get $x2p)))
                (local.set $c20 (f32x4.add (local.get $c20) (f32x4.mul (local.get $vx) (local.get $w0))))
                (local.set $c21 (f32x4.add (local.get $c21) (f32x4.mul (local.get $vx) (local.get $w1))))
                (local.set $c22 (f32x4.add (local.get $c22) (f32x4.mul (local.get $vx) (local.get $w2))))
                (local.set $c23 (f32x4.add (local.get $c23) (f32x4.mul (local.get $vx) (local.get $w3))))
                (local.set $vx (v128.load32_splat (local.get $x3p)))
                (local.set $c30 (f32x4.add (local.get $c30) (f32x4.mul (local.get $vx) (local.get $w0))))
                (local.set $c31 (f32x4.add (local.get $c31) (f32x4.mul (local.get $vx) (local.get $w1))))
                (local.set $c32 (f32x4.add (local.get $c32) (f32x4.mul (local.get $vx) (local.get $w2))))
                (local.set $c33 (f32x4.add (local.get $c33) (f32x4.mul (local.get $vx) (local.get $w3))))
                (local.set $wp (i32.add (local.get $wp) (local.get $rowBytes)))
                (local.set $x0p (i32.add (local.get $x0p) (i32.const 4)))
                (local.set $x1p (i32.add (local.get $x1p) (i32.const 4)))
                (local.set $x2p (i32.add (local.get $x2p) (i32.const 4)))
                (local.set $x3p (i32.add (local.get $x3p) (i32.const 4)))
                (br $i1_loop)))

            ;; Store with +0.0 signed-zero normalization
            (local.set $bp (i32.add (local.get $y0) (local.get $oBytes)))
            (v128.store offset=0 align=4 (local.get $bp) (f32x4.add (local.get $c00) (local.get $vZero)))
            (v128.store offset=16 align=4 (local.get $bp) (f32x4.add (local.get $c01) (local.get $vZero)))
            (v128.store offset=32 align=4 (local.get $bp) (f32x4.add (local.get $c02) (local.get $vZero)))
            (v128.store offset=48 align=4 (local.get $bp) (f32x4.add (local.get $c03) (local.get $vZero)))

            (local.set $bp (i32.add (local.get $y1) (local.get $oBytes)))
            (v128.store offset=0 align=4 (local.get $bp) (f32x4.add (local.get $c10) (local.get $vZero)))
            (v128.store offset=16 align=4 (local.get $bp) (f32x4.add (local.get $c11) (local.get $vZero)))
            (v128.store offset=32 align=4 (local.get $bp) (f32x4.add (local.get $c12) (local.get $vZero)))
            (v128.store offset=48 align=4 (local.get $bp) (f32x4.add (local.get $c13) (local.get $vZero)))

            (local.set $bp (i32.add (local.get $y2) (local.get $oBytes)))
            (v128.store offset=0 align=4 (local.get $bp) (f32x4.add (local.get $c20) (local.get $vZero)))
            (v128.store offset=16 align=4 (local.get $bp) (f32x4.add (local.get $c21) (local.get $vZero)))
            (v128.store offset=32 align=4 (local.get $bp) (f32x4.add (local.get $c22) (local.get $vZero)))
            (v128.store offset=48 align=4 (local.get $bp) (f32x4.add (local.get $c23) (local.get $vZero)))

            (local.set $bp (i32.add (local.get $y3) (local.get $oBytes)))
            (v128.store offset=0 align=4 (local.get $bp) (f32x4.add (local.get $c30) (local.get $vZero)))
            (v128.store offset=16 align=4 (local.get $bp) (f32x4.add (local.get $c31) (local.get $vZero)))
            (v128.store offset=32 align=4 (local.get $bp) (f32x4.add (local.get $c32) (local.get $vZero)))
            (v128.store offset=48 align=4 (local.get $bp) (f32x4.add (local.get $c33) (local.get $vZero)))

            (local.set $o (i32.add (local.get $o) (i32.const 16)))
            (br $o16_loop)))

        ;; 4x4 tail: o + 4 <= width
        (block $o4_done
          (loop $o4_loop
            (br_if $o4_done (i32.gt_u (i32.add (local.get $o) (i32.const 4)) (local.get $width)))
            (local.set $oBytes (i32.shl (local.get $o) (i32.const 2)))
            (local.set $b0 (v128.load align=4 (i32.add (local.get $bias) (local.get $oBytes))))
            (local.set $c00 (local.get $b0))
            (local.set $c10 (local.get $b0))
            (local.set $c20 (local.get $b0))
            (local.set $c30 (local.get $b0))
            (local.set $wp (i32.add (local.get $w) (local.get $oBytes)))
            (local.set $x0p (local.get $x0))
            (local.set $x1p (local.get $x1))
            (local.set $x2p (local.get $x2))
            (local.set $x3p (local.get $x3))
            (block $o4i_done
              (loop $o4i_loop
                (br_if $o4i_done (i32.ge_u (local.get $x0p) (local.get $x0End)))
                (local.set $w0 (v128.load align=4 (local.get $wp)))
                (local.set $c00 (f32x4.add (local.get $c00) (f32x4.mul (v128.load32_splat (local.get $x0p)) (local.get $w0))))
                (local.set $c10 (f32x4.add (local.get $c10) (f32x4.mul (v128.load32_splat (local.get $x1p)) (local.get $w0))))
                (local.set $c20 (f32x4.add (local.get $c20) (f32x4.mul (v128.load32_splat (local.get $x2p)) (local.get $w0))))
                (local.set $c30 (f32x4.add (local.get $c30) (f32x4.mul (v128.load32_splat (local.get $x3p)) (local.get $w0))))
                (local.set $wp (i32.add (local.get $wp) (local.get $rowBytes)))
                (local.set $x0p (i32.add (local.get $x0p) (i32.const 4)))
                (local.set $x1p (i32.add (local.get $x1p) (i32.const 4)))
                (local.set $x2p (i32.add (local.get $x2p) (i32.const 4)))
                (local.set $x3p (i32.add (local.get $x3p) (i32.const 4)))
                (br $o4i_loop)))
            (v128.store align=4 (i32.add (local.get $y0) (local.get $oBytes)) (f32x4.add (local.get $c00) (local.get $vZero)))
            (v128.store align=4 (i32.add (local.get $y1) (local.get $oBytes)) (f32x4.add (local.get $c10) (local.get $vZero)))
            (v128.store align=4 (i32.add (local.get $y2) (local.get $oBytes)) (f32x4.add (local.get $c20) (local.get $vZero)))
            (v128.store align=4 (i32.add (local.get $y3) (local.get $oBytes)) (f32x4.add (local.get $c30) (local.get $vZero)))
            (local.set $o (i32.add (local.get $o) (i32.const 4)))
            (br $o4_loop)))

        ;; 4x1 scalar tail: o < width
        (block $o1_done
          (loop $o1_loop
            (br_if $o1_done (i32.ge_u (local.get $o) (local.get $width)))
            (local.set $oBytes (i32.shl (local.get $o) (i32.const 2)))
            (local.set $sb (f32.load (i32.add (local.get $bias) (local.get $oBytes))))
            (local.set $s0 (local.get $sb))
            (local.set $s1 (local.get $sb))
            (local.set $s2 (local.get $sb))
            (local.set $s3 (local.get $sb))
            (local.set $wp (i32.add (local.get $w) (local.get $oBytes)))
            (local.set $x0p (local.get $x0))
            (local.set $x1p (local.get $x1))
            (local.set $x2p (local.get $x2))
            (local.set $x3p (local.get $x3))
            (block $o1i_done
              (loop $o1i_loop
                (br_if $o1i_done (i32.ge_u (local.get $x0p) (local.get $x0End)))
                (local.set $sw (f32.load (local.get $wp)))
                (local.set $s0 (f32.add (local.get $s0) (f32.mul (f32.load (local.get $x0p)) (local.get $sw))))
                (local.set $s1 (f32.add (local.get $s1) (f32.mul (f32.load (local.get $x1p)) (local.get $sw))))
                (local.set $s2 (f32.add (local.get $s2) (f32.mul (f32.load (local.get $x2p)) (local.get $sw))))
                (local.set $s3 (f32.add (local.get $s3) (f32.mul (f32.load (local.get $x3p)) (local.get $sw))))
                (local.set $wp (i32.add (local.get $wp) (local.get $rowBytes)))
                (local.set $x0p (i32.add (local.get $x0p) (i32.const 4)))
                (local.set $x1p (i32.add (local.get $x1p) (i32.const 4)))
                (local.set $x2p (i32.add (local.get $x2p) (i32.const 4)))
                (local.set $x3p (i32.add (local.get $x3p) (i32.const 4)))
                (br $o1i_loop)))
            (f32.store (i32.add (local.get $y0) (local.get $oBytes)) (f32.add (local.get $s0) (f32.const 0.0)))
            (f32.store (i32.add (local.get $y1) (local.get $oBytes)) (f32.add (local.get $s1) (f32.const 0.0)))
            (f32.store (i32.add (local.get $y2) (local.get $oBytes)) (f32.add (local.get $s2) (f32.const 0.0)))
            (f32.store (i32.add (local.get $y3) (local.get $oBytes)) (f32.add (local.get $s3) (f32.const 0.0)))
            (local.set $o (i32.add (local.get $o) (i32.const 1)))
            (br $o1_loop)))

        (local.set $x0 (i32.add (local.get $x3) (local.get $rowBytes)))
        (local.set $y0 (i32.add (local.get $y3) (local.get $rowBytes)))
        (local.set $bi (i32.add (local.get $bi) (i32.const 4)))
        (br $bi4_loop)))

    ;; Tail batch rows: bi < batch (1 row at a time)
    (block $bi1_done
      (loop $bi1_loop
        (br_if $bi1_done (i32.ge_u (local.get $bi) (local.get $batch)))
        (local.set $x0End (i32.add (local.get $x0) (local.get $rowBytes)))

        (local.set $o (i32.const 0))
        (block $t4_done
          (loop $t4_loop
            (br_if $t4_done (i32.gt_u (i32.add (local.get $o) (i32.const 4)) (local.get $width)))
            (local.set $oBytes (i32.shl (local.get $o) (i32.const 2)))
            (local.set $c00 (v128.load align=4 (i32.add (local.get $bias) (local.get $oBytes))))
            (local.set $wp (i32.add (local.get $w) (local.get $oBytes)))
            (local.set $x0p (local.get $x0))
            (block $t4i_done
              (loop $t4i_loop
                (br_if $t4i_done (i32.ge_u (local.get $x0p) (local.get $x0End)))
                (local.set $c00
                  (f32x4.add (local.get $c00)
                    (f32x4.mul (v128.load32_splat (local.get $x0p)) (v128.load align=4 (local.get $wp)))))
                (local.set $wp (i32.add (local.get $wp) (local.get $rowBytes)))
                (local.set $x0p (i32.add (local.get $x0p) (i32.const 4)))
                (br $t4i_loop)))
            (v128.store align=4 (i32.add (local.get $y0) (local.get $oBytes)) (f32x4.add (local.get $c00) (local.get $vZero)))
            (local.set $o (i32.add (local.get $o) (i32.const 4)))
            (br $t4_loop)))

        (block $t1_done
          (loop $t1_loop
            (br_if $t1_done (i32.ge_u (local.get $o) (local.get $width)))
            (local.set $oBytes (i32.shl (local.get $o) (i32.const 2)))
            (local.set $s0 (f32.load (i32.add (local.get $bias) (local.get $oBytes))))
            (local.set $wp (i32.add (local.get $w) (local.get $oBytes)))
            (local.set $x0p (local.get $x0))
            (block $t1i_done
              (loop $t1i_loop
                (br_if $t1i_done (i32.ge_u (local.get $x0p) (local.get $x0End)))
                (local.set $s0 (f32.add (local.get $s0) (f32.mul (f32.load (local.get $x0p)) (f32.load (local.get $wp)))))
                (local.set $wp (i32.add (local.get $wp) (local.get $rowBytes)))
                (local.set $x0p (i32.add (local.get $x0p) (i32.const 4)))
                (br $t1i_loop)))
            (f32.store (i32.add (local.get $y0) (local.get $oBytes)) (f32.add (local.get $s0) (f32.const 0.0)))
            (local.set $o (i32.add (local.get $o) (i32.const 1)))
            (br $t1_loop)))

        (local.set $x0 (i32.add (local.get $x0) (local.get $rowBytes)))
        (local.set $y0 (i32.add (local.get $y0) (local.get $rowBytes)))
        (local.set $bi (i32.add (local.get $bi) (i32.const 1)))
        (br $bi1_loop))))

  ;; Primary entrypoint: mlp_forward(x, w, bias, sA, sB, y, B, W, hidden)
  (func (export "mlp_forward")
    (param $x i32) (param $w i32) (param $bias i32)
    (param $sA i32) (param $sB i32) (param $y i32)
    (param $B i32) (param $W i32) (param $hidden i32)
    (local $layer i32) (local $input i32) (local $out i32)
    (local $wStride i32) (local $bStride i32) (local $bw i32)
    (local $wPtr i32) (local $bPtr i32)

    (local.set $input (local.get $x))
    (local.set $bStride (i32.shl (local.get $W) (i32.const 2)))
    (local.set $wStride (i32.mul (local.get $W) (local.get $bStride)))
    (local.set $bw (i32.mul (local.get $B) (local.get $W)))
    (local.set $wPtr (local.get $w))
    (local.set $bPtr (local.get $bias))
    (local.set $layer (i32.const 0))

    (block $done
      (loop $loop
        (if (i32.eq (local.get $layer) (local.get $hidden))
          (then (local.set $out (local.get $y)))
          (else
            (local.set $out
              (select (local.get $sB) (local.get $sA)
                (i32.and (local.get $layer) (i32.const 1))))))

        (call $linear_f32
          (local.get $input) (local.get $wPtr) (local.get $bPtr)
          (local.get $out) (local.get $B) (local.get $W))

        (br_if $done (i32.eq (local.get $layer) (local.get $hidden)))

        (call $gelu_f32 (local.get $out) (local.get $bw))

        (local.set $input (local.get $out))
        (local.set $wPtr (i32.add (local.get $wPtr) (local.get $wStride)))
        (local.set $bPtr (i32.add (local.get $bPtr) (local.get $bStride)))
        (local.set $layer (i32.add (local.get $layer) (i32.const 1)))
        (br $loop))))
)
