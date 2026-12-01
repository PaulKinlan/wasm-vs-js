;; audio_dsp_kernel_simd.wat - Track B handwritten Raw WAT SIMD128 kernel for audio-webaudio-effects-v1
;; 1. Packs Left and Right channels into lanes 0..1 of f32x4 so the biquad IIR,
;;    envelope follower, and soft-knee compressor run stereo in parallel using
;;    branchless v128.bitselect with a v128.any_true fast skip below knee.
;; 2. Replaces scalar circular-buffer 16-tap FIR with a fully unrolled 4-wide
;;    stereo SIMD128 FIR using positive constant offsets over an L1-hot block
;;    buffer, normalizing -0.0f via +0.0f and writing directly to OUTPUT_OFFSET.
;; 3. Streams 4 stereo frames per sub-block inside each 128-frame block so SIMD
;;    FP DSP overlaps out-of-order with the serial FNV-1a hash chain.
;; Strict IEEE-754 f32 order: 0 ULP, bit-identical digest 0xc4a95b57 (3299433303).
(module
  (memory (export "memory") 56)

  ;; Memory layout:
  ;;   STEREO_IN_OFFSET  = 65536   (48000 * 2 * 4 = 384000 B)
  ;;   BLOCK_COMP_OFFSET = 524288  ((15 + 128 + 16) * 2 * 4 = 1272 B)
  ;;   OUTPUT_OFFSET     = 2097152 (48015 * 2 * 4 = 384120 B)
  ;;   RES_OFFSET        = 3145728 (5 * 4 = 20 B)

  (func $fnv_u32 (param $fnv i32) (param $w i32) (result i32)
    (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (local.get $w) (i32.const 255))) (i32.const 0x01000193)))
    (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (i32.shr_u (local.get $w) (i32.const 8)) (i32.const 255))) (i32.const 0x01000193)))
    (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (i32.shr_u (local.get $w) (i32.const 16)) (i32.const 255))) (i32.const 0x01000193)))
    (i32.mul (i32.xor (local.get $fnv) (i32.shr_u (local.get $w) (i32.const 24))) (i32.const 0x01000193))
  )

  (func (export "audio_dsp") (result i32)
    (local $p i32) (local $pEnd i32)
    (local $offset i32) (local $i i32) (local $s i32)
    (local $inP i32) (local $outP i32) (local $compP i32) (local $bp i32)
    (local $blocks i32) (local $carries i32) (local $fnv i32) (local $w i32)
    (local $tail i32)

    ;; Constants
    (local $vzero v128) (local $vONE v128)
    (local $vB0 v128) (local $vB1 v128) (local $vB2 v128) (local $vA1 v128) (local $vA2 v128)
    (local $vATTACK v128) (local $vRELEASE v128) (local $v1_ATTACK v128) (local $v1_RELEASE v128)
    (local $vTHRESH v128) (local $vLOW v128) (local $vHIGH v128) (local $vKNEE v128) (local $vRATIO v128)
    (local $h0 v128) (local $h1 v128) (local $h2 v128) (local $h3 v128)
    (local $h4 v128) (local $h5 v128) (local $h6 v128) (local $h7 v128)
    (local $h8 v128) (local $h9 v128) (local $h10 v128) (local $h11 v128)
    (local $h12 v128) (local $h13 v128) (local $h14 v128) (local $h15 v128)

    ;; Filter & compressor state
    (local $z1 v128) (local $z2 v128) (local $env v128)
    (local $sample v128) (local $filtered v128) (local $mag v128)
    (local $atkMask v128) (local $gtLow v128) (local $compOut v128)
    (local $over v128) (local $target v128) (local $t v128) (local $eff v128) (local $num v128) (local $gain v128)
    (local $a0 v128) (local $a1 v128) (local $vFill v128)

    ;; Zero result counters
    (i32.store offset=3145728 (i32.const 0) (i32.const 0))
    (i32.store offset=3145732 (i32.const 0) (i32.const 0))
    (i32.store offset=3145736 (i32.const 0) (i32.const 0))
    (i32.store offset=3145740 (i32.const 0) (i32.const 0))

    ;; 1. Generate 48,000-frame interleaved stereo fixture at 65536 using 4x unrolled v128.store
    ;; Segment 1: frames [0..12000) -> 96000 bytes [65536..161536)
    (local.set $vFill (v128.const f32x4 0.10000000149011612 -0.07500000298023224 0.10000000149011612 -0.07500000298023224))
    (local.set $p (i32.const 65536))
    (local.set $pEnd (i32.const 161536))
    (block $f1_done
      (loop $f1_loop
        (br_if $f1_done (i32.ge_u (local.get $p) (local.get $pEnd)))
        (v128.store offset=0  (local.get $p) (local.get $vFill))
        (v128.store offset=16 (local.get $p) (local.get $vFill))
        (v128.store offset=32 (local.get $p) (local.get $vFill))
        (v128.store offset=48 (local.get $p) (local.get $vFill))
        (local.set $p (i32.add (local.get $p) (i32.const 64)))
        (br $f1_loop)
      )
    )
    ;; Frame 0 impulse
    (f32.store offset=65536 (i32.const 0) (f32.const 1.0))
    (f32.store offset=65540 (i32.const 0) (f32.const -0.75))

    ;; Segment 2: frames [12000..24000) -> [161536..257536)
    (local.set $vFill (v128.const f32x4 0.25 -0.1875 0.25 -0.1875))
    (local.set $pEnd (i32.const 257536))
    (block $f2_done
      (loop $f2_loop
        (br_if $f2_done (i32.ge_u (local.get $p) (local.get $pEnd)))
        (v128.store offset=0  (local.get $p) (local.get $vFill))
        (v128.store offset=16 (local.get $p) (local.get $vFill))
        (v128.store offset=32 (local.get $p) (local.get $vFill))
        (v128.store offset=48 (local.get $p) (local.get $vFill))
        (local.set $p (i32.add (local.get $p) (i32.const 64)))
        (br $f2_loop)
      )
    )

    ;; Segment 3: frames [24000..36000) -> [257536..353536)
    (local.set $vFill (v128.const f32x4 0.30000001192092896 -0.22499999403953552 0.30000001192092896 -0.22499999403953552))
    (local.set $pEnd (i32.const 353536))
    (block $f3_done
      (loop $f3_loop
        (br_if $f3_done (i32.ge_u (local.get $p) (local.get $pEnd)))
        (v128.store offset=0  (local.get $p) (local.get $vFill))
        (v128.store offset=16 (local.get $p) (local.get $vFill))
        (v128.store offset=32 (local.get $p) (local.get $vFill))
        (v128.store offset=48 (local.get $p) (local.get $vFill))
        (local.set $p (i32.add (local.get $p) (i32.const 64)))
        (br $f3_loop)
      )
    )

    ;; Segment 4: frames [36000..48000) -> [353536..449536)
    (local.set $vFill (v128.const f32x4 -0.20000000298023224 0.15000000596046448 -0.20000000298023224 0.15000000596046448))
    (local.set $pEnd (i32.const 449536))
    (block $f4_done
      (loop $f4_loop
        (br_if $f4_done (i32.ge_u (local.get $p) (local.get $pEnd)))
        (v128.store offset=0  (local.get $p) (local.get $vFill))
        (v128.store offset=16 (local.get $p) (local.get $vFill))
        (v128.store offset=32 (local.get $p) (local.get $vFill))
        (v128.store offset=48 (local.get $p) (local.get $vFill))
        (local.set $p (i32.add (local.get $p) (i32.const 64)))
        (br $f4_loop)
      )
    )

    ;; Zero initial 15 stereo frames (+2 pad) in block_comp at 524288 (128 bytes)
    (local.set $vzero (v128.const f32x4 0.0 0.0 0.0 0.0))
    (memory.fill (i32.const 524288) (i32.const 0) (i32.const 128))

    ;; Hoist DSP constants into v128 registers (computed via strict f32 ops)
    (local.set $vONE     (v128.const f32x4 1.0 1.0 1.0 1.0))
    (local.set $vB0      (f32x4.splat (f32.const 0.206572083826147)))
    (local.set $vB1      (f32x4.splat (f32.const 0.413144167652294)))
    (local.set $vB2      (f32x4.splat (f32.const 0.206572083826147)))
    (local.set $vA1      (f32x4.splat (f32.const -0.369527377351241)))
    (local.set $vA2      (f32x4.splat (f32.const 0.195815712655833)))
    (local.set $vATTACK  (f32x4.splat (f32.const 0.9)))
    (local.set $vRELEASE (f32x4.splat (f32.const 0.9995)))
    (local.set $v1_ATTACK  (f32x4.sub (local.get $vONE) (local.get $vATTACK)))
    (local.set $v1_RELEASE (f32x4.sub (local.get $vONE) (local.get $vRELEASE)))
    (local.set $vTHRESH  (f32x4.splat (f32.const 0.25)))
    (local.set $vKNEE    (f32x4.splat (f32.const 0.1)))
    (local.set $vLOW     (f32x4.sub (local.get $vTHRESH) (f32x4.mul (local.get $vKNEE) (v128.const f32x4 0.5 0.5 0.5 0.5))))
    (local.set $vHIGH    (f32x4.add (local.get $vTHRESH) (f32x4.mul (local.get $vKNEE) (v128.const f32x4 0.5 0.5 0.5 0.5))))
    (local.set $vRATIO   (f32x4.splat (f32.const 0.25)))

    ;; 16-tap FIR impulse response splatted into registers
    (local.set $h0  (f32x4.splat (f32.const  0.625)))
    (local.set $h1  (f32x4.splat (f32.const -0.1875)))
    (local.set $h2  (f32x4.splat (f32.const  0.140625)))
    (local.set $h3  (f32x4.splat (f32.const  0.10546875)))
    (local.set $h4  (f32x4.splat (f32.const -0.0791015625)))
    (local.set $h5  (f32x4.splat (f32.const  0.059326171875)))
    (local.set $h6  (f32x4.splat (f32.const -0.04449462890625)))
    (local.set $h7  (f32x4.splat (f32.const  0.0333709716796875)))
    (local.set $h8  (f32x4.splat (f32.const -0.025028228759765625)))
    (local.set $h9  (f32x4.splat (f32.const  0.01877117156982422)))
    (local.set $h10 (f32x4.splat (f32.const -0.014078378677368164)))
    (local.set $h11 (f32x4.splat (f32.const  0.010558784008026123)))
    (local.set $h12 (f32x4.splat (f32.const -0.007919088006019592)))
    (local.set $h13 (f32x4.splat (f32.const  0.005939316004514694)))
    (local.set $h14 (f32x4.splat (f32.const -0.004454487003386021)))
    (local.set $h15 (f32x4.splat (f32.const  0.0033408652525395155)))

    (local.set $z1 (local.get $vzero))
    (local.set $z2 (local.get $vzero))
    (local.set $env (local.get $vzero))
    (local.set $fnv (i32.const 0x811c9dc5))
    (local.set $blocks (i32.const 0))
    (local.set $carries (i32.const 0))

    ;; 2. Main block loop: 48000 / 128 = 375 blocks
    (local.set $inP (i32.const 65536))
    (local.set $outP (i32.const 2097152))
    (local.set $offset (i32.const 0))
    (block $blk_done
      (loop $blk_loop
        (br_if $blk_done (i32.ge_u (local.get $offset) (i32.const 48000)))

        (if (i32.gt_u (local.get $blocks) (i32.const 0))
          (then (local.set $carries (i32.add (local.get $carries) (i32.const 2))))
        )
        (local.set $blocks (i32.add (local.get $blocks) (i32.const 2)))

        ;; Process 128 frames in 32 sub-blocks of 4 stereo frames
        ;; bp tracks block_comp + i*8 = (base - 15*8) so all 16 FIR taps have positive offsets 0..136
        (local.set $bp (i32.const 524288))
        (local.set $compP (i32.const 524408)) ;; 524288 + 15*8
        (local.set $i (i32.const 0))
        (block $sub_done
          (loop $sub_loop
            (br_if $sub_done (i32.ge_u (local.get $i) (i32.const 128)))

            ;; 4 stereo frames of biquad + envelope + soft-knee compressor
            (local.set $s (i32.const 0))
            (block $s_done
              (loop $s_loop
                (br_if $s_done (i32.ge_u (local.get $s) (i32.const 4)))

                (local.set $sample (v128.load64_zero (local.get $inP)))
                (local.set $filtered (f32x4.add (f32x4.mul (local.get $vB0) (local.get $sample)) (local.get $z1)))
                (local.set $z1
                  (f32x4.add
                    (f32x4.sub
                      (f32x4.mul (local.get $vB1) (local.get $sample))
                      (f32x4.mul (local.get $vA1) (local.get $filtered))
                    )
                    (local.get $z2)
                  )
                )
                (local.set $z2
                  (f32x4.sub
                    (f32x4.mul (local.get $vB2) (local.get $sample))
                    (f32x4.mul (local.get $vA2) (local.get $filtered))
                  )
                )

                (local.set $mag (f32x4.abs (local.get $filtered)))
                (local.set $atkMask (f32x4.gt (local.get $mag) (local.get $env)))
                (local.set $env
                  (f32x4.add
                    (f32x4.mul (v128.bitselect (local.get $vATTACK) (local.get $vRELEASE) (local.get $atkMask)) (local.get $env))
                    (f32x4.mul (v128.bitselect (local.get $v1_ATTACK) (local.get $v1_RELEASE) (local.get $atkMask)) (local.get $mag))
                  )
                )

                (local.set $gtLow (f32x4.gt (local.get $env) (local.get $vLOW)))
                (local.set $compOut (local.get $filtered))
                (if (v128.any_true (local.get $gtLow))
                  (then
                    (local.set $over (f32x4.sub (local.get $env) (local.get $vTHRESH)))
                    (local.set $target (f32x4.add (local.get $vTHRESH) (f32x4.mul (local.get $over) (local.get $vRATIO))))
                    (local.set $t (f32x4.div (f32x4.sub (local.get $env) (local.get $vLOW)) (local.get $vKNEE)))
                    (local.set $eff
                      (f32x4.add
                        (local.get $env)
                        (f32x4.mul (f32x4.mul (local.get $t) (local.get $t)) (f32x4.sub (local.get $target) (local.get $env)))
                      )
                    )
                    (local.set $num (v128.bitselect (local.get $target) (local.get $eff) (f32x4.ge (local.get $env) (local.get $vHIGH))))
                    (local.set $gain (v128.bitselect (f32x4.div (local.get $num) (local.get $env)) (local.get $vONE) (local.get $gtLow)))
                    (local.set $compOut (f32x4.mul (local.get $filtered) (local.get $gain)))
                  )
                )

                (v128.store64_lane 0 (local.get $compP) (local.get $compOut))
                (local.set $inP (i32.add (local.get $inP) (i32.const 8)))
                (local.set $compP (i32.add (local.get $compP) (i32.const 8)))
                (local.set $s (i32.add (local.get $s) (i32.const 1)))
                (br $s_loop)
              )
            )

            ;; Fully unrolled 16-tap stereo FIR for 4 stereo frames (a0 = frames 0..1, a1 = frames 2..3)
            ;; Strict tap order t = 0..15 (offsets 120 down to 0 by 8)
            (local.set $a0 (f32x4.add (local.get $vzero) (f32x4.mul (v128.load offset=120 (local.get $bp)) (local.get $h0))))
            (local.set $a1 (f32x4.add (local.get $vzero) (f32x4.mul (v128.load offset=136 (local.get $bp)) (local.get $h0))))
            (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load offset=112 (local.get $bp)) (local.get $h1))))
            (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (v128.load offset=128 (local.get $bp)) (local.get $h1))))
            (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load offset=104 (local.get $bp)) (local.get $h2))))
            (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (v128.load offset=120 (local.get $bp)) (local.get $h2))))
            (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load offset=96  (local.get $bp)) (local.get $h3))))
            (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (v128.load offset=112 (local.get $bp)) (local.get $h3))))
            (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load offset=88  (local.get $bp)) (local.get $h4))))
            (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (v128.load offset=104 (local.get $bp)) (local.get $h4))))
            (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load offset=80  (local.get $bp)) (local.get $h5))))
            (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (v128.load offset=96  (local.get $bp)) (local.get $h5))))
            (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load offset=72  (local.get $bp)) (local.get $h6))))
            (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (v128.load offset=88  (local.get $bp)) (local.get $h6))))
            (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load offset=64  (local.get $bp)) (local.get $h7))))
            (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (v128.load offset=80  (local.get $bp)) (local.get $h7))))
            (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load offset=56  (local.get $bp)) (local.get $h8))))
            (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (v128.load offset=72  (local.get $bp)) (local.get $h8))))
            (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load offset=48  (local.get $bp)) (local.get $h9))))
            (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (v128.load offset=64  (local.get $bp)) (local.get $h9))))
            (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load offset=40  (local.get $bp)) (local.get $h10))))
            (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (v128.load offset=56  (local.get $bp)) (local.get $h10))))
            (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load offset=32  (local.get $bp)) (local.get $h11))))
            (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (v128.load offset=48  (local.get $bp)) (local.get $h11))))
            (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load offset=24  (local.get $bp)) (local.get $h12))))
            (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (v128.load offset=40  (local.get $bp)) (local.get $h12))))
            (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load offset=16  (local.get $bp)) (local.get $h13))))
            (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (v128.load offset=32  (local.get $bp)) (local.get $h13))))
            (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load offset=8   (local.get $bp)) (local.get $h14))))
            (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (v128.load offset=24  (local.get $bp)) (local.get $h14))))
            (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load offset=0   (local.get $bp)) (local.get $h15))))
            (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (v128.load offset=16  (local.get $bp)) (local.get $h15))))

            ;; Normalize -0.0f -> +0.0f
            (local.set $a0 (f32x4.add (local.get $a0) (local.get $vzero)))
            (local.set $a1 (f32x4.add (local.get $a1) (local.get $vzero)))

            (v128.store offset=0  (local.get $outP) (local.get $a0))
            (v128.store offset=16 (local.get $outP) (local.get $a1))

            ;; FNV-1a over 8 floats (32 bytes) inlined directly from registers
            (local.set $w (i32x4.extract_lane 0 (local.get $a0)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (local.get $w) (i32.const 255))) (i32.const 0x01000193)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (i32.shr_u (local.get $w) (i32.const 8)) (i32.const 255))) (i32.const 0x01000193)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (i32.shr_u (local.get $w) (i32.const 16)) (i32.const 255))) (i32.const 0x01000193)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.shr_u (local.get $w) (i32.const 24))) (i32.const 0x01000193)))

            (local.set $w (i32x4.extract_lane 1 (local.get $a0)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (local.get $w) (i32.const 255))) (i32.const 0x01000193)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (i32.shr_u (local.get $w) (i32.const 8)) (i32.const 255))) (i32.const 0x01000193)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (i32.shr_u (local.get $w) (i32.const 16)) (i32.const 255))) (i32.const 0x01000193)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.shr_u (local.get $w) (i32.const 24))) (i32.const 0x01000193)))

            (local.set $w (i32x4.extract_lane 2 (local.get $a0)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (local.get $w) (i32.const 255))) (i32.const 0x01000193)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (i32.shr_u (local.get $w) (i32.const 8)) (i32.const 255))) (i32.const 0x01000193)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (i32.shr_u (local.get $w) (i32.const 16)) (i32.const 255))) (i32.const 0x01000193)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.shr_u (local.get $w) (i32.const 24))) (i32.const 0x01000193)))

            (local.set $w (i32x4.extract_lane 3 (local.get $a0)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (local.get $w) (i32.const 255))) (i32.const 0x01000193)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (i32.shr_u (local.get $w) (i32.const 8)) (i32.const 255))) (i32.const 0x01000193)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (i32.shr_u (local.get $w) (i32.const 16)) (i32.const 255))) (i32.const 0x01000193)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.shr_u (local.get $w) (i32.const 24))) (i32.const 0x01000193)))

            (local.set $w (i32x4.extract_lane 0 (local.get $a1)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (local.get $w) (i32.const 255))) (i32.const 0x01000193)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (i32.shr_u (local.get $w) (i32.const 8)) (i32.const 255))) (i32.const 0x01000193)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (i32.shr_u (local.get $w) (i32.const 16)) (i32.const 255))) (i32.const 0x01000193)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.shr_u (local.get $w) (i32.const 24))) (i32.const 0x01000193)))

            (local.set $w (i32x4.extract_lane 1 (local.get $a1)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (local.get $w) (i32.const 255))) (i32.const 0x01000193)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (i32.shr_u (local.get $w) (i32.const 8)) (i32.const 255))) (i32.const 0x01000193)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (i32.shr_u (local.get $w) (i32.const 16)) (i32.const 255))) (i32.const 0x01000193)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.shr_u (local.get $w) (i32.const 24))) (i32.const 0x01000193)))

            (local.set $w (i32x4.extract_lane 2 (local.get $a1)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (local.get $w) (i32.const 255))) (i32.const 0x01000193)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (i32.shr_u (local.get $w) (i32.const 8)) (i32.const 255))) (i32.const 0x01000193)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (i32.shr_u (local.get $w) (i32.const 16)) (i32.const 255))) (i32.const 0x01000193)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.shr_u (local.get $w) (i32.const 24))) (i32.const 0x01000193)))

            (local.set $w (i32x4.extract_lane 3 (local.get $a1)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (local.get $w) (i32.const 255))) (i32.const 0x01000193)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (i32.shr_u (local.get $w) (i32.const 8)) (i32.const 255))) (i32.const 0x01000193)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.and (i32.shr_u (local.get $w) (i32.const 16)) (i32.const 255))) (i32.const 0x01000193)))
            (local.set $fnv (i32.mul (i32.xor (local.get $fnv) (i32.shr_u (local.get $w) (i32.const 24))) (i32.const 0x01000193)))

            (local.set $bp (i32.add (local.get $bp) (i32.const 32)))
            (local.set $outP (i32.add (local.get $outP) (i32.const 32)))
            (local.set $i (i32.add (local.get $i) (i32.const 4)))
            (br $sub_loop)
          )
        )

        ;; Carry last 15 stereo frames (120 bytes) from block_comp + 1024 to block_comp
        (v128.store offset=0   (i32.const 524288) (v128.load offset=1024 (i32.const 524288)))
        (v128.store offset=16  (i32.const 524288) (v128.load offset=1040 (i32.const 524288)))
        (v128.store offset=32  (i32.const 524288) (v128.load offset=1056 (i32.const 524288)))
        (v128.store offset=48  (i32.const 524288) (v128.load offset=1072 (i32.const 524288)))
        (v128.store offset=64  (i32.const 524288) (v128.load offset=1088 (i32.const 524288)))
        (v128.store offset=80  (i32.const 524288) (v128.load offset=1104 (i32.const 524288)))
        (v128.store offset=96  (i32.const 524288) (v128.load offset=1120 (i32.const 524288)))
        (v128.store64_lane offset=112 0 (i32.const 524288) (v128.load64_zero offset=1136 (i32.const 524288)))

        (local.set $offset (i32.add (local.get $offset) (i32.const 128)))
        (br $blk_loop)
      )
    )

    ;; 3. Flush 15-frame FIR tail (zero block_comp + 120..248)
    (memory.fill (i32.const 524408) (i32.const 0) (i32.const 128))
    (local.set $bp (i32.const 524288))
    (local.set $tail (i32.const 0))
    (block $tail_done
      (loop $tail_loop
        (br_if $tail_done (i32.ge_u (local.get $tail) (i32.const 15)))
        (local.set $a0 (f32x4.add (local.get $vzero) (f32x4.mul (v128.load64_zero offset=120 (local.get $bp)) (local.get $h0))))
        (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load64_zero offset=112 (local.get $bp)) (local.get $h1))))
        (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load64_zero offset=104 (local.get $bp)) (local.get $h2))))
        (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load64_zero offset=96  (local.get $bp)) (local.get $h3))))
        (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load64_zero offset=88  (local.get $bp)) (local.get $h4))))
        (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load64_zero offset=80  (local.get $bp)) (local.get $h5))))
        (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load64_zero offset=72  (local.get $bp)) (local.get $h6))))
        (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load64_zero offset=64  (local.get $bp)) (local.get $h7))))
        (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load64_zero offset=56  (local.get $bp)) (local.get $h8))))
        (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load64_zero offset=48  (local.get $bp)) (local.get $h9))))
        (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load64_zero offset=40  (local.get $bp)) (local.get $h10))))
        (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load64_zero offset=32  (local.get $bp)) (local.get $h11))))
        (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load64_zero offset=24  (local.get $bp)) (local.get $h12))))
        (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load64_zero offset=16  (local.get $bp)) (local.get $h13))))
        (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load64_zero offset=8   (local.get $bp)) (local.get $h14))))
        (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load64_zero offset=0   (local.get $bp)) (local.get $h15))))
        (local.set $a0 (f32x4.add (local.get $a0) (local.get $vzero)))
        (v128.store64_lane 0 (local.get $outP) (local.get $a0))
        (local.set $fnv (call $fnv_u32 (local.get $fnv) (i32x4.extract_lane 0 (local.get $a0))))
        (local.set $fnv (call $fnv_u32 (local.get $fnv) (i32x4.extract_lane 1 (local.get $a0))))
        (local.set $bp (i32.add (local.get $bp) (i32.const 8)))
        (local.set $outP (i32.add (local.get $outP) (i32.const 8)))
        (local.set $tail (i32.add (local.get $tail) (i32.const 1)))
        (br $tail_loop)
      )
    )

    ;; Store result metadata at RES_OFFSET = 3145728
    (i32.store offset=3145728 (i32.const 0) (local.get $blocks))
    (i32.store offset=3145732 (i32.const 0) (local.get $carries))
    (i32.store offset=3145736 (i32.const 0) (i32.const 2))
    (i32.store offset=3145740 (i32.const 0) (i32.const 30))
    (i32.store offset=3145744 (i32.const 0) (local.get $fnv))
    (local.get $fnv)
  )
)
