;; fft_kernel_simd.wat - Track B handwritten Raw WAT SIMD128 kernel for Radix-2 FFT
;; 1. Lazily caches the exact four-term Taylor f32 twiddle recurrence for stages
;;    step = 1..256 at high memory [61440..65536) (0 ULP drift vs Track A).
;; 2. Fuses stages 1+2+4 into a single 8-element f32x4 SIMD128 register pass.
;; 3. Fuses stage pairs ((8,16), (32,64), (128,256)) into contiguous 4-wide f32x4
;;    radix-4 passes, collapsing a 9-stage 512-point FFT into 4 memory passes.
(module
  (memory (export "memory") 1)

  (global $tw_initialized (mut i32) (i32.const 0))

  (func $sinf_custom (param $x f32) (result f32)
    (local $x2 f32)
    (local $x3 f32)
    (local $x5 f32)
    (local $x7 f32)

    (block $b1
      (loop $l1
        local.get $x
        f32.const 3.14159265358979323846
        f32.gt
        i32.eqz
        br_if $b1
        local.get $x
        f32.const 6.28318530717958647692
        f32.sub
        local.set $x
        br $l1
      )
    )

    (block $b2
      (loop $l2
        local.get $x
        f32.const -3.14159265358979323846
        f32.lt
        i32.eqz
        br_if $b2
        local.get $x
        f32.const 6.28318530717958647692
        f32.add
        local.set $x
        br $l2
      )
    )

    local.get $x
    local.get $x
    f32.mul
    local.tee $x2
    local.get $x
    f32.mul
    local.tee $x3
    local.get $x2
    f32.mul
    local.tee $x5
    local.get $x2
    f32.mul
    local.set $x7

    local.get $x
    local.get $x3
    f32.const 6.0
    f32.div
    f32.sub
    local.get $x5
    f32.const 120.0
    f32.div
    f32.add
    local.get $x7
    f32.const 5040.0
    f32.div
    f32.sub
  )

  (func $cosf_custom (param $x f32) (result f32)
    local.get $x
    f32.const 1.57079632679489661923
    f32.add
    call $sinf_custom
  )

  ;; Populate tw_re[512] at 61440 (0xF000) and tw_im[512] at 63488 (0xF800)
  (func $init_twiddles
    (local $step i32)
    (local $angle f32)
    (local $w_real f32)
    (local $w_imag f32)
    (local $cur_r f32)
    (local $cur_i f32)
    (local $nr f32)
    (local $j i32)
    (local $off i32)

    (local.set $step (i32.const 1))
    (block $done_step
      (loop $loop_step
        (br_if $done_step (i32.gt_u (local.get $step) (i32.const 256)))

        (local.set $angle
          (f32.div
            (f32.const -3.14159265358979323846)
            (f32.convert_i32_u (local.get $step))
          )
        )
        (local.set $w_real (call $cosf_custom (local.get $angle)))
        (local.set $w_imag (call $sinf_custom (local.get $angle)))
        (local.set $cur_r (f32.const 1.0))
        (local.set $cur_i (f32.const 0.0))

        (local.set $j (i32.const 0))
        (local.set $off (i32.shl (local.get $step) (i32.const 2)))
        (block $done_j
          (loop $loop_j
            (br_if $done_j (i32.ge_u (local.get $j) (local.get $step)))

            (f32.store offset=61440 (local.get $off) (local.get $cur_r))
            (f32.store offset=63488 (local.get $off) (local.get $cur_i))

            (local.set $nr
              (f32.sub
                (f32.mul (local.get $cur_r) (local.get $w_real))
                (f32.mul (local.get $cur_i) (local.get $w_imag))
              )
            )
            (local.set $cur_i
              (f32.add
                (f32.mul (local.get $cur_r) (local.get $w_imag))
                (f32.mul (local.get $cur_i) (local.get $w_real))
              )
            )
            (local.set $cur_r (local.get $nr))

            (local.set $off (i32.add (local.get $off) (i32.const 4)))
            (local.set $j (i32.add (local.get $j) (i32.const 1)))
            (br $loop_j)
          )
        )

        (local.set $step (i32.shl (local.get $step) (i32.const 1)))
        (br $loop_step)
      )
    )
    (global.set $tw_initialized (i32.const 1))
  )

  ;; Fused radix-4 pass combining stage s and stage 2*s (s >= 4, s <= 128)
  (func $fused_radix4_stage (param $real i32) (param $imag i32) (param $len_bytes i32) (param $s_bytes i32)
    (local $s2_bytes i32)
    (local $s3_bytes i32)
    (local $block_bytes i32)
    (local $i i32)
    (local $j i32)
    (local $r0p i32) (local $r1p i32) (local $r2p i32) (local $r3p i32)
    (local $i0p i32) (local $i1p i32) (local $i2p i32) (local $i3p i32)
    (local $t1 i32) (local $t2a i32) (local $t2b i32)

    (local $w1r v128) (local $w1i v128)
    (local $w2r v128) (local $w2i v128)
    (local $r0 v128) (local $i0 v128)
    (local $r1 v128) (local $i1 v128)
    (local $tr v128) (local $ti v128)
    (local $a0r v128) (local $a0i v128)
    (local $a1r v128) (local $a1i v128)
    (local $a2r v128) (local $a2i v128)
    (local $a3r v128) (local $a3i v128)

    (local.set $s2_bytes (i32.shl (local.get $s_bytes) (i32.const 1)))
    (local.set $s3_bytes (i32.add (local.get $s_bytes) (local.get $s2_bytes)))
    (local.set $block_bytes (i32.shl (local.get $s_bytes) (i32.const 2)))

    (local.set $i (i32.const 0))
    (block $done_i
      (loop $loop_i
        (br_if $done_i (i32.ge_u (local.get $i) (local.get $len_bytes)))

        (local.set $r0p (i32.add (local.get $real) (local.get $i)))
        (local.set $r1p (i32.add (local.get $r0p) (local.get $s_bytes)))
        (local.set $r2p (i32.add (local.get $r0p) (local.get $s2_bytes)))
        (local.set $r3p (i32.add (local.get $r0p) (local.get $s3_bytes)))
        (local.set $i0p (i32.add (local.get $imag) (local.get $i)))
        (local.set $i1p (i32.add (local.get $i0p) (local.get $s_bytes)))
        (local.set $i2p (i32.add (local.get $i0p) (local.get $s2_bytes)))
        (local.set $i3p (i32.add (local.get $i0p) (local.get $s3_bytes)))

        (local.set $t1 (local.get $s_bytes))
        (local.set $t2a (local.get $s2_bytes))
        (local.set $t2b (local.get $s3_bytes))

        (local.set $j (i32.const 0))
        (block $done_j
          (loop $loop_j
            (br_if $done_j (i32.ge_u (local.get $j) (local.get $s_bytes)))

            (local.set $w1r (v128.load offset=61440 (local.get $t1)))
            (local.set $w1i (v128.load offset=63488 (local.get $t1)))

            ;; Butterfly (0, 1) with w1
            (local.set $r0 (v128.load (local.get $r0p)))
            (local.set $i0 (v128.load (local.get $i0p)))
            (local.set $r1 (v128.load (local.get $r1p)))
            (local.set $i1 (v128.load (local.get $i1p)))
            (local.set $tr
              (f32x4.sub
                (f32x4.mul (local.get $r1) (local.get $w1r))
                (f32x4.mul (local.get $i1) (local.get $w1i))
              )
            )
            (local.set $ti
              (f32x4.add
                (f32x4.mul (local.get $r1) (local.get $w1i))
                (f32x4.mul (local.get $i1) (local.get $w1r))
              )
            )
            (local.set $a0r (f32x4.add (local.get $r0) (local.get $tr)))
            (local.set $a0i (f32x4.add (local.get $i0) (local.get $ti)))
            (local.set $a1r (f32x4.sub (local.get $r0) (local.get $tr)))
            (local.set $a1i (f32x4.sub (local.get $i0) (local.get $ti)))

            ;; Butterfly (2, 3) with w1
            (local.set $r0 (v128.load (local.get $r2p)))
            (local.set $i0 (v128.load (local.get $i2p)))
            (local.set $r1 (v128.load (local.get $r3p)))
            (local.set $i1 (v128.load (local.get $i3p)))
            (local.set $tr
              (f32x4.sub
                (f32x4.mul (local.get $r1) (local.get $w1r))
                (f32x4.mul (local.get $i1) (local.get $w1i))
              )
            )
            (local.set $ti
              (f32x4.add
                (f32x4.mul (local.get $r1) (local.get $w1i))
                (f32x4.mul (local.get $i1) (local.get $w1r))
              )
            )
            (local.set $a2r (f32x4.add (local.get $r0) (local.get $tr)))
            (local.set $a2i (f32x4.add (local.get $i0) (local.get $ti)))
            (local.set $a3r (f32x4.sub (local.get $r0) (local.get $tr)))
            (local.set $a3i (f32x4.sub (local.get $i0) (local.get $ti)))

            ;; Stage 2*s: Butterfly (a0, a2) with w2a
            (local.set $w2r (v128.load offset=61440 (local.get $t2a)))
            (local.set $w2i (v128.load offset=63488 (local.get $t2a)))
            (local.set $tr
              (f32x4.sub
                (f32x4.mul (local.get $a2r) (local.get $w2r))
                (f32x4.mul (local.get $a2i) (local.get $w2i))
              )
            )
            (local.set $ti
              (f32x4.add
                (f32x4.mul (local.get $a2r) (local.get $w2i))
                (f32x4.mul (local.get $a2i) (local.get $w2r))
              )
            )
            (v128.store (local.get $r0p) (f32x4.add (local.get $a0r) (local.get $tr)))
            (v128.store (local.get $r2p) (f32x4.sub (local.get $a0r) (local.get $tr)))
            (v128.store (local.get $i0p) (f32x4.add (local.get $a0i) (local.get $ti)))
            (v128.store (local.get $i2p) (f32x4.sub (local.get $a0i) (local.get $ti)))

            ;; Stage 2*s: Butterfly (a1, a3) with w2b
            (local.set $w2r (v128.load offset=61440 (local.get $t2b)))
            (local.set $w2i (v128.load offset=63488 (local.get $t2b)))
            (local.set $tr
              (f32x4.sub
                (f32x4.mul (local.get $a3r) (local.get $w2r))
                (f32x4.mul (local.get $a3i) (local.get $w2i))
              )
            )
            (local.set $ti
              (f32x4.add
                (f32x4.mul (local.get $a3r) (local.get $w2i))
                (f32x4.mul (local.get $a3i) (local.get $w2r))
              )
            )
            (v128.store (local.get $r1p) (f32x4.add (local.get $a1r) (local.get $tr)))
            (v128.store (local.get $r3p) (f32x4.sub (local.get $a1r) (local.get $tr)))
            (v128.store (local.get $i1p) (f32x4.add (local.get $a1i) (local.get $ti)))
            (v128.store (local.get $i3p) (f32x4.sub (local.get $a1i) (local.get $ti)))

            (local.set $r0p (i32.add (local.get $r0p) (i32.const 16)))
            (local.set $r1p (i32.add (local.get $r1p) (i32.const 16)))
            (local.set $r2p (i32.add (local.get $r2p) (i32.const 16)))
            (local.set $r3p (i32.add (local.get $r3p) (i32.const 16)))
            (local.set $i0p (i32.add (local.get $i0p) (i32.const 16)))
            (local.set $i1p (i32.add (local.get $i1p) (i32.const 16)))
            (local.set $i2p (i32.add (local.get $i2p) (i32.const 16)))
            (local.set $i3p (i32.add (local.get $i3p) (i32.const 16)))
            (local.set $t1 (i32.add (local.get $t1) (i32.const 16)))
            (local.set $t2a (i32.add (local.get $t2a) (i32.const 16)))
            (local.set $t2b (i32.add (local.get $t2b) (i32.const 16)))
            (local.set $j (i32.add (local.get $j) (i32.const 16)))
            (br $loop_j)
          )
        )

        (local.set $i (i32.add (local.get $i) (local.get $block_bytes)))
        (br $loop_i)
      )
    )
  )

  (func (export "fft_butterfly") (param $real i32) (param $imag i32) (param $len i32)
    (local $step i32)
    (local $len_bytes i32)
    (local $rp i32) (local $ip i32) (local $rp_end i32)
    (local $ru_p i32) (local $rv_p i32) (local $iu_p i32) (local $iv_p i32)
    (local $step_bytes i32) (local $step2_bytes i32)
    (local $t_off i32)

    (local $v_one v128) (local $v_zero v128)
    (local $tw2_r v128) (local $tw2_i v128)
    (local $tw4_r v128) (local $tw4_i v128)
    (local $r0 v128) (local $r1 v128) (local $i0 v128) (local $i1 v128)
    (local $ru v128) (local $rv v128) (local $iu v128) (local $iv v128)
    (local $tr v128) (local $ti v128)
    (local $rs v128) (local $rd v128) (local $is v128) (local $id v128)
    (local $tw_r v128) (local $tw_i v128)

    ;; Scalar fallback locals
    (local $angle f32) (local $w_real f32) (local $w_imag f32)
    (local $i i32) (local $j i32)
    (local $cur_w_real f32) (local $cur_w_imag f32)
    (local $u_off i32) (local $v_off i32)
    (local $s_ru f32) (local $s_iu f32) (local $s_rv f32) (local $s_iv f32)
    (local $s_tr f32) (local $s_ti f32)
    (local $next_w_real f32)

    (if (i32.lt_u (local.get $len) (i32.const 2))
      (then (return))
    )

    (local.set $len_bytes (i32.shl (local.get $len) (i32.const 2)))
    (local.set $step (i32.const 1))

    ;; Fast SIMD128 path when len >= 8, len % 8 == 0, and buffers do not overlap twiddle cache [61440..65536)
    (if
      (i32.and
        (i32.and
          (i32.ge_u (local.get $len) (i32.const 8))
          (i32.eqz (i32.and (local.get $len) (i32.const 7)))
        )
        (i32.and
          (i32.le_u (i32.add (local.get $real) (local.get $len_bytes)) (i32.const 61440))
          (i32.le_u (i32.add (local.get $imag) (local.get $len_bytes)) (i32.const 61440))
        )
      )
      (then
        (if (i32.eqz (global.get $tw_initialized))
          (then (call $init_twiddles))
        )

        (local.set $v_one (v128.const f32x4 1.0 1.0 1.0 1.0))
        (local.set $v_zero (v128.const f32x4 0.0 0.0 0.0 0.0))

        ;; tw2_r = [1.0, tw_re[3], 1.0, tw_re[3]], tw2_i = [0.0, tw_im[3], 0.0, tw_im[3]]
        ;; tw_re[2..3] is at 61440 + 8, tw_im[2..3] is at 63488 + 8
        (local.set $tw2_r
          (i8x16.shuffle 0 1 2 3 4 5 6 7 0 1 2 3 4 5 6 7
            (v128.load64_zero offset=61448 (i32.const 0))
            (v128.const i32x4 0 0 0 0)
          )
        )
        (local.set $tw2_i
          (i8x16.shuffle 0 1 2 3 4 5 6 7 0 1 2 3 4 5 6 7
            (v128.load64_zero offset=63496 (i32.const 0))
            (v128.const i32x4 0 0 0 0)
          )
        )
        ;; tw4_r = tw_re[4..7] at 61440 + 16, tw4_i = tw_im[4..7] at 63488 + 16
        (local.set $tw4_r (v128.load offset=61456 (i32.const 0)))
        (local.set $tw4_i (v128.load offset=63504 (i32.const 0)))

        ;; Pass 1: Fused stages step = 1, 2, 4 in one 8-element SIMD128 pass
        (local.set $rp (local.get $real))
        (local.set $ip (local.get $imag))
        (local.set $rp_end (i32.add (local.get $real) (local.get $len_bytes)))
        (block $done_p1
          (loop $loop_p1
            (br_if $done_p1 (i32.ge_u (local.get $rp) (local.get $rp_end)))

            (local.set $r0 (v128.load (local.get $rp)))
            (local.set $r1 (v128.load offset=16 (local.get $rp)))
            (local.set $i0 (v128.load (local.get $ip)))
            (local.set $i1 (v128.load offset=16 (local.get $ip)))

            ;; Stage step = 1: deinterleave even/odd
            (local.set $ru (i8x16.shuffle 0 1 2 3 8 9 10 11 16 17 18 19 24 25 26 27 (local.get $r0) (local.get $r1)))
            (local.set $rv (i8x16.shuffle 4 5 6 7 12 13 14 15 20 21 22 23 28 29 30 31 (local.get $r0) (local.get $r1)))
            (local.set $iu (i8x16.shuffle 0 1 2 3 8 9 10 11 16 17 18 19 24 25 26 27 (local.get $i0) (local.get $i1)))
            (local.set $iv (i8x16.shuffle 4 5 6 7 12 13 14 15 20 21 22 23 28 29 30 31 (local.get $i0) (local.get $i1)))

            (local.set $tr
              (f32x4.sub
                (f32x4.mul (local.get $rv) (local.get $v_one))
                (f32x4.mul (local.get $iv) (local.get $v_zero))
              )
            )
            (local.set $ti
              (f32x4.add
                (f32x4.mul (local.get $rv) (local.get $v_zero))
                (f32x4.mul (local.get $iv) (local.get $v_one))
              )
            )
            (local.set $rs (f32x4.add (local.get $ru) (local.get $tr)))
            (local.set $rd (f32x4.sub (local.get $ru) (local.get $tr)))
            (local.set $is (f32x4.add (local.get $iu) (local.get $ti)))
            (local.set $id (f32x4.sub (local.get $iu) (local.get $ti)))

            ;; Stage step = 2: shuffle (0,4,2,6) and (1,5,3,7)
            (local.set $ru (i8x16.shuffle 0 1 2 3 16 17 18 19 8 9 10 11 24 25 26 27 (local.get $rs) (local.get $rd)))
            (local.set $rv (i8x16.shuffle 4 5 6 7 20 21 22 23 12 13 14 15 28 29 30 31 (local.get $rs) (local.get $rd)))
            (local.set $iu (i8x16.shuffle 0 1 2 3 16 17 18 19 8 9 10 11 24 25 26 27 (local.get $is) (local.get $id)))
            (local.set $iv (i8x16.shuffle 4 5 6 7 20 21 22 23 12 13 14 15 28 29 30 31 (local.get $is) (local.get $id)))

            (local.set $tr
              (f32x4.sub
                (f32x4.mul (local.get $rv) (local.get $tw2_r))
                (f32x4.mul (local.get $iv) (local.get $tw2_i))
              )
            )
            (local.set $ti
              (f32x4.add
                (f32x4.mul (local.get $rv) (local.get $tw2_i))
                (f32x4.mul (local.get $iv) (local.get $tw2_r))
              )
            )
            (local.set $rs (f32x4.add (local.get $ru) (local.get $tr)))
            (local.set $rd (f32x4.sub (local.get $ru) (local.get $tr)))
            (local.set $is (f32x4.add (local.get $iu) (local.get $ti)))
            (local.set $id (f32x4.sub (local.get $iu) (local.get $ti)))

            ;; Stage step = 4: shuffle (0,1,4,5) and (2,3,6,7)
            (local.set $ru (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $rs) (local.get $rd)))
            (local.set $rv (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $rs) (local.get $rd)))
            (local.set $iu (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $is) (local.get $id)))
            (local.set $iv (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $is) (local.get $id)))

            (local.set $tr
              (f32x4.sub
                (f32x4.mul (local.get $rv) (local.get $tw4_r))
                (f32x4.mul (local.get $iv) (local.get $tw4_i))
              )
            )
            (local.set $ti
              (f32x4.add
                (f32x4.mul (local.get $rv) (local.get $tw4_i))
                (f32x4.mul (local.get $iv) (local.get $tw4_r))
              )
            )
            (v128.store (local.get $rp) (f32x4.add (local.get $ru) (local.get $tr)))
            (v128.store offset=16 (local.get $rp) (f32x4.sub (local.get $ru) (local.get $tr)))
            (v128.store (local.get $ip) (f32x4.add (local.get $iu) (local.get $ti)))
            (v128.store offset=16 (local.get $ip) (f32x4.sub (local.get $iu) (local.get $ti)))

            (local.set $rp (i32.add (local.get $rp) (i32.const 32)))
            (local.set $ip (i32.add (local.get $ip) (i32.const 32)))
            (br $loop_p1)
          )
        )

        (local.set $step (i32.const 8))

        ;; Fused radix-4 pairs: (8,16), (32,64), (128,256)
        (block $done_r4
          (loop $loop_r4
            (br_if $done_r4
              (i32.or
                (i32.or
                  (i32.gt_u (i32.shl (local.get $step) (i32.const 2)) (local.get $len))
                  (i32.gt_u (i32.shl (local.get $step) (i32.const 1)) (i32.const 256))
                )
                (i32.ne
                  (i32.and (local.get $len) (i32.sub (i32.shl (local.get $step) (i32.const 2)) (i32.const 1)))
                  (i32.const 0)
                )
              )
            )
            (call $fused_radix4_stage
              (local.get $real)
              (local.get $imag)
              (local.get $len_bytes)
              (i32.shl (local.get $step) (i32.const 2))
            )
            (local.set $step (i32.shl (local.get $step) (i32.const 2)))
            (br $loop_r4)
          )
        )

        ;; Any remaining single SIMD stage <= 256
        (block $done_rem_simd
          (loop $loop_rem_simd
            (br_if $done_rem_simd
              (i32.or
                (i32.ge_u (local.get $step) (local.get $len))
                (i32.gt_u (local.get $step) (i32.const 256))
              )
            )
            (local.set $step_bytes (i32.shl (local.get $step) (i32.const 2)))
            (local.set $step2_bytes (i32.shl (local.get $step_bytes) (i32.const 1)))
            (local.set $i (i32.const 0))
            (block $done_ri
              (loop $loop_ri
                (br_if $done_ri (i32.ge_u (local.get $i) (local.get $len_bytes)))
                (local.set $ru_p (i32.add (local.get $real) (local.get $i)))
                (local.set $rv_p (i32.add (local.get $ru_p) (local.get $step_bytes)))
                (local.set $iu_p (i32.add (local.get $imag) (local.get $i)))
                (local.set $iv_p (i32.add (local.get $iu_p) (local.get $step_bytes)))
                (local.set $t_off (local.get $step_bytes))
                (local.set $j (i32.const 0))
                (block $done_rj
                  (loop $loop_rj
                    (br_if $done_rj (i32.ge_u (local.get $j) (local.get $step_bytes)))
                    (local.set $tw_r (v128.load offset=61440 (local.get $t_off)))
                    (local.set $tw_i (v128.load offset=63488 (local.get $t_off)))
                    (local.set $ru (v128.load (local.get $ru_p)))
                    (local.set $rv (v128.load (local.get $rv_p)))
                    (local.set $iu (v128.load (local.get $iu_p)))
                    (local.set $iv (v128.load (local.get $iv_p)))
                    (local.set $tr
                      (f32x4.sub
                        (f32x4.mul (local.get $rv) (local.get $tw_r))
                        (f32x4.mul (local.get $iv) (local.get $tw_i))
                      )
                    )
                    (local.set $ti
                      (f32x4.add
                        (f32x4.mul (local.get $rv) (local.get $tw_i))
                        (f32x4.mul (local.get $iv) (local.get $tw_r))
                      )
                    )
                    (v128.store (local.get $ru_p) (f32x4.add (local.get $ru) (local.get $tr)))
                    (v128.store (local.get $rv_p) (f32x4.sub (local.get $ru) (local.get $tr)))
                    (v128.store (local.get $iu_p) (f32x4.add (local.get $iu) (local.get $ti)))
                    (v128.store (local.get $iv_p) (f32x4.sub (local.get $iu) (local.get $ti)))
                    (local.set $ru_p (i32.add (local.get $ru_p) (i32.const 16)))
                    (local.set $rv_p (i32.add (local.get $rv_p) (i32.const 16)))
                    (local.set $iu_p (i32.add (local.get $iu_p) (i32.const 16)))
                    (local.set $iv_p (i32.add (local.get $iv_p) (i32.const 16)))
                    (local.set $t_off (i32.add (local.get $t_off) (i32.const 16)))
                    (local.set $j (i32.add (local.get $j) (i32.const 16)))
                    (br $loop_rj)
                  )
                )
                (local.set $i (i32.add (local.get $i) (local.get $step2_bytes)))
                (br $loop_ri)
              )
            )
            (local.set $step (i32.shl (local.get $step) (i32.const 1)))
            (br $loop_rem_simd)
          )
        )
      )
    )

    ;; Scalar fallback for arbitrary lengths or stages > 256
    (block $break_step
      (loop $loop_step
        (br_if $break_step (i32.ge_u (local.get $step) (local.get $len)))

        (local.set $angle
          (f32.div
            (f32.const -3.14159265358979323846)
            (f32.convert_i32_u (local.get $step))
          )
        )
        (local.set $w_real (call $cosf_custom (local.get $angle)))
        (local.set $w_imag (call $sinf_custom (local.get $angle)))

        (local.set $i (i32.const 0))
        (block $break_i
          (loop $loop_i
            (br_if $break_i (i32.ge_u (local.get $i) (local.get $len)))

            (local.set $cur_w_real (f32.const 1.0))
            (local.set $cur_w_imag (f32.const 0.0))

            (local.set $j (i32.const 0))
            (block $break_j
              (loop $loop_j
                (br_if $break_j (i32.ge_u (local.get $j) (local.get $step)))

                (local.set $u_off (i32.shl (i32.add (local.get $i) (local.get $j)) (i32.const 2)))
                (local.set $v_off (i32.add (local.get $u_off) (i32.shl (local.get $step) (i32.const 2))))

                (local.set $s_rv (f32.load (i32.add (local.get $real) (local.get $v_off))))
                (local.set $s_iv (f32.load (i32.add (local.get $imag) (local.get $v_off))))
                (local.set $s_ru (f32.load (i32.add (local.get $real) (local.get $u_off))))
                (local.set $s_iu (f32.load (i32.add (local.get $imag) (local.get $u_off))))

                (local.set $s_tr
                  (f32.sub
                    (f32.mul (local.get $s_rv) (local.get $cur_w_real))
                    (f32.mul (local.get $s_iv) (local.get $cur_w_imag))
                  )
                )
                (local.set $s_ti
                  (f32.add
                    (f32.mul (local.get $s_rv) (local.get $cur_w_imag))
                    (f32.mul (local.get $s_iv) (local.get $cur_w_real))
                  )
                )

                (f32.store (i32.add (local.get $real) (local.get $v_off)) (f32.sub (local.get $s_ru) (local.get $s_tr)))
                (f32.store (i32.add (local.get $imag) (local.get $v_off)) (f32.sub (local.get $s_iu) (local.get $s_ti)))
                (f32.store (i32.add (local.get $real) (local.get $u_off)) (f32.add (local.get $s_ru) (local.get $s_tr)))
                (f32.store (i32.add (local.get $imag) (local.get $u_off)) (f32.add (local.get $s_iu) (local.get $s_ti)))

                (local.set $next_w_real
                  (f32.sub
                    (f32.mul (local.get $cur_w_real) (local.get $w_real))
                    (f32.mul (local.get $cur_w_imag) (local.get $w_imag))
                  )
                )
                (local.set $cur_w_imag
                  (f32.add
                    (f32.mul (local.get $cur_w_real) (local.get $w_imag))
                    (f32.mul (local.get $cur_w_imag) (local.get $w_real))
                  )
                )
                (local.set $cur_w_real (local.get $next_w_real))

                (local.set $j (i32.add (local.get $j) (i32.const 1)))
                (br $loop_j)
              )
            )

            (local.set $i (i32.add (local.get $i) (i32.shl (local.get $step) (i32.const 1))))
            (br $loop_i)
          )
        )

        (local.set $step (i32.shl (local.get $step) (i32.const 1)))
        (br $loop_step)
      )
    )
  )
)
