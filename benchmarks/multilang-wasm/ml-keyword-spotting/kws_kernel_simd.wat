;; ml.keyword-spotting.v1 - Hand-written Raw WAT SIMD128 kernel (Track B)
;; Exports: memory (120 pages = 7864320 bytes), kws_run () -> i32
;;
;; Memory layout:
;;     4096 ..   14623  Frozen constants & SIMD-packed weight tables (10,528 B)
;;                      -  4096 ( 960B): WINDOW_Q15_I16 (480 x i16)
;;                      -  5056 ( 960B): BITREV_PAIRS (240 x [u16 addr_i, u16 addr_j] in RE_BUF)
;;                      -  6016 (2048B): TW_RE_STAGE (512 x i32 contiguous stage twiddles)
;;                      -  8064 (2048B): TW_IM_STAGE (512 x i32 contiguous stage twiddles)
;;                      - 10112 (  32B): MEL_BOUNDS (11 x u16 byte offsets + pad)
;;                      - 10144 ( 240B): DCT_PACKED (3 groups x 5 pairs x i16x8)
;;                      - 10384 (2560B): NORM_LUT (10 x 256 x i8)
;;                      - 12944 ( 320B): CONV0_W_PAIR (10 kr x [w01, w23] i8x16)
;;                      - 13264 (  32B): CONV0_BIAS (8 x i32)
;;                      - 13296 ( 576B): DW_W (4 blocks x 9 taps x 16 i8 duplicated)
;;                      - 13872 ( 128B): DW_BIAS (4 blocks x 8 x i32)
;;                      - 14000 ( 256B): PW_W_PAIR (4 blocks x [w01, w23, w45, w67] i8x16)
;;                      - 14256 ( 128B): PW_BIAS (4 blocks x 8 x i32)
;;                      - 14384 ( 192B): DENSE_W (3 class groups x 4 pairs x i16x8)
;;                      - 14576 (  48B): DENSE_BIAS (12 x i32)
;;    16384 ..   18431  RE_BUF (512 x i32; fits in u16 byte address for bitrev table)
;;    18432 ..   20479  IM_BUF (512 x i32)
;;    20480 ..   20511  BANDS_I16 (16 x i16)
;;    20512 ..   21599  ACT_A (1000 B active + 88 B zero tail for branchless DW)
;;    21600 ..   22687  ACT_B (1000 B active + 88 B zero tail for branchless DW)
;;  1048576 .. 1241855  PCM_OFFSET (host writes 193,280 B PCM16LE input)
;;  4194304 .. 4197303  FEATURES_OFFSET (300 x 10 i8; also read directly as Conv0 history)
;;  5242880 .. 5257279  SCORES_OFFSET (300 x 12 i32)
;;  6291456 .. 6294667  RESULTS_OFFSET (DETECTIONS @+0, COUNTERS[17] @+3072, FNVS[3] @+3200)

(module
  (memory (export "memory") 120)

  ;; ---------------------------------------------------------------------------
  ;; FNV-1a 32-bit digest
  ;; ---------------------------------------------------------------------------
  (func $fnv1a (param $ptr i32) (param $len i32) (result i32)
    (local $hash i32)
    (local $end i32)
    (local.set $hash (i32.const 0x811c9dc5))
    (local.set $end (i32.add (local.get $ptr) (local.get $len)))
    (block $done
      (loop $lp
        (br_if $done (i32.ge_u (local.get $ptr) (local.get $end)))
        (local.set $hash
          (i32.mul
            (i32.xor (local.get $hash) (i32.load8_u (local.get $ptr)))
            (i32.const 0x01000193)))
        (local.set $ptr (i32.add (local.get $ptr) (i32.const 1)))
        (br $lp)
      )
    )
    (local.get $hash)
  )

  ;; ---------------------------------------------------------------------------
  ;; Feature extraction for one hop:
  ;;   1. SIMD i16x8 Hann windowing (8 samples/iter via i32x4.extmul_i16x8_s)
  ;;   2. Precomputed 240-pair bit-reversal swaps (4x unrolled, u16 direct addrs)
  ;;   3. Fused SIMD128 radix-4 Stage 1+2 FFT (overwrites both RE_BUF and IM_BUF)
  ;;   4. Hoisted Stage 3 (len=8) + Stage 4 (len=16) + Stages 5..8 SIMD128 FFT
  ;;   5. Fused Stage 9 + L1 magnitude |re|+|im| (skips unused bins 257..511)
  ;;   6. Vectorized Mel band sums + branchless (31 - i32.clz) ilog2
  ;;   7. SIMD128 i32x4.dot_i16x8_s DCT + NORM_LUT -> ALL_FEATURES directly
  ;; ---------------------------------------------------------------------------
  (func $feature_for_hop (param $hop i32) (param $feat_out i32)
    (local $pcm_ptr i32) (local $off i32) (local $p i32)
    (local $a i32) (local $b i32) (local $tmp i32)
    (local $half_b i32) (local $len_b i32) (local $start_b i32)
    (local $tw_r_base i32) (local $tw_i_base i32)
    (local $idx_a i32) (local $idx_b i32)
    (local $band i32) (local $bin_b i32) (local $end_b i32) (local $end_vec i32) (local $sum i32)
    (local $v0 v128) (local $v1 v128)
    (local $ar v128) (local $ai v128) (local $br v128) (local $bi v128)
    (local $wr v128) (local $wi v128) (local $wr1 v128) (local $wi1 v128)
    (local $tr v128) (local $ti v128)
    (local $se v128) (local $so v128)
    (local $rt v128) (local $rb v128) (local $it v128) (local $ib v128)
    (local $v_zero v128) (local $v_wr1 v128) (local $v_w2 v128)
    (local $bp0 v128) (local $bp1 v128) (local $bp2 v128) (local $bp3 v128) (local $bp4 v128)
    (local $v_min128 v128) (local $v_max127 v128) (local $v_128 v128)

    (local.set $v_zero (v128.const i32x4 0 0 0 0))

    ;; 1. Hann windowing (480 i16 samples, 8 samples/iter)
    (local.set $pcm_ptr (i32.add (i32.const 1048576) (i32.mul (local.get $hop) (i32.const 640))))
    (local.set $off (i32.const 0))
    (loop $win_lp
      (local.set $v0 (v128.load (i32.add (local.get $pcm_ptr) (local.get $off))))
      (local.set $v1 (v128.load offset=4096 (local.get $off)))
      (local.set $idx_a (i32.shl (local.get $off) (i32.const 1)))
      (v128.store offset=16384 (local.get $idx_a)
        (i32x4.shr_s (i32x4.extmul_low_i16x8_s (local.get $v0) (local.get $v1)) (i32.const 15)))
      (v128.store offset=16400 (local.get $idx_a)
        (i32x4.shr_s (i32x4.extmul_high_i16x8_s (local.get $v0) (local.get $v1)) (i32.const 15)))
      (local.set $off (i32.add (local.get $off) (i32.const 16)))
      (br_if $win_lp (i32.lt_u (local.get $off) (i32.const 960)))
    )
    ;; Zero tail RE_BUF[480..511]
    (v128.store (i32.const 18304) (local.get $v_zero))
    (v128.store (i32.const 18320) (local.get $v_zero))
    (v128.store (i32.const 18336) (local.get $v_zero))
    (v128.store (i32.const 18352) (local.get $v_zero))
    (v128.store (i32.const 18368) (local.get $v_zero))
    (v128.store (i32.const 18384) (local.get $v_zero))
    (v128.store (i32.const 18400) (local.get $v_zero))
    (v128.store (i32.const 18416) (local.get $v_zero))

    ;; 2. Bit-reversal swaps (240 pairs, unrolled 4x = 60 iters)
    (local.set $p (i32.const 5056))
    (loop $bitrev_lp
      (local.set $a (i32.load16_u offset=0 (local.get $p)))
      (local.set $b (i32.load16_u offset=2 (local.get $p)))
      (local.set $tmp (i32.load (local.get $a)))
      (i32.store (local.get $a) (i32.load (local.get $b)))
      (i32.store (local.get $b) (local.get $tmp))

      (local.set $a (i32.load16_u offset=4 (local.get $p)))
      (local.set $b (i32.load16_u offset=6 (local.get $p)))
      (local.set $tmp (i32.load (local.get $a)))
      (i32.store (local.get $a) (i32.load (local.get $b)))
      (i32.store (local.get $b) (local.get $tmp))

      (local.set $a (i32.load16_u offset=8 (local.get $p)))
      (local.set $b (i32.load16_u offset=10 (local.get $p)))
      (local.set $tmp (i32.load (local.get $a)))
      (i32.store (local.get $a) (i32.load (local.get $b)))
      (i32.store (local.get $b) (local.get $tmp))

      (local.set $a (i32.load16_u offset=12 (local.get $p)))
      (local.set $b (i32.load16_u offset=14 (local.get $p)))
      (local.set $tmp (i32.load (local.get $a)))
      (i32.store (local.get $a) (i32.load (local.get $b)))
      (i32.store (local.get $b) (local.get $tmp))

      (local.set $p (i32.add (local.get $p) (i32.const 16)))
      (br_if $bitrev_lp (i32.lt_u (local.get $p) (i32.const 6016)))
    )

    ;; 3. Fused FFT Stage 1 + Stage 2 (64 iters x 8 elems)
    (local.set $v_wr1 (v128.const i32x4 32767 32767 32767 32767))
    (local.set $v_w2  (v128.const i32x4 32767 -32767 32767 -32767))
    (local.set $off (i32.const 0))
    (loop $s12_lp
      (local.set $v0 (v128.load offset=16384 (local.get $off)))
      (local.set $v1 (v128.load offset=16400 (local.get $off)))
      (local.set $ar (i8x16.shuffle 0 1 2 3 8 9 10 11 16 17 18 19 24 25 26 27 (local.get $v0) (local.get $v1)))
      (local.set $br (i8x16.shuffle 4 5 6 7 12 13 14 15 20 21 22 23 28 29 30 31 (local.get $v0) (local.get $v1)))
      (local.set $tr (i32x4.shr_s (i32x4.mul (local.get $br) (local.get $v_wr1)) (i32.const 15)))
      (local.set $se (i32x4.shr_s (i32x4.add (local.get $ar) (local.get $tr)) (i32.const 1)))
      (local.set $so (i32x4.shr_s (i32x4.sub (local.get $ar) (local.get $tr)) (i32.const 1)))
      (local.set $ar (i8x16.shuffle 0 1 2 3 16 17 18 19 8 9 10 11 24 25 26 27 (local.get $se) (local.get $so)))
      (local.set $br (i8x16.shuffle 4 5 6 7 20 21 22 23 12 13 14 15 28 29 30 31 (local.get $se) (local.get $so)))
      (local.set $v0 (i32x4.shr_s (i32x4.mul (local.get $br) (local.get $v_w2)) (i32.const 15)))
      (local.set $tr (i8x16.shuffle 0 1 2 3 16 17 18 19 8 9 10 11 24 25 26 27 (local.get $v0) (local.get $v_zero)))
      (local.set $ti (i8x16.shuffle 16 17 18 19 4 5 6 7 24 25 26 27 12 13 14 15 (local.get $v0) (local.get $v_zero)))
      (local.set $rt (i32x4.shr_s (i32x4.add (local.get $ar) (local.get $tr)) (i32.const 1)))
      (local.set $rb (i32x4.shr_s (i32x4.sub (local.get $ar) (local.get $tr)) (i32.const 1)))
      (local.set $it (i32x4.shr_s (local.get $ti) (i32.const 1)))
      (local.set $ib (i32x4.shr_s (i32x4.neg (local.get $ti)) (i32.const 1)))
      (v128.store offset=16384 (local.get $off)
        (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $rt) (local.get $rb)))
      (v128.store offset=16400 (local.get $off)
        (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $rt) (local.get $rb)))
      (v128.store offset=18432 (local.get $off)
        (i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23 (local.get $it) (local.get $ib)))
      (v128.store offset=18448 (local.get $off)
        (i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31 (local.get $it) (local.get $ib)))
      (local.set $off (i32.add (local.get $off) (i32.const 32)))
      (br_if $s12_lp (i32.lt_u (local.get $off) (i32.const 2048)))
    )

    ;; 4. Specialized Stage 3 (len=8, half_b=16): hoist wr, wi
    (local.set $wr (v128.load (i32.const 6032)))
    (local.set $wi (v128.load (i32.const 8080)))
    (local.set $off (i32.const 0))
    (loop $s3_lp
      (local.set $br (v128.load offset=16400 (local.get $off)))
      (local.set $bi (v128.load offset=18448 (local.get $off)))
      (local.set $tr (i32x4.shr_s (i32x4.sub (i32x4.mul (local.get $br) (local.get $wr)) (i32x4.mul (local.get $bi) (local.get $wi))) (i32.const 15)))
      (local.set $ti (i32x4.shr_s (i32x4.add (i32x4.mul (local.get $br) (local.get $wi)) (i32x4.mul (local.get $bi) (local.get $wr))) (i32.const 15)))
      (local.set $ar (v128.load offset=16384 (local.get $off)))
      (local.set $ai (v128.load offset=18432 (local.get $off)))
      (v128.store offset=16384 (local.get $off) (i32x4.shr_s (i32x4.add (local.get $ar) (local.get $tr)) (i32.const 1)))
      (v128.store offset=18432 (local.get $off) (i32x4.shr_s (i32x4.add (local.get $ai) (local.get $ti)) (i32.const 1)))
      (v128.store offset=16400 (local.get $off) (i32x4.shr_s (i32x4.sub (local.get $ar) (local.get $tr)) (i32.const 1)))
      (v128.store offset=18448 (local.get $off) (i32x4.shr_s (i32x4.sub (local.get $ai) (local.get $ti)) (i32.const 1)))
      (local.set $off (i32.add (local.get $off) (i32.const 32)))
      (br_if $s3_lp (i32.lt_u (local.get $off) (i32.const 2048)))
    )

    ;; 5. Specialized Stage 4 (len=16, half_b=32): hoist wr0, wi0, wr1, wi1
    (local.set $wr  (v128.load (i32.const 6048)))
    (local.set $wi  (v128.load (i32.const 8096)))
    (local.set $wr1 (v128.load (i32.const 6064)))
    (local.set $wi1 (v128.load (i32.const 8112)))
    (local.set $off (i32.const 0))
    (loop $s4_lp
      (local.set $br (v128.load offset=16416 (local.get $off)))
      (local.set $bi (v128.load offset=18464 (local.get $off)))
      (local.set $tr (i32x4.shr_s (i32x4.sub (i32x4.mul (local.get $br) (local.get $wr)) (i32x4.mul (local.get $bi) (local.get $wi))) (i32.const 15)))
      (local.set $ti (i32x4.shr_s (i32x4.add (i32x4.mul (local.get $br) (local.get $wi)) (i32x4.mul (local.get $bi) (local.get $wr))) (i32.const 15)))
      (local.set $ar (v128.load offset=16384 (local.get $off)))
      (local.set $ai (v128.load offset=18432 (local.get $off)))
      (v128.store offset=16384 (local.get $off) (i32x4.shr_s (i32x4.add (local.get $ar) (local.get $tr)) (i32.const 1)))
      (v128.store offset=18432 (local.get $off) (i32x4.shr_s (i32x4.add (local.get $ai) (local.get $ti)) (i32.const 1)))
      (v128.store offset=16416 (local.get $off) (i32x4.shr_s (i32x4.sub (local.get $ar) (local.get $tr)) (i32.const 1)))
      (v128.store offset=18464 (local.get $off) (i32x4.shr_s (i32x4.sub (local.get $ai) (local.get $ti)) (i32.const 1)))

      (local.set $br (v128.load offset=16432 (local.get $off)))
      (local.set $bi (v128.load offset=18480 (local.get $off)))
      (local.set $tr (i32x4.shr_s (i32x4.sub (i32x4.mul (local.get $br) (local.get $wr1)) (i32x4.mul (local.get $bi) (local.get $wi1))) (i32.const 15)))
      (local.set $ti (i32x4.shr_s (i32x4.add (i32x4.mul (local.get $br) (local.get $wi1)) (i32x4.mul (local.get $bi) (local.get $wr1))) (i32.const 15)))
      (local.set $ar (v128.load offset=16400 (local.get $off)))
      (local.set $ai (v128.load offset=18448 (local.get $off)))
      (v128.store offset=16400 (local.get $off) (i32x4.shr_s (i32x4.add (local.get $ar) (local.get $tr)) (i32.const 1)))
      (v128.store offset=18448 (local.get $off) (i32x4.shr_s (i32x4.add (local.get $ai) (local.get $ti)) (i32.const 1)))
      (v128.store offset=16432 (local.get $off) (i32x4.shr_s (i32x4.sub (local.get $ar) (local.get $tr)) (i32.const 1)))
      (v128.store offset=18480 (local.get $off) (i32x4.shr_s (i32x4.sub (local.get $ai) (local.get $ti)) (i32.const 1)))

      (local.set $off (i32.add (local.get $off) (i32.const 64)))
      (br_if $s4_lp (i32.lt_u (local.get $off) (i32.const 2048)))
    )

    ;; 6. FFT Stages 5..8 (half_b = 64, 128, 256, 512 bytes)
    (local.set $half_b (i32.const 64))
    (loop $stage_lp
      (local.set $len_b (i32.shl (local.get $half_b) (i32.const 1)))
      (local.set $tw_r_base (i32.add (i32.const 6016) (local.get $half_b)))
      (local.set $tw_i_base (i32.add (i32.const 8064) (local.get $half_b)))
      (local.set $start_b (i32.const 0))
      (loop $block_lp
        (local.set $off (i32.const 0))
        (loop $bfly_lp
          (local.set $idx_a (i32.add (local.get $start_b) (local.get $off)))
          (local.set $idx_b (i32.add (local.get $idx_a) (local.get $half_b)))
          (local.set $br (v128.load offset=16384 (local.get $idx_b)))
          (local.set $bi (v128.load offset=18432 (local.get $idx_b)))
          (local.set $wr (v128.load (i32.add (local.get $tw_r_base) (local.get $off))))
          (local.set $wi (v128.load (i32.add (local.get $tw_i_base) (local.get $off))))
          (local.set $tr (i32x4.shr_s (i32x4.sub (i32x4.mul (local.get $br) (local.get $wr)) (i32x4.mul (local.get $bi) (local.get $wi))) (i32.const 15)))
          (local.set $ti (i32x4.shr_s (i32x4.add (i32x4.mul (local.get $br) (local.get $wi)) (i32x4.mul (local.get $bi) (local.get $wr))) (i32.const 15)))
          (local.set $ar (v128.load offset=16384 (local.get $idx_a)))
          (local.set $ai (v128.load offset=18432 (local.get $idx_a)))
          (v128.store offset=16384 (local.get $idx_a) (i32x4.shr_s (i32x4.add (local.get $ar) (local.get $tr)) (i32.const 1)))
          (v128.store offset=18432 (local.get $idx_a) (i32x4.shr_s (i32x4.add (local.get $ai) (local.get $ti)) (i32.const 1)))
          (v128.store offset=16384 (local.get $idx_b) (i32x4.shr_s (i32x4.sub (local.get $ar) (local.get $tr)) (i32.const 1)))
          (v128.store offset=18432 (local.get $idx_b) (i32x4.shr_s (i32x4.sub (local.get $ai) (local.get $ti)) (i32.const 1)))
          (local.set $off (i32.add (local.get $off) (i32.const 16)))
          (br_if $bfly_lp (i32.lt_u (local.get $off) (local.get $half_b)))
        )
        (local.set $start_b (i32.add (local.get $start_b) (local.get $len_b)))
        (br_if $block_lp (i32.lt_u (local.get $start_b) (i32.const 2048)))
      )
      (local.set $half_b (local.get $len_b))
      (br_if $stage_lp (i32.le_u (local.get $half_b) (i32.const 512)))
    )

    ;; 7. Fused Stage 9 (len=512) + L1 Magnitude |re|+|im| -> RE_BUF[0..256]
    (local.set $br (v128.load (i32.const 17408)))
    (local.set $bi (v128.load (i32.const 19456)))
    (local.set $wr (v128.load (i32.const 7040)))
    (local.set $wi (v128.load (i32.const 9088)))
    (local.set $tr (i32x4.shr_s (i32x4.sub (i32x4.mul (local.get $br) (local.get $wr)) (i32x4.mul (local.get $bi) (local.get $wi))) (i32.const 15)))
    (local.set $ti (i32x4.shr_s (i32x4.add (i32x4.mul (local.get $br) (local.get $wi)) (i32x4.mul (local.get $bi) (local.get $wr))) (i32.const 15)))
    (local.set $ar (v128.load (i32.const 16384)))
    (local.set $ai (v128.load (i32.const 18432)))
    (v128.store (i32.const 16384)
      (i32x4.add (i32x4.abs (i32x4.shr_s (i32x4.add (local.get $ar) (local.get $tr)) (i32.const 1)))
                 (i32x4.abs (i32x4.shr_s (i32x4.add (local.get $ai) (local.get $ti)) (i32.const 1)))))
    (local.set $v0
      (i32x4.add (i32x4.abs (i32x4.shr_s (i32x4.sub (local.get $ar) (local.get $tr)) (i32.const 1)))
                 (i32x4.abs (i32x4.shr_s (i32x4.sub (local.get $ai) (local.get $ti)) (i32.const 1)))))
    (i32.store (i32.const 17408) (i32x4.extract_lane 0 (local.get $v0)))

    (local.set $off (i32.const 16))
    (loop $s9_lp
      (local.set $br (v128.load offset=17408 (local.get $off)))
      (local.set $bi (v128.load offset=19456 (local.get $off)))
      (local.set $wr (v128.load offset=7040 (local.get $off)))
      (local.set $wi (v128.load offset=9088 (local.get $off)))
      (local.set $tr (i32x4.shr_s (i32x4.sub (i32x4.mul (local.get $br) (local.get $wr)) (i32x4.mul (local.get $bi) (local.get $wi))) (i32.const 15)))
      (local.set $ti (i32x4.shr_s (i32x4.add (i32x4.mul (local.get $br) (local.get $wi)) (i32x4.mul (local.get $bi) (local.get $wr))) (i32.const 15)))
      (local.set $ar (v128.load offset=16384 (local.get $off)))
      (local.set $ai (v128.load offset=18432 (local.get $off)))
      (v128.store offset=16384 (local.get $off)
        (i32x4.add (i32x4.abs (i32x4.shr_s (i32x4.add (local.get $ar) (local.get $tr)) (i32.const 1)))
                   (i32x4.abs (i32x4.shr_s (i32x4.add (local.get $ai) (local.get $ti)) (i32.const 1)))))
      (local.set $off (i32.add (local.get $off) (i32.const 16)))
      (br_if $s9_lp (i32.lt_u (local.get $off) (i32.const 1024)))
    )

    ;; 8. Mel band sums over RE_BUF[1..256] + branchless ilog2 -> BANDS_I16@20480
    (local.set $band (i32.const 0))
    (loop $band_lp
      (local.set $p (i32.shl (local.get $band) (i32.const 1)))
      (local.set $bin_b (i32.load16_u offset=10112 (local.get $p)))
      (local.set $end_b (i32.load16_u offset=10114 (local.get $p)))
      (local.set $end_vec (i32.sub (local.get $end_b) (i32.const 16)))
      (local.set $v0 (local.get $v_zero))
      (loop $mel_vec_lp
        (local.set $v0 (i32x4.add (local.get $v0) (v128.load offset=16384 (local.get $bin_b))))
        (local.set $bin_b (i32.add (local.get $bin_b) (i32.const 16)))
        (br_if $mel_vec_lp (i32.le_u (local.get $bin_b) (local.get $end_vec)))
      )
      (local.set $sum
        (i32.add (i32.const 1)
          (i32.add
            (i32.add (i32x4.extract_lane 0 (local.get $v0)) (i32x4.extract_lane 1 (local.get $v0)))
            (i32.add (i32x4.extract_lane 2 (local.get $v0)) (i32x4.extract_lane 3 (local.get $v0))))))
      (loop $mel_tail_lp
        (local.set $sum (i32.add (local.get $sum) (i32.load offset=16384 (local.get $bin_b))))
        (local.set $bin_b (i32.add (local.get $bin_b) (i32.const 4)))
        (br_if $mel_tail_lp (i32.lt_u (local.get $bin_b) (local.get $end_b)))
      )
      (i32.store16 offset=20480 (local.get $p) (i32.sub (i32.const 31) (i32.clz (local.get $sum))))
      (local.set $band (i32.add (local.get $band) (i32.const 1)))
      (br_if $band_lp (i32.lt_u (local.get $band) (i32.const 10)))
    )

    ;; 9. SIMD128 DCT + NORM_LUT -> ALL_FEATURES directly
    (local.set $bp0 (v128.load32_splat (i32.const 20480)))
    (local.set $bp1 (v128.load32_splat (i32.const 20484)))
    (local.set $bp2 (v128.load32_splat (i32.const 20488)))
    (local.set $bp3 (v128.load32_splat (i32.const 20492)))
    (local.set $bp4 (v128.load32_splat (i32.const 20496)))
    (local.set $v_min128 (v128.const i32x4 -128 -128 -128 -128))
    (local.set $v_max127 (v128.const i32x4 127 127 127 127))
    (local.set $v_128    (v128.const i32x4 128 128 128 128))

    (local.set $v0
      (i32x4.add (local.get $v_128) (i32x4.min_s (local.get $v_max127) (i32x4.max_s (local.get $v_min128)
        (i32x4.shr_s
          (i32x4.add
            (i32x4.add
              (i32x4.add (i32x4.dot_i16x8_s (local.get $bp0) (v128.load (i32.const 10144)))
                         (i32x4.dot_i16x8_s (local.get $bp1) (v128.load (i32.const 10160))))
              (i32x4.add (i32x4.dot_i16x8_s (local.get $bp2) (v128.load (i32.const 10176)))
                         (i32x4.dot_i16x8_s (local.get $bp3) (v128.load (i32.const 10192)))))
            (i32x4.dot_i16x8_s (local.get $bp4) (v128.load (i32.const 10208))))
          (i32.const 13))))))
    (i32.store8 offset=0 (local.get $feat_out) (i32.load8_u offset=10384 (i32x4.extract_lane 0 (local.get $v0))))
    (i32.store8 offset=1 (local.get $feat_out) (i32.load8_u offset=10640 (i32x4.extract_lane 1 (local.get $v0))))
    (i32.store8 offset=2 (local.get $feat_out) (i32.load8_u offset=10896 (i32x4.extract_lane 2 (local.get $v0))))
    (i32.store8 offset=3 (local.get $feat_out) (i32.load8_u offset=11152 (i32x4.extract_lane 3 (local.get $v0))))

    (local.set $v0
      (i32x4.add (local.get $v_128) (i32x4.min_s (local.get $v_max127) (i32x4.max_s (local.get $v_min128)
        (i32x4.shr_s
          (i32x4.add
            (i32x4.add
              (i32x4.add (i32x4.dot_i16x8_s (local.get $bp0) (v128.load (i32.const 10224)))
                         (i32x4.dot_i16x8_s (local.get $bp1) (v128.load (i32.const 10240))))
              (i32x4.add (i32x4.dot_i16x8_s (local.get $bp2) (v128.load (i32.const 10256)))
                         (i32x4.dot_i16x8_s (local.get $bp3) (v128.load (i32.const 10272)))))
            (i32x4.dot_i16x8_s (local.get $bp4) (v128.load (i32.const 10288))))
          (i32.const 13))))))
    (i32.store8 offset=4 (local.get $feat_out) (i32.load8_u offset=11408 (i32x4.extract_lane 0 (local.get $v0))))
    (i32.store8 offset=5 (local.get $feat_out) (i32.load8_u offset=11664 (i32x4.extract_lane 1 (local.get $v0))))
    (i32.store8 offset=6 (local.get $feat_out) (i32.load8_u offset=11920 (i32x4.extract_lane 2 (local.get $v0))))
    (i32.store8 offset=7 (local.get $feat_out) (i32.load8_u offset=12176 (i32x4.extract_lane 3 (local.get $v0))))

    (local.set $v0
      (i32x4.add (local.get $v_128) (i32x4.min_s (local.get $v_max127) (i32x4.max_s (local.get $v_min128)
        (i32x4.shr_s
          (i32x4.add
            (i32x4.add
              (i32x4.add (i32x4.dot_i16x8_s (local.get $bp0) (v128.load (i32.const 10304)))
                         (i32x4.dot_i16x8_s (local.get $bp1) (v128.load (i32.const 10320))))
              (i32x4.add (i32x4.dot_i16x8_s (local.get $bp2) (v128.load (i32.const 10336)))
                         (i32x4.dot_i16x8_s (local.get $bp3) (v128.load (i32.const 10352)))))
            (i32x4.dot_i16x8_s (local.get $bp4) (v128.load (i32.const 10368))))
          (i32.const 13))))))
    (i32.store8 offset=8 (local.get $feat_out) (i32.load8_u offset=12432 (i32x4.extract_lane 0 (local.get $v0))))
    (i32.store8 offset=9 (local.get $feat_out) (i32.load8_u offset=12688 (i32x4.extract_lane 1 (local.get $v0))))
  )

  ;; ---------------------------------------------------------------------------
  ;; Conv0: 5-column register-blocked SIMD128 convolution reading directly from
  ;; ALL_FEATURES@4194304 (zero context-shift copies) with exact active kr bounds,
  ;; 2 paired i8x16 weight loads/kr (w01, w23), dup.16b lane broadcasts,
  ;; i16x8.extmul_low/high_i8x16_s, and clamped-u32 ReLU requantization.
  ;; ---------------------------------------------------------------------------
  (func $conv0_layer (param $hop i32)
    (local $row i32) (local $r_min i32) (local $r0 i32) (local $kr_start i32) (local $kr_end i32)
    (local $feat_ptr i32) (local $w_ptr i32) (local $w_end i32) (local $out_row i32)
    (local $l0 v128) (local $h0 v128) (local $l1 v128) (local $h1 v128)
    (local $l2 v128) (local $h2 v128) (local $l3 v128) (local $h3 v128)
    (local $l4 v128) (local $h4 v128)
    (local $w01 v128) (local $w23 v128)
    (local $raw v128) (local $xa v128) (local $xb v128)
    (local $sa v128) (local $sb v128)
    (local $q0 v128) (local $q1 v128)

    (local.set $r_min (i32.sub (i32.const 48) (local.get $hop)))
    (if (i32.lt_s (local.get $r_min) (i32.const 0)) (then (local.set $r_min (i32.const 0))))

    (local.set $row (i32.const 0))
    (local.set $out_row (i32.const 20512))
    (loop $row_lp
      (local.set $r0 (i32.sub (i32.shl (local.get $row) (i32.const 1)) (i32.const 4)))
      (local.set $kr_start (i32.sub (local.get $r_min) (local.get $r0)))
      (if (i32.lt_s (local.get $kr_start) (i32.const 0)) (then (local.set $kr_start (i32.const 0))))
      (local.set $kr_end (i32.sub (i32.const 49) (local.get $r0)))
      (if (i32.gt_s (local.get $kr_end) (i32.const 10)) (then (local.set $kr_end (i32.const 10))))

      (if (i32.lt_s (local.get $kr_start) (local.get $kr_end))
        (then
          (local.set $l0 (v128.load (i32.const 13264))) (local.set $h0 (v128.load (i32.const 13280)))
          (local.set $l1 (local.get $l0)) (local.set $h1 (local.get $h0))
          (local.set $l2 (local.get $l0)) (local.set $h2 (local.get $h0))
          (local.set $l3 (local.get $l0)) (local.set $h3 (local.get $h0))
          (local.set $l4 (local.get $l0)) (local.set $h4 (local.get $h0))

          (local.set $feat_ptr
            (i32.add (i32.const 4194304)
              (i32.mul (i32.sub (i32.add (local.get $hop) (i32.add (local.get $r0) (local.get $kr_start))) (i32.const 48)) (i32.const 10))))
          (local.set $w_ptr (i32.add (i32.const 12944) (i32.shl (local.get $kr_start) (i32.const 5))))
          (local.set $w_end (i32.add (i32.const 12944) (i32.shl (local.get $kr_end) (i32.const 5))))

          (loop $kr_lp
            (local.set $raw (v128.load align=1 (local.get $feat_ptr)))
            (local.set $w01 (v128.load offset=0 (local.get $w_ptr)))
            (local.set $w23 (v128.load offset=16 (local.get $w_ptr)))

            ;; col 0: (f0*w1 + f1*w2) + f2*w3  (proven in [-30080, 29845])
            (local.set $xa (i8x16.shuffle 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 (local.get $raw) (local.get $raw)))
            (local.set $xb (i8x16.shuffle 2 2 2 2 2 2 2 2 2 2 2 2 2 2 2 2 (local.get $raw) (local.get $raw)))
            (local.set $sa (i16x8.add (i16x8.add
              (i16x8.extmul_high_i8x16_s (i8x16.shuffle 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 (local.get $raw) (local.get $raw)) (local.get $w01))
              (i16x8.extmul_low_i8x16_s (local.get $xa) (local.get $w23)))
              (i16x8.extmul_high_i8x16_s (local.get $xb) (local.get $w23))))
            (local.set $l0 (i32x4.add (local.get $l0) (i32x4.extend_low_i16x8_s (local.get $sa))))
            (local.set $h0 (i32x4.add (local.get $h0) (i32x4.extend_high_i16x8_s (local.get $sa))))

            ;; col 1: (f1*w0 + f2*w1) + (f3*w2 + f4*w3)
            (local.set $sa (i16x8.add (i16x8.extmul_low_i8x16_s (local.get $xa) (local.get $w01))
                                      (i16x8.extmul_high_i8x16_s (local.get $xb) (local.get $w01))))
            (local.set $xa (i8x16.shuffle 3 3 3 3 3 3 3 3 3 3 3 3 3 3 3 3 (local.get $raw) (local.get $raw)))
            (local.set $xb (i8x16.shuffle 4 4 4 4 4 4 4 4 4 4 4 4 4 4 4 4 (local.get $raw) (local.get $raw)))
            (local.set $sb (i16x8.add (i16x8.extmul_low_i8x16_s (local.get $xa) (local.get $w23))
                                      (i16x8.extmul_high_i8x16_s (local.get $xb) (local.get $w23))))
            (local.set $l1 (i32x4.add (local.get $l1) (i32x4.add (i32x4.extend_low_i16x8_s (local.get $sa)) (i32x4.extend_low_i16x8_s (local.get $sb)))))
            (local.set $h1 (i32x4.add (local.get $h1) (i32x4.add (i32x4.extend_high_i16x8_s (local.get $sa)) (i32x4.extend_high_i16x8_s (local.get $sb)))))

            ;; col 2: (f3*w0 + f4*w1) + (f5*w2 + f6*w3)
            (local.set $sa (i16x8.add (i16x8.extmul_low_i8x16_s (local.get $xa) (local.get $w01))
                                      (i16x8.extmul_high_i8x16_s (local.get $xb) (local.get $w01))))
            (local.set $xa (i8x16.shuffle 5 5 5 5 5 5 5 5 5 5 5 5 5 5 5 5 (local.get $raw) (local.get $raw)))
            (local.set $xb (i8x16.shuffle 6 6 6 6 6 6 6 6 6 6 6 6 6 6 6 6 (local.get $raw) (local.get $raw)))
            (local.set $sb (i16x8.add (i16x8.extmul_low_i8x16_s (local.get $xa) (local.get $w23))
                                      (i16x8.extmul_high_i8x16_s (local.get $xb) (local.get $w23))))
            (local.set $l2 (i32x4.add (local.get $l2) (i32x4.add (i32x4.extend_low_i16x8_s (local.get $sa)) (i32x4.extend_low_i16x8_s (local.get $sb)))))
            (local.set $h2 (i32x4.add (local.get $h2) (i32x4.add (i32x4.extend_high_i16x8_s (local.get $sa)) (i32x4.extend_high_i16x8_s (local.get $sb)))))

            ;; col 3: (f5*w0 + f6*w1) + (f7*w2 + f8*w3)
            (local.set $sa (i16x8.add (i16x8.extmul_low_i8x16_s (local.get $xa) (local.get $w01))
                                      (i16x8.extmul_high_i8x16_s (local.get $xb) (local.get $w01))))
            (local.set $xa (i8x16.shuffle 7 7 7 7 7 7 7 7 7 7 7 7 7 7 7 7 (local.get $raw) (local.get $raw)))
            (local.set $xb (i8x16.shuffle 8 8 8 8 8 8 8 8 8 8 8 8 8 8 8 8 (local.get $raw) (local.get $raw)))
            (local.set $sb (i16x8.add (i16x8.extmul_low_i8x16_s (local.get $xa) (local.get $w23))
                                      (i16x8.extmul_high_i8x16_s (local.get $xb) (local.get $w23))))
            (local.set $l3 (i32x4.add (local.get $l3) (i32x4.add (i32x4.extend_low_i16x8_s (local.get $sa)) (i32x4.extend_low_i16x8_s (local.get $sb)))))
            (local.set $h3 (i32x4.add (local.get $h3) (i32x4.add (i32x4.extend_high_i16x8_s (local.get $sa)) (i32x4.extend_high_i16x8_s (local.get $sb)))))

            ;; col 4: (f7*w0 + f8*w1) + f9*w2  (proven in [-32768, 32512])
            (local.set $sa (i16x8.add (i16x8.add
              (i16x8.extmul_low_i8x16_s (local.get $xa) (local.get $w01))
              (i16x8.extmul_high_i8x16_s (local.get $xb) (local.get $w01)))
              (i16x8.extmul_low_i8x16_s (i8x16.shuffle 9 9 9 9 9 9 9 9 9 9 9 9 9 9 9 9 (local.get $raw) (local.get $raw)) (local.get $w23))))
            (local.set $l4 (i32x4.add (local.get $l4) (i32x4.extend_low_i16x8_s (local.get $sa))))
            (local.set $h4 (i32x4.add (local.get $h4) (i32x4.extend_high_i16x8_s (local.get $sa))))

            (local.set $feat_ptr (i32.add (local.get $feat_ptr) (i32.const 10)))
            (local.set $w_ptr (i32.add (local.get $w_ptr) (i32.const 32)))
            (br_if $kr_lp (i32.lt_u (local.get $w_ptr) (local.get $w_end)))
          )

          (local.set $w01 (v128.const i32x4 25387 25387 25387 25387))
          (local.set $w23 (v128.const i32x4 168849 168849 168849 168849))
          (local.set $xa  (v128.const i32x4 8388608 8388608 8388608 8388608))
          (local.set $xb  (v128.const i32x4 0 0 0 0))

          (local.set $q0 (i16x8.narrow_i32x4_s
            (i32x4.shr_u (i32x4.add (i32x4.mul (i32x4.min_s (i32x4.max_s (local.get $l0) (local.get $xb)) (local.get $w23)) (local.get $w01)) (local.get $xa)) (i32.const 24))
            (i32x4.shr_u (i32x4.add (i32x4.mul (i32x4.min_s (i32x4.max_s (local.get $h0) (local.get $xb)) (local.get $w23)) (local.get $w01)) (local.get $xa)) (i32.const 24))))
          (local.set $q1 (i16x8.narrow_i32x4_s
            (i32x4.shr_u (i32x4.add (i32x4.mul (i32x4.min_s (i32x4.max_s (local.get $l1) (local.get $xb)) (local.get $w23)) (local.get $w01)) (local.get $xa)) (i32.const 24))
            (i32x4.shr_u (i32x4.add (i32x4.mul (i32x4.min_s (i32x4.max_s (local.get $h1) (local.get $xb)) (local.get $w23)) (local.get $w01)) (local.get $xa)) (i32.const 24))))
          (v128.store offset=0 (local.get $out_row) (i8x16.narrow_i16x8_s (local.get $q0) (local.get $q1)))

          (local.set $q0 (i16x8.narrow_i32x4_s
            (i32x4.shr_u (i32x4.add (i32x4.mul (i32x4.min_s (i32x4.max_s (local.get $l2) (local.get $xb)) (local.get $w23)) (local.get $w01)) (local.get $xa)) (i32.const 24))
            (i32x4.shr_u (i32x4.add (i32x4.mul (i32x4.min_s (i32x4.max_s (local.get $h2) (local.get $xb)) (local.get $w23)) (local.get $w01)) (local.get $xa)) (i32.const 24))))
          (local.set $q1 (i16x8.narrow_i32x4_s
            (i32x4.shr_u (i32x4.add (i32x4.mul (i32x4.min_s (i32x4.max_s (local.get $l3) (local.get $xb)) (local.get $w23)) (local.get $w01)) (local.get $xa)) (i32.const 24))
            (i32x4.shr_u (i32x4.add (i32x4.mul (i32x4.min_s (i32x4.max_s (local.get $h3) (local.get $xb)) (local.get $w23)) (local.get $w01)) (local.get $xa)) (i32.const 24))))
          (v128.store offset=16 (local.get $out_row) (i8x16.narrow_i16x8_s (local.get $q0) (local.get $q1)))

          (local.set $q0 (i16x8.narrow_i32x4_s
            (i32x4.shr_u (i32x4.add (i32x4.mul (i32x4.min_s (i32x4.max_s (local.get $l4) (local.get $xb)) (local.get $w23)) (local.get $w01)) (local.get $xa)) (i32.const 24))
            (i32x4.shr_u (i32x4.add (i32x4.mul (i32x4.min_s (i32x4.max_s (local.get $h4) (local.get $xb)) (local.get $w23)) (local.get $w01)) (local.get $xa)) (i32.const 24))))
          (v128.store64_lane offset=32 0 (local.get $out_row) (i8x16.narrow_i16x8_s (local.get $q0) (local.get $q0)))
        )
        (else
          ;; Empty row (all inputs 0): requantize8_relu(CONV0_BIAS, 25387) = [0, 0, 2, 0, 0, 0, 0, 0]
          (v128.store offset=0 (local.get $out_row) (v128.const i64x2 0x0000000000020000 0x0000000000020000))
          (v128.store offset=16 (local.get $out_row) (v128.const i64x2 0x0000000000020000 0x0000000000020000))
          (i64.store offset=32 (local.get $out_row) (i64.const 0x0000000000020000))
        )
      )

      (local.set $out_row (i32.add (local.get $out_row) (i32.const 40)))
      (local.set $row (i32.add (local.get $row) (i32.const 1)))
      (br_if $row_lp (i32.lt_u (local.get $row) (i32.const 25)))
    )
  )

  ;; ---------------------------------------------------------------------------
  ;; Depthwise 3x3 block:
  ;;   - Branchless 25-row sliding 3-row i8x16 window (zero tail at src+1000)
  ;;   - Proven overflow-free 3-tap i16x8 row sums + balanced i32x4 add trees
  ;;   - Exact signed clamped i32 requantization: (a*mult + (half + (a>>31))) >> 24
  ;;   - Fused 2-pixel i8x16.narrow_i16x8_s stores
  ;; ---------------------------------------------------------------------------
  (func $dw_block
    (param $src i32) (param $dst i32) (param $w_ptr i32) (param $bias_ptr i32)
    (param $mult i32) (param $min_s i32) (param $max_s i32)
    (local $src_next i32) (local $out_row i32) (local $out_end i32)
    (local $b_lo v128) (local $b_hi v128)
    (local $v_mult v128) (local $v_min_s v128) (local $v_max_s v128) (local $v_half v128)
    (local $w0 v128) (local $w1 v128) (local $w2 v128)
    (local $w3 v128) (local $w4 v128) (local $w5 v128)
    (local $w6 v128) (local $w7 v128) (local $w8 v128)
    (local $p01 v128) (local $p23 v128) (local $p4z v128)
    (local $c01 v128) (local $c23 v128) (local $c4z v128)
    (local $n01 v128) (local $n23 v128) (local $n4z v128)
    (local $s0 v128) (local $s1 v128) (local $s2 v128)
    (local $lo v128) (local $hi v128)
    (local $q0 v128) (local $q1 v128)

    (local.set $b_lo (v128.load offset=0 (local.get $bias_ptr)))
    (local.set $b_hi (v128.load offset=16 (local.get $bias_ptr)))
    (local.set $v_mult (i32x4.splat (local.get $mult)))
    (local.set $v_min_s (i32x4.splat (local.get $min_s)))
    (local.set $v_max_s (i32x4.splat (local.get $max_s)))
    (local.set $v_half (v128.const i32x4 8388608 8388608 8388608 8388608))

    (local.set $w0 (v128.load offset=0 (local.get $w_ptr)))
    (local.set $w1 (v128.load offset=16 (local.get $w_ptr)))
    (local.set $w2 (v128.load offset=32 (local.get $w_ptr)))
    (local.set $w3 (v128.load offset=48 (local.get $w_ptr)))
    (local.set $w4 (v128.load offset=64 (local.get $w_ptr)))
    (local.set $w5 (v128.load offset=80 (local.get $w_ptr)))
    (local.set $w6 (v128.load offset=96 (local.get $w_ptr)))
    (local.set $w7 (v128.load offset=112 (local.get $w_ptr)))
    (local.set $w8 (v128.load offset=128 (local.get $w_ptr)))

    (local.set $p01 (v128.const i32x4 0 0 0 0))
    (local.set $p23 (local.get $p01))
    (local.set $p4z (local.get $p01))
    (local.set $c01 (v128.load offset=0 (local.get $src)))
    (local.set $c23 (v128.load offset=16 (local.get $src)))
    (local.set $c4z (v128.load64_zero offset=32 (local.get $src)))

    (local.set $src_next (i32.add (local.get $src) (i32.const 40)))
    (local.set $out_row (local.get $dst))
    (local.set $out_end (i32.add (local.get $dst) (i32.const 1000)))

    (loop $row_lp
      (local.set $n01 (v128.load offset=0 (local.get $src_next)))
      (local.set $n23 (v128.load offset=16 (local.get $src_next)))
      (local.set $n4z (v128.load64_zero offset=32 (local.get $src_next)))
      (local.set $src_next (i32.add (local.get $src_next) (i32.const 40)))

      ;; col 0
      (local.set $s0 (i16x8.add (i16x8.extmul_low_i8x16_s (local.get $p01) (local.get $w1)) (i16x8.extmul_high_i8x16_s (local.get $p01) (local.get $w2))))
      (local.set $s1 (i16x8.add (i16x8.extmul_low_i8x16_s (local.get $c01) (local.get $w4)) (i16x8.extmul_high_i8x16_s (local.get $c01) (local.get $w5))))
      (local.set $s2 (i16x8.add (i16x8.extmul_low_i8x16_s (local.get $n01) (local.get $w7)) (i16x8.extmul_high_i8x16_s (local.get $n01) (local.get $w8))))
      (local.set $lo (i32x4.min_s (i32x4.max_s (i32x4.add (i32x4.add (local.get $b_lo) (i32x4.extend_low_i16x8_s (local.get $s0))) (i32x4.add (i32x4.extend_low_i16x8_s (local.get $s1)) (i32x4.extend_low_i16x8_s (local.get $s2)))) (local.get $v_min_s)) (local.get $v_max_s)))
      (local.set $hi (i32x4.min_s (i32x4.max_s (i32x4.add (i32x4.add (local.get $b_hi) (i32x4.extend_high_i16x8_s (local.get $s0))) (i32x4.add (i32x4.extend_high_i16x8_s (local.get $s1)) (i32x4.extend_high_i16x8_s (local.get $s2)))) (local.get $v_min_s)) (local.get $v_max_s)))
      (local.set $q0 (i16x8.narrow_i32x4_s
        (i32x4.shr_s (i32x4.add (i32x4.mul (local.get $lo) (local.get $v_mult)) (i32x4.add (local.get $v_half) (i32x4.shr_s (local.get $lo) (i32.const 31)))) (i32.const 24))
        (i32x4.shr_s (i32x4.add (i32x4.mul (local.get $hi) (local.get $v_mult)) (i32x4.add (local.get $v_half) (i32x4.shr_s (local.get $hi) (i32.const 31)))) (i32.const 24))))

      ;; col 1
      (local.set $s0 (i16x8.add (i16x8.add (i16x8.extmul_low_i8x16_s (local.get $p01) (local.get $w0)) (i16x8.extmul_high_i8x16_s (local.get $p01) (local.get $w1))) (i16x8.extmul_low_i8x16_s (local.get $p23) (local.get $w2))))
      (local.set $s1 (i16x8.add (i16x8.add (i16x8.extmul_low_i8x16_s (local.get $c01) (local.get $w3)) (i16x8.extmul_high_i8x16_s (local.get $c01) (local.get $w4))) (i16x8.extmul_low_i8x16_s (local.get $c23) (local.get $w5))))
      (local.set $s2 (i16x8.add (i16x8.add (i16x8.extmul_low_i8x16_s (local.get $n01) (local.get $w6)) (i16x8.extmul_high_i8x16_s (local.get $n01) (local.get $w7))) (i16x8.extmul_low_i8x16_s (local.get $n23) (local.get $w8))))
      (local.set $lo (i32x4.min_s (i32x4.max_s (i32x4.add (i32x4.add (local.get $b_lo) (i32x4.extend_low_i16x8_s (local.get $s0))) (i32x4.add (i32x4.extend_low_i16x8_s (local.get $s1)) (i32x4.extend_low_i16x8_s (local.get $s2)))) (local.get $v_min_s)) (local.get $v_max_s)))
      (local.set $hi (i32x4.min_s (i32x4.max_s (i32x4.add (i32x4.add (local.get $b_hi) (i32x4.extend_high_i16x8_s (local.get $s0))) (i32x4.add (i32x4.extend_high_i16x8_s (local.get $s1)) (i32x4.extend_high_i16x8_s (local.get $s2)))) (local.get $v_min_s)) (local.get $v_max_s)))
      (local.set $q1 (i16x8.narrow_i32x4_s
        (i32x4.shr_s (i32x4.add (i32x4.mul (local.get $lo) (local.get $v_mult)) (i32x4.add (local.get $v_half) (i32x4.shr_s (local.get $lo) (i32.const 31)))) (i32.const 24))
        (i32x4.shr_s (i32x4.add (i32x4.mul (local.get $hi) (local.get $v_mult)) (i32x4.add (local.get $v_half) (i32x4.shr_s (local.get $hi) (i32.const 31)))) (i32.const 24))))
      (v128.store offset=0 (local.get $out_row) (i8x16.narrow_i16x8_s (local.get $q0) (local.get $q1)))

      ;; col 2
      (local.set $s0 (i16x8.add (i16x8.add (i16x8.extmul_high_i8x16_s (local.get $p01) (local.get $w0)) (i16x8.extmul_low_i8x16_s (local.get $p23) (local.get $w1))) (i16x8.extmul_high_i8x16_s (local.get $p23) (local.get $w2))))
      (local.set $s1 (i16x8.add (i16x8.add (i16x8.extmul_high_i8x16_s (local.get $c01) (local.get $w3)) (i16x8.extmul_low_i8x16_s (local.get $c23) (local.get $w4))) (i16x8.extmul_high_i8x16_s (local.get $c23) (local.get $w5))))
      (local.set $s2 (i16x8.add (i16x8.add (i16x8.extmul_high_i8x16_s (local.get $n01) (local.get $w6)) (i16x8.extmul_low_i8x16_s (local.get $n23) (local.get $w7))) (i16x8.extmul_high_i8x16_s (local.get $n23) (local.get $w8))))
      (local.set $lo (i32x4.min_s (i32x4.max_s (i32x4.add (i32x4.add (local.get $b_lo) (i32x4.extend_low_i16x8_s (local.get $s0))) (i32x4.add (i32x4.extend_low_i16x8_s (local.get $s1)) (i32x4.extend_low_i16x8_s (local.get $s2)))) (local.get $v_min_s)) (local.get $v_max_s)))
      (local.set $hi (i32x4.min_s (i32x4.max_s (i32x4.add (i32x4.add (local.get $b_hi) (i32x4.extend_high_i16x8_s (local.get $s0))) (i32x4.add (i32x4.extend_high_i16x8_s (local.get $s1)) (i32x4.extend_high_i16x8_s (local.get $s2)))) (local.get $v_min_s)) (local.get $v_max_s)))
      (local.set $q0 (i16x8.narrow_i32x4_s
        (i32x4.shr_s (i32x4.add (i32x4.mul (local.get $lo) (local.get $v_mult)) (i32x4.add (local.get $v_half) (i32x4.shr_s (local.get $lo) (i32.const 31)))) (i32.const 24))
        (i32x4.shr_s (i32x4.add (i32x4.mul (local.get $hi) (local.get $v_mult)) (i32x4.add (local.get $v_half) (i32x4.shr_s (local.get $hi) (i32.const 31)))) (i32.const 24))))

      ;; col 3
      (local.set $s0 (i16x8.add (i16x8.add (i16x8.extmul_low_i8x16_s (local.get $p23) (local.get $w0)) (i16x8.extmul_high_i8x16_s (local.get $p23) (local.get $w1))) (i16x8.extmul_low_i8x16_s (local.get $p4z) (local.get $w2))))
      (local.set $s1 (i16x8.add (i16x8.add (i16x8.extmul_low_i8x16_s (local.get $c23) (local.get $w3)) (i16x8.extmul_high_i8x16_s (local.get $c23) (local.get $w4))) (i16x8.extmul_low_i8x16_s (local.get $c4z) (local.get $w5))))
      (local.set $s2 (i16x8.add (i16x8.add (i16x8.extmul_low_i8x16_s (local.get $n23) (local.get $w6)) (i16x8.extmul_high_i8x16_s (local.get $n23) (local.get $w7))) (i16x8.extmul_low_i8x16_s (local.get $n4z) (local.get $w8))))
      (local.set $lo (i32x4.min_s (i32x4.max_s (i32x4.add (i32x4.add (local.get $b_lo) (i32x4.extend_low_i16x8_s (local.get $s0))) (i32x4.add (i32x4.extend_low_i16x8_s (local.get $s1)) (i32x4.extend_low_i16x8_s (local.get $s2)))) (local.get $v_min_s)) (local.get $v_max_s)))
      (local.set $hi (i32x4.min_s (i32x4.max_s (i32x4.add (i32x4.add (local.get $b_hi) (i32x4.extend_high_i16x8_s (local.get $s0))) (i32x4.add (i32x4.extend_high_i16x8_s (local.get $s1)) (i32x4.extend_high_i16x8_s (local.get $s2)))) (local.get $v_min_s)) (local.get $v_max_s)))
      (local.set $q1 (i16x8.narrow_i32x4_s
        (i32x4.shr_s (i32x4.add (i32x4.mul (local.get $lo) (local.get $v_mult)) (i32x4.add (local.get $v_half) (i32x4.shr_s (local.get $lo) (i32.const 31)))) (i32.const 24))
        (i32x4.shr_s (i32x4.add (i32x4.mul (local.get $hi) (local.get $v_mult)) (i32x4.add (local.get $v_half) (i32x4.shr_s (local.get $hi) (i32.const 31)))) (i32.const 24))))
      (v128.store offset=16 (local.get $out_row) (i8x16.narrow_i16x8_s (local.get $q0) (local.get $q1)))

      ;; col 4
      (local.set $s0 (i16x8.add (i16x8.extmul_high_i8x16_s (local.get $p23) (local.get $w0)) (i16x8.extmul_low_i8x16_s (local.get $p4z) (local.get $w1))))
      (local.set $s1 (i16x8.add (i16x8.extmul_high_i8x16_s (local.get $c23) (local.get $w3)) (i16x8.extmul_low_i8x16_s (local.get $c4z) (local.get $w4))))
      (local.set $s2 (i16x8.add (i16x8.extmul_high_i8x16_s (local.get $n23) (local.get $w6)) (i16x8.extmul_low_i8x16_s (local.get $n4z) (local.get $w7))))
      (local.set $lo (i32x4.min_s (i32x4.max_s (i32x4.add (i32x4.add (local.get $b_lo) (i32x4.extend_low_i16x8_s (local.get $s0))) (i32x4.add (i32x4.extend_low_i16x8_s (local.get $s1)) (i32x4.extend_low_i16x8_s (local.get $s2)))) (local.get $v_min_s)) (local.get $v_max_s)))
      (local.set $hi (i32x4.min_s (i32x4.max_s (i32x4.add (i32x4.add (local.get $b_hi) (i32x4.extend_high_i16x8_s (local.get $s0))) (i32x4.add (i32x4.extend_high_i16x8_s (local.get $s1)) (i32x4.extend_high_i16x8_s (local.get $s2)))) (local.get $v_min_s)) (local.get $v_max_s)))
      (local.set $q0 (i16x8.narrow_i32x4_s
        (i32x4.shr_s (i32x4.add (i32x4.mul (local.get $lo) (local.get $v_mult)) (i32x4.add (local.get $v_half) (i32x4.shr_s (local.get $lo) (i32.const 31)))) (i32.const 24))
        (i32x4.shr_s (i32x4.add (i32x4.mul (local.get $hi) (local.get $v_mult)) (i32x4.add (local.get $v_half) (i32x4.shr_s (local.get $hi) (i32.const 31)))) (i32.const 24))))
      (v128.store64_lane offset=32 0 (local.get $out_row) (i8x16.narrow_i16x8_s (local.get $q0) (local.get $q0)))

      (local.set $p01 (local.get $c01)) (local.set $p23 (local.get $c23)) (local.set $p4z (local.get $c4z))
      (local.set $c01 (local.get $n01)) (local.set $c23 (local.get $n23)) (local.set $c4z (local.get $n4z))
      (local.set $out_row (i32.add (local.get $out_row) (i32.const 40)))
      (br_if $row_lp (i32.lt_u (local.get $out_row) (local.get $out_end)))
    )
  )

  ;; ---------------------------------------------------------------------------
  ;; Pointwise 1x1 block:
  ;;   - 4 paired i8x16 weight registers (w01, w23, w45, w67)
  ;;   - 2-pixel register-blocked loop (62 pairs + 1 tail preserving zero pad)
  ;;   - dup.16b broadcasts + i16x8.extmul_low/high_i8x16_s + proven overflow-free
  ;;     3+3+2 i16x8 sums + balanced i32x4 add trees + clamped-u32 ReLU requant
  ;; ---------------------------------------------------------------------------
  (func $pw_block
    (param $src i32) (param $dst i32) (param $w_ptr i32) (param $bias_ptr i32)
    (param $mult i32) (param $max_acc i32)
    (local $off i32)
    (local $b_lo v128) (local $b_hi v128)
    (local $w01 v128) (local $w23 v128) (local $w45 v128) (local $w67 v128)
    (local $v_mult v128) (local $v_max_acc v128) (local $v_half v128) (local $v_zero v128)
    (local $q v128) (local $s0 v128) (local $s1 v128) (local $s2 v128)
    (local $al v128) (local $ah v128) (local $qa v128) (local $qb v128)

    (local.set $b_lo (v128.load offset=0 (local.get $bias_ptr)))
    (local.set $b_hi (v128.load offset=16 (local.get $bias_ptr)))
    (local.set $w01 (v128.load offset=0 (local.get $w_ptr)))
    (local.set $w23 (v128.load offset=16 (local.get $w_ptr)))
    (local.set $w45 (v128.load offset=32 (local.get $w_ptr)))
    (local.set $w67 (v128.load offset=48 (local.get $w_ptr)))
    (local.set $v_mult (i32x4.splat (local.get $mult)))
    (local.set $v_max_acc (i32x4.splat (local.get $max_acc)))
    (local.set $v_half (v128.const i32x4 8388608 8388608 8388608 8388608))
    (local.set $v_zero (v128.const i32x4 0 0 0 0))

    (local.set $off (i32.const 0))
    (loop $pw_lp
      (local.set $q (v128.load (i32.add (local.get $src) (local.get $off))))

      ;; Pixel A
      (local.set $s0 (i16x8.add (i16x8.add
        (i16x8.extmul_low_i8x16_s  (i8x16.shuffle 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 (local.get $q) (local.get $q)) (local.get $w01))
        (i16x8.extmul_high_i8x16_s (i8x16.shuffle 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 (local.get $q) (local.get $q)) (local.get $w01)))
        (i16x8.extmul_low_i8x16_s  (i8x16.shuffle 2 2 2 2 2 2 2 2 2 2 2 2 2 2 2 2 (local.get $q) (local.get $q)) (local.get $w23))))
      (local.set $s1 (i16x8.add (i16x8.add
        (i16x8.extmul_high_i8x16_s (i8x16.shuffle 3 3 3 3 3 3 3 3 3 3 3 3 3 3 3 3 (local.get $q) (local.get $q)) (local.get $w23))
        (i16x8.extmul_low_i8x16_s  (i8x16.shuffle 4 4 4 4 4 4 4 4 4 4 4 4 4 4 4 4 (local.get $q) (local.get $q)) (local.get $w45)))
        (i16x8.extmul_high_i8x16_s (i8x16.shuffle 5 5 5 5 5 5 5 5 5 5 5 5 5 5 5 5 (local.get $q) (local.get $q)) (local.get $w45))))
      (local.set $s2 (i16x8.add
        (i16x8.extmul_low_i8x16_s  (i8x16.shuffle 6 6 6 6 6 6 6 6 6 6 6 6 6 6 6 6 (local.get $q) (local.get $q)) (local.get $w67))
        (i16x8.extmul_high_i8x16_s (i8x16.shuffle 7 7 7 7 7 7 7 7 7 7 7 7 7 7 7 7 (local.get $q) (local.get $q)) (local.get $w67))))
      (local.set $al (i32x4.add (i32x4.add (local.get $b_lo) (i32x4.extend_low_i16x8_s (local.get $s0)))
                                (i32x4.add (i32x4.extend_low_i16x8_s (local.get $s1)) (i32x4.extend_low_i16x8_s (local.get $s2)))))
      (local.set $ah (i32x4.add (i32x4.add (local.get $b_hi) (i32x4.extend_high_i16x8_s (local.get $s0)))
                                (i32x4.add (i32x4.extend_high_i16x8_s (local.get $s1)) (i32x4.extend_high_i16x8_s (local.get $s2)))))
      (local.set $qa (i16x8.narrow_i32x4_s
        (i32x4.shr_u (i32x4.add (i32x4.mul (i32x4.min_s (i32x4.max_s (local.get $al) (local.get $v_zero)) (local.get $v_max_acc)) (local.get $v_mult)) (local.get $v_half)) (i32.const 24))
        (i32x4.shr_u (i32x4.add (i32x4.mul (i32x4.min_s (i32x4.max_s (local.get $ah) (local.get $v_zero)) (local.get $v_max_acc)) (local.get $v_mult)) (local.get $v_half)) (i32.const 24))))

      ;; Pixel B
      (local.set $s0 (i16x8.add (i16x8.add
        (i16x8.extmul_low_i8x16_s  (i8x16.shuffle 8 8 8 8 8 8 8 8 8 8 8 8 8 8 8 8 (local.get $q) (local.get $q)) (local.get $w01))
        (i16x8.extmul_high_i8x16_s (i8x16.shuffle 9 9 9 9 9 9 9 9 9 9 9 9 9 9 9 9 (local.get $q) (local.get $q)) (local.get $w01)))
        (i16x8.extmul_low_i8x16_s  (i8x16.shuffle 10 10 10 10 10 10 10 10 10 10 10 10 10 10 10 10 (local.get $q) (local.get $q)) (local.get $w23))))
      (local.set $s1 (i16x8.add (i16x8.add
        (i16x8.extmul_high_i8x16_s (i8x16.shuffle 11 11 11 11 11 11 11 11 11 11 11 11 11 11 11 11 (local.get $q) (local.get $q)) (local.get $w23))
        (i16x8.extmul_low_i8x16_s  (i8x16.shuffle 12 12 12 12 12 12 12 12 12 12 12 12 12 12 12 12 (local.get $q) (local.get $q)) (local.get $w45)))
        (i16x8.extmul_high_i8x16_s (i8x16.shuffle 13 13 13 13 13 13 13 13 13 13 13 13 13 13 13 13 (local.get $q) (local.get $q)) (local.get $w45))))
      (local.set $s2 (i16x8.add
        (i16x8.extmul_low_i8x16_s  (i8x16.shuffle 14 14 14 14 14 14 14 14 14 14 14 14 14 14 14 14 (local.get $q) (local.get $q)) (local.get $w67))
        (i16x8.extmul_high_i8x16_s (i8x16.shuffle 15 15 15 15 15 15 15 15 15 15 15 15 15 15 15 15 (local.get $q) (local.get $q)) (local.get $w67))))
      (local.set $al (i32x4.add (i32x4.add (local.get $b_lo) (i32x4.extend_low_i16x8_s (local.get $s0)))
                                (i32x4.add (i32x4.extend_low_i16x8_s (local.get $s1)) (i32x4.extend_low_i16x8_s (local.get $s2)))))
      (local.set $ah (i32x4.add (i32x4.add (local.get $b_hi) (i32x4.extend_high_i16x8_s (local.get $s0)))
                                (i32x4.add (i32x4.extend_high_i16x8_s (local.get $s1)) (i32x4.extend_high_i16x8_s (local.get $s2)))))
      (local.set $qb (i16x8.narrow_i32x4_s
        (i32x4.shr_u (i32x4.add (i32x4.mul (i32x4.min_s (i32x4.max_s (local.get $al) (local.get $v_zero)) (local.get $v_max_acc)) (local.get $v_mult)) (local.get $v_half)) (i32.const 24))
        (i32x4.shr_u (i32x4.add (i32x4.mul (i32x4.min_s (i32x4.max_s (local.get $ah) (local.get $v_zero)) (local.get $v_max_acc)) (local.get $v_mult)) (local.get $v_half)) (i32.const 24))))

      (v128.store (i32.add (local.get $dst) (local.get $off)) (i8x16.narrow_i16x8_s (local.get $qa) (local.get $qb)))
      (local.set $off (i32.add (local.get $off) (i32.const 16)))
      (br_if $pw_lp (i32.lt_u (local.get $off) (i32.const 992)))
    )

    ;; Tail pixel 124 (offset 992, 8 bytes; preserves zero padding at dst+1000..1087)
    (local.set $q (v128.load64_zero offset=992 (local.get $src)))
    (local.set $s0 (i16x8.add (i16x8.add
      (i16x8.extmul_low_i8x16_s  (i8x16.shuffle 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 (local.get $q) (local.get $q)) (local.get $w01))
      (i16x8.extmul_high_i8x16_s (i8x16.shuffle 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 (local.get $q) (local.get $q)) (local.get $w01)))
      (i16x8.extmul_low_i8x16_s  (i8x16.shuffle 2 2 2 2 2 2 2 2 2 2 2 2 2 2 2 2 (local.get $q) (local.get $q)) (local.get $w23))))
    (local.set $s1 (i16x8.add (i16x8.add
      (i16x8.extmul_high_i8x16_s (i8x16.shuffle 3 3 3 3 3 3 3 3 3 3 3 3 3 3 3 3 (local.get $q) (local.get $q)) (local.get $w23))
      (i16x8.extmul_low_i8x16_s  (i8x16.shuffle 4 4 4 4 4 4 4 4 4 4 4 4 4 4 4 4 (local.get $q) (local.get $q)) (local.get $w45)))
      (i16x8.extmul_high_i8x16_s (i8x16.shuffle 5 5 5 5 5 5 5 5 5 5 5 5 5 5 5 5 (local.get $q) (local.get $q)) (local.get $w45))))
    (local.set $s2 (i16x8.add
      (i16x8.extmul_low_i8x16_s  (i8x16.shuffle 6 6 6 6 6 6 6 6 6 6 6 6 6 6 6 6 (local.get $q) (local.get $q)) (local.get $w67))
      (i16x8.extmul_high_i8x16_s (i8x16.shuffle 7 7 7 7 7 7 7 7 7 7 7 7 7 7 7 7 (local.get $q) (local.get $q)) (local.get $w67))))
    (local.set $al (i32x4.add (i32x4.add (local.get $b_lo) (i32x4.extend_low_i16x8_s (local.get $s0)))
                              (i32x4.add (i32x4.extend_low_i16x8_s (local.get $s1)) (i32x4.extend_low_i16x8_s (local.get $s2)))))
    (local.set $ah (i32x4.add (i32x4.add (local.get $b_hi) (i32x4.extend_high_i16x8_s (local.get $s0)))
                              (i32x4.add (i32x4.extend_high_i16x8_s (local.get $s1)) (i32x4.extend_high_i16x8_s (local.get $s2)))))
    (local.set $qa (i16x8.narrow_i32x4_s
      (i32x4.shr_u (i32x4.add (i32x4.mul (i32x4.min_s (i32x4.max_s (local.get $al) (local.get $v_zero)) (local.get $v_max_acc)) (local.get $v_mult)) (local.get $v_half)) (i32.const 24))
      (i32x4.shr_u (i32x4.add (i32x4.mul (i32x4.min_s (i32x4.max_s (local.get $ah) (local.get $v_zero)) (local.get $v_max_acc)) (local.get $v_mult)) (local.get $v_half)) (i32.const 24))))
    (v128.store64_lane offset=992 0 (local.get $dst) (i8x16.narrow_i16x8_s (local.get $qa) (local.get $qa)))
  )

  ;; ---------------------------------------------------------------------------
  ;; Hoisted i16x8 Global Average Pool (ACT_A@20512, 125 pixels) +
  ;; Exact SIMD div-by-125 (((s + 62) * 8389) >>> 20) + Dense 12 + Argmax
  ;; ---------------------------------------------------------------------------
  (func $pool_and_dense (param $score_out i32) (result i32)
    (local $p i32) (local $c i32) (local $best i32) (local $best_val i32) (local $val i32)
    (local $sum8 v128) (local $q0 v128) (local $q1 v128) (local $v_pool v128)
    (local $xp0 v128) (local $xp1 v128) (local $xp2 v128) (local $xp3 v128)
    (local $v_magic v128)

    (local.set $sum8 (v128.const i16x8 0 0 0 0 0 0 0 0))
    (local.set $p (i32.const 20512))
    (loop $gap_lp
      (local.set $q0 (v128.load offset=0 (local.get $p)))
      (local.set $q1 (v128.load offset=16 (local.get $p)))
      (local.set $sum8
        (i16x8.add (local.get $sum8)
          (i16x8.add
            (i16x8.add (i16x8.extend_low_i8x16_s (local.get $q0)) (i16x8.extend_high_i8x16_s (local.get $q0)))
            (i16x8.add (i16x8.extend_low_i8x16_s (local.get $q1)) (i16x8.extend_high_i8x16_s (local.get $q1))))))
      (local.set $p (i32.add (local.get $p) (i32.const 32)))
      (br_if $gap_lp (i32.lt_u (local.get $p) (i32.const 21504)))
    )
    (local.set $sum8 (i16x8.add (local.get $sum8) (i16x8.extend_low_i8x16_s (v128.load64_zero (i32.const 21504)))))
    (local.set $sum8 (i16x8.add (local.get $sum8) (v128.const i16x8 62 62 62 62 62 62 62 62)))
    (local.set $v_magic (v128.const i16x8 8389 8389 8389 8389 8389 8389 8389 8389))
    (local.set $v_pool (i16x8.narrow_i32x4_s
      (i32x4.shr_u (i32x4.extmul_low_i16x8_u (local.get $sum8) (local.get $v_magic)) (i32.const 20))
      (i32x4.shr_u (i32x4.extmul_high_i16x8_u (local.get $sum8) (local.get $v_magic)) (i32.const 20))))

    (local.set $xp0 (i8x16.shuffle 0 1 2 3 0 1 2 3 0 1 2 3 0 1 2 3 (local.get $v_pool) (local.get $v_pool)))
    (local.set $xp1 (i8x16.shuffle 4 5 6 7 4 5 6 7 4 5 6 7 4 5 6 7 (local.get $v_pool) (local.get $v_pool)))
    (local.set $xp2 (i8x16.shuffle 8 9 10 11 8 9 10 11 8 9 10 11 8 9 10 11 (local.get $v_pool) (local.get $v_pool)))
    (local.set $xp3 (i8x16.shuffle 12 13 14 15 12 13 14 15 12 13 14 15 12 13 14 15 (local.get $v_pool) (local.get $v_pool)))

    ;; DENSE_W@14384, DENSE_BIAS@14576
    (v128.store offset=0 (local.get $score_out)
      (i32x4.add (v128.load (i32.const 14576))
        (i32x4.add
          (i32x4.add (i32x4.dot_i16x8_s (local.get $xp0) (v128.load (i32.const 14384)))
                     (i32x4.dot_i16x8_s (local.get $xp1) (v128.load (i32.const 14400))))
          (i32x4.add (i32x4.dot_i16x8_s (local.get $xp2) (v128.load (i32.const 14416)))
                     (i32x4.dot_i16x8_s (local.get $xp3) (v128.load (i32.const 14432)))))))
    (v128.store offset=16 (local.get $score_out)
      (i32x4.add (v128.load (i32.const 14592))
        (i32x4.add
          (i32x4.add (i32x4.dot_i16x8_s (local.get $xp0) (v128.load (i32.const 14448)))
                     (i32x4.dot_i16x8_s (local.get $xp1) (v128.load (i32.const 14464))))
          (i32x4.add (i32x4.dot_i16x8_s (local.get $xp2) (v128.load (i32.const 14480)))
                     (i32x4.dot_i16x8_s (local.get $xp3) (v128.load (i32.const 14496)))))))
    (v128.store offset=32 (local.get $score_out)
      (i32x4.add (v128.load (i32.const 14608))
        (i32x4.add
          (i32x4.add (i32x4.dot_i16x8_s (local.get $xp0) (v128.load (i32.const 14512)))
                     (i32x4.dot_i16x8_s (local.get $xp1) (v128.load (i32.const 14528))))
          (i32x4.add (i32x4.dot_i16x8_s (local.get $xp2) (v128.load (i32.const 14544)))
                     (i32x4.dot_i16x8_s (local.get $xp3) (v128.load (i32.const 14560)))))))

    (local.set $best (i32.const 0))
    (local.set $best_val (i32.load (local.get $score_out)))
    (local.set $c (i32.const 1))
    (loop $argmax_lp
      (local.set $val (i32.load (i32.add (local.get $score_out) (i32.shl (local.get $c) (i32.const 2)))))
      (if (i32.gt_s (local.get $val) (local.get $best_val))
        (then (local.set $best_val (local.get $val)) (local.set $best (local.get $c))))
      (local.set $c (i32.add (local.get $c) (i32.const 1)))
      (br_if $argmax_lp (i32.lt_u (local.get $c) (i32.const 12)))
    )
    (local.get $best)
  )

  ;; ---------------------------------------------------------------------------
  ;; Main exported entry point: kws_run() -> 0
  ;; ---------------------------------------------------------------------------
  (func (export "kws_run") (result i32)
    (local $hop i32) (local $feat_ptr i32) (local $score_ptr i32)
    (local $best i32) (local $accepted i32) (local $candidate i32) (local $candidate_count i32)
    (local $det_count i32) (local $det_ptr i32)

    (local.set $accepted (i32.const 10))
    (local.set $candidate (i32.const 10))
    (local.set $candidate_count (i32.const 0))
    (local.set $det_count (i32.const 0))

    (local.set $hop (i32.const 0))
    (local.set $feat_ptr (i32.const 4194304))
    (local.set $score_ptr (i32.const 5242880))

    (loop $hop_lp
      (call $feature_for_hop (local.get $hop) (local.get $feat_ptr))
      (call $conv0_layer (local.get $hop))

      ;; 4 DS-CNN blocks: DW_W@13296 (+144), DW_BIAS@13872 (+32), PW_W_PAIR@14000 (+64), PW_BIAS@14256 (+32)
      (call $dw_block (i32.const 20512) (i32.const 21600) (i32.const 13296) (i32.const 13872) (i32.const 53543) (i32.const -40107) (i32.const 39950))
      (call $pw_block (i32.const 21600) (i32.const 20512) (i32.const 14000) (i32.const 14256) (i32.const 126279) (i32.const 33945))

      (call $dw_block (i32.const 20512) (i32.const 21600) (i32.const 13440) (i32.const 13904) (i32.const 56061) (i32.const -38306) (i32.const 38156))
      (call $pw_block (i32.const 21600) (i32.const 20512) (i32.const 14064) (i32.const 14288) (i32.const 149991) (i32.const 28578))

      (call $dw_block (i32.const 20512) (i32.const 21600) (i32.const 13584) (i32.const 13936) (i32.const 67130) (i32.const -31989) (i32.const 31864))
      (call $pw_block (i32.const 21600) (i32.const 20512) (i32.const 14128) (i32.const 14320) (i32.const 776918) (i32.const 5517))

      (call $dw_block (i32.const 20512) (i32.const 21600) (i32.const 13728) (i32.const 13968) (i32.const 87147) (i32.const -24642) (i32.const 24545))
      (call $pw_block (i32.const 21600) (i32.const 20512) (i32.const 14192) (i32.const 14352) (i32.const 158055) (i32.const 27120))

      (local.set $best (call $pool_and_dense (local.get $score_ptr)))

      (if (i32.eq (local.get $best) (local.get $candidate))
        (then (local.set $candidate_count (i32.add (local.get $candidate_count) (i32.const 1))))
        (else (local.set $candidate (local.get $best)) (local.set $candidate_count (i32.const 1))))

      (if (i32.and (i32.eq (local.get $candidate_count) (i32.const 5)) (i32.ne (local.get $candidate) (local.get $accepted)))
        (then
          (local.set $accepted (local.get $candidate))
          (if (i32.and (i32.ne (local.get $accepted) (i32.const 10)) (i32.lt_s (local.get $det_count) (i32.const 300)))
            (then
              (local.set $det_ptr (i32.add (i32.const 6291456) (i32.mul (local.get $det_count) (i32.const 12))))
              (i32.store offset=0 (local.get $det_ptr) (local.get $hop))
              (i32.store offset=4 (local.get $det_ptr) (local.get $accepted))
              (i32.store offset=8 (local.get $det_ptr)
                (i32.load (i32.add (local.get $score_ptr) (i32.shl (local.get $accepted) (i32.const 2)))))
              (local.set $det_count (i32.add (local.get $det_count) (i32.const 1)))))))

      (local.set $feat_ptr (i32.add (local.get $feat_ptr) (i32.const 10)))
      (local.set $score_ptr (i32.add (local.get $score_ptr) (i32.const 48)))
      (local.set $hop (i32.add (local.get $hop) (i32.const 1)))
      (br_if $hop_lp (i32.lt_u (local.get $hop) (i32.const 300)))
    )

    ;; Exact 17 counters at RESULTS_OFFSET + 3072 (6294528)
    (i32.store (i32.const 6294528) (i32.const 300))
    (i32.store (i32.const 6294532) (i32.const 300))
    (i32.store (i32.const 6294536) (i32.const 144000))
    (i32.store (i32.const 6294540) (i32.const 300))
    (i32.store (i32.const 6294544) (i32.const 691200))
    (i32.store (i32.const 6294548) (i32.const 76800))
    (i32.store (i32.const 6294552) (i32.const 3000))
    (i32.store (i32.const 6294556) (i32.const 12000000))
    (i32.store (i32.const 6294560) (i32.const 10800000))
    (i32.store (i32.const 6294564) (i32.const 9600000))
    (i32.store (i32.const 6294568) (i32.const 300000))
    (i32.store (i32.const 6294572) (i32.const 28800))
    (i32.store (i32.const 6294576) (i32.const 3600))
    (i32.store (i32.const 6294580) (i32.const 3000))
    (i32.store (i32.const 6294584) (i32.const 193280))
    (i32.store (i32.const 6294588) (i32.add (i32.const 17400) (i32.mul (local.get $det_count) (i32.const 12))))
    (i32.store (i32.const 6294592) (i32.mul (local.get $det_count) (i32.const 3)))

    ;; Three FNV-1a digests at RESULTS_OFFSET + 3200 (6294656)
    (i32.store (i32.const 6294656) (call $fnv1a (i32.const 4194304) (i32.const 3000)))
    (i32.store (i32.const 6294660) (call $fnv1a (i32.const 5242880) (i32.const 14400)))
    (i32.store (i32.const 6294664) (call $fnv1a (i32.const 6291456) (i32.mul (local.get $det_count) (i32.const 12))))

    (i32.const 0)
  )

  ;; ---------------------------------------------------------------------------
  ;; Precomputed frozen constants & SIMD-packed model weight tables (10,528 B)
  ;; ---------------------------------------------------------------------------
  (data (i32.const 4096)
    ;; @4096 (960B): WINDOW_Q15_I16 (480 x i16)
    "\00\00\01\00\06\00\0d\00\17\00\23\00\33\00\45\00\5a\00\72\00\8d\00\aa\00\cb\00\ee\00\13\01\3c\01"
    "\68\01\96\01\c7\01\fa\01\31\02\6a\02\a5\02\e4\02\25\03\69\03\b0\03\f9\03\45\04\93\04\e4\04\38\05"
    "\8e\05\e7\05\43\06\a1\06\01\07\64\07\ca\07\32\08\9c\08\09\09\78\09\ea\09\5e\0a\d4\0a\4d\0b\c8\0b"
    "\46\0c\c5\0c\47\0d\cb\0d\52\0e\da\0e\65\0f\f2\0f\81\10\12\11\a5\11\3a\12\d2\12\6b\13\06\14\a3\14"
    "\42\15\e3\15\86\16\2a\17\d1\17\79\18\23\19\ce\19\7c\1a\2b\1b\db\1b\8d\1c\41\1d\f6\1d\ad\1e\65\1f"
    "\1f\20\da\20\96\21\54\22\13\23\d3\23\95\24\58\25\1c\26\e1\26\a7\27\6e\28\37\29\00\2a\ca\2a\95\2b"
    "\62\2c\2f\2d\fc\2d\cb\2e\9a\2f\6a\30\3b\31\0d\32\df\32\b1\33\85\34\58\35\2c\36\01\37\d6\37\ab\38"
    "\81\39\57\3a\2d\3b\03\3c\da\3c\b1\3d\87\3e\5e\3f\35\40\0c\41\e3\41\ba\42\90\43\67\44\3d\45\13\46"
    "\e9\46\bf\47\94\48\68\49\3d\4a\11\4b\e4\4b\b7\4c\89\4d\5b\4e\2c\4f\fd\4f\cc\50\9b\51\6a\52\37\53"
    "\04\54\cf\54\9a\55\64\56\2d\57\f4\57\bb\58\81\59\45\5a\09\5b\cb\5b\8c\5c\4c\5d\0a\5e\c7\5e\83\5f"
    "\3d\60\f6\60\ae\61\64\62\18\63\cb\63\7c\64\2c\65\da\65\87\66\31\67\da\67\82\68\27\69\cb\69\6d\6a"
    "\0d\6b\ab\6b\47\6c\e1\6c\79\6d\0f\6e\a4\6e\36\6f\c6\6f\54\70\e0\70\69\71\f1\71\76\72\f9\72\7a\73"
    "\f8\73\75\74\ef\74\66\75\db\75\4e\76\bf\76\2d\77\99\77\02\78\69\78\cd\78\2f\79\8e\79\ea\79\45\7a"
    "\9c\7a\f1\7a\44\7b\93\7b\e1\7b\2b\7c\73\7c\b8\7c\fb\7c\3b\7d\78\7d\b2\7d\ea\7d\1f\7e\51\7e\81\7e"
    "\ae\7e\d8\7e\ff\7e\23\7f\45\7f\64\7f\80\7f\99\7f\b0\7f\c3\7f\d4\7f\e2\7f\ee\7f\f6\7f\fc\7f\ff\7f"
    "\ff\7f\fc\7f\f6\7f\ee\7f\e2\7f\d4\7f\c3\7f\b0\7f\99\7f\80\7f\64\7f\45\7f\23\7f\ff\7e\d8\7e\ae\7e"
    "\81\7e\51\7e\1f\7e\ea\7d\b2\7d\78\7d\3b\7d\fb\7c\b8\7c\73\7c\2b\7c\e1\7b\93\7b\44\7b\f1\7a\9c\7a"
    "\45\7a\ea\79\8e\79\2f\79\cd\78\69\78\02\78\99\77\2d\77\bf\76\4e\76\db\75\66\75\ef\74\75\74\f8\73"
    "\7a\73\f9\72\76\72\f1\71\69\71\e0\70\54\70\c6\6f\36\6f\a4\6e\0f\6e\79\6d\e1\6c\47\6c\ab\6b\0d\6b"
    "\6d\6a\cb\69\27\69\82\68\da\67\31\67\87\66\da\65\2c\65\7c\64\cb\63\18\63\64\62\ae\61\f6\60\3d\60"
    "\83\5f\c7\5e\0a\5e\4c\5d\8c\5c\cb\5b\09\5b\45\5a\81\59\bb\58\f4\57\2d\57\64\56\9a\55\cf\54\04\54"
    "\37\53\6a\52\9b\51\cc\50\fd\4f\2c\4f\5b\4e\89\4d\b7\4c\e4\4b\11\4b\3d\4a\68\49\94\48\bf\47\e9\46"
    "\13\46\3d\45\67\44\90\43\ba\42\e3\41\0c\41\35\40\5e\3f\87\3e\b1\3d\da\3c\03\3c\2d\3b\57\3a\81\39"
    "\ab\38\d6\37\01\37\2c\36\58\35\85\34\b1\33\df\32\0d\32\3b\31\6a\30\9a\2f\cb\2e\fc\2d\2f\2d\62\2c"
    "\95\2b\ca\2a\00\2a\37\29\6e\28\a7\27\e1\26\1c\26\58\25\95\24\d3\23\13\23\54\22\96\21\da\20\1f\20"
    "\65\1f\ad\1e\f6\1d\41\1d\8d\1c\db\1b\2b\1b\7c\1a\ce\19\23\19\79\18\d1\17\2a\17\86\16\e3\15\42\15"
    "\a3\14\06\14\6b\13\d2\12\3a\12\a5\11\12\11\81\10\f2\0f\65\0f\da\0e\52\0e\cb\0d\47\0d\c5\0c\46\0c"
    "\c8\0b\4d\0b\d4\0a\5e\0a\ea\09\78\09\09\09\9c\08\32\08\ca\07\64\07\01\07\a1\06\43\06\e7\05\8e\05"
    "\38\05\e4\04\93\04\45\04\f9\03\b0\03\69\03\25\03\e4\02\a5\02\6a\02\31\02\fa\01\c7\01\96\01\68\01"
    "\3c\01\13\01\ee\00\cb\00\aa\00\8d\00\72\00\5a\00\45\00\33\00\23\00\17\00\0d\00\06\00\01\00\00\00"
    ;; @5056 (960B): BITREV_PAIRS (240 x [u16 addr_i, u16 addr_j] in RE_BUF@16384)
    "\04\40\00\44\08\40\00\42\0c\40\00\46\10\40\00\41\14\40\00\45\18\40\00\43\1c\40\00\47\20\40\80\40"
    "\24\40\80\44\28\40\80\42\2c\40\80\46\30\40\80\41\34\40\80\45\38\40\80\43\3c\40\80\47\44\40\40\44"
    "\48\40\40\42\4c\40\40\46\50\40\40\41\54\40\40\45\58\40\40\43\5c\40\40\47\60\40\c0\40\64\40\c0\44"
    "\68\40\c0\42\6c\40\c0\46\70\40\c0\41\74\40\c0\45\78\40\c0\43\7c\40\c0\47\84\40\20\44\88\40\20\42"
    "\8c\40\20\46\90\40\20\41\94\40\20\45\98\40\20\43\9c\40\20\47\a4\40\a0\44\a8\40\a0\42\ac\40\a0\46"
    "\b0\40\a0\41\b4\40\a0\45\b8\40\a0\43\bc\40\a0\47\c4\40\60\44\c8\40\60\42\cc\40\60\46\d0\40\60\41"
    "\d4\40\60\45\d8\40\60\43\dc\40\60\47\e4\40\e0\44\e8\40\e0\42\ec\40\e0\46\f0\40\e0\41\f4\40\e0\45"
    "\f8\40\e0\43\fc\40\e0\47\04\41\10\44\08\41\10\42\0c\41\10\46\14\41\10\45\18\41\10\43\1c\41\10\47"
    "\24\41\90\44\28\41\90\42\2c\41\90\46\30\41\90\41\34\41\90\45\38\41\90\43\3c\41\90\47\44\41\50\44"
    "\48\41\50\42\4c\41\50\46\54\41\50\45\58\41\50\43\5c\41\50\47\64\41\d0\44\68\41\d0\42\6c\41\d0\46"
    "\70\41\d0\41\74\41\d0\45\78\41\d0\43\7c\41\d0\47\84\41\30\44\88\41\30\42\8c\41\30\46\94\41\30\45"
    "\98\41\30\43\9c\41\30\47\a4\41\b0\44\a8\41\b0\42\ac\41\b0\46\b4\41\b0\45\b8\41\b0\43\bc\41\b0\47"
    "\c4\41\70\44\c8\41\70\42\cc\41\70\46\d4\41\70\45\d8\41\70\43\dc\41\70\47\e4\41\f0\44\e8\41\f0\42"
    "\ec\41\f0\46\f4\41\f0\45\f8\41\f0\43\fc\41\f0\47\04\42\08\44\0c\42\08\46\14\42\08\45\18\42\08\43"
    "\1c\42\08\47\24\42\88\44\28\42\88\42\2c\42\88\46\34\42\88\45\38\42\88\43\3c\42\88\47\44\42\48\44"
    "\4c\42\48\46\54\42\48\45\58\42\48\43\5c\42\48\47\64\42\c8\44\68\42\c8\42\6c\42\c8\46\74\42\c8\45"
    "\78\42\c8\43\7c\42\c8\47\84\42\28\44\8c\42\28\46\94\42\28\45\98\42\28\43\9c\42\28\47\a4\42\a8\44"
    "\ac\42\a8\46\b4\42\a8\45\b8\42\a8\43\bc\42\a8\47\c4\42\68\44\cc\42\68\46\d4\42\68\45\d8\42\68\43"
    "\dc\42\68\47\e4\42\e8\44\ec\42\e8\46\f4\42\e8\45\f8\42\e8\43\fc\42\e8\47\04\43\18\44\0c\43\18\46"
    "\14\43\18\45\1c\43\18\47\24\43\98\44\2c\43\98\46\34\43\98\45\38\43\98\43\3c\43\98\47\44\43\58\44"
    "\4c\43\58\46\54\43\58\45\5c\43\58\47\64\43\d8\44\6c\43\d8\46\74\43\d8\45\78\43\d8\43\7c\43\d8\47"
    "\84\43\38\44\8c\43\38\46\94\43\38\45\9c\43\38\47\a4\43\b8\44\ac\43\b8\46\b4\43\b8\45\bc\43\b8\47"
    "\c4\43\78\44\cc\43\78\46\d4\43\78\45\dc\43\78\47\e4\43\f8\44\ec\43\f8\46\f4\43\f8\45\fc\43\f8\47"
    "\0c\44\04\46\14\44\04\45\1c\44\04\47\24\44\84\44\2c\44\84\46\34\44\84\45\3c\44\84\47\4c\44\44\46"
    "\54\44\44\45\5c\44\44\47\64\44\c4\44\6c\44\c4\46\74\44\c4\45\7c\44\c4\47\8c\44\24\46\94\44\24\45"
    "\9c\44\24\47\ac\44\a4\46\b4\44\a4\45\bc\44\a4\47\cc\44\64\46\d4\44\64\45\dc\44\64\47\ec\44\e4\46"
    "\f4\44\e4\45\fc\44\e4\47\0c\45\14\46\1c\45\14\47\2c\45\94\46\34\45\94\45\3c\45\94\47\4c\45\54\46"
    "\5c\45\54\47\6c\45\d4\46\74\45\d4\45\7c\45\d4\47\8c\45\34\46\9c\45\34\47\ac\45\b4\46\bc\45\b4\47"
    "\cc\45\74\46\dc\45\74\47\ec\45\f4\46\fc\45\f4\47\1c\46\0c\47\2c\46\8c\46\3c\46\8c\47\5c\46\4c\47"
    "\6c\46\cc\46\7c\46\cc\47\9c\46\2c\47\bc\46\ac\47\dc\46\6c\47\fc\46\ec\47\3c\47\9c\47\7c\47\dc\47"
    ;; @6016 (2048B): TW_RE_STAGE (512 x i32 contiguous stage twiddles)
    "\00\00\00\00\00\00\00\00\00\00\00\00\00\00\00\00\ff\7f\00\00\82\5a\00\00\00\00\00\00\7e\a5\ff\ff"
    "\ff\7f\00\00\41\76\00\00\82\5a\00\00\fb\30\00\00\00\00\00\00\05\cf\ff\ff\7e\a5\ff\ff\bf\89\ff\ff"
    "\ff\7f\00\00\89\7d\00\00\41\76\00\00\6d\6a\00\00\82\5a\00\00\1c\47\00\00\fb\30\00\00\f9\18\00\00"
    "\00\00\00\00\07\e7\ff\ff\05\cf\ff\ff\e4\b8\ff\ff\7e\a5\ff\ff\93\95\ff\ff\bf\89\ff\ff\77\82\ff\ff"
    "\ff\7f\00\00\61\7f\00\00\89\7d\00\00\7c\7a\00\00\41\76\00\00\e2\70\00\00\6d\6a\00\00\f1\62\00\00"
    "\82\5a\00\00\33\51\00\00\1c\47\00\00\56\3c\00\00\fb\30\00\00\28\25\00\00\f9\18\00\00\8c\0c\00\00"
    "\00\00\00\00\74\f3\ff\ff\07\e7\ff\ff\d8\da\ff\ff\05\cf\ff\ff\aa\c3\ff\ff\e4\b8\ff\ff\cd\ae\ff\ff"
    "\7e\a5\ff\ff\0f\9d\ff\ff\93\95\ff\ff\1e\8f\ff\ff\bf\89\ff\ff\84\85\ff\ff\77\82\ff\ff\9f\80\ff\ff"
    "\ff\7f\00\00\d8\7f\00\00\61\7f\00\00\9c\7e\00\00\89\7d\00\00\29\7c\00\00\7c\7a\00\00\84\78\00\00"
    "\41\76\00\00\b5\73\00\00\e2\70\00\00\c9\6d\00\00\6d\6a\00\00\cf\66\00\00\f1\62\00\00\d7\5e\00\00"
    "\82\5a\00\00\f5\55\00\00\33\51\00\00\3f\4c\00\00\1c\47\00\00\ce\41\00\00\56\3c\00\00\ba\36\00\00"
    "\fb\30\00\00\1f\2b\00\00\28\25\00\00\1a\1f\00\00\f9\18\00\00\c8\12\00\00\8c\0c\00\00\48\06\00\00"
    "\00\00\00\00\b8\f9\ff\ff\74\f3\ff\ff\38\ed\ff\ff\07\e7\ff\ff\e6\e0\ff\ff\d8\da\ff\ff\e1\d4\ff\ff"
    "\05\cf\ff\ff\46\c9\ff\ff\aa\c3\ff\ff\32\be\ff\ff\e4\b8\ff\ff\c1\b3\ff\ff\cd\ae\ff\ff\0b\aa\ff\ff"
    "\7e\a5\ff\ff\29\a1\ff\ff\0f\9d\ff\ff\31\99\ff\ff\93\95\ff\ff\37\92\ff\ff\1e\8f\ff\ff\4b\8c\ff\ff"
    "\bf\89\ff\ff\7c\87\ff\ff\84\85\ff\ff\d7\83\ff\ff\77\82\ff\ff\64\81\ff\ff\9f\80\ff\ff\28\80\ff\ff"
    "\ff\7f\00\00\f5\7f\00\00\d8\7f\00\00\a6\7f\00\00\61\7f\00\00\09\7f\00\00\9c\7e\00\00\1d\7e\00\00"
    "\89\7d\00\00\e3\7c\00\00\29\7c\00\00\5c\7b\00\00\7c\7a\00\00\89\79\00\00\84\78\00\00\6b\77\00\00"
    "\41\76\00\00\04\75\00\00\b5\73\00\00\54\72\00\00\e2\70\00\00\5e\6f\00\00\c9\6d\00\00\23\6c\00\00"
    "\6d\6a\00\00\a6\68\00\00\cf\66\00\00\e8\64\00\00\f1\62\00\00\eb\60\00\00\d7\5e\00\00\b3\5c\00\00"
    "\82\5a\00\00\42\58\00\00\f5\55\00\00\9b\53\00\00\33\51\00\00\bf\4e\00\00\3f\4c\00\00\b4\49\00\00"
    "\1c\47\00\00\7a\44\00\00\ce\41\00\00\17\3f\00\00\56\3c\00\00\8c\39\00\00\ba\36\00\00\df\33\00\00"
    "\fb\30\00\00\11\2e\00\00\1f\2b\00\00\26\28\00\00\28\25\00\00\23\22\00\00\1a\1f\00\00\0b\1c\00\00"
    "\f9\18\00\00\e2\15\00\00\c8\12\00\00\ab\0f\00\00\8c\0c\00\00\6a\09\00\00\48\06\00\00\24\03\00\00"
    "\00\00\00\00\dc\fc\ff\ff\b8\f9\ff\ff\96\f6\ff\ff\74\f3\ff\ff\55\f0\ff\ff\38\ed\ff\ff\1e\ea\ff\ff"
    "\07\e7\ff\ff\f5\e3\ff\ff\e6\e0\ff\ff\dd\dd\ff\ff\d8\da\ff\ff\da\d7\ff\ff\e1\d4\ff\ff\ef\d1\ff\ff"
    "\05\cf\ff\ff\21\cc\ff\ff\46\c9\ff\ff\74\c6\ff\ff\aa\c3\ff\ff\e9\c0\ff\ff\32\be\ff\ff\86\bb\ff\ff"
    "\e4\b8\ff\ff\4c\b6\ff\ff\c1\b3\ff\ff\41\b1\ff\ff\cd\ae\ff\ff\65\ac\ff\ff\0b\aa\ff\ff\be\a7\ff\ff"
    "\7e\a5\ff\ff\4d\a3\ff\ff\29\a1\ff\ff\15\9f\ff\ff\0f\9d\ff\ff\18\9b\ff\ff\31\99\ff\ff\5a\97\ff\ff"
    "\93\95\ff\ff\dd\93\ff\ff\37\92\ff\ff\a2\90\ff\ff\1e\8f\ff\ff\ac\8d\ff\ff\4b\8c\ff\ff\fc\8a\ff\ff"
    "\bf\89\ff\ff\95\88\ff\ff\7c\87\ff\ff\77\86\ff\ff\84\85\ff\ff\a4\84\ff\ff\d7\83\ff\ff\1d\83\ff\ff"
    "\77\82\ff\ff\e3\81\ff\ff\64\81\ff\ff\f7\80\ff\ff\9f\80\ff\ff\5a\80\ff\ff\28\80\ff\ff\0b\80\ff\ff"
    "\ff\7f\00\00\fd\7f\00\00\f5\7f\00\00\e9\7f\00\00\d8\7f\00\00\c1\7f\00\00\a6\7f\00\00\86\7f\00\00"
    "\61\7f\00\00\37\7f\00\00\09\7f\00\00\d5\7e\00\00\9c\7e\00\00\5f\7e\00\00\1d\7e\00\00\d5\7d\00\00"
    "\89\7d\00\00\39\7d\00\00\e3\7c\00\00\88\7c\00\00\29\7c\00\00\c5\7b\00\00\5c\7b\00\00\ee\7a\00\00"
    "\7c\7a\00\00\05\7a\00\00\89\79\00\00\09\79\00\00\84\78\00\00\fa\77\00\00\6b\77\00\00\d8\76\00\00"
    "\41\76\00\00\a5\75\00\00\04\75\00\00\5f\74\00\00\b5\73\00\00\07\73\00\00\54\72\00\00\9d\71\00\00"
    "\e2\70\00\00\22\70\00\00\5e\6f\00\00\96\6e\00\00\c9\6d\00\00\f8\6c\00\00\23\6c\00\00\4a\6b\00\00"
    "\6d\6a\00\00\8b\69\00\00\a6\68\00\00\bc\67\00\00\cf\66\00\00\dd\65\00\00\e8\64\00\00\ee\63\00\00"
    "\f1\62\00\00\f0\61\00\00\eb\60\00\00\e3\5f\00\00\d7\5e\00\00\c7\5d\00\00\b3\5c\00\00\9c\5b\00\00"
    "\82\5a\00\00\64\59\00\00\42\58\00\00\1d\57\00\00\f5\55\00\00\c9\54\00\00\9b\53\00\00\68\52\00\00"
    "\33\51\00\00\fb\4f\00\00\bf\4e\00\00\81\4d\00\00\3f\4c\00\00\fb\4a\00\00\b4\49\00\00\69\48\00\00"
    "\1c\47\00\00\cd\45\00\00\7a\44\00\00\25\43\00\00\ce\41\00\00\73\40\00\00\17\3f\00\00\b8\3d\00\00"
    "\56\3c\00\00\f2\3a\00\00\8c\39\00\00\24\38\00\00\ba\36\00\00\4d\35\00\00\df\33\00\00\6e\32\00\00"
    "\fb\30\00\00\87\2f\00\00\11\2e\00\00\99\2c\00\00\1f\2b\00\00\a3\29\00\00\26\28\00\00\a8\26\00\00"
    "\28\25\00\00\a6\23\00\00\23\22\00\00\9f\20\00\00\1a\1f\00\00\93\1d\00\00\0b\1c\00\00\82\1a\00\00"
    "\f9\18\00\00\6e\17\00\00\e2\15\00\00\55\14\00\00\c8\12\00\00\3a\11\00\00\ab\0f\00\00\1c\0e\00\00"
    "\8c\0c\00\00\fb\0a\00\00\6a\09\00\00\d9\07\00\00\48\06\00\00\b6\04\00\00\24\03\00\00\92\01\00\00"
    "\00\00\00\00\6e\fe\ff\ff\dc\fc\ff\ff\4a\fb\ff\ff\b8\f9\ff\ff\27\f8\ff\ff\96\f6\ff\ff\05\f5\ff\ff"
    "\74\f3\ff\ff\e4\f1\ff\ff\55\f0\ff\ff\c6\ee\ff\ff\38\ed\ff\ff\ab\eb\ff\ff\1e\ea\ff\ff\92\e8\ff\ff"
    "\07\e7\ff\ff\7e\e5\ff\ff\f5\e3\ff\ff\6d\e2\ff\ff\e6\e0\ff\ff\61\df\ff\ff\dd\dd\ff\ff\5a\dc\ff\ff"
    "\d8\da\ff\ff\58\d9\ff\ff\da\d7\ff\ff\5d\d6\ff\ff\e1\d4\ff\ff\67\d3\ff\ff\ef\d1\ff\ff\79\d0\ff\ff"
    "\05\cf\ff\ff\92\cd\ff\ff\21\cc\ff\ff\b3\ca\ff\ff\46\c9\ff\ff\dc\c7\ff\ff\74\c6\ff\ff\0e\c5\ff\ff"
    "\aa\c3\ff\ff\48\c2\ff\ff\e9\c0\ff\ff\8d\bf\ff\ff\32\be\ff\ff\db\bc\ff\ff\86\bb\ff\ff\33\ba\ff\ff"
    "\e4\b8\ff\ff\97\b7\ff\ff\4c\b6\ff\ff\05\b5\ff\ff\c1\b3\ff\ff\7f\b2\ff\ff\41\b1\ff\ff\05\b0\ff\ff"
    "\cd\ae\ff\ff\98\ad\ff\ff\65\ac\ff\ff\37\ab\ff\ff\0b\aa\ff\ff\e3\a8\ff\ff\be\a7\ff\ff\9c\a6\ff\ff"
    "\7e\a5\ff\ff\64\a4\ff\ff\4d\a3\ff\ff\39\a2\ff\ff\29\a1\ff\ff\1d\a0\ff\ff\15\9f\ff\ff\10\9e\ff\ff"
    "\0f\9d\ff\ff\12\9c\ff\ff\18\9b\ff\ff\23\9a\ff\ff\31\99\ff\ff\44\98\ff\ff\5a\97\ff\ff\75\96\ff\ff"
    "\93\95\ff\ff\b6\94\ff\ff\dd\93\ff\ff\08\93\ff\ff\37\92\ff\ff\6a\91\ff\ff\a2\90\ff\ff\de\8f\ff\ff"
    "\1e\8f\ff\ff\63\8e\ff\ff\ac\8d\ff\ff\f9\8c\ff\ff\4b\8c\ff\ff\a1\8b\ff\ff\fc\8a\ff\ff\5b\8a\ff\ff"
    "\bf\89\ff\ff\28\89\ff\ff\95\88\ff\ff\06\88\ff\ff\7c\87\ff\ff\f7\86\ff\ff\77\86\ff\ff\fb\85\ff\ff"
    "\84\85\ff\ff\12\85\ff\ff\a4\84\ff\ff\3b\84\ff\ff\d7\83\ff\ff\78\83\ff\ff\1d\83\ff\ff\c7\82\ff\ff"
    "\77\82\ff\ff\2b\82\ff\ff\e3\81\ff\ff\a1\81\ff\ff\64\81\ff\ff\2b\81\ff\ff\f7\80\ff\ff\c9\80\ff\ff"
    "\9f\80\ff\ff\7a\80\ff\ff\5a\80\ff\ff\3f\80\ff\ff\28\80\ff\ff\17\80\ff\ff\0b\80\ff\ff\03\80\ff\ff"
    ;; @8064 (2048B): TW_IM_STAGE (512 x i32 contiguous stage twiddles)
    "\00\00\00\00\00\00\00\00\00\00\00\00\00\00\00\00\00\00\00\00\7e\a5\ff\ff\01\80\ff\ff\7e\a5\ff\ff"
    "\00\00\00\00\05\cf\ff\ff\7e\a5\ff\ff\bf\89\ff\ff\01\80\ff\ff\bf\89\ff\ff\7e\a5\ff\ff\05\cf\ff\ff"
    "\00\00\00\00\07\e7\ff\ff\05\cf\ff\ff\e4\b8\ff\ff\7e\a5\ff\ff\93\95\ff\ff\bf\89\ff\ff\77\82\ff\ff"
    "\01\80\ff\ff\77\82\ff\ff\bf\89\ff\ff\93\95\ff\ff\7e\a5\ff\ff\e4\b8\ff\ff\05\cf\ff\ff\07\e7\ff\ff"
    "\00\00\00\00\74\f3\ff\ff\07\e7\ff\ff\d8\da\ff\ff\05\cf\ff\ff\aa\c3\ff\ff\e4\b8\ff\ff\cd\ae\ff\ff"
    "\7e\a5\ff\ff\0f\9d\ff\ff\93\95\ff\ff\1e\8f\ff\ff\bf\89\ff\ff\84\85\ff\ff\77\82\ff\ff\9f\80\ff\ff"
    "\01\80\ff\ff\9f\80\ff\ff\77\82\ff\ff\84\85\ff\ff\bf\89\ff\ff\1e\8f\ff\ff\93\95\ff\ff\0f\9d\ff\ff"
    "\7e\a5\ff\ff\cd\ae\ff\ff\e4\b8\ff\ff\aa\c3\ff\ff\05\cf\ff\ff\d8\da\ff\ff\07\e7\ff\ff\74\f3\ff\ff"
    "\00\00\00\00\b8\f9\ff\ff\74\f3\ff\ff\38\ed\ff\ff\07\e7\ff\ff\e6\e0\ff\ff\d8\da\ff\ff\e1\d4\ff\ff"
    "\05\cf\ff\ff\46\c9\ff\ff\aa\c3\ff\ff\32\be\ff\ff\e4\b8\ff\ff\c1\b3\ff\ff\cd\ae\ff\ff\0b\aa\ff\ff"
    "\7e\a5\ff\ff\29\a1\ff\ff\0f\9d\ff\ff\31\99\ff\ff\93\95\ff\ff\37\92\ff\ff\1e\8f\ff\ff\4b\8c\ff\ff"
    "\bf\89\ff\ff\7c\87\ff\ff\84\85\ff\ff\d7\83\ff\ff\77\82\ff\ff\64\81\ff\ff\9f\80\ff\ff\28\80\ff\ff"
    "\01\80\ff\ff\28\80\ff\ff\9f\80\ff\ff\64\81\ff\ff\77\82\ff\ff\d7\83\ff\ff\84\85\ff\ff\7c\87\ff\ff"
    "\bf\89\ff\ff\4b\8c\ff\ff\1e\8f\ff\ff\37\92\ff\ff\93\95\ff\ff\31\99\ff\ff\0f\9d\ff\ff\29\a1\ff\ff"
    "\7e\a5\ff\ff\0b\aa\ff\ff\cd\ae\ff\ff\c1\b3\ff\ff\e4\b8\ff\ff\32\be\ff\ff\aa\c3\ff\ff\46\c9\ff\ff"
    "\05\cf\ff\ff\e1\d4\ff\ff\d8\da\ff\ff\e6\e0\ff\ff\07\e7\ff\ff\38\ed\ff\ff\74\f3\ff\ff\b8\f9\ff\ff"
    "\00\00\00\00\dc\fc\ff\ff\b8\f9\ff\ff\96\f6\ff\ff\74\f3\ff\ff\55\f0\ff\ff\38\ed\ff\ff\1e\ea\ff\ff"
    "\07\e7\ff\ff\f5\e3\ff\ff\e6\e0\ff\ff\dd\dd\ff\ff\d8\da\ff\ff\da\d7\ff\ff\e1\d4\ff\ff\ef\d1\ff\ff"
    "\05\cf\ff\ff\21\cc\ff\ff\46\c9\ff\ff\74\c6\ff\ff\aa\c3\ff\ff\e9\c0\ff\ff\32\be\ff\ff\86\bb\ff\ff"
    "\e4\b8\ff\ff\4c\b6\ff\ff\c1\b3\ff\ff\41\b1\ff\ff\cd\ae\ff\ff\65\ac\ff\ff\0b\aa\ff\ff\be\a7\ff\ff"
    "\7e\a5\ff\ff\4d\a3\ff\ff\29\a1\ff\ff\15\9f\ff\ff\0f\9d\ff\ff\18\9b\ff\ff\31\99\ff\ff\5a\97\ff\ff"
    "\93\95\ff\ff\dd\93\ff\ff\37\92\ff\ff\a2\90\ff\ff\1e\8f\ff\ff\ac\8d\ff\ff\4b\8c\ff\ff\fc\8a\ff\ff"
    "\bf\89\ff\ff\95\88\ff\ff\7c\87\ff\ff\77\86\ff\ff\84\85\ff\ff\a4\84\ff\ff\d7\83\ff\ff\1d\83\ff\ff"
    "\77\82\ff\ff\e3\81\ff\ff\64\81\ff\ff\f7\80\ff\ff\9f\80\ff\ff\5a\80\ff\ff\28\80\ff\ff\0b\80\ff\ff"
    "\01\80\ff\ff\0b\80\ff\ff\28\80\ff\ff\5a\80\ff\ff\9f\80\ff\ff\f7\80\ff\ff\64\81\ff\ff\e3\81\ff\ff"
    "\77\82\ff\ff\1d\83\ff\ff\d7\83\ff\ff\a4\84\ff\ff\84\85\ff\ff\77\86\ff\ff\7c\87\ff\ff\95\88\ff\ff"
    "\bf\89\ff\ff\fc\8a\ff\ff\4b\8c\ff\ff\ac\8d\ff\ff\1e\8f\ff\ff\a2\90\ff\ff\37\92\ff\ff\dd\93\ff\ff"
    "\93\95\ff\ff\5a\97\ff\ff\31\99\ff\ff\18\9b\ff\ff\0f\9d\ff\ff\15\9f\ff\ff\29\a1\ff\ff\4d\a3\ff\ff"
    "\7e\a5\ff\ff\be\a7\ff\ff\0b\aa\ff\ff\65\ac\ff\ff\cd\ae\ff\ff\41\b1\ff\ff\c1\b3\ff\ff\4c\b6\ff\ff"
    "\e4\b8\ff\ff\86\bb\ff\ff\32\be\ff\ff\e9\c0\ff\ff\aa\c3\ff\ff\74\c6\ff\ff\46\c9\ff\ff\21\cc\ff\ff"
    "\05\cf\ff\ff\ef\d1\ff\ff\e1\d4\ff\ff\da\d7\ff\ff\d8\da\ff\ff\dd\dd\ff\ff\e6\e0\ff\ff\f5\e3\ff\ff"
    "\07\e7\ff\ff\1e\ea\ff\ff\38\ed\ff\ff\55\f0\ff\ff\74\f3\ff\ff\96\f6\ff\ff\b8\f9\ff\ff\dc\fc\ff\ff"
    "\00\00\00\00\6e\fe\ff\ff\dc\fc\ff\ff\4a\fb\ff\ff\b8\f9\ff\ff\27\f8\ff\ff\96\f6\ff\ff\05\f5\ff\ff"
    "\74\f3\ff\ff\e4\f1\ff\ff\55\f0\ff\ff\c6\ee\ff\ff\38\ed\ff\ff\ab\eb\ff\ff\1e\ea\ff\ff\92\e8\ff\ff"
    "\07\e7\ff\ff\7e\e5\ff\ff\f5\e3\ff\ff\6d\e2\ff\ff\e6\e0\ff\ff\61\df\ff\ff\dd\dd\ff\ff\5a\dc\ff\ff"
    "\d8\da\ff\ff\58\d9\ff\ff\da\d7\ff\ff\5d\d6\ff\ff\e1\d4\ff\ff\67\d3\ff\ff\ef\d1\ff\ff\79\d0\ff\ff"
    "\05\cf\ff\ff\92\cd\ff\ff\21\cc\ff\ff\b3\ca\ff\ff\46\c9\ff\ff\dc\c7\ff\ff\74\c6\ff\ff\0e\c5\ff\ff"
    "\aa\c3\ff\ff\48\c2\ff\ff\e9\c0\ff\ff\8d\bf\ff\ff\32\be\ff\ff\db\bc\ff\ff\86\bb\ff\ff\33\ba\ff\ff"
    "\e4\b8\ff\ff\97\b7\ff\ff\4c\b6\ff\ff\05\b5\ff\ff\c1\b3\ff\ff\7f\b2\ff\ff\41\b1\ff\ff\05\b0\ff\ff"
    "\cd\ae\ff\ff\98\ad\ff\ff\65\ac\ff\ff\37\ab\ff\ff\0b\aa\ff\ff\e3\a8\ff\ff\be\a7\ff\ff\9c\a6\ff\ff"
    "\7e\a5\ff\ff\64\a4\ff\ff\4d\a3\ff\ff\39\a2\ff\ff\29\a1\ff\ff\1d\a0\ff\ff\15\9f\ff\ff\10\9e\ff\ff"
    "\0f\9d\ff\ff\12\9c\ff\ff\18\9b\ff\ff\23\9a\ff\ff\31\99\ff\ff\44\98\ff\ff\5a\97\ff\ff\75\96\ff\ff"
    "\93\95\ff\ff\b6\94\ff\ff\dd\93\ff\ff\08\93\ff\ff\37\92\ff\ff\6a\91\ff\ff\a2\90\ff\ff\de\8f\ff\ff"
    "\1e\8f\ff\ff\63\8e\ff\ff\ac\8d\ff\ff\f9\8c\ff\ff\4b\8c\ff\ff\a1\8b\ff\ff\fc\8a\ff\ff\5b\8a\ff\ff"
    "\bf\89\ff\ff\28\89\ff\ff\95\88\ff\ff\06\88\ff\ff\7c\87\ff\ff\f7\86\ff\ff\77\86\ff\ff\fb\85\ff\ff"
    "\84\85\ff\ff\12\85\ff\ff\a4\84\ff\ff\3b\84\ff\ff\d7\83\ff\ff\78\83\ff\ff\1d\83\ff\ff\c7\82\ff\ff"
    "\77\82\ff\ff\2b\82\ff\ff\e3\81\ff\ff\a1\81\ff\ff\64\81\ff\ff\2b\81\ff\ff\f7\80\ff\ff\c9\80\ff\ff"
    "\9f\80\ff\ff\7a\80\ff\ff\5a\80\ff\ff\3f\80\ff\ff\28\80\ff\ff\17\80\ff\ff\0b\80\ff\ff\03\80\ff\ff"
    "\01\80\ff\ff\03\80\ff\ff\0b\80\ff\ff\17\80\ff\ff\28\80\ff\ff\3f\80\ff\ff\5a\80\ff\ff\7a\80\ff\ff"
    "\9f\80\ff\ff\c9\80\ff\ff\f7\80\ff\ff\2b\81\ff\ff\64\81\ff\ff\a1\81\ff\ff\e3\81\ff\ff\2b\82\ff\ff"
    "\77\82\ff\ff\c7\82\ff\ff\1d\83\ff\ff\78\83\ff\ff\d7\83\ff\ff\3b\84\ff\ff\a4\84\ff\ff\12\85\ff\ff"
    "\84\85\ff\ff\fb\85\ff\ff\77\86\ff\ff\f7\86\ff\ff\7c\87\ff\ff\06\88\ff\ff\95\88\ff\ff\28\89\ff\ff"
    "\bf\89\ff\ff\5b\8a\ff\ff\fc\8a\ff\ff\a1\8b\ff\ff\4b\8c\ff\ff\f9\8c\ff\ff\ac\8d\ff\ff\63\8e\ff\ff"
    "\1e\8f\ff\ff\de\8f\ff\ff\a2\90\ff\ff\6a\91\ff\ff\37\92\ff\ff\08\93\ff\ff\dd\93\ff\ff\b6\94\ff\ff"
    "\93\95\ff\ff\75\96\ff\ff\5a\97\ff\ff\44\98\ff\ff\31\99\ff\ff\23\9a\ff\ff\18\9b\ff\ff\12\9c\ff\ff"
    "\0f\9d\ff\ff\10\9e\ff\ff\15\9f\ff\ff\1d\a0\ff\ff\29\a1\ff\ff\39\a2\ff\ff\4d\a3\ff\ff\64\a4\ff\ff"
    "\7e\a5\ff\ff\9c\a6\ff\ff\be\a7\ff\ff\e3\a8\ff\ff\0b\aa\ff\ff\37\ab\ff\ff\65\ac\ff\ff\98\ad\ff\ff"
    "\cd\ae\ff\ff\05\b0\ff\ff\41\b1\ff\ff\7f\b2\ff\ff\c1\b3\ff\ff\05\b5\ff\ff\4c\b6\ff\ff\97\b7\ff\ff"
    "\e4\b8\ff\ff\33\ba\ff\ff\86\bb\ff\ff\db\bc\ff\ff\32\be\ff\ff\8d\bf\ff\ff\e9\c0\ff\ff\48\c2\ff\ff"
    "\aa\c3\ff\ff\0e\c5\ff\ff\74\c6\ff\ff\dc\c7\ff\ff\46\c9\ff\ff\b3\ca\ff\ff\21\cc\ff\ff\92\cd\ff\ff"
    "\05\cf\ff\ff\79\d0\ff\ff\ef\d1\ff\ff\67\d3\ff\ff\e1\d4\ff\ff\5d\d6\ff\ff\da\d7\ff\ff\58\d9\ff\ff"
    "\d8\da\ff\ff\5a\dc\ff\ff\dd\dd\ff\ff\61\df\ff\ff\e6\e0\ff\ff\6d\e2\ff\ff\f5\e3\ff\ff\7e\e5\ff\ff"
    "\07\e7\ff\ff\92\e8\ff\ff\1e\ea\ff\ff\ab\eb\ff\ff\38\ed\ff\ff\c6\ee\ff\ff\55\f0\ff\ff\e4\f1\ff\ff"
    "\74\f3\ff\ff\05\f5\ff\ff\96\f6\ff\ff\27\f8\ff\ff\b8\f9\ff\ff\4a\fb\ff\ff\dc\fc\ff\ff\6e\fe\ff\ff"
    ;; @10112 (32B): MEL_BOUNDS (11 x u16 byte offsets + pad)
    "\04\00\68\00\d0\00\34\01\9c\01\04\02\68\02\d0\02\34\03\9c\03\04\04\00\00\00\00\00\00\00\00\00\00"
    ;; @10144 (240B): DCT_PACKED (3 groups x 5 pairs x i16x8)
    "\ff\7f\ff\7f\6c\7e\0c\72\bb\79\3c\4b\0c\72\06\14\ff\7f\ff\7f\82\5a\1c\3a\00\00\c4\b4\7e\a5\94\81"
    "\ff\7f\ff\7f\06\14\fa\eb\45\86\45\86\e4\c5\1c\3a\ff\7f\ff\7f\e4\c5\7e\a5\c4\b4\00\00\6c\7e\82\5a"
    "\ff\7f\ff\7f\f4\8d\94\81\3c\4b\bb\79\fa\eb\f4\8d\8d\67\72\d8\82\5a\7e\a5\3c\4b\45\86\1c\3a\94\81"
    "\01\80\72\d8\7e\a5\82\5a\00\00\bb\79\82\5a\06\14\8d\67\8d\67\82\5a\7e\a5\c4\b4\c4\b4\f4\8d\0c\72"
    "\72\d8\01\80\7e\a5\82\5a\bb\79\00\00\fa\eb\7e\a5\72\d8\8d\67\82\5a\7e\a5\45\86\3c\4b\6c\7e\e4\c5"
    "\8e\27\73\98\06\14\e4\c5\00\00\00\00\00\00\00\00\ff\7f\73\98\82\5a\f4\8d\00\00\00\00\00\00\00\00"
    "\8e\27\8e\27\6c\7e\94\81\00\00\00\00\00\00\00\00\73\98\ff\7f\0c\72\7e\a5\00\00\00\00\00\00\00\00"
    "\73\98\8e\27\1c\3a\fa\eb\00\00\00\00\00\00\00\00"
    ;; @10384 (2560B): NORM_LUT (10 x 256 x i8)
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80"
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80"
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80"
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\81\82\83\84"
    "\85\86\87\88\89\8a\8b\8c\8d\8e\8f\90\91\92\93\93\94\95\96\97\98\99\9a\9b\9c\9d\9e\9f\a0\a1\a2\a3"
    "\a4\a5\a6\a7\a8\a9\aa\ab\ac\ad\ae\af\b0\b1\b2\b3\b4\b5\b6\b7\b8\b9\ba\bb\bc\bd\be\bf\c0\c1\c2\c3"
    "\c4\c5\c6\c7\c8\c9\ca\cb\cc\cd\ce\cf\d0\d1\d2\d3\d4\d5\d6\d7\d8\d9\da\db\dc\dd\de\df\e0\e1\e2\e3"
    "\e4\e5\e6\e7\e8\e9\ea\ea\eb\ec\ed\ee\ef\f0\f1\f2\f3\f4\f5\f6\f7\f8\f9\fa\fb\fc\fd\fe\ff\00\01\02"
    "\86\87\88\89\89\8a\8b\8c\8c\8d\8e\8f\90\90\91\92\93\93\94\95\96\97\97\98\99\9a\9a\9b\9c\9d\9e\9e"
    "\9f\a0\a1\a1\a2\a3\a4\a5\a5\a6\a7\a8\a9\a9\aa\ab\ac\ac\ad\ae\af\b0\b0\b1\b2\b3\b3\b4\b5\b6\b7\b7"
    "\b8\b9\ba\ba\bb\bc\bd\be\be\bf\c0\c1\c1\c2\c3\c4\c5\c5\c6\c7\c8\c8\c9\ca\cb\cc\cc\cd\ce\cf\cf\d0"
    "\d1\d2\d3\d3\d4\d5\d6\d6\d7\d8\d9\da\da\db\dc\dd\de\de\df\e0\e1\e1\e2\e3\e4\e5\e5\e6\e7\e8\e8\e9"
    "\ea\eb\ec\ec\ed\ee\ef\ef\f0\f1\f2\f3\f3\f4\f5\f6\f6\f7\f8\f9\fa\fa\fb\fc\fd\fd\fe\ff\00\01\01\02"
    "\03\04\04\05\06\07\08\08\09\0a\0b\0b\0c\0d\0e\0f\0f\10\11\12\13\13\14\15\16\16\17\18\19\1a\1a\1b"
    "\1c\1d\1d\1e\1f\20\21\21\22\23\24\24\25\26\27\28\28\29\2a\2b\2b\2c\2d\2e\2f\2f\30\31\32\32\33\34"
    "\35\36\36\37\38\39\39\3a\3b\3c\3d\3d\3e\3f\40\40\41\42\43\44\44\45\46\47\48\48\49\4a\4b\4b\4c\4d"
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80"
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\81\83\84\86\87\89\8a\8c\8d\8e\90\91\93\94\96"
    "\97\99\9a\9b\9d\9e\a0\a1\a3\a4\a6\a7\a9\aa\ab\ad\ae\b0\b1\b3\b4\b6\b7\b9\ba\bb\bd\be\c0\c1\c3\c4"
    "\c6\c7\c8\ca\cb\cd\ce\d0\d1\d3\d4\d6\d7\d8\da\db\dd\de\e0\e1\e3\e4\e5\e7\e8\ea\eb\ed\ee\f0\f1\f3"
    "\f4\f5\f7\f8\fa\fb\fd\fe\00\01\02\04\05\07\08\0a\0b\0d\0e\10\11\12\14\15\17\18\1a\1b\1d\1e\1f\21"
    "\22\24\25\27\28\2a\2b\2d\2e\2f\31\32\34\35\37\38\3a\3b\3c\3e\3f\41\42\44\45\47\48\4a\4b\4c\4e\4f"
    "\51\52\54\55\57\58\59\5b\5c\5e\5f\61\62\64\65\67\68\69\6b\6c\6e\6f\71\72\74\75\77\78\79\7b\7c\7e"
    "\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f"
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80"
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80"
    "\80\80\80\82\84\86\88\8a\8b\8d\8f\91\93\95\97\99\9b\9c\9e\a0\a2\a4\a6\a8\aa\ac\ae\af\b1\b3\b5\b7"
    "\b9\bb\bd\bf\c1\c2\c4\c6\c8\ca\cc\ce\d0\d2\d4\d5\d7\d9\db\dd\df\e1\e3\e5\e7\e8\ea\ec\ee\f0\f2\f4"
    "\f6\f8\fa\fb\fd\ff\01\03\05\07\09\0b\0d\0e\10\12\14\16\18\1a\1c\1e\1f\21\23\25\27\29\2b\2d\2f\31"
    "\32\34\36\38\3a\3c\3e\40\42\44\45\47\49\4b\4d\4f\51\53\55\57\58\5a\5c\5e\60\62\64\66\68\6a\6b\6d"
    "\6f\71\73\75\77\79\7b\7d\7e\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f"
    "\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f"
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80"
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80"
    "\80\80\80\80\80\80\80\80\80\80\80\80\83\85\87\8a\8c\8e\90\93\95\97\99\9c\9e\a0\a3\a5\a7\a9\ac\ae"
    "\b0\b3\b5\b7\b9\bc\be\c0\c2\c5\c7\c9\cc\ce\d0\d2\d5\d7\d9\db\de\e0\e2\e5\e7\e9\eb\ee\f0\f2\f4\f7"
    "\f9\fb\fe\00\02\04\07\09\0b\0d\10\12\14\17\19\1b\1d\20\22\24\27\29\2b\2d\30\32\34\36\39\3b\3d\40"
    "\42\44\46\49\4b\4d\4f\52\54\56\59\5b\5d\5f\62\64\66\68\6b\6d\6f\72\74\76\78\7b\7d\7f\7f\7f\7f\7f"
    "\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f"
    "\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f"
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80"
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80"
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\81\83\86\88\8b\8e\90\93\96\98\9b\9d"
    "\a0\a3\a5\a8\aa\ad\b0\b2\b5\b8\ba\bd\bf\c2\c5\c7\ca\cc\cf\d2\d4\d7\da\dc\df\e1\e4\e7\e9\ec\ee\f1"
    "\f4\f6\f9\fc\fe\01\03\06\09\0b\0e\10\13\16\18\1b\1e\20\23\25\28\2b\2d\30\32\35\38\3a\3d\40\42\45"
    "\47\4a\4d\4f\52\54\57\5a\5c\5f\62\64\67\69\6c\6f\71\74\76\79\7c\7e\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f"
    "\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f"
    "\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f"
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80"
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80"
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\81\84\87\89\8c\8f\92\95\98\9a\9d\a0"
    "\a3\a6\a9\ab\ae\b1\b4\b7\ba\bd\bf\c2\c5\c8\cb\ce\d0\d3\d6\d9\dc\df\e1\e4\e7\ea\ed\f0\f2\f5\f8\fb"
    "\fe\01\04\06\09\0c\0f\12\15\17\1a\1d\20\23\26\28\2b\2e\31\34\37\39\3c\3f\42\45\48\4a\4d\50\53\56"
    "\59\5c\5e\61\64\67\6a\6d\6f\72\75\78\7b\7e\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f"
    "\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f"
    "\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f"
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80"
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80"
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\83\86\89\8c\8e\91\94\97\9a\9d\9f\a2\a5"
    "\a8\ab\ae\b1\b3\b6\b9\bc\bf\c2\c4\c7\ca\cd\d0\d3\d5\d8\db\de\e1\e4\e6\e9\ec\ef\f2\f5\f7\fa\fd\00"
    "\03\06\08\0b\0e\11\14\17\19\1c\1f\22\25\28\2a\2d\30\33\36\39\3b\3e\41\44\47\4a\4c\4f\52\55\58\5b"
    "\5d\60\63\66\69\6c\6e\71\74\77\7a\7d\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f"
    "\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f"
    "\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f"
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80"
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80"
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\81\84\87\8a\8d\90\93\97\9a\9d"
    "\a0\a3\a6\a9\ad\b0\b3\b6\b9\bc\bf\c2\c6\c9\cc\cf\d2\d5\d8\dc\df\e2\e5\e8\eb\ee\f1\f5\f8\fb\fe\01"
    "\04\07\0b\0e\11\14\17\1a\1d\21\24\27\2a\2d\30\33\36\3a\3d\40\43\46\49\4c\50\53\56\59\5c\5f\62\65"
    "\69\6c\6f\72\75\78\7b\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f"
    "\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f"
    "\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f"
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80"
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80"
    "\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\80\82\86\89"
    "\8d\90\93\97\9a\9e\a1\a5\a8\ac\af\b2\b6\b9\bd\c0\c4\c7\ca\ce\d1\d5\d8\dc\df\e2\e6\e9\ed\f0\f4\f7"
    "\fa\fe\01\05\08\0c\0f\12\16\19\1d\20\24\27\2a\2e\31\35\38\3c\3f\42\46\49\4d\50\54\57\5a\5e\61\65"
    "\68\6c\6f\72\76\79\7d\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f"
    "\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f"
    "\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f\7f"
    ;; @12944 (320B): CONV0_W_PAIR (10 kr x [w01, w23] i8x16)
    "\df\a2\e6\50\c5\3a\9d\3f\de\d7\c9\44\b7\04\05\14\53\d3\34\00\b7\38\f3\c6\d0\fd\06\1b\e2\0b\78\f1"
    "\ff\dd\17\37\c4\50\e2\0a\b6\f2\e9\51\e9\f9\15\1d\62\f7\63\fa\f5\2b\24\ff\e4\f4\05\03\fc\02\7c\f3"
    "\f7\ef\4b\04\fb\11\13\00\fb\e9\0e\1b\17\2f\09\f6\28\fc\4d\d7\3a\3f\2f\15\e4\fb\07\d6\12\41\45\f8"
    "\15\24\70\19\34\2b\4b\c2\04\0f\e4\fc\28\26\fb\de\2e\19\3e\c6\5f\1d\32\2b\f6\0c\fd\c4\40\22\1e\0b"
    "\0b\34\63\18\44\d0\55\dc\0c\09\12\fb\2c\2e\15\ea\18\0e\16\e6\63\06\1c\60\0d\fd\20\e4\45\38\d3\0d"
    "\ff\63\7a\10\19\e9\63\bd\1d\02\eb\fa\28\36\dc\d4\03\3b\07\da\51\0a\fa\60\03\de\2e\d6\40\32\c7\19"
    "\02\49\63\dc\09\09\62\bf\0c\0b\e4\d6\0e\3e\f7\fe\08\36\15\10\18\fd\e7\4e\0b\0a\10\e1\f3\42\b5\1b"
    "\d9\7f\5c\c5\ff\18\62\c9\0e\24\e8\ca\0e\31\c5\f8\15\5d\02\20\ee\0a\eb\39\fb\00\08\dc\f1\0f\af\f4"
    "\04\5c\4a\af\fc\4c\2a\ee\c7\48\00\e0\1a\d0\e3\13\4a\42\2c\48\9d\1f\f1\f1\f6\2c\df\03\c3\e5\f1\03"
    "\f7\50\3a\a7\19\27\35\1c\cc\51\2a\ef\2c\b5\02\1f\5a\56\54\25\b4\30\11\d8\e9\44\cb\1d\ab\bc\28\e5"
    ;; @13264 (32B): CONV0_BIAS (8 x i32)
    "\cc\f9\ff\ff\6e\fe\ff\ff\49\06\00\00\d5\fc\ff\ff\a3\fc\ff\ff\1e\00\00\00\9b\00\00\00\4e\fc\ff\ff"
    ;; @13296 (576B): DW_W (4 blocks x 9 taps x 16 i8 duplicated)
    "\cb\d9\68\09\40\b7\51\da\cb\d9\68\09\40\b7\51\da\e5\fc\08\e6\53\c6\21\d3\e5\fc\08\e6\53\c6\21\d3"
    "\14\11\d8\cb\e9\eb\53\f3\14\11\d8\cb\e9\eb\53\f3\c2\a1\61\d8\40\ab\69\a2\c2\a1\61\d8\40\ab\69\a2"
    "\c4\dd\29\e0\56\ce\40\bf\c4\dd\29\e0\56\ce\40\bf\00\fc\ef\e9\d4\ea\25\02\00\fc\ef\e9\d4\ea\25\02"
    "\ac\81\62\b3\fe\e6\73\a6\ac\81\62\b3\fe\e6\73\a6\aa\c0\12\c8\29\db\49\b1\aa\c0\12\c8\29\db\49\b1"
    "\d8\fa\ec\fd\f5\d2\09\00\d8\fa\ec\fd\f5\d2\09\00\b7\b2\18\4d\be\b0\fa\54\b7\b2\18\4d\be\b0\fa\54"
    "\af\ff\01\34\df\d1\ab\09\af\ff\01\34\df\d1\ab\09\d6\f5\c9\32\14\fb\05\ee\d6\f5\c9\32\14\fb\05\ee"
    "\d9\cf\1c\33\bf\97\0a\51\d9\cf\1c\33\bf\97\0a\51\df\f0\c8\35\d3\a1\86\10\df\f0\c8\35\d3\a1\86\10"
    "\da\cb\d7\49\0f\fb\c1\ea\da\cb\d7\49\0f\fb\c1\ea\41\ca\25\15\ab\a4\03\6d\41\ca\25\15\ab\a4\03\6d"
    "\01\d5\c3\40\e7\90\81\20\01\d5\c3\40\e7\90\81\20\ed\c8\d8\49\fa\f0\c4\e9\ed\c8\d8\49\fa\f0\c4\e9"
    "\e6\f0\59\36\c9\f3\a5\08\e6\f0\59\36\c9\f3\a5\08\e7\c8\12\45\dc\ed\c7\d8\e7\c8\12\45\dc\ed\c7\d8"
    "\1a\e8\fb\37\f7\eb\0e\0c\1a\e8\fb\37\f7\eb\0e\0c\d3\12\46\15\e5\d5\9a\21\d3\12\46\15\e5\d5\9a\21"
    "\d6\fb\26\2a\fd\e8\c5\10\d6\fb\26\2a\fd\e8\c5\10\13\00\0d\24\32\eb\1b\30\13\00\0d\24\32\eb\1b\30"
    "\f0\3b\53\dc\cd\c5\81\35\f0\3b\53\dc\cd\c5\81\35\fd\29\29\07\d5\e4\c8\3e\fd\29\29\07\d5\e4\c8\3e"
    "\31\0f\16\fc\2b\f0\f8\53\31\0f\16\fc\2b\f0\f8\53\b6\b4\7f\f5\ea\21\21\a3\b6\b4\7f\f5\ea\21\21\a3"
    "\c1\c5\ff\25\ed\1d\37\a0\c1\c5\ff\25\ed\1d\37\a0\04\06\10\b6\fd\38\3b\c6\04\06\10\b6\fd\38\3b\c6"
    "\d2\cb\62\b6\e0\24\ec\ab\d2\cb\62\b6\e0\24\ec\ab\da\ec\02\d9\ed\13\10\b7\da\ec\02\d9\ed\13\10\b7"
    "\1d\14\dd\a0\eb\00\1d\ea\1d\14\dd\a0\eb\00\1d\ea\d8\cd\44\99\cd\1d\8f\b4\d8\cd\44\99\cd\1d\8f\b4"
    "\e0\fd\fd\c3\d1\06\dc\dc\e0\fd\fd\c3\d1\06\dc\dc\10\1d\d3\b0\e1\e2\e8\f0\10\1d\d3\b0\e1\e2\e8\f0"
    ;; @13872 (128B): DW_BIAS (4 blocks x 8 x i32)
    "\9d\ff\ff\ff\3f\00\00\00\85\00\00\00\d1\00\00\00\84\ff\ff\ff\42\ff\ff\ff\b1\ff\ff\ff\a2\00\00\00"
    "\c9\ff\ff\ff\5d\00\00\00\27\00\00\00\09\00\00\00\1c\00\00\00\f2\ff\ff\ff\5c\00\00\00\f7\ff\ff\ff"
    "\fe\ff\ff\ff\05\00\00\00\f4\ff\ff\ff\f1\ff\ff\ff\e6\ff\ff\ff\06\00\00\00\0a\00\00\00\e0\ff\ff\ff"
    "\00\00\00\00\05\00\00\00\26\00\00\00\2d\00\00\00\14\00\00\00\e2\ff\ff\ff\de\ff\ff\ff\15\00\00\00"
    ;; @14000 (256B): PW_W_PAIR (4 blocks x [w01, w23, w45, w67] i8x16)
    "\e8\1d\3f\40\cb\b6\1e\e4\42\da\df\f9\cf\00\be\d8\27\11\ea\ef\3e\0c\04\64\f3\f8\ca\3d\44\32\c8\24"
    "\7f\1a\51\58\ee\b0\e3\c2\f4\2a\27\07\e8\c6\64\1a\09\1d\27\24\21\ff\0e\2c\0d\c8\da\d4\29\65\e7\de"
    "\81\eb\09\f6\d6\28\cd\1b\09\d0\f2\e3\22\d1\07\ec\f6\dc\f4\fc\1f\d5\e3\f0\35\16\17\3a\24\0a\16\dc"
    "\dc\c7\ce\0d\06\04\30\3c\00\f5\eb\18\dd\27\6b\63\0d\48\e5\33\34\cb\d6\da\e9\3c\31\11\0c\ec\ae\f7"
    "\2d\13\c0\10\01\3c\d4\06\22\ea\e8\e8\f9\27\35\ae\dc\d3\e7\06\11\0a\e5\ea\12\0f\ea\30\3b\df\e5\1e"
    "\26\01\10\7f\59\31\e3\2c\f1\e8\07\1b\f2\ef\59\12\df\c7\0d\f3\df\32\21\e7\fa\00\14\7e\2c\22\d4\32"
    "\2a\f2\21\0e\e3\30\c3\12\49\cd\45\fc\d0\33\c0\12\cc\7a\39\81\27\d8\14\bc\2f\7d\1d\e9\de\b0\2c\f2"
    "\0f\24\f8\0c\ef\11\e1\c6\d0\b6\9e\09\9f\24\f3\08\65\93\9f\1d\01\e7\00\25\eb\e2\06\a0\13\fd\3a\1a"
    ;; @14256 (128B): PW_BIAS (4 blocks x 8 x i32)
    "\35\00\00\00\c3\ff\ff\ff\f8\ff\ff\ff\f9\ff\ff\ff\1a\00\00\00\2f\00\00\00\c7\ff\ff\ff\68\00\00\00"
    "\07\00\00\00\08\00\00\00\f6\ff\ff\ff\01\00\00\00\1f\00\00\00\06\00\00\00\0b\00\00\00\f9\ff\ff\ff"
    "\00\00\00\00\04\00\00\00\fe\ff\ff\ff\f3\ff\ff\ff\f7\ff\ff\ff\fe\ff\ff\ff\06\00\00\00\fd\ff\ff\ff"
    "\ff\ff\ff\ff\06\00\00\00\0c\00\00\00\fe\ff\ff\ff\ff\ff\ff\ff\f1\ff\ff\ff\01\00\00\00\fd\ff\ff\ff"
    ;; @14384 (192B): DENSE_W (3 groups x 4 pairs x i16x8)
    "\26\00\02\00\fa\ff\15\00\e0\ff\0f\00\e6\ff\07\00\d0\ff\e1\ff\ff\ff\e3\ff\e9\ff\17\00\27\00\f2\ff"
    "\0f\00\1c\00\f4\ff\2b\00\fd\ff\09\00\fb\ff\26\00\db\ff\24\00\f6\ff\1a\00\e3\ff\04\00\c9\ff\1d\00"
    "\a5\ff\36\00\20\00\e8\ff\0f\00\ce\ff\92\ff\e6\ff\d8\ff\04\00\f2\ff\0d\00\f0\ff\21\00\2f\00\e5\ff"
    "\ec\ff\d9\ff\cb\ff\dc\ff\fe\ff\c3\ff\32\00\e7\ff\08\00\0e\00\15\00\1b\00\e7\ff\1b\00\06\00\08\00"
    "\c9\ff\fa\ff\e9\ff\e8\ff\1f\00\4a\00\26\00\e5\ff\3a\00\ec\ff\11\00\1b\00\66\00\a5\ff\f1\ff\05\00"
    "\0b\00\d4\ff\18\00\1e\00\0d\00\d4\ff\04\00\10\00\08\00\0e\00\c7\ff\f0\ff\f6\ff\81\ff\0a\00\0a\00"
    ;; @14576 (48B): DENSE_BIAS (12 x i32)
    "\01\00\00\00\fa\ff\ff\ff\02\00\00\00\fb\ff\ff\ff\fd\ff\ff\ff\08\00\00\00\04\00\00\00\02\00\00\00"
    "\10\00\00\00\f3\ff\ff\ff\0e\00\00\00\fa\ff\ff\ff"
  )
)
