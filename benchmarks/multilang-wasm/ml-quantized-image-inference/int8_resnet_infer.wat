;; ml.quantized-image-inference.v1 — Hand-written Track A scalar WAT kernel
;; Quantized int8 ResNet CNN inference (200 images, 16x16x3, Conv1 + ResBlock + GAP + Dense)
;; Bit-identical to benchmarks/multilang-wasm/ml-quantized-image-inference/int8_resnet_infer.c
;;
;; Linear Memory Layout (3 pages = 196,608 bytes):
;;   0     .. 8847   : result_buf  (2212 x u32 = 8,848 bytes)
;;   8848  .. 10383  : weights_buf (1,536 bytes)
;;   10384 .. 10895  : feat_a      (512 bytes: 8x8x8 int8)
;;   10896 .. 11407  : feat_b      (512 bytes: 8x8x8 int8)
;;   11408 .. 11919  : feat_c      (512 bytes: 8x8x8 int8)
;;   11920 .. 11951  : gap_buf     (8 x i32 = 32 bytes)
;;   12032 .. 165631 : input_buf   (200 x 768 = 153,600 bytes)

(module
  (memory (export "memory") 3)

  (func (export "get_input_ptr") (result i32)
    (i32.const 12032))

  (func (export "get_weights_ptr") (result i32)
    (i32.const 8848))

  (func (export "get_result_ptr") (result i32)
    (i32.const 0))

  ;; clamp_relu_i8(x) -> [0, 127]
  (func $clamp_relu_i8 (param $x i32) (result i32)
    (if (i32.le_s (local.get $x) (i32.const 0))
      (then (return (i32.const 0))))
    (if (i32.ge_s (local.get $x) (i32.const 127))
      (then (return (i32.const 127))))
    (local.get $x))

  ;; Conv1: 3x3 stride 2, 16x16x3 -> 8x8x8 + ReLU
  (func $conv1_3x3_s2 (param $img i32) (param $w i32) (param $b i32) (param $out i32)
    (local $oy i32) (local $ox i32)
    (local $ky i32) (local $kx i32)
    (local $iy i32) (local $ix i32)
    (local $ic i32) (local $v i32)
    (local $px i32) (local $wk i32) (local $wrow i32) (local $dst i32)
    (local $a0 i32) (local $a1 i32) (local $a2 i32) (local $a3 i32)
    (local $a4 i32) (local $a5 i32) (local $a6 i32) (local $a7 i32)

    (local.set $oy (i32.const 0))
    (loop $l_oy
      (local.set $ox (i32.const 0))
      (loop $l_ox
        ;; Initialize 8 channel accumulators from bias << 4
        (local.set $a0 (i32.shl (i32.load8_s offset=0 (local.get $b)) (i32.const 4)))
        (local.set $a1 (i32.shl (i32.load8_s offset=1 (local.get $b)) (i32.const 4)))
        (local.set $a2 (i32.shl (i32.load8_s offset=2 (local.get $b)) (i32.const 4)))
        (local.set $a3 (i32.shl (i32.load8_s offset=3 (local.get $b)) (i32.const 4)))
        (local.set $a4 (i32.shl (i32.load8_s offset=4 (local.get $b)) (i32.const 4)))
        (local.set $a5 (i32.shl (i32.load8_s offset=5 (local.get $b)) (i32.const 4)))
        (local.set $a6 (i32.shl (i32.load8_s offset=6 (local.get $b)) (i32.const 4)))
        (local.set $a7 (i32.shl (i32.load8_s offset=7 (local.get $b)) (i32.const 4)))

        (local.set $ky (i32.const 0))
        (loop $l_ky
          (local.set $iy (i32.sub (i32.add (i32.shl (local.get $oy) (i32.const 1)) (local.get $ky)) (i32.const 1)))
          (if (i32.lt_u (local.get $iy) (i32.const 16))
            (then
              (local.set $kx (i32.const 0))
              (loop $l_kx
                (local.set $ix (i32.sub (i32.add (i32.shl (local.get $ox) (i32.const 1)) (local.get $kx)) (i32.const 1)))
                (if (i32.lt_u (local.get $ix) (i32.const 16))
                  (then
                    ;; px = img + (iy * 16 + ix) * 3
                    (local.set $px
                      (i32.add (local.get $img)
                        (i32.mul (i32.add (i32.shl (local.get $iy) (i32.const 4)) (local.get $ix)) (i32.const 3))))
                    ;; wk = w + (ky * 3 + kx) * 24
                    (local.set $wk
                      (i32.add (local.get $w)
                        (i32.mul (i32.add (i32.mul (local.get $ky) (i32.const 3)) (local.get $kx)) (i32.const 24))))
                    (local.set $ic (i32.const 0))
                    (loop $l_ic
                      (local.set $v (i32.load8_s (i32.add (local.get $px) (local.get $ic))))
                      (local.set $wrow (i32.add (local.get $wk) (i32.shl (local.get $ic) (i32.const 3))))
                      (local.set $a0 (i32.add (local.get $a0) (i32.mul (local.get $v) (i32.load8_s offset=0 (local.get $wrow)))))
                      (local.set $a1 (i32.add (local.get $a1) (i32.mul (local.get $v) (i32.load8_s offset=1 (local.get $wrow)))))
                      (local.set $a2 (i32.add (local.get $a2) (i32.mul (local.get $v) (i32.load8_s offset=2 (local.get $wrow)))))
                      (local.set $a3 (i32.add (local.get $a3) (i32.mul (local.get $v) (i32.load8_s offset=3 (local.get $wrow)))))
                      (local.set $a4 (i32.add (local.get $a4) (i32.mul (local.get $v) (i32.load8_s offset=4 (local.get $wrow)))))
                      (local.set $a5 (i32.add (local.get $a5) (i32.mul (local.get $v) (i32.load8_s offset=5 (local.get $wrow)))))
                      (local.set $a6 (i32.add (local.get $a6) (i32.mul (local.get $v) (i32.load8_s offset=6 (local.get $wrow)))))
                      (local.set $a7 (i32.add (local.get $a7) (i32.mul (local.get $v) (i32.load8_s offset=7 (local.get $wrow)))))
                      (local.set $ic (i32.add (local.get $ic) (i32.const 1)))
                      (br_if $l_ic (i32.lt_u (local.get $ic) (i32.const 3)))
                    )
                  ))
                (local.set $kx (i32.add (local.get $kx) (i32.const 1)))
                (br_if $l_kx (i32.lt_u (local.get $kx) (i32.const 3)))
              )
            ))
          (local.set $ky (i32.add (local.get $ky) (i32.const 1)))
          (br_if $l_ky (i32.lt_u (local.get $ky) (i32.const 3)))
        )

        ;; dst = out + (oy * 8 + ox) * 8
        (local.set $dst
          (i32.add (local.get $out)
            (i32.shl (i32.add (i32.shl (local.get $oy) (i32.const 3)) (local.get $ox)) (i32.const 3))))
        (i32.store8 offset=0 (local.get $dst) (call $clamp_relu_i8 (i32.shr_s (local.get $a0) (i32.const 8))))
        (i32.store8 offset=1 (local.get $dst) (call $clamp_relu_i8 (i32.shr_s (local.get $a1) (i32.const 8))))
        (i32.store8 offset=2 (local.get $dst) (call $clamp_relu_i8 (i32.shr_s (local.get $a2) (i32.const 8))))
        (i32.store8 offset=3 (local.get $dst) (call $clamp_relu_i8 (i32.shr_s (local.get $a3) (i32.const 8))))
        (i32.store8 offset=4 (local.get $dst) (call $clamp_relu_i8 (i32.shr_s (local.get $a4) (i32.const 8))))
        (i32.store8 offset=5 (local.get $dst) (call $clamp_relu_i8 (i32.shr_s (local.get $a5) (i32.const 8))))
        (i32.store8 offset=6 (local.get $dst) (call $clamp_relu_i8 (i32.shr_s (local.get $a6) (i32.const 8))))
        (i32.store8 offset=7 (local.get $dst) (call $clamp_relu_i8 (i32.shr_s (local.get $a7) (i32.const 8))))

        (local.set $ox (i32.add (local.get $ox) (i32.const 1)))
        (br_if $l_ox (i32.lt_u (local.get $ox) (i32.const 8)))
      )
      (local.set $oy (i32.add (local.get $oy) (i32.const 1)))
      (br_if $l_oy (i32.lt_u (local.get $oy) (i32.const 8)))
    ))

  ;; Conv2a / Conv2b: 3x3 stride 1, 8x8x8 -> 8x8x8 + optional residual skip + ReLU
  ;; When $skip == 0, no residual skip is added (Conv2a); otherwise adds skip[pos] (Conv2b).
  (func $conv_3x3_s1 (param $src i32) (param $skip i32) (param $w i32) (param $b i32) (param $out i32)
    (local $oy i32) (local $ox i32)
    (local $ky i32) (local $kx i32)
    (local $iy i32) (local $ix i32)
    (local $ic i32) (local $v i32)
    (local $px i32) (local $wk i32) (local $wrow i32)
    (local $pos i32) (local $dst i32) (local $sk i32)
    (local $a0 i32) (local $a1 i32) (local $a2 i32) (local $a3 i32)
    (local $a4 i32) (local $a5 i32) (local $a6 i32) (local $a7 i32)

    (local.set $oy (i32.const 0))
    (loop $l_oy
      (local.set $ox (i32.const 0))
      (loop $l_ox
        (local.set $a0 (i32.shl (i32.load8_s offset=0 (local.get $b)) (i32.const 4)))
        (local.set $a1 (i32.shl (i32.load8_s offset=1 (local.get $b)) (i32.const 4)))
        (local.set $a2 (i32.shl (i32.load8_s offset=2 (local.get $b)) (i32.const 4)))
        (local.set $a3 (i32.shl (i32.load8_s offset=3 (local.get $b)) (i32.const 4)))
        (local.set $a4 (i32.shl (i32.load8_s offset=4 (local.get $b)) (i32.const 4)))
        (local.set $a5 (i32.shl (i32.load8_s offset=5 (local.get $b)) (i32.const 4)))
        (local.set $a6 (i32.shl (i32.load8_s offset=6 (local.get $b)) (i32.const 4)))
        (local.set $a7 (i32.shl (i32.load8_s offset=7 (local.get $b)) (i32.const 4)))

        (local.set $ky (i32.const 0))
        (loop $l_ky
          (local.set $iy (i32.sub (i32.add (local.get $oy) (local.get $ky)) (i32.const 1)))
          (if (i32.lt_u (local.get $iy) (i32.const 8))
            (then
              (local.set $kx (i32.const 0))
              (loop $l_kx
                (local.set $ix (i32.sub (i32.add (local.get $ox) (local.get $kx)) (i32.const 1)))
                (if (i32.lt_u (local.get $ix) (i32.const 8))
                  (then
                    ;; px = src + (iy * 8 + ix) * 8
                    (local.set $px
                      (i32.add (local.get $src)
                        (i32.shl (i32.add (i32.shl (local.get $iy) (i32.const 3)) (local.get $ix)) (i32.const 3))))
                    ;; wk = w + (ky * 3 + kx) * 64
                    (local.set $wk
                      (i32.add (local.get $w)
                        (i32.shl (i32.add (i32.mul (local.get $ky) (i32.const 3)) (local.get $kx)) (i32.const 6))))
                    (local.set $ic (i32.const 0))
                    (loop $l_ic
                      (local.set $v (i32.load8_s (i32.add (local.get $px) (local.get $ic))))
                      (local.set $wrow (i32.add (local.get $wk) (i32.shl (local.get $ic) (i32.const 3))))
                      (local.set $a0 (i32.add (local.get $a0) (i32.mul (local.get $v) (i32.load8_s offset=0 (local.get $wrow)))))
                      (local.set $a1 (i32.add (local.get $a1) (i32.mul (local.get $v) (i32.load8_s offset=1 (local.get $wrow)))))
                      (local.set $a2 (i32.add (local.get $a2) (i32.mul (local.get $v) (i32.load8_s offset=2 (local.get $wrow)))))
                      (local.set $a3 (i32.add (local.get $a3) (i32.mul (local.get $v) (i32.load8_s offset=3 (local.get $wrow)))))
                      (local.set $a4 (i32.add (local.get $a4) (i32.mul (local.get $v) (i32.load8_s offset=4 (local.get $wrow)))))
                      (local.set $a5 (i32.add (local.get $a5) (i32.mul (local.get $v) (i32.load8_s offset=5 (local.get $wrow)))))
                      (local.set $a6 (i32.add (local.get $a6) (i32.mul (local.get $v) (i32.load8_s offset=6 (local.get $wrow)))))
                      (local.set $a7 (i32.add (local.get $a7) (i32.mul (local.get $v) (i32.load8_s offset=7 (local.get $wrow)))))
                      (local.set $ic (i32.add (local.get $ic) (i32.const 1)))
                      (br_if $l_ic (i32.lt_u (local.get $ic) (i32.const 8)))
                    )
                  ))
                (local.set $kx (i32.add (local.get $kx) (i32.const 1)))
                (br_if $l_kx (i32.lt_u (local.get $kx) (i32.const 3)))
              )
            ))
          (local.set $ky (i32.add (local.get $ky) (i32.const 1)))
          (br_if $l_ky (i32.lt_u (local.get $ky) (i32.const 3)))
        )

        (local.set $pos (i32.shl (i32.add (i32.shl (local.get $oy) (i32.const 3)) (local.get $ox)) (i32.const 3)))
        (local.set $dst (i32.add (local.get $out) (local.get $pos)))
        (if (local.get $skip)
          (then
            (local.set $sk (i32.add (local.get $skip) (local.get $pos)))
            (i32.store8 offset=0 (local.get $dst) (call $clamp_relu_i8 (i32.add (i32.shr_s (local.get $a0) (i32.const 8)) (i32.load8_s offset=0 (local.get $sk)))))
            (i32.store8 offset=1 (local.get $dst) (call $clamp_relu_i8 (i32.add (i32.shr_s (local.get $a1) (i32.const 8)) (i32.load8_s offset=1 (local.get $sk)))))
            (i32.store8 offset=2 (local.get $dst) (call $clamp_relu_i8 (i32.add (i32.shr_s (local.get $a2) (i32.const 8)) (i32.load8_s offset=2 (local.get $sk)))))
            (i32.store8 offset=3 (local.get $dst) (call $clamp_relu_i8 (i32.add (i32.shr_s (local.get $a3) (i32.const 8)) (i32.load8_s offset=3 (local.get $sk)))))
            (i32.store8 offset=4 (local.get $dst) (call $clamp_relu_i8 (i32.add (i32.shr_s (local.get $a4) (i32.const 8)) (i32.load8_s offset=4 (local.get $sk)))))
            (i32.store8 offset=5 (local.get $dst) (call $clamp_relu_i8 (i32.add (i32.shr_s (local.get $a5) (i32.const 8)) (i32.load8_s offset=5 (local.get $sk)))))
            (i32.store8 offset=6 (local.get $dst) (call $clamp_relu_i8 (i32.add (i32.shr_s (local.get $a6) (i32.const 8)) (i32.load8_s offset=6 (local.get $sk)))))
            (i32.store8 offset=7 (local.get $dst) (call $clamp_relu_i8 (i32.add (i32.shr_s (local.get $a7) (i32.const 8)) (i32.load8_s offset=7 (local.get $sk)))))
          )
          (else
            (i32.store8 offset=0 (local.get $dst) (call $clamp_relu_i8 (i32.shr_s (local.get $a0) (i32.const 8))))
            (i32.store8 offset=1 (local.get $dst) (call $clamp_relu_i8 (i32.shr_s (local.get $a1) (i32.const 8))))
            (i32.store8 offset=2 (local.get $dst) (call $clamp_relu_i8 (i32.shr_s (local.get $a2) (i32.const 8))))
            (i32.store8 offset=3 (local.get $dst) (call $clamp_relu_i8 (i32.shr_s (local.get $a3) (i32.const 8))))
            (i32.store8 offset=4 (local.get $dst) (call $clamp_relu_i8 (i32.shr_s (local.get $a4) (i32.const 8))))
            (i32.store8 offset=5 (local.get $dst) (call $clamp_relu_i8 (i32.shr_s (local.get $a5) (i32.const 8))))
            (i32.store8 offset=6 (local.get $dst) (call $clamp_relu_i8 (i32.shr_s (local.get $a6) (i32.const 8))))
            (i32.store8 offset=7 (local.get $dst) (call $clamp_relu_i8 (i32.shr_s (local.get $a7) (i32.const 8))))
          ))

        (local.set $ox (i32.add (local.get $ox) (i32.const 1)))
        (br_if $l_ox (i32.lt_u (local.get $ox) (i32.const 8)))
      )
      (local.set $oy (i32.add (local.get $oy) (i32.const 1)))
      (br_if $l_oy (i32.lt_u (local.get $oy) (i32.const 8)))
    ))

  (func (export "int8_resnet_infer") (param $num_images i32) (result i32)
    (local $c i32) (local $img i32) (local $p i32) (local $sum i32)
    (local $oc i32) (local $ic i32) (local $acc i32)
    (local $best_class i32) (local $best_logit i32)
    (local $logit_base i32) (local $dw i32)
    (local $digest i32) (local $cnt_addr i32)

    ;; Clamp num_images to MAX_IMAGES (200)
    (if (i32.gt_u (local.get $num_images) (i32.const 200))
      (then (local.set $num_images (i32.const 200))))

    ;; Initialize result_buf header
    (i32.store (i32.const 0) (i32.const 0))
    (i32.store (i32.const 4) (local.get $num_images))
    (local.set $c (i32.const 0))
    (loop $l_zero_cls
      (i32.store (i32.add (i32.const 8) (i32.shl (local.get $c) (i32.const 2))) (i32.const 0))
      (local.set $c (i32.add (local.get $c) (i32.const 1)))
      (br_if $l_zero_cls (i32.lt_u (local.get $c) (i32.const 10)))
    )

    (local.set $digest (i32.const 0x811c9dc5))
    (local.set $img (i32.const 0))
    (block $b_done
      (loop $l_img
        (br_if $b_done (i32.ge_u (local.get $img) (local.get $num_images)))

        ;; Conv1: 16x16x3 -> feat_a (10384)
        (call $conv1_3x3_s2
          (i32.add (i32.const 12032) (i32.mul (local.get $img) (i32.const 768)))
          (i32.const 8848)   ;; weights + 0
          (i32.const 9064)   ;; weights + 216
          (i32.const 10384)) ;; feat_a

        ;; Conv2a: feat_a -> feat_b (10896)
        (call $conv_3x3_s1
          (i32.const 10384)
          (i32.const 0)
          (i32.const 9072)   ;; weights + 224
          (i32.const 9648)   ;; weights + 800
          (i32.const 10896)) ;; feat_b

        ;; Conv2b + residual skip from feat_a -> feat_c (11408)
        (call $conv_3x3_s1
          (i32.const 10896)
          (i32.const 10384)
          (i32.const 9656)   ;; weights + 808
          (i32.const 10232)  ;; weights + 1384
          (i32.const 11408)) ;; feat_c

        ;; Global Average Pool across 64 spatial positions per channel -> gap_buf (11920)
        (local.set $c (i32.const 0))
        (loop $l_gap_c
          (local.set $sum (i32.const 0))
          (local.set $p (i32.const 0))
          (loop $l_gap_p
            (local.set $sum
              (i32.add (local.get $sum)
                (i32.load8_s
                  (i32.add (i32.const 11408)
                    (i32.add (i32.shl (local.get $p) (i32.const 3)) (local.get $c))))))
            (local.set $p (i32.add (local.get $p) (i32.const 1)))
            (br_if $l_gap_p (i32.lt_u (local.get $p) (i32.const 64)))
          )
          (i32.store
            (i32.add (i32.const 11920) (i32.shl (local.get $c) (i32.const 2)))
            (i32.shr_s (local.get $sum) (i32.const 6)))
          (local.set $c (i32.add (local.get $c) (i32.const 1)))
          (br_if $l_gap_c (i32.lt_u (local.get $c) (i32.const 8)))
        )

        ;; Dense layer (8 -> 10 classes) + argmax + FNV-1a folding
        (local.set $best_class (i32.const 0))
        (local.set $best_logit (i32.const 0))
        ;; logit_base_addr = (12 + 200 + img * 10) * 4
        (local.set $logit_base
          (i32.shl (i32.add (i32.const 212) (i32.mul (local.get $img) (i32.const 10))) (i32.const 2)))

        (local.set $oc (i32.const 0))
        (loop $l_dense
          ;; dense_b = weights + 1472 = 10320
          (local.set $acc (i32.shl (i32.load8_s (i32.add (i32.const 10320) (local.get $oc))) (i32.const 4)))
          ;; dense_w = weights + 1392 = 10240
          (local.set $dw (i32.add (i32.const 10240) (i32.shl (local.get $oc) (i32.const 3))))
          (local.set $ic (i32.const 0))
          (loop $l_dense_ic
            (local.set $acc
              (i32.add (local.get $acc)
                (i32.mul
                  (i32.load (i32.add (i32.const 11920) (i32.shl (local.get $ic) (i32.const 2))))
                  (i32.load8_s (i32.add (local.get $dw) (local.get $ic))))))
            (local.set $ic (i32.add (local.get $ic) (i32.const 1)))
            (br_if $l_dense_ic (i32.lt_u (local.get $ic) (i32.const 8)))
          )

          (i32.store (i32.add (local.get $logit_base) (i32.shl (local.get $oc) (i32.const 2))) (local.get $acc))

          ;; Fold 4 LE bytes of acc into FNV-1a digest
          (local.set $digest (i32.mul (i32.xor (local.get $digest) (i32.and (local.get $acc) (i32.const 0xff))) (i32.const 0x01000193)))
          (local.set $digest (i32.mul (i32.xor (local.get $digest) (i32.and (i32.shr_u (local.get $acc) (i32.const 8)) (i32.const 0xff))) (i32.const 0x01000193)))
          (local.set $digest (i32.mul (i32.xor (local.get $digest) (i32.and (i32.shr_u (local.get $acc) (i32.const 16)) (i32.const 0xff))) (i32.const 0x01000193)))
          (local.set $digest (i32.mul (i32.xor (local.get $digest) (i32.and (i32.shr_u (local.get $acc) (i32.const 24)) (i32.const 0xff))) (i32.const 0x01000193)))

          (if (i32.or (i32.eqz (local.get $oc)) (i32.gt_s (local.get $acc) (local.get $best_logit)))
            (then
              (local.set $best_logit (local.get $acc))
              (local.set $best_class (local.get $oc))
            ))

          (local.set $oc (i32.add (local.get $oc) (i32.const 1)))
          (br_if $l_dense (i32.lt_u (local.get $oc) (i32.const 10)))
        )

        ;; result_buf[12 + img] = best_class
        (i32.store (i32.shl (i32.add (i32.const 12) (local.get $img)) (i32.const 2)) (local.get $best_class))
        ;; result_buf[2 + best_class] += 1
        (local.set $cnt_addr (i32.shl (i32.add (i32.const 2) (local.get $best_class)) (i32.const 2)))
        (i32.store (local.get $cnt_addr) (i32.add (i32.load (local.get $cnt_addr)) (i32.const 1)))

        ;; digest = (digest ^ best_class) * 16777619
        (local.set $digest (i32.mul (i32.xor (local.get $digest) (local.get $best_class)) (i32.const 0x01000193)))

        (local.set $img (i32.add (local.get $img) (i32.const 1)))
        (br $l_img)
      )
    )

    (i32.store (i32.const 0) (local.get $digest))
    (local.get $digest))
)
