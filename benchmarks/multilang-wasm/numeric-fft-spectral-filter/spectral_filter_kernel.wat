;; Radix-2 f32 FFT Spectral Filter pipeline — Raw WAT
;;
;; Bit-identical mirror of spectral_filter_kernel.c and
;; benchmarks/base/numeric-fft-spectral-filter/workload.js.
;;
;; Memory layout (28 pages = 1,835,008 bytes):
;;   SIGNAL_OFF  = 0         (f32[65536]  = 262,144 B)
;;   WINDOW_OFF  = 262144    (f32[65536]  = 262,144 B)
;;   TWIDDLE_OFF = 524288    (f32[131072] = 524,288 B)
;;   GAIN_OFF    = 1048576   (f32[65536]  = 262,144 B)
;;   DATA_OFF    = 1310720   (f32[131072] = 524,288 B)

(module
  (memory (export "memory") 28)

  (func $fft (param $ptr i32) (param $n i32) (param $twPtr i32)
    (local $i i32) (local $j i32) (local $bit i32)
    (local $len i32) (local $half i32) (local $twStart i32) (local $tw i32)
    (local $left i32) (local $right i32)
    (local $er f32) (local $ei f32) (local $or f32) (local $oi f32)
    (local $tr f32) (local $ti f32) (local $wc f32) (local $ws f32)

    (local.set $i (i32.const 1))
    (local.set $j (i32.const 0))
    (block $reverseDone
      (loop $reverse
        (br_if $reverseDone (i32.ge_u (local.get $i) (local.get $n)))
        (local.set $bit (i32.shr_u (local.get $n) (i32.const 1)))
        (block $carryDone
          (loop $carry
            (br_if $carryDone (i32.eqz (i32.and (local.get $j) (local.get $bit))))
            (local.set $j (i32.xor (local.get $j) (local.get $bit)))
            (local.set $bit (i32.shr_u (local.get $bit) (i32.const 1)))
            (br $carry)
          )
        )
        (local.set $j (i32.xor (local.get $j) (local.get $bit)))
        (if (i32.lt_u (local.get $i) (local.get $j))
          (then
            (local.set $left (i32.add (local.get $ptr) (i32.shl (local.get $i) (i32.const 3))))
            (local.set $right (i32.add (local.get $ptr) (i32.shl (local.get $j) (i32.const 3))))
            (local.set $er (f32.load (local.get $left)))
            (f32.store (local.get $left) (f32.load (local.get $right)))
            (f32.store (local.get $right) (local.get $er))
            (local.set $er (f32.load offset=4 (local.get $left)))
            (f32.store offset=4 (local.get $left) (f32.load offset=4 (local.get $right)))
            (f32.store offset=4 (local.get $right) (local.get $er))
          )
        )
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $reverse)
      )
    )

    (local.set $len (i32.const 2))
    (local.set $twStart (local.get $twPtr))
    (block $stagesDone
      (loop $stages
        (br_if $stagesDone (i32.gt_u (local.get $len) (local.get $n)))
        (local.set $half (i32.shr_u (local.get $len) (i32.const 1)))
        (local.set $i (i32.const 0))
        (block $groupsDone
          (loop $groups
            (br_if $groupsDone (i32.ge_u (local.get $i) (local.get $n)))
            (local.set $tw (local.get $twStart))
            (local.set $j (i32.const 0))
            (block $butterfliesDone
              (loop $butterflies
                (br_if $butterfliesDone (i32.ge_u (local.get $j) (local.get $half)))
                (local.set $wc (f32.load (local.get $tw)))
                (local.set $ws (f32.load offset=4 (local.get $tw)))
                (local.set $tw (i32.add (local.get $tw) (i32.const 8)))
                (local.set $left
                  (i32.add (local.get $ptr) (i32.shl (i32.add (local.get $i) (local.get $j)) (i32.const 3)))
                )
                (local.set $right
                  (i32.add (local.get $left) (i32.shl (local.get $half) (i32.const 3)))
                )
                (local.set $er (f32.load (local.get $left)))
                (local.set $ei (f32.load offset=4 (local.get $left)))
                (local.set $or (f32.load (local.get $right)))
                (local.set $oi (f32.load offset=4 (local.get $right)))
                (local.set $tr
                  (f32.sub (f32.mul (local.get $wc) (local.get $or)) (f32.mul (local.get $ws) (local.get $oi)))
                )
                (local.set $ti
                  (f32.add (f32.mul (local.get $wc) (local.get $oi)) (f32.mul (local.get $ws) (local.get $or)))
                )
                (f32.store (local.get $left) (f32.add (local.get $er) (local.get $tr)))
                (f32.store offset=4 (local.get $left) (f32.add (local.get $ei) (local.get $ti)))
                (f32.store (local.get $right) (f32.sub (local.get $er) (local.get $tr)))
                (f32.store offset=4 (local.get $right) (f32.sub (local.get $ei) (local.get $ti)))
                (local.set $j (i32.add (local.get $j) (i32.const 1)))
                (br $butterflies)
              )
            )
            (local.set $i (i32.add (local.get $i) (local.get $len)))
            (br $groups)
          )
        )
        (local.set $twStart (i32.add (local.get $twStart) (i32.shl (local.get $half) (i32.const 3))))
        (local.set $len (i32.shl (local.get $len) (i32.const 1)))
        (br $stages)
      )
    )
  )

  (func (export "get_signal_ptr") (result i32) (i32.const 0))
  (func (export "get_window_ptr") (result i32) (i32.const 262144))
  (func (export "get_twiddle_ptr") (result i32) (i32.const 524288))
  (func (export "get_gain_ptr") (result i32) (i32.const 1048576))
  (func (export "get_data_ptr") (result i32) (i32.const 1310720))

  (func (export "spectral_filter") (param $n i32) (result i32)
    (local $i i32) (local $fOff i32) (local $dOff i32)
    (local $g f32) (local $scale f32)

    (if (i32.or
          (i32.or (i32.lt_u (local.get $n) (i32.const 2)) (i32.gt_u (local.get $n) (i32.const 65536)))
          (i32.ne (i32.and (local.get $n) (i32.sub (local.get $n) (i32.const 1))) (i32.const 0))
        )
      (then (return (i32.const 0)))
    )

    ;; 1. Hann window
    (local.set $i (i32.const 0))
    (block $winDone
      (loop $winLoop
        (br_if $winDone (i32.ge_u (local.get $i) (local.get $n)))
        (local.set $fOff (i32.shl (local.get $i) (i32.const 2)))
        (local.set $dOff (i32.add (i32.const 1310720) (i32.shl (local.get $i) (i32.const 3))))
        (f32.store (local.get $dOff)
          (f32.mul (f32.load (local.get $fOff)) (f32.load (i32.add (i32.const 262144) (local.get $fOff))))
        )
        (f32.store offset=4 (local.get $dOff) (f32.const 0))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $winLoop)
      )
    )

    ;; 2. Forward FFT
    (call $fft (i32.const 1310720) (local.get $n) (i32.const 524288))

    ;; 3. Per-bin gain + conjugate
    (local.set $i (i32.const 0))
    (block $filtDone
      (loop $filtLoop
        (br_if $filtDone (i32.ge_u (local.get $i) (local.get $n)))
        (local.set $dOff (i32.add (i32.const 1310720) (i32.shl (local.get $i) (i32.const 3))))
        (local.set $g (f32.load (i32.add (i32.const 1048576) (i32.shl (local.get $i) (i32.const 2)))))
        (f32.store (local.get $dOff) (f32.mul (f32.load (local.get $dOff)) (local.get $g)))
        (f32.store offset=4 (local.get $dOff)
          (f32.neg (f32.mul (f32.load offset=4 (local.get $dOff)) (local.get $g)))
        )
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $filtLoop)
      )
    )

    ;; 4. Inverse FFT (via forward FFT of conjugated spectrum)
    (call $fft (i32.const 1310720) (local.get $n) (i32.const 524288))

    ;; 5. Conjugate + 1/N scale
    (local.set $scale (f32.div (f32.const 1) (f32.convert_i32_u (local.get $n))))
    (local.set $i (i32.const 0))
    (block $scDone
      (loop $scLoop
        (br_if $scDone (i32.ge_u (local.get $i) (local.get $n)))
        (local.set $dOff (i32.add (i32.const 1310720) (i32.shl (local.get $i) (i32.const 3))))
        (f32.store (local.get $dOff) (f32.mul (f32.load (local.get $dOff)) (local.get $scale)))
        (f32.store offset=4 (local.get $dOff)
          (f32.mul (f32.neg (f32.load offset=4 (local.get $dOff))) (local.get $scale))
        )
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $scLoop)
      )
    )

    (i32.shl (local.get $n) (i32.const 1))
  )
)
