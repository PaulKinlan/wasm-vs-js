;; stft_simd.wat - Track B handwritten Raw WAT SIMD128 kernel for audio-stft
;; 1. Precomputes bit-reversed 8-sample index bases (cached across calls),
;;    pre-permutes the window into contiguous SIMD quads, and deinterleaves
;;    twiddles into SoA layout in high memory [0xFF0000..0x1000000).
;; 2. Fuses windowing + bit-reversal + stages 1..3 (half_len = 1, 2, 4) into
;;    Pass 1 using SoA scratch and v128.load32_lane gathers.
;; 3. Fuses intermediate stages (s=8,16 with hoisted twiddles; general radix-4)
;;    and fuses the final radix-8/4/2 stage with interleaved v128 stores directly
;;    into spectrogram (4 total passes for N=1024, 0 ULP, bit-identical).
;; Supports both runner linear ABI and Track A WAT ABI transparently.
(module
  (memory (export "memory") 256)

  ;; High-memory table layout (top 64 KiB of 16 MiB, well above workload buffers):
  ;;   BITREV8_BASE = 16711680 (0xFF0000, 512 x u16 = 1024 B)
  ;;   TW_RE_BASE   = 16712704 (0xFF0400, 4096 x f32 = 16384 B)
  ;;   TW_IM_BASE   = 16729088 (0xFF4400, 4096 x f32 = 16384 B)
  ;;   WIN_BR_BASE  = 16745472 (0xFF8400, 4096 x f32 = 16384 B)
  (global $cached_n (mut i32) (i32.const 0))

  ;; Scalar fallback FFT for tiny/non-standard frame sizes
  (func $fft_scalar (param $ptr i32) (param $n i32) (param $twPtr i32)
    (local $i i32) (local $j i32) (local $bit i32)
    (local $len i32) (local $halfLen i32) (local $twIdx i32) (local $tw i32)
    (local $evenRe f32) (local $evenIm f32) (local $oddRe f32) (local $oddIm f32)
    (local $tRe f32) (local $tIm f32) (local $wCos f32) (local $wSin f32)
    (local $off1 i32) (local $off2 i32)

    (local.set $i (i32.const 1))
    (local.set $j (i32.const 0))
    (block $br_done
      (loop $br_loop
        (br_if $br_done (i32.ge_u (local.get $i) (local.get $n)))
        (local.set $bit (i32.shr_u (local.get $n) (i32.const 1)))
        (block $bit_done
          (loop $bit_loop
            (br_if $bit_done (i32.eqz (i32.and (local.get $j) (local.get $bit))))
            (local.set $j (i32.xor (local.get $j) (local.get $bit)))
            (local.set $bit (i32.shr_u (local.get $bit) (i32.const 1)))
            (br $bit_loop)
          )
        )
        (local.set $j (i32.xor (local.get $j) (local.get $bit)))
        (if (i32.lt_u (local.get $i) (local.get $j))
          (then
            (local.set $off1 (i32.add (local.get $ptr) (i32.shl (local.get $i) (i32.const 3))))
            (local.set $off2 (i32.add (local.get $ptr) (i32.shl (local.get $j) (i32.const 3))))
            (local.set $evenRe (f32.load (local.get $off1)))
            (f32.store (local.get $off1) (f32.load (local.get $off2)))
            (f32.store (local.get $off2) (local.get $evenRe))
            (local.set $evenIm (f32.load offset=4 (local.get $off1)))
            (f32.store offset=4 (local.get $off1) (f32.load offset=4 (local.get $off2)))
            (f32.store offset=4 (local.get $off2) (local.get $evenIm))
          )
        )
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $br_loop)
      )
    )

    (local.set $len (i32.const 2))
    (local.set $twIdx (local.get $twPtr))
    (block $stage_done
      (loop $stage_loop
        (br_if $stage_done (i32.gt_u (local.get $len) (local.get $n)))
        (local.set $halfLen (i32.shr_u (local.get $len) (i32.const 1)))
        (local.set $i (i32.const 0))
        (block $group_done
          (loop $group_loop
            (br_if $group_done (i32.ge_u (local.get $i) (local.get $n)))
            (local.set $tw (local.get $twIdx))
            (local.set $j (i32.const 0))
            (block $bfly_done
              (loop $bfly_loop
                (br_if $bfly_done (i32.ge_u (local.get $j) (local.get $halfLen)))
                (local.set $wCos (f32.load (local.get $tw)))
                (local.set $wSin (f32.load offset=4 (local.get $tw)))
                (local.set $tw (i32.add (local.get $tw) (i32.const 8)))
                (local.set $off1 (i32.add (local.get $ptr) (i32.shl (i32.add (local.get $i) (local.get $j)) (i32.const 3))))
                (local.set $off2 (i32.add (local.get $off1) (i32.shl (local.get $halfLen) (i32.const 3))))
                (local.set $evenRe (f32.load (local.get $off1)))
                (local.set $evenIm (f32.load offset=4 (local.get $off1)))
                (local.set $oddRe (f32.load (local.get $off2)))
                (local.set $oddIm (f32.load offset=4 (local.get $off2)))
                (local.set $tRe (f32.sub (f32.mul (local.get $wCos) (local.get $oddRe)) (f32.mul (local.get $wSin) (local.get $oddIm))))
                (local.set $tIm (f32.add (f32.mul (local.get $wCos) (local.get $oddIm)) (f32.mul (local.get $wSin) (local.get $oddRe))))
                (f32.store (local.get $off1) (f32.add (local.get $evenRe) (local.get $tRe)))
                (f32.store offset=4 (local.get $off1) (f32.add (local.get $evenIm) (local.get $tIm)))
                (f32.store (local.get $off2) (f32.sub (local.get $evenRe) (local.get $tRe)))
                (f32.store offset=4 (local.get $off2) (f32.sub (local.get $evenIm) (local.get $tIm)))
                (local.set $j (i32.add (local.get $j) (i32.const 1)))
                (br $bfly_loop)
              )
            )
            (local.set $i (i32.add (local.get $i) (local.get $len)))
            (br $group_loop)
          )
        )
        (local.set $twIdx (i32.add (local.get $twIdx) (i32.shl (local.get $halfLen) (i32.const 3))))
        (local.set $len (i32.shl (local.get $len) (i32.const 1)))
        (br $stage_loop)
      )
    )
  )

  ;; Prepare bitrev8_tab, win_br, tw_re, tw_im in high memory
  (func $prepare_tables (param $window i32) (param $twiddle i32) (param $n i32)
    (local $mCount i32) (local $shift i32) (local $tmp i32)
    (local $m i32) (local $x i32) (local $r i32) (local $b i32)
    (local $q1b i32) (local $q2b i32) (local $q3b i32) (local $q4b i32)
    (local $wp i32) (local $dst i32)
    (local $pairs i32) (local $p i32) (local $twp i32) (local $outOff i32)
    (local $va v128) (local $vb v128)

    (local.set $mCount (i32.shr_u (local.get $n) (i32.const 3)))

    ;; Recompute bitrev8_tab only when n changes
    (if (i32.ne (global.get $cached_n) (local.get $n))
      (then
        (local.set $shift (i32.const 0))
        (local.set $tmp (local.get $mCount))
        (block $sh_done
          (loop $sh_loop
            (br_if $sh_done (i32.le_u (local.get $tmp) (i32.const 1)))
            (local.set $shift (i32.add (local.get $shift) (i32.const 1)))
            (local.set $tmp (i32.shr_u (local.get $tmp) (i32.const 1)))
            (br $sh_loop)
          )
        )
        (local.set $m (i32.const 0))
        (block $br_done
          (loop $br_loop
            (br_if $br_done (i32.ge_u (local.get $m) (local.get $mCount)))
            (local.set $x (local.get $m))
            (local.set $r (i32.const 0))
            (local.set $b (i32.const 0))
            (block $b_done
              (loop $b_loop
                (br_if $b_done (i32.ge_u (local.get $b) (local.get $shift)))
                (local.set $r (i32.or (i32.shl (local.get $r) (i32.const 1)) (i32.and (local.get $x) (i32.const 1))))
                (local.set $x (i32.shr_u (local.get $x) (i32.const 1)))
                (local.set $b (i32.add (local.get $b) (i32.const 1)))
                (br $b_loop)
              )
            )
            (i32.store16 offset=16711680 (i32.shl (local.get $m) (i32.const 1)) (local.get $r))
            (local.set $m (i32.add (local.get $m) (i32.const 1)))
            (br $br_loop)
          )
        )
        (global.set $cached_n (local.get $n))
      )
    )

    ;; Pre-permute window into win_br at 16745472
    (local.set $q1b (i32.shr_u (local.get $n) (i32.const 1))) ;; (n >> 3) * 4
    (local.set $q2b (local.get $n))                           ;; (n >> 2) * 4
    (local.set $q3b (i32.add (local.get $q1b) (local.get $q2b)))
    (local.set $q4b (i32.shl (local.get $n) (i32.const 1)))   ;; (n >> 1) * 4

    (local.set $m (i32.const 0))
    (local.set $dst (i32.const 16745472))
    (block $w_done
      (loop $w_loop
        (br_if $w_done (i32.ge_u (local.get $m) (local.get $mCount)))
        (local.set $wp
          (i32.add
            (local.get $window)
            (i32.shl (i32.load16_u offset=16711680 (i32.shl (local.get $m) (i32.const 1))) (i32.const 2))
          )
        )
        (f32.store offset=0  (local.get $dst) (f32.load (local.get $wp)))
        (f32.store offset=4  (local.get $dst) (f32.load (i32.add (local.get $wp) (local.get $q2b))))
        (f32.store offset=8  (local.get $dst) (f32.load (i32.add (local.get $wp) (local.get $q1b))))
        (f32.store offset=12 (local.get $dst) (f32.load (i32.add (local.get $wp) (local.get $q3b))))
        (local.set $wp (i32.add (local.get $wp) (local.get $q4b)))
        (f32.store offset=16 (local.get $dst) (f32.load (local.get $wp)))
        (f32.store offset=20 (local.get $dst) (f32.load (i32.add (local.get $wp) (local.get $q2b))))
        (f32.store offset=24 (local.get $dst) (f32.load (i32.add (local.get $wp) (local.get $q1b))))
        (f32.store offset=28 (local.get $dst) (f32.load (i32.add (local.get $wp) (local.get $q3b))))
        (local.set $dst (i32.add (local.get $dst) (i32.const 32)))
        (local.set $m (i32.add (local.get $m) (i32.const 1)))
        (br $w_loop)
      )
    )

    ;; Deinterleave twiddle into tw_re (16712704) and tw_im (16729088) shifted by +1 slot (+4 bytes)
    (f32.store offset=16712708 (i32.const 0) (f32.load (local.get $twiddle)))
    (f32.store offset=16729092 (i32.const 0) (f32.load offset=4 (local.get $twiddle)))
    (local.set $pairs (i32.sub (local.get $n) (i32.const 1)))
    (local.set $p (i32.const 1))
    (local.set $twp (i32.add (local.get $twiddle) (i32.const 8)))
    (local.set $outOff (i32.const 8))
    (block $t4_done
      (loop $t4_loop
        (br_if $t4_done (i32.ge_u (i32.add (local.get $p) (i32.const 3)) (local.get $pairs)))
        (local.set $va (v128.load (local.get $twp)))
        (local.set $vb (v128.load offset=16 (local.get $twp)))
        (v128.store offset=16712704 (local.get $outOff)
          (i8x16.shuffle 0 1 2 3 8 9 10 11 16 17 18 19 24 25 26 27 (local.get $va) (local.get $vb)))
        (v128.store offset=16729088 (local.get $outOff)
          (i8x16.shuffle 4 5 6 7 12 13 14 15 20 21 22 23 28 29 30 31 (local.get $va) (local.get $vb)))
        (local.set $twp (i32.add (local.get $twp) (i32.const 32)))
        (local.set $outOff (i32.add (local.get $outOff) (i32.const 16)))
        (local.set $p (i32.add (local.get $p) (i32.const 4)))
        (br $t4_loop)
      )
    )
    (block $trem_done
      (loop $trem_loop
        (br_if $trem_done (i32.ge_u (local.get $p) (local.get $pairs)))
        (f32.store offset=16712704 (local.get $outOff) (f32.load (local.get $twp)))
        (f32.store offset=16729088 (local.get $outOff) (f32.load offset=4 (local.get $twp)))
        (local.set $twp (i32.add (local.get $twp) (i32.const 8)))
        (local.set $outOff (i32.add (local.get $outOff) (i32.const 4)))
        (local.set $p (i32.add (local.get $p) (i32.const 1)))
        (br $trem_loop)
      )
    )
  )

  ;; Fused radix-4 pass for s=8 (stages 8 & 16) with all 12 twiddle vectors hoisted
  (func $fused_radix4_s8 (param $re i32) (param $im i32) (param $nBytes i32)
    (local $w1r0 v128) (local $w1i0 v128) (local $w1r1 v128) (local $w1i1 v128)
    (local $w2r0 v128) (local $w2i0 v128) (local $w2r1 v128) (local $w2i1 v128)
    (local $w2r2 v128) (local $w2i2 v128) (local $w2r3 v128) (local $w2i3 v128)
    (local $rp i32) (local $ip i32) (local $rpEnd i32)
    (local $r0 v128) (local $i0 v128) (local $r1 v128) (local $i1 v128)
    (local $tr v128) (local $ti v128)
    (local $a0r v128) (local $a0i v128) (local $a1r v128) (local $a1i v128)
    (local $a2r v128) (local $a2i v128) (local $a3r v128) (local $a3i v128)

    ;; tw_re + 8*4 = 16712704 + 32 = 16712736; tw_im + 32 = 16729120
    (local.set $w1r0 (v128.load offset=16712736 (i32.const 0)))
    (local.set $w1i0 (v128.load offset=16729120 (i32.const 0)))
    (local.set $w1r1 (v128.load offset=16712752 (i32.const 0)))
    (local.set $w1i1 (v128.load offset=16729136 (i32.const 0)))
    (local.set $w2r0 (v128.load offset=16712768 (i32.const 0)))
    (local.set $w2i0 (v128.load offset=16729152 (i32.const 0)))
    (local.set $w2r1 (v128.load offset=16712784 (i32.const 0)))
    (local.set $w2i1 (v128.load offset=16729168 (i32.const 0)))
    (local.set $w2r2 (v128.load offset=16712800 (i32.const 0)))
    (local.set $w2i2 (v128.load offset=16729184 (i32.const 0)))
    (local.set $w2r3 (v128.load offset=16712816 (i32.const 0)))
    (local.set $w2i3 (v128.load offset=16729200 (i32.const 0)))

    (local.set $rp (local.get $re))
    (local.set $ip (local.get $im))
    (local.set $rpEnd (i32.add (local.get $re) (local.get $nBytes)))
    (block $done
      (loop $loop
        (br_if $done (i32.ge_u (local.get $rp) (local.get $rpEnd)))

        ;; j = 0..3 (offsets 0, 32, 64, 96 bytes)
        (local.set $r0 (v128.load offset=0 (local.get $rp)))
        (local.set $i0 (v128.load offset=0 (local.get $ip)))
        (local.set $r1 (v128.load offset=32 (local.get $rp)))
        (local.set $i1 (v128.load offset=32 (local.get $ip)))
        (local.set $tr (f32x4.sub (f32x4.mul (local.get $w1r0) (local.get $r1)) (f32x4.mul (local.get $w1i0) (local.get $i1))))
        (local.set $ti (f32x4.add (f32x4.mul (local.get $w1r0) (local.get $i1)) (f32x4.mul (local.get $w1i0) (local.get $r1))))
        (local.set $a0r (f32x4.add (local.get $r0) (local.get $tr)))
        (local.set $a0i (f32x4.add (local.get $i0) (local.get $ti)))
        (local.set $a1r (f32x4.sub (local.get $r0) (local.get $tr)))
        (local.set $a1i (f32x4.sub (local.get $i0) (local.get $ti)))

        (local.set $r0 (v128.load offset=64 (local.get $rp)))
        (local.set $i0 (v128.load offset=64 (local.get $ip)))
        (local.set $r1 (v128.load offset=96 (local.get $rp)))
        (local.set $i1 (v128.load offset=96 (local.get $ip)))
        (local.set $tr (f32x4.sub (f32x4.mul (local.get $w1r0) (local.get $r1)) (f32x4.mul (local.get $w1i0) (local.get $i1))))
        (local.set $ti (f32x4.add (f32x4.mul (local.get $w1r0) (local.get $i1)) (f32x4.mul (local.get $w1i0) (local.get $r1))))
        (local.set $a2r (f32x4.add (local.get $r0) (local.get $tr)))
        (local.set $a2i (f32x4.add (local.get $i0) (local.get $ti)))
        (local.set $a3r (f32x4.sub (local.get $r0) (local.get $tr)))
        (local.set $a3i (f32x4.sub (local.get $i0) (local.get $ti)))

        (local.set $tr (f32x4.sub (f32x4.mul (local.get $w2r0) (local.get $a2r)) (f32x4.mul (local.get $w2i0) (local.get $a2i))))
        (local.set $ti (f32x4.add (f32x4.mul (local.get $w2r0) (local.get $a2i)) (f32x4.mul (local.get $w2i0) (local.get $a2r))))
        (v128.store offset=0  (local.get $rp) (f32x4.add (local.get $a0r) (local.get $tr)))
        (v128.store offset=64 (local.get $rp) (f32x4.sub (local.get $a0r) (local.get $tr)))
        (v128.store offset=0  (local.get $ip) (f32x4.add (local.get $a0i) (local.get $ti)))
        (v128.store offset=64 (local.get $ip) (f32x4.sub (local.get $a0i) (local.get $ti)))

        (local.set $tr (f32x4.sub (f32x4.mul (local.get $w2r2) (local.get $a3r)) (f32x4.mul (local.get $w2i2) (local.get $a3i))))
        (local.set $ti (f32x4.add (f32x4.mul (local.get $w2r2) (local.get $a3i)) (f32x4.mul (local.get $w2i2) (local.get $a3r))))
        (v128.store offset=32 (local.get $rp) (f32x4.add (local.get $a1r) (local.get $tr)))
        (v128.store offset=96 (local.get $rp) (f32x4.sub (local.get $a1r) (local.get $tr)))
        (v128.store offset=32 (local.get $ip) (f32x4.add (local.get $a1i) (local.get $ti)))
        (v128.store offset=96 (local.get $ip) (f32x4.sub (local.get $a1i) (local.get $ti)))

        ;; j = 4..7 (offsets 16, 48, 80, 112 bytes)
        (local.set $r0 (v128.load offset=16 (local.get $rp)))
        (local.set $i0 (v128.load offset=16 (local.get $ip)))
        (local.set $r1 (v128.load offset=48 (local.get $rp)))
        (local.set $i1 (v128.load offset=48 (local.get $ip)))
        (local.set $tr (f32x4.sub (f32x4.mul (local.get $w1r1) (local.get $r1)) (f32x4.mul (local.get $w1i1) (local.get $i1))))
        (local.set $ti (f32x4.add (f32x4.mul (local.get $w1r1) (local.get $i1)) (f32x4.mul (local.get $w1i1) (local.get $r1))))
        (local.set $a0r (f32x4.add (local.get $r0) (local.get $tr)))
        (local.set $a0i (f32x4.add (local.get $i0) (local.get $ti)))
        (local.set $a1r (f32x4.sub (local.get $r0) (local.get $tr)))
        (local.set $a1i (f32x4.sub (local.get $i0) (local.get $ti)))

        (local.set $r0 (v128.load offset=80  (local.get $rp)))
        (local.set $i0 (v128.load offset=80  (local.get $ip)))
        (local.set $r1 (v128.load offset=112 (local.get $rp)))
        (local.set $i1 (v128.load offset=112 (local.get $ip)))
        (local.set $tr (f32x4.sub (f32x4.mul (local.get $w1r1) (local.get $r1)) (f32x4.mul (local.get $w1i1) (local.get $i1))))
        (local.set $ti (f32x4.add (f32x4.mul (local.get $w1r1) (local.get $i1)) (f32x4.mul (local.get $w1i1) (local.get $r1))))
        (local.set $a2r (f32x4.add (local.get $r0) (local.get $tr)))
        (local.set $a2i (f32x4.add (local.get $i0) (local.get $ti)))
        (local.set $a3r (f32x4.sub (local.get $r0) (local.get $tr)))
        (local.set $a3i (f32x4.sub (local.get $i0) (local.get $ti)))

        (local.set $tr (f32x4.sub (f32x4.mul (local.get $w2r1) (local.get $a2r)) (f32x4.mul (local.get $w2i1) (local.get $a2i))))
        (local.set $ti (f32x4.add (f32x4.mul (local.get $w2r1) (local.get $a2i)) (f32x4.mul (local.get $w2i1) (local.get $a2r))))
        (v128.store offset=16 (local.get $rp) (f32x4.add (local.get $a0r) (local.get $tr)))
        (v128.store offset=80 (local.get $rp) (f32x4.sub (local.get $a0r) (local.get $tr)))
        (v128.store offset=16 (local.get $ip) (f32x4.add (local.get $a0i) (local.get $ti)))
        (v128.store offset=80 (local.get $ip) (f32x4.sub (local.get $a0i) (local.get $ti)))

        (local.set $tr (f32x4.sub (f32x4.mul (local.get $w2r3) (local.get $a3r)) (f32x4.mul (local.get $w2i3) (local.get $a3i))))
        (local.set $ti (f32x4.add (f32x4.mul (local.get $w2r3) (local.get $a3i)) (f32x4.mul (local.get $w2i3) (local.get $a3r))))
        (v128.store offset=48  (local.get $rp) (f32x4.add (local.get $a1r) (local.get $tr)))
        (v128.store offset=112 (local.get $rp) (f32x4.sub (local.get $a1r) (local.get $tr)))
        (v128.store offset=48  (local.get $ip) (f32x4.add (local.get $a1i) (local.get $ti)))
        (v128.store offset=112 (local.get $ip) (f32x4.sub (local.get $a1i) (local.get $ti)))

        (local.set $rp (i32.add (local.get $rp) (i32.const 128)))
        (local.set $ip (i32.add (local.get $ip) (i32.const 128)))
        (br $loop)
      )
    )
  )

  ;; Fused radix-4 pass for general s_bytes (stages s and 2s)
  (func $fused_radix4_soa (param $re i32) (param $im i32) (param $nBytes i32) (param $sB i32)
    (local $s2B i32) (local $s3B i32) (local $blkB i32)
    (local $i i32) (local $j i32)
    (local $r0p i32) (local $r1p i32) (local $r2p i32) (local $r3p i32)
    (local $i0p i32) (local $i1p i32) (local $i2p i32) (local $i3p i32)
    (local $t1 i32) (local $t2a i32) (local $t2b i32)
    (local $w1r v128) (local $w1i v128) (local $w2r v128) (local $w2i v128)
    (local $r0 v128) (local $i0 v128) (local $r1 v128) (local $i1 v128)
    (local $tr v128) (local $ti v128)
    (local $a0r v128) (local $a0i v128) (local $a1r v128) (local $a1i v128)
    (local $a2r v128) (local $a2i v128) (local $a3r v128) (local $a3i v128)

    (local.set $s2B (i32.shl (local.get $sB) (i32.const 1)))
    (local.set $s3B (i32.add (local.get $sB) (local.get $s2B)))
    (local.set $blkB (i32.shl (local.get $sB) (i32.const 2)))

    (local.set $i (i32.const 0))
    (block $done_i
      (loop $loop_i
        (br_if $done_i (i32.ge_u (local.get $i) (local.get $nBytes)))
        (local.set $r0p (i32.add (local.get $re) (local.get $i)))
        (local.set $r1p (i32.add (local.get $r0p) (local.get $sB)))
        (local.set $r2p (i32.add (local.get $r0p) (local.get $s2B)))
        (local.set $r3p (i32.add (local.get $r0p) (local.get $s3B)))
        (local.set $i0p (i32.add (local.get $im) (local.get $i)))
        (local.set $i1p (i32.add (local.get $i0p) (local.get $sB)))
        (local.set $i2p (i32.add (local.get $i0p) (local.get $s2B)))
        (local.set $i3p (i32.add (local.get $i0p) (local.get $s3B)))
        (local.set $t1 (local.get $sB))
        (local.set $t2a (local.get $s2B))
        (local.set $t2b (local.get $s3B))
        (local.set $j (i32.const 0))
        (block $done_j
          (loop $loop_j
            (br_if $done_j (i32.ge_u (local.get $j) (local.get $sB)))
            (local.set $w1r (v128.load offset=16712704 (local.get $t1)))
            (local.set $w1i (v128.load offset=16729088 (local.get $t1)))

            (local.set $r0 (v128.load (local.get $r0p))) (local.set $i0 (v128.load (local.get $i0p)))
            (local.set $r1 (v128.load (local.get $r1p))) (local.set $i1 (v128.load (local.get $i1p)))
            (local.set $tr (f32x4.sub (f32x4.mul (local.get $w1r) (local.get $r1)) (f32x4.mul (local.get $w1i) (local.get $i1))))
            (local.set $ti (f32x4.add (f32x4.mul (local.get $w1r) (local.get $i1)) (f32x4.mul (local.get $w1i) (local.get $r1))))
            (local.set $a0r (f32x4.add (local.get $r0) (local.get $tr)))
            (local.set $a0i (f32x4.add (local.get $i0) (local.get $ti)))
            (local.set $a1r (f32x4.sub (local.get $r0) (local.get $tr)))
            (local.set $a1i (f32x4.sub (local.get $i0) (local.get $ti)))

            (local.set $r0 (v128.load (local.get $r2p))) (local.set $i0 (v128.load (local.get $i2p)))
            (local.set $r1 (v128.load (local.get $r3p))) (local.set $i1 (v128.load (local.get $i3p)))
            (local.set $tr (f32x4.sub (f32x4.mul (local.get $w1r) (local.get $r1)) (f32x4.mul (local.get $w1i) (local.get $i1))))
            (local.set $ti (f32x4.add (f32x4.mul (local.get $w1r) (local.get $i1)) (f32x4.mul (local.get $w1i) (local.get $r1))))
            (local.set $a2r (f32x4.add (local.get $r0) (local.get $tr)))
            (local.set $a2i (f32x4.add (local.get $i0) (local.get $ti)))
            (local.set $a3r (f32x4.sub (local.get $r0) (local.get $tr)))
            (local.set $a3i (f32x4.sub (local.get $i0) (local.get $ti)))

            (local.set $w2r (v128.load offset=16712704 (local.get $t2a)))
            (local.set $w2i (v128.load offset=16729088 (local.get $t2a)))
            (local.set $tr (f32x4.sub (f32x4.mul (local.get $w2r) (local.get $a2r)) (f32x4.mul (local.get $w2i) (local.get $a2i))))
            (local.set $ti (f32x4.add (f32x4.mul (local.get $w2r) (local.get $a2i)) (f32x4.mul (local.get $w2i) (local.get $a2r))))
            (v128.store (local.get $r0p) (f32x4.add (local.get $a0r) (local.get $tr)))
            (v128.store (local.get $r2p) (f32x4.sub (local.get $a0r) (local.get $tr)))
            (v128.store (local.get $i0p) (f32x4.add (local.get $a0i) (local.get $ti)))
            (v128.store (local.get $i2p) (f32x4.sub (local.get $a0i) (local.get $ti)))

            (local.set $w2r (v128.load offset=16712704 (local.get $t2b)))
            (local.set $w2i (v128.load offset=16729088 (local.get $t2b)))
            (local.set $tr (f32x4.sub (f32x4.mul (local.get $w2r) (local.get $a3r)) (f32x4.mul (local.get $w2i) (local.get $a3i))))
            (local.set $ti (f32x4.add (f32x4.mul (local.get $w2r) (local.get $a3i)) (f32x4.mul (local.get $w2i) (local.get $a3r))))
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
        (local.set $i (i32.add (local.get $i) (local.get $blkB)))
        (br $loop_i)
      )
    )
  )

  ;; Fused final radix-8 pass (stages s, 2s, 4s) writing interleaved complex f32 directly to spec
  (func $fused_final_radix8_out (param $re i32) (param $im i32) (param $spec i32) (param $sB i32)
    (local $s2B i32) (local $s3B i32) (local $s4B i32)
    (local $s5B i32) (local $s6B i32) (local $s7B i32)
    (local $j i32) (local $sp0 i32) (local $sp1 i32)
    (local $w1r v128) (local $w1i v128)
    (local $w2ar v128) (local $w2ai v128) (local $w2br v128) (local $w2bi v128)
    (local $w4r v128) (local $w4i v128)
    (local $r0 v128) (local $i0 v128) (local $r1 v128) (local $i1 v128)
    (local $tr v128) (local $ti v128)
    (local $a0r v128) (local $a0i v128) (local $a1r v128) (local $a1i v128)
    (local $a2r v128) (local $a2i v128) (local $a3r v128) (local $a3i v128)
    (local $u0r v128) (local $u0i v128) (local $u1r v128) (local $u1i v128)
    (local $u2r v128) (local $u2i v128) (local $u3r v128) (local $u3i v128)
    (local $v0r v128) (local $v0i v128) (local $v1r v128) (local $v1i v128)
    (local $v2r v128) (local $v2i v128) (local $v3r v128) (local $v3i v128)
    (local $er v128) (local $ei v128) (local $or_ v128) (local $oi v128)

    (local.set $s2B (i32.shl (local.get $sB) (i32.const 1)))
    (local.set $s3B (i32.add (local.get $sB) (local.get $s2B)))
    (local.set $s4B (i32.shl (local.get $sB) (i32.const 2)))
    (local.set $s5B (i32.add (local.get $s4B) (local.get $sB)))
    (local.set $s6B (i32.add (local.get $s4B) (local.get $s2B)))
    (local.set $s7B (i32.add (local.get $s4B) (local.get $s3B)))

    (local.set $j (i32.const 0))
    (block $done_j
      (loop $loop_j
        (br_if $done_j (i32.ge_u (local.get $j) (local.get $sB)))

        (local.set $w1r  (v128.load offset=16712704 (i32.add (local.get $sB)  (local.get $j))))
        (local.set $w1i  (v128.load offset=16729088 (i32.add (local.get $sB)  (local.get $j))))
        (local.set $w2ar (v128.load offset=16712704 (i32.add (local.get $s2B) (local.get $j))))
        (local.set $w2ai (v128.load offset=16729088 (i32.add (local.get $s2B) (local.get $j))))
        (local.set $w2br (v128.load offset=16712704 (i32.add (local.get $s3B) (local.get $j))))
        (local.set $w2bi (v128.load offset=16729088 (i32.add (local.get $s3B) (local.get $j))))

        ;; First half (0, s, 2s, 3s) -> u0, u1, u2, u3
        (local.set $r0 (v128.load (i32.add (local.get $re) (local.get $j))))
        (local.set $i0 (v128.load (i32.add (local.get $im) (local.get $j))))
        (local.set $r1 (v128.load (i32.add (local.get $re) (i32.add (local.get $sB) (local.get $j)))))
        (local.set $i1 (v128.load (i32.add (local.get $im) (i32.add (local.get $sB) (local.get $j)))))
        (local.set $tr (f32x4.sub (f32x4.mul (local.get $w1r) (local.get $r1)) (f32x4.mul (local.get $w1i) (local.get $i1))))
        (local.set $ti (f32x4.add (f32x4.mul (local.get $w1r) (local.get $i1)) (f32x4.mul (local.get $w1i) (local.get $r1))))
        (local.set $a0r (f32x4.add (local.get $r0) (local.get $tr)))
        (local.set $a0i (f32x4.add (local.get $i0) (local.get $ti)))
        (local.set $a1r (f32x4.sub (local.get $r0) (local.get $tr)))
        (local.set $a1i (f32x4.sub (local.get $i0) (local.get $ti)))

        (local.set $r0 (v128.load (i32.add (local.get $re) (i32.add (local.get $s2B) (local.get $j)))))
        (local.set $i0 (v128.load (i32.add (local.get $im) (i32.add (local.get $s2B) (local.get $j)))))
        (local.set $r1 (v128.load (i32.add (local.get $re) (i32.add (local.get $s3B) (local.get $j)))))
        (local.set $i1 (v128.load (i32.add (local.get $im) (i32.add (local.get $s3B) (local.get $j)))))
        (local.set $tr (f32x4.sub (f32x4.mul (local.get $w1r) (local.get $r1)) (f32x4.mul (local.get $w1i) (local.get $i1))))
        (local.set $ti (f32x4.add (f32x4.mul (local.get $w1r) (local.get $i1)) (f32x4.mul (local.get $w1i) (local.get $r1))))
        (local.set $a2r (f32x4.add (local.get $r0) (local.get $tr)))
        (local.set $a2i (f32x4.add (local.get $i0) (local.get $ti)))
        (local.set $a3r (f32x4.sub (local.get $r0) (local.get $tr)))
        (local.set $a3i (f32x4.sub (local.get $i0) (local.get $ti)))

        (local.set $tr (f32x4.sub (f32x4.mul (local.get $w2ar) (local.get $a2r)) (f32x4.mul (local.get $w2ai) (local.get $a2i))))
        (local.set $ti (f32x4.add (f32x4.mul (local.get $w2ar) (local.get $a2i)) (f32x4.mul (local.get $w2ai) (local.get $a2r))))
        (local.set $u0r (f32x4.add (local.get $a0r) (local.get $tr)))
        (local.set $u0i (f32x4.add (local.get $a0i) (local.get $ti)))
        (local.set $u2r (f32x4.sub (local.get $a0r) (local.get $tr)))
        (local.set $u2i (f32x4.sub (local.get $a0i) (local.get $ti)))

        (local.set $tr (f32x4.sub (f32x4.mul (local.get $w2br) (local.get $a3r)) (f32x4.mul (local.get $w2bi) (local.get $a3i))))
        (local.set $ti (f32x4.add (f32x4.mul (local.get $w2br) (local.get $a3i)) (f32x4.mul (local.get $w2bi) (local.get $a3r))))
        (local.set $u1r (f32x4.add (local.get $a1r) (local.get $tr)))
        (local.set $u1i (f32x4.add (local.get $a1i) (local.get $ti)))
        (local.set $u3r (f32x4.sub (local.get $a1r) (local.get $tr)))
        (local.set $u3i (f32x4.sub (local.get $a1i) (local.get $ti)))

        ;; Second half (4s, 5s, 6s, 7s) -> v0, v1, v2, v3
        (local.set $r0 (v128.load (i32.add (local.get $re) (i32.add (local.get $s4B) (local.get $j)))))
        (local.set $i0 (v128.load (i32.add (local.get $im) (i32.add (local.get $s4B) (local.get $j)))))
        (local.set $r1 (v128.load (i32.add (local.get $re) (i32.add (local.get $s5B) (local.get $j)))))
        (local.set $i1 (v128.load (i32.add (local.get $im) (i32.add (local.get $s5B) (local.get $j)))))
        (local.set $tr (f32x4.sub (f32x4.mul (local.get $w1r) (local.get $r1)) (f32x4.mul (local.get $w1i) (local.get $i1))))
        (local.set $ti (f32x4.add (f32x4.mul (local.get $w1r) (local.get $i1)) (f32x4.mul (local.get $w1i) (local.get $r1))))
        (local.set $a0r (f32x4.add (local.get $r0) (local.get $tr)))
        (local.set $a0i (f32x4.add (local.get $i0) (local.get $ti)))
        (local.set $a1r (f32x4.sub (local.get $r0) (local.get $tr)))
        (local.set $a1i (f32x4.sub (local.get $i0) (local.get $ti)))

        (local.set $r0 (v128.load (i32.add (local.get $re) (i32.add (local.get $s6B) (local.get $j)))))
        (local.set $i0 (v128.load (i32.add (local.get $im) (i32.add (local.get $s6B) (local.get $j)))))
        (local.set $r1 (v128.load (i32.add (local.get $re) (i32.add (local.get $s7B) (local.get $j)))))
        (local.set $i1 (v128.load (i32.add (local.get $im) (i32.add (local.get $s7B) (local.get $j)))))
        (local.set $tr (f32x4.sub (f32x4.mul (local.get $w1r) (local.get $r1)) (f32x4.mul (local.get $w1i) (local.get $i1))))
        (local.set $ti (f32x4.add (f32x4.mul (local.get $w1r) (local.get $i1)) (f32x4.mul (local.get $w1i) (local.get $r1))))
        (local.set $a2r (f32x4.add (local.get $r0) (local.get $tr)))
        (local.set $a2i (f32x4.add (local.get $i0) (local.get $ti)))
        (local.set $a3r (f32x4.sub (local.get $r0) (local.get $tr)))
        (local.set $a3i (f32x4.sub (local.get $i0) (local.get $ti)))

        (local.set $tr (f32x4.sub (f32x4.mul (local.get $w2ar) (local.get $a2r)) (f32x4.mul (local.get $w2ai) (local.get $a2i))))
        (local.set $ti (f32x4.add (f32x4.mul (local.get $w2ar) (local.get $a2i)) (f32x4.mul (local.get $w2ai) (local.get $a2r))))
        (local.set $v0r (f32x4.add (local.get $a0r) (local.get $tr)))
        (local.set $v0i (f32x4.add (local.get $a0i) (local.get $ti)))
        (local.set $v2r (f32x4.sub (local.get $a0r) (local.get $tr)))
        (local.set $v2i (f32x4.sub (local.get $a0i) (local.get $ti)))

        (local.set $tr (f32x4.sub (f32x4.mul (local.get $w2br) (local.get $a3r)) (f32x4.mul (local.get $w2bi) (local.get $a3i))))
        (local.set $ti (f32x4.add (f32x4.mul (local.get $w2br) (local.get $a3i)) (f32x4.mul (local.get $w2bi) (local.get $a3r))))
        (local.set $v1r (f32x4.add (local.get $a1r) (local.get $tr)))
        (local.set $v1i (f32x4.add (local.get $a1i) (local.get $ti)))
        (local.set $v3r (f32x4.sub (local.get $a1r) (local.get $tr)))
        (local.set $v3i (f32x4.sub (local.get $a1i) (local.get $ti)))

        ;; Stage 4s: combine (u0,v0) -> spec[j], spec[4s+j]
        (local.set $w4r (v128.load offset=16712704 (i32.add (local.get $s4B) (local.get $j))))
        (local.set $w4i (v128.load offset=16729088 (i32.add (local.get $s4B) (local.get $j))))
        (local.set $tr (f32x4.sub (f32x4.mul (local.get $w4r) (local.get $v0r)) (f32x4.mul (local.get $w4i) (local.get $v0i))))
        (local.set $ti (f32x4.add (f32x4.mul (local.get $w4r) (local.get $v0i)) (f32x4.mul (local.get $w4i) (local.get $v0r))))
        (local.set $er  (f32x4.add (local.get $u0r) (local.get $tr)))
        (local.set $ei  (f32x4.add (local.get $u0i) (local.get $ti)))
        (local.set $or_ (f32x4.sub (local.get $u0r) (local.get $tr)))
        (local.set $oi  (f32x4.sub (local.get $u0i) (local.get $ti)))
        (local.set $sp0 (i32.add (local.get $spec) (i32.shl (local.get $j) (i32.const 1))))
        (local.set $sp1 (i32.add (local.get $sp0) (i32.shl (local.get $s4B) (i32.const 1))))
        (v128.store offset=0  (local.get $sp0) (i8x16.shuffle 0 1 2 3 16 17 18 19 4 5 6 7 20 21 22 23 (local.get $er) (local.get $ei)))
        (v128.store offset=16 (local.get $sp0) (i8x16.shuffle 8 9 10 11 24 25 26 27 12 13 14 15 28 29 30 31 (local.get $er) (local.get $ei)))
        (v128.store offset=0  (local.get $sp1) (i8x16.shuffle 0 1 2 3 16 17 18 19 4 5 6 7 20 21 22 23 (local.get $or_) (local.get $oi)))
        (v128.store offset=16 (local.get $sp1) (i8x16.shuffle 8 9 10 11 24 25 26 27 12 13 14 15 28 29 30 31 (local.get $or_) (local.get $oi)))

        ;; (u1,v1) -> spec[s+j], spec[5s+j]
        (local.set $w4r (v128.load offset=16712704 (i32.add (local.get $s5B) (local.get $j))))
        (local.set $w4i (v128.load offset=16729088 (i32.add (local.get $s5B) (local.get $j))))
        (local.set $tr (f32x4.sub (f32x4.mul (local.get $w4r) (local.get $v1r)) (f32x4.mul (local.get $w4i) (local.get $v1i))))
        (local.set $ti (f32x4.add (f32x4.mul (local.get $w4r) (local.get $v1i)) (f32x4.mul (local.get $w4i) (local.get $v1r))))
        (local.set $er  (f32x4.add (local.get $u1r) (local.get $tr)))
        (local.set $ei  (f32x4.add (local.get $u1i) (local.get $ti)))
        (local.set $or_ (f32x4.sub (local.get $u1r) (local.get $tr)))
        (local.set $oi  (f32x4.sub (local.get $u1i) (local.get $ti)))
        (local.set $sp0 (i32.add (local.get $spec) (i32.shl (i32.add (local.get $sB) (local.get $j)) (i32.const 1))))
        (local.set $sp1 (i32.add (local.get $sp0) (i32.shl (local.get $s4B) (i32.const 1))))
        (v128.store offset=0  (local.get $sp0) (i8x16.shuffle 0 1 2 3 16 17 18 19 4 5 6 7 20 21 22 23 (local.get $er) (local.get $ei)))
        (v128.store offset=16 (local.get $sp0) (i8x16.shuffle 8 9 10 11 24 25 26 27 12 13 14 15 28 29 30 31 (local.get $er) (local.get $ei)))
        (v128.store offset=0  (local.get $sp1) (i8x16.shuffle 0 1 2 3 16 17 18 19 4 5 6 7 20 21 22 23 (local.get $or_) (local.get $oi)))
        (v128.store offset=16 (local.get $sp1) (i8x16.shuffle 8 9 10 11 24 25 26 27 12 13 14 15 28 29 30 31 (local.get $or_) (local.get $oi)))

        ;; (u2,v2) -> spec[2s+j], spec[6s+j]
        (local.set $w4r (v128.load offset=16712704 (i32.add (local.get $s6B) (local.get $j))))
        (local.set $w4i (v128.load offset=16729088 (i32.add (local.get $s6B) (local.get $j))))
        (local.set $tr (f32x4.sub (f32x4.mul (local.get $w4r) (local.get $v2r)) (f32x4.mul (local.get $w4i) (local.get $v2i))))
        (local.set $ti (f32x4.add (f32x4.mul (local.get $w4r) (local.get $v2i)) (f32x4.mul (local.get $w4i) (local.get $v2r))))
        (local.set $er  (f32x4.add (local.get $u2r) (local.get $tr)))
        (local.set $ei  (f32x4.add (local.get $u2i) (local.get $ti)))
        (local.set $or_ (f32x4.sub (local.get $u2r) (local.get $tr)))
        (local.set $oi  (f32x4.sub (local.get $u2i) (local.get $ti)))
        (local.set $sp0 (i32.add (local.get $spec) (i32.shl (i32.add (local.get $s2B) (local.get $j)) (i32.const 1))))
        (local.set $sp1 (i32.add (local.get $sp0) (i32.shl (local.get $s4B) (i32.const 1))))
        (v128.store offset=0  (local.get $sp0) (i8x16.shuffle 0 1 2 3 16 17 18 19 4 5 6 7 20 21 22 23 (local.get $er) (local.get $ei)))
        (v128.store offset=16 (local.get $sp0) (i8x16.shuffle 8 9 10 11 24 25 26 27 12 13 14 15 28 29 30 31 (local.get $er) (local.get $ei)))
        (v128.store offset=0  (local.get $sp1) (i8x16.shuffle 0 1 2 3 16 17 18 19 4 5 6 7 20 21 22 23 (local.get $or_) (local.get $oi)))
        (v128.store offset=16 (local.get $sp1) (i8x16.shuffle 8 9 10 11 24 25 26 27 12 13 14 15 28 29 30 31 (local.get $or_) (local.get $oi)))

        ;; (u3,v3) -> spec[3s+j], spec[7s+j]
        (local.set $w4r (v128.load offset=16712704 (i32.add (local.get $s7B) (local.get $j))))
        (local.set $w4i (v128.load offset=16729088 (i32.add (local.get $s7B) (local.get $j))))
        (local.set $tr (f32x4.sub (f32x4.mul (local.get $w4r) (local.get $v3r)) (f32x4.mul (local.get $w4i) (local.get $v3i))))
        (local.set $ti (f32x4.add (f32x4.mul (local.get $w4r) (local.get $v3i)) (f32x4.mul (local.get $w4i) (local.get $v3r))))
        (local.set $er  (f32x4.add (local.get $u3r) (local.get $tr)))
        (local.set $ei  (f32x4.add (local.get $u3i) (local.get $ti)))
        (local.set $or_ (f32x4.sub (local.get $u3r) (local.get $tr)))
        (local.set $oi  (f32x4.sub (local.get $u3i) (local.get $ti)))
        (local.set $sp0 (i32.add (local.get $spec) (i32.shl (i32.add (local.get $s3B) (local.get $j)) (i32.const 1))))
        (local.set $sp1 (i32.add (local.get $sp0) (i32.shl (local.get $s4B) (i32.const 1))))
        (v128.store offset=0  (local.get $sp0) (i8x16.shuffle 0 1 2 3 16 17 18 19 4 5 6 7 20 21 22 23 (local.get $er) (local.get $ei)))
        (v128.store offset=16 (local.get $sp0) (i8x16.shuffle 8 9 10 11 24 25 26 27 12 13 14 15 28 29 30 31 (local.get $er) (local.get $ei)))
        (v128.store offset=0  (local.get $sp1) (i8x16.shuffle 0 1 2 3 16 17 18 19 4 5 6 7 20 21 22 23 (local.get $or_) (local.get $oi)))
        (v128.store offset=16 (local.get $sp1) (i8x16.shuffle 8 9 10 11 24 25 26 27 12 13 14 15 28 29 30 31 (local.get $or_) (local.get $oi)))

        (local.set $j (i32.add (local.get $j) (i32.const 16)))
        (br $loop_j)
      )
    )
  )

  ;; Main exported STFT entry: auto-dispatches both runner linear ABI
  ;;   stft(inPtr, inputLen, frameSize, hopSize, windowPtr, twiddlePtr, scratchPtr, specPtr)
  ;; and Track A WAT ABI
  ;;   stft(inPtr, windowPtr, twiddlePtr, scratchPtr, specPtr, frameSize, hopSize, numFrames)
  (func (export "stft")
    (param $p0 i32) (param $p1 i32) (param $p2 i32) (param $p3 i32)
    (param $p4 i32) (param $p5 i32) (param $p6 i32) (param $p7 i32)

    (local $inPtr i32) (local $winPtr i32) (local $twPtr i32)
    (local $scratchPtr i32) (local $specPtr i32)
    (local $frameSize i32) (local $hopSize i32) (local $numFrames i32)
    (local $nBytes i32) (local $re i32) (local $im i32)
    (local $q1b i32) (local $q2b i32) (local $q3b i32) (local $q4b i32)
    (local $mCount i32) (local $frame i32) (local $in0 i32) (local $in4 i32)
    (local $specF i32) (local $m i32) (local $bOff i32) (local $kOff i32)
    (local $p0a i32) (local $p4a i32) (local $winP i32)
    (local $s i32) (local $sB i32) (local $s2B i32) (local $s3B i32)
    (local $j i32) (local $sp0 i32) (local $sp1 i32) (local $i i32) (local $off i32)

    (local $w1r v128) (local $w1i v128)
    (local $w2r v128) (local $w2i v128)
    (local $w4r v128) (local $w4i v128)
    (local $vzero v128)
    (local $ru v128) (local $rv v128) (local $iu v128) (local $iv v128)
    (local $tr v128) (local $ti v128)
    (local $rs v128) (local $rd v128) (local $is v128) (local $id v128)
    (local $r0 v128) (local $i0 v128) (local $r1 v128) (local $i1 v128)
    (local $a0r v128) (local $a0i v128) (local $a1r v128) (local $a1i v128)
    (local $a2r v128) (local $a2i v128) (local $a3r v128) (local $a3i v128)
    (local $er v128) (local $ei v128) (local $or_ v128) (local $oi v128)

    ;; Detect Track A WAT ABI vs runner linear ABI
    (if
      (i32.and
        (i32.and (i32.le_u (local.get $p6) (local.get $p5)) (i32.gt_u (local.get $p6) (i32.const 0)))
        (i32.and
          (i32.and (i32.ge_u (local.get $p5) (i32.const 2)) (i32.eqz (i32.and (local.get $p5) (i32.sub (local.get $p5) (i32.const 1)))))
          (i32.gt_u (local.get $p3) (local.get $p2))
        )
      )
      (then
        ;; Track A WAT ABI
        (local.set $inPtr (local.get $p0))
        (local.set $winPtr (local.get $p1))
        (local.set $twPtr (local.get $p2))
        (local.set $scratchPtr (local.get $p3))
        (local.set $specPtr (local.get $p4))
        (local.set $frameSize (local.get $p5))
        (local.set $hopSize (local.get $p6))
        (local.set $numFrames (local.get $p7))
      )
      (else
        ;; Runner linear ABI (matches stft_c_simd / stft_rs_simd)
        (local.set $inPtr (local.get $p0))
        (local.set $frameSize (local.get $p2))
        (local.set $hopSize (local.get $p3))
        (local.set $numFrames
          (i32.add (i32.const 1) (i32.div_u (i32.sub (local.get $p1) (local.get $p2)) (local.get $p3)))
        )
        (local.set $winPtr (local.get $p4))
        (local.set $twPtr (local.get $p5))
        (local.set $scratchPtr (local.get $p6))
        (local.set $specPtr (local.get $p7))
      )
    )

    ;; Scalar fallback for tiny, huge, non-power-of-2, or overlapping-table calls
    (if
      (i32.or
        (i32.or
          (i32.lt_u (local.get $frameSize) (i32.const 16))
          (i32.gt_u (local.get $frameSize) (i32.const 4096))
        )
        (i32.or
          (i32.ne (i32.and (local.get $frameSize) (i32.sub (local.get $frameSize) (i32.const 1))) (i32.const 0))
          (i32.gt_u
            (i32.add (local.get $specPtr) (i32.shl (i32.mul (local.get $numFrames) (local.get $frameSize)) (i32.const 3)))
            (i32.const 16711680)
          )
        )
      )
      (then
        (local.set $frame (i32.const 0))
        (block $sf_done
          (loop $sf_loop
            (br_if $sf_done (i32.ge_u (local.get $frame) (local.get $numFrames)))
            (local.set $off (i32.mul (local.get $frame) (local.get $hopSize)))
            (local.set $i (i32.const 0))
            (block $sw_done
              (loop $sw_loop
                (br_if $sw_done (i32.ge_u (local.get $i) (local.get $frameSize)))
                (f32.store
                  (i32.add (local.get $scratchPtr) (i32.shl (local.get $i) (i32.const 3)))
                  (f32.mul
                    (f32.load (i32.add (local.get $inPtr) (i32.shl (i32.add (local.get $off) (local.get $i)) (i32.const 2))))
                    (f32.load (i32.add (local.get $winPtr) (i32.shl (local.get $i) (i32.const 2))))
                  )
                )
                (f32.store offset=4 (i32.add (local.get $scratchPtr) (i32.shl (local.get $i) (i32.const 3))) (f32.const 0.0))
                (local.set $i (i32.add (local.get $i) (i32.const 1)))
                (br $sw_loop)
              )
            )
            (call $fft_scalar (local.get $scratchPtr) (local.get $frameSize) (local.get $twPtr))
            (memory.copy
              (i32.add (local.get $specPtr) (i32.shl (i32.mul (local.get $frame) (local.get $frameSize)) (i32.const 3)))
              (local.get $scratchPtr)
              (i32.shl (local.get $frameSize) (i32.const 3))
            )
            (local.set $frame (i32.add (local.get $frame) (i32.const 1)))
            (br $sf_loop)
          )
        )
        (return)
      )
    )

    ;; SIMD128 SoA fast path
    (call $prepare_tables (local.get $winPtr) (local.get $twPtr) (local.get $frameSize))

    (local.set $nBytes (i32.shl (local.get $frameSize) (i32.const 2)))
    (local.set $re (local.get $scratchPtr))
    (local.set $im (i32.add (local.get $scratchPtr) (local.get $nBytes)))

    (local.set $w1r (v128.load32_splat offset=16712708 (i32.const 0)))
    (local.set $w1i (v128.load32_splat offset=16729092 (i32.const 0)))
    (local.set $w2r
      (i8x16.shuffle 0 1 2 3 4 5 6 7 0 1 2 3 4 5 6 7
        (v128.load64_zero offset=16712712 (i32.const 0))
        (v128.const i32x4 0 0 0 0)
      )
    )
    (local.set $w2i
      (i8x16.shuffle 0 1 2 3 4 5 6 7 0 1 2 3 4 5 6 7
        (v128.load64_zero offset=16729096 (i32.const 0))
        (v128.const i32x4 0 0 0 0)
      )
    )
    (local.set $w4r (v128.load offset=16712720 (i32.const 0)))
    (local.set $w4i (v128.load offset=16729104 (i32.const 0)))
    (local.set $vzero (v128.const f32x4 0.0 0.0 0.0 0.0))

    (local.set $q1b (i32.shr_u (local.get $frameSize) (i32.const 1)))
    (local.set $q2b (local.get $frameSize))
    (local.set $q3b (i32.add (local.get $q1b) (local.get $q2b)))
    (local.set $q4b (i32.shl (local.get $frameSize) (i32.const 1)))
    (local.set $mCount (i32.shr_u (local.get $frameSize) (i32.const 3)))

    (local.set $frame (i32.const 0))
    (block $frames_done
      (loop $frames_loop
        (br_if $frames_done (i32.ge_u (local.get $frame) (local.get $numFrames)))

        (local.set $in0 (i32.add (local.get $inPtr) (i32.shl (i32.mul (local.get $frame) (local.get $hopSize)) (i32.const 2))))
        (local.set $in4 (i32.add (local.get $in0) (local.get $q4b)))
        (local.set $specF (i32.add (local.get $specPtr) (i32.shl (i32.mul (local.get $frame) (local.get $frameSize)) (i32.const 3))))

        ;; Pass 1: Fused window + bit-reversal + stages 1, 2, 4
        (local.set $m (i32.const 0))
        (local.set $kOff (i32.const 0))
        (local.set $winP (i32.const 16745472))
        (block $p1_done
          (loop $p1_loop
            (br_if $p1_done (i32.ge_u (local.get $m) (local.get $mCount)))

            (local.set $bOff (i32.shl (i32.load16_u offset=16711680 (i32.shl (local.get $m) (i32.const 1))) (i32.const 2)))
            (local.set $p0a (i32.add (local.get $in0) (local.get $bOff)))
            (local.set $p4a (i32.add (local.get $in4) (local.get $bOff)))

            ;; Gather [p0[0], p0[q2], p0[q1], p0[q3]] * win_br[k..k+3]
            (local.set $ru
              (f32x4.mul
                (v128.load32_lane 3 (i32.add (local.get $p0a) (local.get $q3b))
                  (v128.load32_lane 2 (i32.add (local.get $p0a) (local.get $q1b))
                    (v128.load32_lane 1 (i32.add (local.get $p0a) (local.get $q2b))
                      (v128.load32_zero (local.get $p0a))
                    )
                  )
                )
                (v128.load offset=0 (local.get $winP))
              )
            )
            (local.set $rv
              (f32x4.mul
                (v128.load32_lane 3 (i32.add (local.get $p4a) (local.get $q3b))
                  (v128.load32_lane 2 (i32.add (local.get $p4a) (local.get $q1b))
                    (v128.load32_lane 1 (i32.add (local.get $p4a) (local.get $q2b))
                      (v128.load32_zero (local.get $p4a))
                    )
                  )
                )
                (v128.load offset=16 (local.get $winP))
              )
            )

            ;; Stage 1 (exact IEEE-754 order with vzero)
            (local.set $tr (f32x4.sub (f32x4.mul (local.get $w1r) (local.get $rv)) (f32x4.mul (local.get $w1i) (local.get $vzero))))
            (local.set $ti (f32x4.add (f32x4.mul (local.get $w1r) (local.get $vzero)) (f32x4.mul (local.get $w1i) (local.get $rv))))
            (local.set $rs (f32x4.add (local.get $ru) (local.get $tr)))
            (local.set $rd (f32x4.sub (local.get $ru) (local.get $tr)))
            (local.set $is (f32x4.add (local.get $vzero) (local.get $ti)))
            (local.set $id (f32x4.sub (local.get $vzero) (local.get $ti)))

            ;; Stage 2
            (local.set $ru (i8x16.shuffle 0 1 2 3 16 17 18 19 8 9 10 11 24 25 26 27 (local.get $rs) (local.get $rd)))
            (local.set $rv (i8x16.shuffle 4 5 6 7 20 21 22 23 12 13 14 15 28 29 30 31 (local.get $rs) (local.get $rd)))
            (local.set $iu (i8x16.shuffle 0 1 2 3 16 17 18 19 8 9 10 11 24 25 26 27 (local.get $is) (local.get $id)))
            (local.set $iv (i8x16.shuffle 4 5 6 7 20 21 22 23 12 13 14 15 28 29 30 31 (local.get $is) (local.get $id)))
            (local.set $tr (f32x4.sub (f32x4.mul (local.get $w2r) (local.get $rv)) (f32x4.mul (local.get $w2i) (local.get $iv))))
            (local.set $ti (f32x4.add (f32x4.mul (local.get $w2r) (local.get $iv)) (f32x4.mul (local.get $w2i) (local.get $rv))))
            (local.set $rs (f32x4.add (local.get $ru) (local.get $tr)))
            (local.set $rd (f32x4.sub (local.get $ru) (local.get $tr)))
            (local.set $is (f32x4.add (local.get $iu) (local.get $ti)))
            (local.set $id (f32x4.sub (local.get $iu) (local.get $ti)))

            ;; Stage 4
            (local.set $ru (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $rs) (local.get $rd)))
            (local.set $rv (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $rs) (local.get $rd)))
            (local.set $iu (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $is) (local.get $id)))
            (local.set $iv (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $is) (local.get $id)))
            (local.set $tr (f32x4.sub (f32x4.mul (local.get $w4r) (local.get $rv)) (f32x4.mul (local.get $w4i) (local.get $iv))))
            (local.set $ti (f32x4.add (f32x4.mul (local.get $w4r) (local.get $iv)) (f32x4.mul (local.get $w4i) (local.get $rv))))
            (v128.store offset=0  (i32.add (local.get $re) (local.get $kOff)) (f32x4.add (local.get $ru) (local.get $tr)))
            (v128.store offset=16 (i32.add (local.get $re) (local.get $kOff)) (f32x4.sub (local.get $ru) (local.get $tr)))
            (v128.store offset=0  (i32.add (local.get $im) (local.get $kOff)) (f32x4.add (local.get $iu) (local.get $ti)))
            (v128.store offset=16 (i32.add (local.get $im) (local.get $kOff)) (f32x4.sub (local.get $iu) (local.get $ti)))

            (local.set $winP (i32.add (local.get $winP) (i32.const 32)))
            (local.set $kOff (i32.add (local.get $kOff) (i32.const 32)))
            (local.set $m (i32.add (local.get $m) (i32.const 1)))
            (br $p1_loop)
          )
        )

        ;; Intermediate radix-4 passes
        (local.set $s (i32.const 8))
        (if (i32.lt_u (i32.shl (local.get $s) (i32.const 3)) (local.get $frameSize))
          (then
            (call $fused_radix4_s8 (local.get $re) (local.get $im) (local.get $nBytes))
            (local.set $s (i32.const 32))
          )
        )
        (block $r4_done
          (loop $r4_loop
            (br_if $r4_done (i32.ge_u (i32.shl (local.get $s) (i32.const 3)) (local.get $frameSize)))
            (call $fused_radix4_soa (local.get $re) (local.get $im) (local.get $nBytes) (i32.shl (local.get $s) (i32.const 2)))
            (local.set $s (i32.shl (local.get $s) (i32.const 2)))
            (br $r4_loop)
          )
        )

        ;; Final stage fused with interleaved stores to specF
        (local.set $sB (i32.shl (local.get $s) (i32.const 2)))
        (if (i32.eq (i32.shl (local.get $s) (i32.const 3)) (local.get $frameSize))
          (then
            (call $fused_final_radix8_out (local.get $re) (local.get $im) (local.get $specF) (local.get $sB))
          )
          (else
            (if (i32.eq (i32.shl (local.get $s) (i32.const 2)) (local.get $frameSize))
              (then
                ;; Final radix-4 out
                (local.set $s2B (i32.shl (local.get $sB) (i32.const 1)))
                (local.set $s3B (i32.add (local.get $sB) (local.get $s2B)))
                (local.set $j (i32.const 0))
                (block $fr4_done
                  (loop $fr4_loop
                    (br_if $fr4_done (i32.ge_u (local.get $j) (local.get $sB)))
                    (local.set $r0 (v128.load (i32.add (local.get $re) (local.get $j))))
                    (local.set $i0 (v128.load (i32.add (local.get $im) (local.get $j))))
                    (local.set $r1 (v128.load (i32.add (local.get $re) (i32.add (local.get $sB) (local.get $j)))))
                    (local.set $i1 (v128.load (i32.add (local.get $im) (i32.add (local.get $sB) (local.get $j)))))
                    (local.set $tr (f32x4.sub
                      (f32x4.mul (v128.load offset=16712704 (i32.add (local.get $sB) (local.get $j))) (local.get $r1))
                      (f32x4.mul (v128.load offset=16729088 (i32.add (local.get $sB) (local.get $j))) (local.get $i1))
                    ))
                    (local.set $ti (f32x4.add
                      (f32x4.mul (v128.load offset=16712704 (i32.add (local.get $sB) (local.get $j))) (local.get $i1))
                      (f32x4.mul (v128.load offset=16729088 (i32.add (local.get $sB) (local.get $j))) (local.get $r1))
                    ))
                    (local.set $a0r (f32x4.add (local.get $r0) (local.get $tr)))
                    (local.set $a0i (f32x4.add (local.get $i0) (local.get $ti)))
                    (local.set $a1r (f32x4.sub (local.get $r0) (local.get $tr)))
                    (local.set $a1i (f32x4.sub (local.get $i0) (local.get $ti)))

                    (local.set $r0 (v128.load (i32.add (local.get $re) (i32.add (local.get $s2B) (local.get $j)))))
                    (local.set $i0 (v128.load (i32.add (local.get $im) (i32.add (local.get $s2B) (local.get $j)))))
                    (local.set $r1 (v128.load (i32.add (local.get $re) (i32.add (local.get $s3B) (local.get $j)))))
                    (local.set $i1 (v128.load (i32.add (local.get $im) (i32.add (local.get $s3B) (local.get $j)))))
                    (local.set $tr (f32x4.sub
                      (f32x4.mul (v128.load offset=16712704 (i32.add (local.get $sB) (local.get $j))) (local.get $r1))
                      (f32x4.mul (v128.load offset=16729088 (i32.add (local.get $sB) (local.get $j))) (local.get $i1))
                    ))
                    (local.set $ti (f32x4.add
                      (f32x4.mul (v128.load offset=16712704 (i32.add (local.get $sB) (local.get $j))) (local.get $i1))
                      (f32x4.mul (v128.load offset=16729088 (i32.add (local.get $sB) (local.get $j))) (local.get $r1))
                    ))
                    (local.set $a2r (f32x4.add (local.get $r0) (local.get $tr)))
                    (local.set $a2i (f32x4.add (local.get $i0) (local.get $ti)))
                    (local.set $a3r (f32x4.sub (local.get $r0) (local.get $tr)))
                    (local.set $a3i (f32x4.sub (local.get $i0) (local.get $ti)))

                    (local.set $tr (f32x4.sub
                      (f32x4.mul (v128.load offset=16712704 (i32.add (local.get $s2B) (local.get $j))) (local.get $a2r))
                      (f32x4.mul (v128.load offset=16729088 (i32.add (local.get $s2B) (local.get $j))) (local.get $a2i))
                    ))
                    (local.set $ti (f32x4.add
                      (f32x4.mul (v128.load offset=16712704 (i32.add (local.get $s2B) (local.get $j))) (local.get $a2i))
                      (f32x4.mul (v128.load offset=16729088 (i32.add (local.get $s2B) (local.get $j))) (local.get $a2r))
                    ))
                    (local.set $er  (f32x4.add (local.get $a0r) (local.get $tr)))
                    (local.set $ei  (f32x4.add (local.get $a0i) (local.get $ti)))
                    (local.set $or_ (f32x4.sub (local.get $a0r) (local.get $tr)))
                    (local.set $oi  (f32x4.sub (local.get $a0i) (local.get $ti)))
                    (local.set $sp0 (i32.add (local.get $specF) (i32.shl (local.get $j) (i32.const 1))))
                    (local.set $sp1 (i32.add (local.get $sp0) (i32.shl (local.get $s2B) (i32.const 1))))
                    (v128.store offset=0  (local.get $sp0) (i8x16.shuffle 0 1 2 3 16 17 18 19 4 5 6 7 20 21 22 23 (local.get $er) (local.get $ei)))
                    (v128.store offset=16 (local.get $sp0) (i8x16.shuffle 8 9 10 11 24 25 26 27 12 13 14 15 28 29 30 31 (local.get $er) (local.get $ei)))
                    (v128.store offset=0  (local.get $sp1) (i8x16.shuffle 0 1 2 3 16 17 18 19 4 5 6 7 20 21 22 23 (local.get $or_) (local.get $oi)))
                    (v128.store offset=16 (local.get $sp1) (i8x16.shuffle 8 9 10 11 24 25 26 27 12 13 14 15 28 29 30 31 (local.get $or_) (local.get $oi)))

                    (local.set $tr (f32x4.sub
                      (f32x4.mul (v128.load offset=16712704 (i32.add (local.get $s3B) (local.get $j))) (local.get $a3r))
                      (f32x4.mul (v128.load offset=16729088 (i32.add (local.get $s3B) (local.get $j))) (local.get $a3i))
                    ))
                    (local.set $ti (f32x4.add
                      (f32x4.mul (v128.load offset=16712704 (i32.add (local.get $s3B) (local.get $j))) (local.get $a3i))
                      (f32x4.mul (v128.load offset=16729088 (i32.add (local.get $s3B) (local.get $j))) (local.get $a3r))
                    ))
                    (local.set $er  (f32x4.add (local.get $a1r) (local.get $tr)))
                    (local.set $ei  (f32x4.add (local.get $a1i) (local.get $ti)))
                    (local.set $or_ (f32x4.sub (local.get $a1r) (local.get $tr)))
                    (local.set $oi  (f32x4.sub (local.get $a1i) (local.get $ti)))
                    (local.set $sp0 (i32.add (local.get $specF) (i32.shl (i32.add (local.get $sB) (local.get $j)) (i32.const 1))))
                    (local.set $sp1 (i32.add (local.get $sp0) (i32.shl (local.get $s2B) (i32.const 1))))
                    (v128.store offset=0  (local.get $sp0) (i8x16.shuffle 0 1 2 3 16 17 18 19 4 5 6 7 20 21 22 23 (local.get $er) (local.get $ei)))
                    (v128.store offset=16 (local.get $sp0) (i8x16.shuffle 8 9 10 11 24 25 26 27 12 13 14 15 28 29 30 31 (local.get $er) (local.get $ei)))
                    (v128.store offset=0  (local.get $sp1) (i8x16.shuffle 0 1 2 3 16 17 18 19 4 5 6 7 20 21 22 23 (local.get $or_) (local.get $oi)))
                    (v128.store offset=16 (local.get $sp1) (i8x16.shuffle 8 9 10 11 24 25 26 27 12 13 14 15 28 29 30 31 (local.get $or_) (local.get $oi)))

                    (local.set $j (i32.add (local.get $j) (i32.const 16)))
                    (br $fr4_loop)
                  )
                )
              )
              (else
                ;; Final radix-2 out
                (local.set $j (i32.const 0))
                (block $fr2_done
                  (loop $fr2_loop
                    (br_if $fr2_done (i32.ge_u (local.get $j) (local.get $sB)))
                    (local.set $r0 (v128.load (i32.add (local.get $re) (local.get $j))))
                    (local.set $i0 (v128.load (i32.add (local.get $im) (local.get $j))))
                    (local.set $r1 (v128.load (i32.add (local.get $re) (i32.add (local.get $sB) (local.get $j)))))
                    (local.set $i1 (v128.load (i32.add (local.get $im) (i32.add (local.get $sB) (local.get $j)))))
                    (local.set $tr (f32x4.sub
                      (f32x4.mul (v128.load offset=16712704 (i32.add (local.get $sB) (local.get $j))) (local.get $r1))
                      (f32x4.mul (v128.load offset=16729088 (i32.add (local.get $sB) (local.get $j))) (local.get $i1))
                    ))
                    (local.set $ti (f32x4.add
                      (f32x4.mul (v128.load offset=16712704 (i32.add (local.get $sB) (local.get $j))) (local.get $i1))
                      (f32x4.mul (v128.load offset=16729088 (i32.add (local.get $sB) (local.get $j))) (local.get $r1))
                    ))
                    (local.set $er  (f32x4.add (local.get $r0) (local.get $tr)))
                    (local.set $ei  (f32x4.add (local.get $i0) (local.get $ti)))
                    (local.set $or_ (f32x4.sub (local.get $r0) (local.get $tr)))
                    (local.set $oi  (f32x4.sub (local.get $i0) (local.get $ti)))
                    (local.set $sp0 (i32.add (local.get $specF) (i32.shl (local.get $j) (i32.const 1))))
                    (local.set $sp1 (i32.add (local.get $sp0) (i32.shl (local.get $sB) (i32.const 1))))
                    (v128.store offset=0  (local.get $sp0) (i8x16.shuffle 0 1 2 3 16 17 18 19 4 5 6 7 20 21 22 23 (local.get $er) (local.get $ei)))
                    (v128.store offset=16 (local.get $sp0) (i8x16.shuffle 8 9 10 11 24 25 26 27 12 13 14 15 28 29 30 31 (local.get $er) (local.get $ei)))
                    (v128.store offset=0  (local.get $sp1) (i8x16.shuffle 0 1 2 3 16 17 18 19 4 5 6 7 20 21 22 23 (local.get $or_) (local.get $oi)))
                    (v128.store offset=16 (local.get $sp1) (i8x16.shuffle 8 9 10 11 24 25 26 27 12 13 14 15 28 29 30 31 (local.get $or_) (local.get $oi)))
                    (local.set $j (i32.add (local.get $j) (i32.const 16)))
                    (br $fr2_loop)
                  )
                )
              )
            )
          )
        )

        (local.set $frame (i32.add (local.get $frame) (i32.const 1)))
        (br $frames_loop)
      )
    )
  )
)
