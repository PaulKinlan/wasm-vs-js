;; fir_simd.wat - Track B handwritten Raw WAT SIMD128 kernel for audio-fir
;; Output-stationary 32-sample (8 x f32x4) register-blocked direct convolution
;; with 4-tap unrolled inner loop. Accumulates every output sample in strict
;; ascending input-sample order i = (n - taps_len + 1) + k (0 ULP, bit-identical).
;; Exports both `fir(inPtr, tapPtr, outPtr, inLen, tapLen)` (runner linear ABI)
;; and `fir_direct(inPtr, inLen, tapPtr, tapLen, outPtr)` (Track A WAT ABI).
(module
  (memory (export "memory") 32)

  (func $fir_scalar_range
    (param $input i32) (param $taps i32) (param $output i32)
    (param $inLen i32) (param $tapLen i32)
    (param $n i32) (param $nEnd i32)
    (local $iMin i32) (local $iMax i32) (local $i i32)
    (local $inP i32) (local $tpP i32) (local $outP i32)
    (local $acc f32)

    (local.set $outP (i32.add (local.get $output) (i32.shl (local.get $n) (i32.const 2))))
    (block $done_n
      (loop $loop_n
        (br_if $done_n (i32.ge_u (local.get $n) (local.get $nEnd)))

        (local.set $iMin
          (select
            (i32.add (i32.sub (local.get $n) (local.get $tapLen)) (i32.const 1))
            (i32.const 0)
            (i32.ge_u (local.get $n) (local.get $tapLen))
          )
        )
        (local.set $iMax
          (select
            (local.get $n)
            (i32.sub (local.get $inLen) (i32.const 1))
            (i32.lt_u (local.get $n) (local.get $inLen))
          )
        )

        (local.set $acc (f32.const 0.0))
        (local.set $i (local.get $iMin))
        (local.set $inP (i32.add (local.get $input) (i32.shl (local.get $iMin) (i32.const 2))))
        (local.set $tpP (i32.add (local.get $taps) (i32.shl (i32.sub (local.get $n) (local.get $iMin)) (i32.const 2))))
        (block $done_i
          (loop $loop_i
            (br_if $done_i (i32.gt_u (local.get $i) (local.get $iMax)))
            (local.set $acc
              (f32.add
                (local.get $acc)
                (f32.mul (f32.load (local.get $inP)) (f32.load (local.get $tpP)))
              )
            )
            (local.set $inP (i32.add (local.get $inP) (i32.const 4)))
            (local.set $tpP (i32.sub (local.get $tpP) (i32.const 4)))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (br $loop_i)
          )
        )
        (f32.store (local.get $outP) (local.get $acc))
        (local.set $outP (i32.add (local.get $outP) (i32.const 4)))
        (local.set $n (i32.add (local.get $n) (i32.const 1)))
        (br $loop_n)
      )
    )
  )

  (func $fir (export "fir")
    (param $input i32) (param $taps i32) (param $output i32)
    (param $inLen i32) (param $tapLen i32)
    (local $outLen i32) (local $headEnd i32) (local $n i32)
    (local $steadyLimit i32) (local $t4 i32) (local $k i32)
    (local $p i32) (local $tpEnd i32) (local $tpCur i32) (local $outP i32)
    (local $a0 v128) (local $a1 v128) (local $a2 v128) (local $a3 v128)
    (local $a4 v128) (local $a5 v128) (local $a6 v128) (local $a7 v128)
    (local $tv v128) (local $h0 v128) (local $h1 v128) (local $h2 v128) (local $h3 v128)
    (local $vZero v128)

    (if (i32.or (i32.eqz (local.get $inLen)) (i32.eqz (local.get $tapLen)))
      (then (return))
    )

    (local.set $outLen (i32.sub (i32.add (local.get $inLen) (local.get $tapLen)) (i32.const 1)))
    (local.set $headEnd
      (select
        (i32.sub (local.get $tapLen) (i32.const 1))
        (local.get $outLen)
        (i32.lt_u (i32.sub (local.get $tapLen) (i32.const 1)) (local.get $outLen))
      )
    )

    ;; Head boundary samples [0 .. headEnd)
    (call $fir_scalar_range
      (local.get $input) (local.get $taps) (local.get $output)
      (local.get $inLen) (local.get $tapLen)
      (i32.const 0) (local.get $headEnd)
    )

    (local.set $n (local.get $headEnd))
    (local.set $t4 (i32.and (local.get $tapLen) (i32.const -4)))
    (local.set $tpEnd (i32.add (local.get $taps) (i32.shl (local.get $tapLen) (i32.const 2))))
    (local.set $vZero (v128.const f32x4 0.0 0.0 0.0 0.0))

    ;; Steady-state 32-sample (8 x f32x4) register-blocked loop
    (if (i32.gt_u (local.get $inLen) (i32.const 31))
      (then
        (local.set $steadyLimit (i32.sub (local.get $inLen) (i32.const 31)))
        (local.set $outP (i32.add (local.get $output) (i32.shl (local.get $n) (i32.const 2))))
        (block $done_steady
          (loop $loop_steady
            (br_if $done_steady (i32.ge_u (local.get $n) (local.get $steadyLimit)))

            (local.set $p
              (i32.add
                (local.get $input)
                (i32.shl (i32.add (i32.sub (local.get $n) (local.get $tapLen)) (i32.const 1)) (i32.const 2))
              )
            )
            (local.set $tpCur (local.get $tpEnd))

            (local.set $a0 (local.get $vZero))
            (local.set $a1 (local.get $vZero))
            (local.set $a2 (local.get $vZero))
            (local.set $a3 (local.get $vZero))
            (local.set $a4 (local.get $vZero))
            (local.set $a5 (local.get $vZero))
            (local.set $a6 (local.get $vZero))
            (local.set $a7 (local.get $vZero))

            ;; 4-tap unrolled inner loop
            (local.set $k (i32.const 0))
            (block $done_k4
              (loop $loop_k4
                (br_if $done_k4 (i32.ge_u (local.get $k) (local.get $t4)))

                (local.set $tpCur (i32.sub (local.get $tpCur) (i32.const 16)))
                (local.set $tv (v128.load (local.get $tpCur)))
                (local.set $h0 (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $tv) (local.get $tv)))
                (local.set $h1 (i8x16.shuffle  8  9 10 11  8  9 10 11  8  9 10 11  8  9 10 11 (local.get $tv) (local.get $tv)))
                (local.set $h2 (i8x16.shuffle  4  5  6  7  4  5  6  7  4  5  6  7  4  5  6  7 (local.get $tv) (local.get $tv)))
                (local.set $h3 (i8x16.shuffle  0  1  2  3  0  1  2  3  0  1  2  3  0  1  2  3 (local.get $tv) (local.get $tv)))

                ;; Tap 0 (offset +0 bytes)
                (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load offset=0   (local.get $p)) (local.get $h0))))
                (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (v128.load offset=16  (local.get $p)) (local.get $h0))))
                (local.set $a2 (f32x4.add (local.get $a2) (f32x4.mul (v128.load offset=32  (local.get $p)) (local.get $h0))))
                (local.set $a3 (f32x4.add (local.get $a3) (f32x4.mul (v128.load offset=48  (local.get $p)) (local.get $h0))))
                (local.set $a4 (f32x4.add (local.get $a4) (f32x4.mul (v128.load offset=64  (local.get $p)) (local.get $h0))))
                (local.set $a5 (f32x4.add (local.get $a5) (f32x4.mul (v128.load offset=80  (local.get $p)) (local.get $h0))))
                (local.set $a6 (f32x4.add (local.get $a6) (f32x4.mul (v128.load offset=96  (local.get $p)) (local.get $h0))))
                (local.set $a7 (f32x4.add (local.get $a7) (f32x4.mul (v128.load offset=112 (local.get $p)) (local.get $h0))))

                ;; Tap 1 (offset +4 bytes)
                (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load offset=4   (local.get $p)) (local.get $h1))))
                (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (v128.load offset=20  (local.get $p)) (local.get $h1))))
                (local.set $a2 (f32x4.add (local.get $a2) (f32x4.mul (v128.load offset=36  (local.get $p)) (local.get $h1))))
                (local.set $a3 (f32x4.add (local.get $a3) (f32x4.mul (v128.load offset=52  (local.get $p)) (local.get $h1))))
                (local.set $a4 (f32x4.add (local.get $a4) (f32x4.mul (v128.load offset=68  (local.get $p)) (local.get $h1))))
                (local.set $a5 (f32x4.add (local.get $a5) (f32x4.mul (v128.load offset=84  (local.get $p)) (local.get $h1))))
                (local.set $a6 (f32x4.add (local.get $a6) (f32x4.mul (v128.load offset=100 (local.get $p)) (local.get $h1))))
                (local.set $a7 (f32x4.add (local.get $a7) (f32x4.mul (v128.load offset=116 (local.get $p)) (local.get $h1))))

                ;; Tap 2 (offset +8 bytes)
                (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load offset=8   (local.get $p)) (local.get $h2))))
                (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (v128.load offset=24  (local.get $p)) (local.get $h2))))
                (local.set $a2 (f32x4.add (local.get $a2) (f32x4.mul (v128.load offset=40  (local.get $p)) (local.get $h2))))
                (local.set $a3 (f32x4.add (local.get $a3) (f32x4.mul (v128.load offset=56  (local.get $p)) (local.get $h2))))
                (local.set $a4 (f32x4.add (local.get $a4) (f32x4.mul (v128.load offset=72  (local.get $p)) (local.get $h2))))
                (local.set $a5 (f32x4.add (local.get $a5) (f32x4.mul (v128.load offset=88  (local.get $p)) (local.get $h2))))
                (local.set $a6 (f32x4.add (local.get $a6) (f32x4.mul (v128.load offset=104 (local.get $p)) (local.get $h2))))
                (local.set $a7 (f32x4.add (local.get $a7) (f32x4.mul (v128.load offset=120 (local.get $p)) (local.get $h2))))

                ;; Tap 3 (offset +12 bytes)
                (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load offset=12  (local.get $p)) (local.get $h3))))
                (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (v128.load offset=28  (local.get $p)) (local.get $h3))))
                (local.set $a2 (f32x4.add (local.get $a2) (f32x4.mul (v128.load offset=44  (local.get $p)) (local.get $h3))))
                (local.set $a3 (f32x4.add (local.get $a3) (f32x4.mul (v128.load offset=60  (local.get $p)) (local.get $h3))))
                (local.set $a4 (f32x4.add (local.get $a4) (f32x4.mul (v128.load offset=76  (local.get $p)) (local.get $h3))))
                (local.set $a5 (f32x4.add (local.get $a5) (f32x4.mul (v128.load offset=92  (local.get $p)) (local.get $h3))))
                (local.set $a6 (f32x4.add (local.get $a6) (f32x4.mul (v128.load offset=108 (local.get $p)) (local.get $h3))))
                (local.set $a7 (f32x4.add (local.get $a7) (f32x4.mul (v128.load offset=124 (local.get $p)) (local.get $h3))))

                (local.set $p (i32.add (local.get $p) (i32.const 16)))
                (local.set $k (i32.add (local.get $k) (i32.const 4)))
                (br $loop_k4)
              )
            )

            ;; Remainder taps (tapLen % 4)
            (block $done_krem
              (loop $loop_krem
                (br_if $done_krem (i32.ge_u (local.get $k) (local.get $tapLen)))
                (local.set $tpCur (i32.sub (local.get $tpCur) (i32.const 4)))
                (local.set $h0 (v128.load32_splat (local.get $tpCur)))

                (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load offset=0   (local.get $p)) (local.get $h0))))
                (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (v128.load offset=16  (local.get $p)) (local.get $h0))))
                (local.set $a2 (f32x4.add (local.get $a2) (f32x4.mul (v128.load offset=32  (local.get $p)) (local.get $h0))))
                (local.set $a3 (f32x4.add (local.get $a3) (f32x4.mul (v128.load offset=48  (local.get $p)) (local.get $h0))))
                (local.set $a4 (f32x4.add (local.get $a4) (f32x4.mul (v128.load offset=64  (local.get $p)) (local.get $h0))))
                (local.set $a5 (f32x4.add (local.get $a5) (f32x4.mul (v128.load offset=80  (local.get $p)) (local.get $h0))))
                (local.set $a6 (f32x4.add (local.get $a6) (f32x4.mul (v128.load offset=96  (local.get $p)) (local.get $h0))))
                (local.set $a7 (f32x4.add (local.get $a7) (f32x4.mul (v128.load offset=112 (local.get $p)) (local.get $h0))))

                (local.set $p (i32.add (local.get $p) (i32.const 4)))
                (local.set $k (i32.add (local.get $k) (i32.const 1)))
                (br $loop_krem)
              )
            )

            (v128.store offset=0   (local.get $outP) (local.get $a0))
            (v128.store offset=16  (local.get $outP) (local.get $a1))
            (v128.store offset=32  (local.get $outP) (local.get $a2))
            (v128.store offset=48  (local.get $outP) (local.get $a3))
            (v128.store offset=64  (local.get $outP) (local.get $a4))
            (v128.store offset=80  (local.get $outP) (local.get $a5))
            (v128.store offset=96  (local.get $outP) (local.get $a6))
            (v128.store offset=112 (local.get $outP) (local.get $a7))

            (local.set $outP (i32.add (local.get $outP) (i32.const 128)))
            (local.set $n (i32.add (local.get $n) (i32.const 32)))
            (br $loop_steady)
          )
        )
      )
    )

    ;; Tail boundary samples [n .. outLen)
    (call $fir_scalar_range
      (local.get $input) (local.get $taps) (local.get $output)
      (local.get $inLen) (local.get $tapLen)
      (local.get $n) (local.get $outLen)
    )
  )

  ;; Track A WAT ABI wrapper
  (func (export "fir_direct")
    (param $inPtr i32) (param $inLen i32)
    (param $tapPtr i32) (param $tapLen i32)
    (param $outPtr i32)
    (call $fir
      (local.get $inPtr) (local.get $tapPtr) (local.get $outPtr)
      (local.get $inLen) (local.get $tapLen)
    )
  )
)
