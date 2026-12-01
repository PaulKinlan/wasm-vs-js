;; compression.zstd-gzip-roundtrip.v1 — Hand-written Track A scalar WAT kernel
;; Zstd-style LZ77 + repeat-offset sequence compression, decompression, and xxHash32 verification
;; Bit-identical to benchmarks/multilang-wasm/compression-zstd-roundtrip/zstd_roundtrip.c
;;
;; Linear Memory Layout (19 pages = 1,245,184 bytes):
;;   0       .. 15      : result_buf     (4 x u32 = 16 bytes)
;;   64      .. 262207  : input_buf      (262,144 bytes)
;;   262208  .. 524351  : output_buf     (262,144 bytes)
;;   524352  .. 790591  : compressed_buf (266,240 bytes)
;;   790592  .. 921663  : lit_buf        (131,072 bytes)
;;   921664  .. 1118271 : seq_buf        (196,608 bytes)
;;   1118272 .. 1183807 : hash_table     (16,384 x u32 = 65,536 bytes)

(module
  (memory (export "memory") 19)

  (func (export "get_input_ptr") (result i32)
    (i32.const 64))

  (func (export "get_output_ptr") (result i32)
    (i32.const 262208))

  (func (export "get_result_ptr") (result i32)
    (i32.const 0))

  ;; xxHash32 (seed = 0)
  (func $xxhash32 (param $buf i32) (param $len i32) (result i32)
    (local $h i32) (local $p i32) (local $limit i32)
    (local $v1 i32) (local $v2 i32) (local $v3 i32) (local $v4 i32)

    (local.set $p (i32.const 0))
    (if (i32.ge_u (local.get $len) (i32.const 16))
      (then
        ;; v1 = P1 + P2, v2 = P2, v3 = 0, v4 = 0 - P1
        (local.set $v1 (i32.add (i32.const 0x9E3779B1) (i32.const 0x85EBCA77)))
        (local.set $v2 (i32.const 0x85EBCA77))
        (local.set $v3 (i32.const 0))
        (local.set $v4 (i32.sub (i32.const 0) (i32.const 0x9E3779B1)))
        (local.set $limit (i32.sub (local.get $len) (i32.const 16)))

        (loop $l_stripe
          (local.set $v1
            (i32.mul
              (i32.rotl
                (i32.add (local.get $v1) (i32.mul (i32.load (i32.add (local.get $buf) (local.get $p))) (i32.const 0x85EBCA77)))
                (i32.const 13))
              (i32.const 0x9E3779B1)))
          (local.set $p (i32.add (local.get $p) (i32.const 4)))
          (local.set $v2
            (i32.mul
              (i32.rotl
                (i32.add (local.get $v2) (i32.mul (i32.load (i32.add (local.get $buf) (local.get $p))) (i32.const 0x85EBCA77)))
                (i32.const 13))
              (i32.const 0x9E3779B1)))
          (local.set $p (i32.add (local.get $p) (i32.const 4)))
          (local.set $v3
            (i32.mul
              (i32.rotl
                (i32.add (local.get $v3) (i32.mul (i32.load (i32.add (local.get $buf) (local.get $p))) (i32.const 0x85EBCA77)))
                (i32.const 13))
              (i32.const 0x9E3779B1)))
          (local.set $p (i32.add (local.get $p) (i32.const 4)))
          (local.set $v4
            (i32.mul
              (i32.rotl
                (i32.add (local.get $v4) (i32.mul (i32.load (i32.add (local.get $buf) (local.get $p))) (i32.const 0x85EBCA77)))
                (i32.const 13))
              (i32.const 0x9E3779B1)))
          (local.set $p (i32.add (local.get $p) (i32.const 4)))
          (br_if $l_stripe (i32.le_u (local.get $p) (local.get $limit)))
        )
        (local.set $h
          (i32.add
            (i32.add (i32.rotl (local.get $v1) (i32.const 1)) (i32.rotl (local.get $v2) (i32.const 7)))
            (i32.add (i32.rotl (local.get $v3) (i32.const 12)) (i32.rotl (local.get $v4) (i32.const 18)))))
      )
      (else
        (local.set $h (i32.const 0x165667B1))
      ))

    (local.set $h (i32.add (local.get $h) (local.get $len)))

    (block $b_u32
      (loop $l_u32
        (br_if $b_u32 (i32.gt_u (i32.add (local.get $p) (i32.const 4)) (local.get $len)))
        (local.set $h
          (i32.mul
            (i32.rotl
              (i32.add (local.get $h) (i32.mul (i32.load (i32.add (local.get $buf) (local.get $p))) (i32.const 0xC2B2AE3D)))
              (i32.const 17))
            (i32.const 0x27D4EB2F)))
        (local.set $p (i32.add (local.get $p) (i32.const 4)))
        (br $l_u32)
      ))

    (block $b_u8
      (loop $l_u8
        (br_if $b_u8 (i32.ge_u (local.get $p) (local.get $len)))
        (local.set $h
          (i32.mul
            (i32.rotl
              (i32.add (local.get $h) (i32.mul (i32.load8_u (i32.add (local.get $buf) (local.get $p))) (i32.const 0x165667B1)))
              (i32.const 11))
            (i32.const 0x9E3779B1)))
        (local.set $p (i32.add (local.get $p) (i32.const 1)))
        (br $l_u8)
      ))

    (local.set $h (i32.mul (i32.xor (local.get $h) (i32.shr_u (local.get $h) (i32.const 15))) (i32.const 0x85EBCA77)))
    (local.set $h (i32.mul (i32.xor (local.get $h) (i32.shr_u (local.get $h) (i32.const 13))) (i32.const 0xC2B2AE3D)))
    (i32.xor (local.get $h) (i32.shr_u (local.get $h) (i32.const 16))))

  (func $fnv1a32 (param $buf i32) (param $len i32) (result i32)
    (local $h i32) (local $i i32)
    (local.set $h (i32.const 0x811c9dc5))
    (local.set $i (i32.const 0))
    (block $done
      (loop $loop
        (br_if $done (i32.ge_u (local.get $i) (local.get $len)))
        (local.set $h
          (i32.mul
            (i32.xor (local.get $h) (i32.load8_u (i32.add (local.get $buf) (local.get $i))))
            (i32.const 0x01000193)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $loop)
      ))
    (local.get $h))

  (func $hash4 (param $src i32) (param $pos i32) (result i32)
    (i32.shr_u
      (i32.mul (i32.load (i32.add (local.get $src) (local.get $pos))) (i32.const 2654435761))
      (i32.const 18)))

  (func $write_varint (param $dst i32) (param $pos i32) (param $v i32) (result i32)
    (block $done
      (loop $loop
        (br_if $done (i32.lt_u (local.get $v) (i32.const 128)))
        (i32.store8 (i32.add (local.get $dst) (local.get $pos))
          (i32.or (i32.and (local.get $v) (i32.const 0x7f)) (i32.const 0x80)))
        (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
        (local.set $v (i32.shr_u (local.get $v) (i32.const 7)))
        (br $loop)
      ))
    (i32.store8 (i32.add (local.get $dst) (local.get $pos)) (i32.and (local.get $v) (i32.const 0x7f)))
    (i32.add (local.get $pos) (i32.const 1)))

  (func $copy_bytes (param $dst i32) (param $src i32) (param $n i32)
    (local $i i32)
    (local.set $i (i32.const 0))
    (block $done
      (loop $loop
        (br_if $done (i32.ge_u (local.get $i) (local.get $n)))
        (i32.store8 (i32.add (local.get $dst) (local.get $i))
          (i32.load8_u (i32.add (local.get $src) (local.get $i))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $loop)
      )))

  ;; Compress input_buf (64) -> compressed_buf (524352), returns comp_len
  (func $compress_frame (param $input_len i32) (result i32)
    (local $cpos i32) (local $block_start i32) (local $rem_all i32)
    (local $block_len i32) (local $last_block i32) (local $src i32)
    (local $is_rle i32) (local $b0 i32) (local $i i32) (local $bh i32)
    (local $rep0 i32) (local $rep1 i32)
    (local $lit_len i32) (local $seq_bytes i32) (local $seq_count i32)
    (local $anchor i32) (local $p i32)
    (local $h i32) (local $cand i32) (local $offset i32) (local $ml i32)
    (local $ll i32) (local $ll_code i32) (local $ml_base i32) (local $ml_code i32)
    (local $of_mode i32) (local $rem_lit i32) (local $payload_len i32)

    ;; Frame header: ZSTD_MAGIC (4B), FRAME_HEADER_DESC=0xA4 (1B), input_len (4B)
    (i32.store (i32.const 524352) (i32.const 0xFD2FB528))
    (i32.store8 (i32.const 524356) (i32.const 0xA4))
    (i32.store (i32.const 524357) (local.get $input_len))
    (local.set $cpos (i32.const 9))
    (local.set $block_start (i32.const 0))

    (loop $l_block
      (local.set $rem_all (i32.sub (local.get $input_len) (local.get $block_start)))
      (local.set $block_len
        (select (i32.const 131072) (local.get $rem_all) (i32.gt_u (local.get $rem_all) (i32.const 131072))))
      (local.set $last_block
        (i32.eq (i32.add (local.get $block_start) (local.get $block_len)) (local.get $input_len)))
      (local.set $src (i32.add (i32.const 64) (local.get $block_start)))

      ;; Check RLE block
      (local.set $is_rle (i32.gt_u (local.get $block_len) (i32.const 0)))
      (if (local.get $is_rle)
        (then
          (local.set $b0 (i32.load8_u (local.get $src)))
          (local.set $i (i32.const 1))
          (block $rle_chk_done
            (loop $rle_chk
              (br_if $rle_chk_done (i32.ge_u (local.get $i) (local.get $block_len)))
              (if (i32.ne (i32.load8_u (i32.add (local.get $src) (local.get $i))) (local.get $b0))
                (then
                  (local.set $is_rle (i32.const 0))
                  (br $rle_chk_done)
                ))
              (local.set $i (i32.add (local.get $i) (i32.const 1)))
              (br $rle_chk)
            ))))

      (if (local.get $is_rle)
        (then
          (local.set $bh (i32.or (i32.or (local.get $last_block) (i32.const 2)) (i32.shl (local.get $block_len) (i32.const 3))))
          (i32.store8 (i32.add (i32.const 524352) (local.get $cpos)) (local.get $bh))
          (i32.store8 (i32.add (i32.const 524353) (local.get $cpos)) (i32.shr_u (local.get $bh) (i32.const 8)))
          (i32.store8 (i32.add (i32.const 524354) (local.get $cpos)) (i32.shr_u (local.get $bh) (i32.const 16)))
          (i32.store8 (i32.add (i32.const 524355) (local.get $cpos)) (i32.load8_u (local.get $src)))
          (local.set $cpos (i32.add (local.get $cpos) (i32.const 4)))
        )
        (else
          ;; Clear hash_table (16384 u32s at 1118272) to 0xFFFFFFFF
          (local.set $i (i32.const 0))
          (loop $l_ht_clr
            (i32.store (i32.add (i32.const 1118272) (i32.shl (local.get $i) (i32.const 2))) (i32.const -1))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (br_if $l_ht_clr (i32.lt_u (local.get $i) (i32.const 16384)))
          )

          (local.set $rep0 (i32.const 1))
          (local.set $rep1 (i32.const 4))
          (local.set $lit_len (i32.const 0))
          (local.set $seq_bytes (i32.const 0))
          (local.set $seq_count (i32.const 0))
          (local.set $anchor (i32.const 0))
          (local.set $p (i32.const 0))

          (block $lz_done
            (loop $lz_loop
              (br_if $lz_done (i32.gt_u (i32.add (local.get $p) (i32.const 4)) (local.get $block_len)))
              (local.set $h (call $hash4 (local.get $src) (local.get $p)))
              (local.set $cand (i32.load (i32.add (i32.const 1118272) (i32.shl (local.get $h) (i32.const 2)))))
              (i32.store (i32.add (i32.const 1118272) (i32.shl (local.get $h) (i32.const 2))) (local.get $p))

              (if (i32.and
                    (i32.and
                      (i32.ne (local.get $cand) (i32.const -1))
                      (i32.gt_u (local.get $p) (local.get $cand)))
                    (i32.and
                      (i32.le_u (i32.sub (local.get $p) (local.get $cand)) (i32.const 65535))
                      (i32.eq
                        (i32.load (i32.add (local.get $src) (local.get $cand)))
                        (i32.load (i32.add (local.get $src) (local.get $p))))))
                (then
                  (local.set $offset (i32.sub (local.get $p) (local.get $cand)))
                  (local.set $ml (i32.const 4))
                  (block $ml_done
                    (loop $ml_loop
                      (br_if $ml_done (i32.ge_u (i32.add (local.get $p) (local.get $ml)) (local.get $block_len)))
                      (br_if $ml_done
                        (i32.ne
                          (i32.load8_u (i32.add (local.get $src) (i32.add (local.get $cand) (local.get $ml))))
                          (i32.load8_u (i32.add (local.get $src) (i32.add (local.get $p) (local.get $ml))))))
                      (local.set $ml (i32.add (local.get $ml) (i32.const 1)))
                      (br $ml_loop)
                    ))

                  (local.set $ll (i32.sub (local.get $p) (local.get $anchor)))
                  (call $copy_bytes
                    (i32.add (i32.const 790592) (local.get $lit_len))
                    (i32.add (local.get $src) (local.get $anchor))
                    (local.get $ll))
                  (local.set $lit_len (i32.add (local.get $lit_len) (local.get $ll)))

                  (local.set $ll_code (select (local.get $ll) (i32.const 7) (i32.lt_u (local.get $ll) (i32.const 7))))
                  (local.set $ml_base (i32.sub (local.get $ml) (i32.const 4)))
                  (local.set $ml_code (select (local.get $ml_base) (i32.const 7) (i32.lt_u (local.get $ml_base) (i32.const 7))))

                  (if (i32.eq (local.get $offset) (local.get $rep0))
                    (then (local.set $of_mode (i32.const 0)))
                    (else
                      (if (i32.eq (local.get $offset) (local.get $rep1))
                        (then
                          (local.set $of_mode (i32.const 1))
                          (local.set $rep1 (local.get $rep0))
                          (local.set $rep0 (local.get $offset))
                        )
                        (else
                          (if (i32.le_u (local.get $offset) (i32.const 255))
                            (then (local.set $of_mode (i32.const 2)))
                            (else (local.set $of_mode (i32.const 3))))
                          (local.set $rep1 (local.get $rep0))
                          (local.set $rep0 (local.get $offset))
                        ))))

                  (i32.store8 (i32.add (i32.const 921664) (local.get $seq_bytes))
                    (i32.or
                      (i32.or (i32.shl (local.get $ll_code) (i32.const 5)) (i32.shl (local.get $ml_code) (i32.const 2)))
                      (local.get $of_mode)))
                  (local.set $seq_bytes (i32.add (local.get $seq_bytes) (i32.const 1)))

                  (if (i32.eq (local.get $ll_code) (i32.const 7))
                    (then
                      (local.set $seq_bytes
                        (call $write_varint (i32.const 921664) (local.get $seq_bytes) (i32.sub (local.get $ll) (i32.const 7))))))
                  (if (i32.eq (local.get $ml_code) (i32.const 7))
                    (then
                      (local.set $seq_bytes
                        (call $write_varint (i32.const 921664) (local.get $seq_bytes) (i32.sub (local.get $ml_base) (i32.const 7))))))

                  (if (i32.eq (local.get $of_mode) (i32.const 2))
                    (then
                      (i32.store8 (i32.add (i32.const 921664) (local.get $seq_bytes)) (local.get $offset))
                      (local.set $seq_bytes (i32.add (local.get $seq_bytes) (i32.const 1)))
                    )
                    (else
                      (if (i32.eq (local.get $of_mode) (i32.const 3))
                        (then
                          (i32.store8 (i32.add (i32.const 921664) (local.get $seq_bytes)) (local.get $offset))
                          (i32.store8 (i32.add (i32.const 921665) (local.get $seq_bytes)) (i32.shr_u (local.get $offset) (i32.const 8)))
                          (local.set $seq_bytes (i32.add (local.get $seq_bytes) (i32.const 2)))
                        ))))

                  (local.set $seq_count (i32.add (local.get $seq_count) (i32.const 1)))
                  (if (i32.le_u (i32.add (local.get $p) (i32.const 5)) (local.get $block_len))
                    (then
                      (local.set $h (call $hash4 (local.get $src) (i32.add (local.get $p) (i32.const 1))))
                      (i32.store (i32.add (i32.const 1118272) (i32.shl (local.get $h) (i32.const 2))) (i32.add (local.get $p) (i32.const 1)))
                    ))
                  (local.set $p (i32.add (local.get $p) (local.get $ml)))
                  (local.set $anchor (local.get $p))
                )
                (else
                  (local.set $p (i32.add (local.get $p) (i32.const 1)))
                ))
              (br $lz_loop)
            ))

          (local.set $rem_lit (i32.sub (local.get $block_len) (local.get $anchor)))
          (call $copy_bytes
            (i32.add (i32.const 790592) (local.get $lit_len))
            (i32.add (local.get $src) (local.get $anchor))
            (local.get $rem_lit))
          (local.set $lit_len (i32.add (local.get $lit_len) (local.get $rem_lit)))

          (local.set $payload_len (i32.add (i32.const 8) (i32.add (local.get $lit_len) (local.get $seq_bytes))))
          (if (i32.lt_u (local.get $payload_len) (local.get $block_len))
            (then
              ;; Compressed block (type = 2)
              (local.set $bh (i32.or (i32.or (local.get $last_block) (i32.const 4)) (i32.shl (local.get $payload_len) (i32.const 3))))
              (i32.store8 (i32.add (i32.const 524352) (local.get $cpos)) (local.get $bh))
              (i32.store8 (i32.add (i32.const 524353) (local.get $cpos)) (i32.shr_u (local.get $bh) (i32.const 8)))
              (i32.store8 (i32.add (i32.const 524354) (local.get $cpos)) (i32.shr_u (local.get $bh) (i32.const 16)))
              (local.set $cpos (i32.add (local.get $cpos) (i32.const 3)))
              (i32.store (i32.add (i32.const 524352) (local.get $cpos)) (local.get $lit_len))
              (local.set $cpos (i32.add (local.get $cpos) (i32.const 4)))
              (i32.store (i32.add (i32.const 524352) (local.get $cpos)) (local.get $seq_count))
              (local.set $cpos (i32.add (local.get $cpos) (i32.const 4)))
              (call $copy_bytes (i32.add (i32.const 524352) (local.get $cpos)) (i32.const 790592) (local.get $lit_len))
              (local.set $cpos (i32.add (local.get $cpos) (local.get $lit_len)))
              (call $copy_bytes (i32.add (i32.const 524352) (local.get $cpos)) (i32.const 921664) (local.get $seq_bytes))
              (local.set $cpos (i32.add (local.get $cpos) (local.get $seq_bytes)))
            )
            (else
              ;; Raw block (type = 0)
              (local.set $bh (i32.or (local.get $last_block) (i32.shl (local.get $block_len) (i32.const 3))))
              (i32.store8 (i32.add (i32.const 524352) (local.get $cpos)) (local.get $bh))
              (i32.store8 (i32.add (i32.const 524353) (local.get $cpos)) (i32.shr_u (local.get $bh) (i32.const 8)))
              (i32.store8 (i32.add (i32.const 524354) (local.get $cpos)) (i32.shr_u (local.get $bh) (i32.const 16)))
              (local.set $cpos (i32.add (local.get $cpos) (i32.const 3)))
              (call $copy_bytes (i32.add (i32.const 524352) (local.get $cpos)) (local.get $src) (local.get $block_len))
              (local.set $cpos (i32.add (local.get $cpos) (local.get $block_len)))
            ))
        ))

      (local.set $block_start (i32.add (local.get $block_start) (local.get $block_len)))
      (br_if $l_block (i32.lt_u (local.get $block_start) (local.get $input_len)))
    )

    ;; Trailing xxHash32 checksum
    (i32.store (i32.add (i32.const 524352) (local.get $cpos)) (call $xxhash32 (i32.const 64) (local.get $input_len)))
    (i32.add (local.get $cpos) (i32.const 4)))

  ;; Decompress compressed_buf (524352) -> output_buf (262208)
  ;; Returns restored_len on success, or -1 on error.
  (func $decompress_frame (param $comp_len i32) (result i32)
    (local $expected_size i32) (local $body_end i32) (local $cpos i32) (local $opos i32)
    (local $last_block i32) (local $bh i32) (local $block_type i32) (local $block_size i32)
    (local $val i32) (local $i i32) (local $block_end i32)
    (local $lit_len i32) (local $seq_count i32) (local $lit_start i32)
    (local $lit_pos i32) (local $seq_pos i32) (local $rep0 i32) (local $rep1 i32)
    (local $block_out_start i32) (local $s i32)
    (local $tag i32) (local $ll i32) (local $ml_code i32) (local $of_mode i32)
    (local $extra i32) (local $shift i32) (local $b i32)
    (local $ml i32) (local $offset i32) (local $match_src i32) (local $k i32)
    (local $rem_lit i32)

    (if (i32.lt_u (local.get $comp_len) (i32.const 13)) (then (return (i32.const -1))))
    (if (i32.ne (i32.load (i32.const 524352)) (i32.const 0xFD2FB528)) (then (return (i32.const -1))))
    (if (i32.ne (i32.load8_u (i32.const 524356)) (i32.const 0xA4)) (then (return (i32.const -1))))
    (local.set $expected_size (i32.load (i32.const 524357)))
    (if (i32.gt_u (local.get $expected_size) (i32.const 262144)) (then (return (i32.const -1))))

    (local.set $body_end (i32.sub (local.get $comp_len) (i32.const 4)))
    (local.set $cpos (i32.const 9))
    (local.set $opos (i32.const 0))
    (local.set $last_block (i32.const 0))

    (block $blk_done
      (loop $blk_loop
        (br_if $blk_done (local.get $last_block))
        (if (i32.gt_u (i32.add (local.get $cpos) (i32.const 3)) (local.get $body_end))
          (then (return (i32.const -1))))
        (local.set $bh
          (i32.or
            (i32.load8_u (i32.add (i32.const 524352) (local.get $cpos)))
            (i32.or
              (i32.shl (i32.load8_u (i32.add (i32.const 524353) (local.get $cpos))) (i32.const 8))
              (i32.shl (i32.load8_u (i32.add (i32.const 524354) (local.get $cpos))) (i32.const 16)))))
        (local.set $cpos (i32.add (local.get $cpos) (i32.const 3)))

        (local.set $last_block (i32.and (local.get $bh) (i32.const 1)))
        (local.set $block_type (i32.and (i32.shr_u (local.get $bh) (i32.const 1)) (i32.const 3)))
        (local.set $block_size (i32.shr_u (local.get $bh) (i32.const 3)))

        (if (i32.eq (local.get $block_type) (i32.const 0))
          (then
            ;; Raw block
            (if (i32.or
                  (i32.gt_u (i32.add (local.get $cpos) (local.get $block_size)) (local.get $body_end))
                  (i32.gt_u (i32.add (local.get $opos) (local.get $block_size)) (local.get $expected_size)))
              (then (return (i32.const -1))))
            (call $copy_bytes
              (i32.add (i32.const 262208) (local.get $opos))
              (i32.add (i32.const 524352) (local.get $cpos))
              (local.get $block_size))
            (local.set $cpos (i32.add (local.get $cpos) (local.get $block_size)))
            (local.set $opos (i32.add (local.get $opos) (local.get $block_size)))
          )
          (else
            (if (i32.eq (local.get $block_type) (i32.const 1))
              (then
                ;; RLE block
                (if (i32.or
                      (i32.gt_u (i32.add (local.get $cpos) (i32.const 1)) (local.get $body_end))
                      (i32.gt_u (i32.add (local.get $opos) (local.get $block_size)) (local.get $expected_size)))
                  (then (return (i32.const -1))))
                (local.set $val (i32.load8_u (i32.add (i32.const 524352) (local.get $cpos))))
                (local.set $cpos (i32.add (local.get $cpos) (i32.const 1)))
                (local.set $i (i32.const 0))
                (block $rle_done
                  (loop $rle_fill
                    (br_if $rle_done (i32.ge_u (local.get $i) (local.get $block_size)))
                    (i32.store8 (i32.add (i32.const 262208) (i32.add (local.get $opos) (local.get $i))) (local.get $val))
                    (local.set $i (i32.add (local.get $i) (i32.const 1)))
                    (br $rle_fill)
                  ))
                (local.set $opos (i32.add (local.get $opos) (local.get $block_size)))
              )
              (else
                (if (i32.eq (local.get $block_type) (i32.const 2))
                  (then
                    ;; Compressed block
                    (if (i32.or
                          (i32.lt_u (local.get $block_size) (i32.const 8))
                          (i32.gt_u (i32.add (local.get $cpos) (local.get $block_size)) (local.get $body_end)))
                      (then (return (i32.const -1))))
                    (local.set $block_end (i32.add (local.get $cpos) (local.get $block_size)))
                    (local.set $lit_len (i32.load (i32.add (i32.const 524352) (local.get $cpos))))
                    (local.set $cpos (i32.add (local.get $cpos) (i32.const 4)))
                    (local.set $seq_count (i32.load (i32.add (i32.const 524352) (local.get $cpos))))
                    (local.set $cpos (i32.add (local.get $cpos) (i32.const 4)))
                    (local.set $lit_start (local.get $cpos))
                    (if (i32.gt_u (i32.add (local.get $lit_start) (local.get $lit_len)) (local.get $block_end))
                      (then (return (i32.const -1))))
                    (local.set $lit_pos (i32.const 0))
                    (local.set $seq_pos (i32.add (local.get $lit_start) (local.get $lit_len)))
                    (local.set $rep0 (i32.const 1))
                    (local.set $rep1 (i32.const 4))
                    (local.set $block_out_start (local.get $opos))

                    (local.set $s (i32.const 0))
                    (block $seq_done
                      (loop $seq_loop
                        (br_if $seq_done (i32.ge_u (local.get $s) (local.get $seq_count)))
                        (if (i32.ge_u (local.get $seq_pos) (local.get $block_end))
                          (then (return (i32.const -1))))
                        (local.set $tag (i32.load8_u (i32.add (i32.const 524352) (local.get $seq_pos))))
                        (local.set $seq_pos (i32.add (local.get $seq_pos) (i32.const 1)))
                        (local.set $ll (i32.and (i32.shr_u (local.get $tag) (i32.const 5)) (i32.const 7)))
                        (local.set $ml_code (i32.and (i32.shr_u (local.get $tag) (i32.const 2)) (i32.const 7)))
                        (local.set $of_mode (i32.and (local.get $tag) (i32.const 3)))

                        (if (i32.eq (local.get $ll) (i32.const 7))
                          (then
                            (local.set $extra (i32.const 0))
                            (local.set $shift (i32.const 0))
                            (block $vll_done
                              (loop $vll_loop
                                (if (i32.ge_u (local.get $seq_pos) (local.get $block_end))
                                  (then (return (i32.const -1))))
                                (local.set $b (i32.load8_u (i32.add (i32.const 524352) (local.get $seq_pos))))
                                (local.set $seq_pos (i32.add (local.get $seq_pos) (i32.const 1)))
                                (local.set $extra
                                  (i32.or (local.get $extra) (i32.shl (i32.and (local.get $b) (i32.const 0x7f)) (local.get $shift))))
                                (br_if $vll_done (i32.eqz (i32.and (local.get $b) (i32.const 0x80))))
                                (local.set $shift (i32.add (local.get $shift) (i32.const 7)))
                                (br $vll_loop)
                              ))
                            (local.set $ll (i32.add (i32.const 7) (local.get $extra)))
                          ))

                        (local.set $ml (i32.add (local.get $ml_code) (i32.const 4)))
                        (if (i32.eq (local.get $ml_code) (i32.const 7))
                          (then
                            (local.set $extra (i32.const 0))
                            (local.set $shift (i32.const 0))
                            (block $vml_done
                              (loop $vml_loop
                                (if (i32.ge_u (local.get $seq_pos) (local.get $block_end))
                                  (then (return (i32.const -1))))
                                (local.set $b (i32.load8_u (i32.add (i32.const 524352) (local.get $seq_pos))))
                                (local.set $seq_pos (i32.add (local.get $seq_pos) (i32.const 1)))
                                (local.set $extra
                                  (i32.or (local.get $extra) (i32.shl (i32.and (local.get $b) (i32.const 0x7f)) (local.get $shift))))
                                (br_if $vml_done (i32.eqz (i32.and (local.get $b) (i32.const 0x80))))
                                (local.set $shift (i32.add (local.get $shift) (i32.const 7)))
                                (br $vml_loop)
                              ))
                            (local.set $ml (i32.add (i32.const 11) (local.get $extra)))
                          ))

                        (if (i32.eq (local.get $of_mode) (i32.const 0))
                          (then (local.set $offset (local.get $rep0)))
                          (else
                            (if (i32.eq (local.get $of_mode) (i32.const 1))
                              (then
                                (local.set $offset (local.get $rep1))
                                (local.set $rep1 (local.get $rep0))
                                (local.set $rep0 (local.get $offset))
                              )
                              (else
                                (if (i32.eq (local.get $of_mode) (i32.const 2))
                                  (then
                                    (if (i32.ge_u (local.get $seq_pos) (local.get $block_end))
                                      (then (return (i32.const -1))))
                                    (local.set $offset (i32.load8_u (i32.add (i32.const 524352) (local.get $seq_pos))))
                                    (local.set $seq_pos (i32.add (local.get $seq_pos) (i32.const 1)))
                                    (local.set $rep1 (local.get $rep0))
                                    (local.set $rep0 (local.get $offset))
                                  )
                                  (else
                                    (if (i32.gt_u (i32.add (local.get $seq_pos) (i32.const 2)) (local.get $block_end))
                                      (then (return (i32.const -1))))
                                    (local.set $offset
                                      (i32.or
                                        (i32.load8_u (i32.add (i32.const 524352) (local.get $seq_pos)))
                                        (i32.shl (i32.load8_u (i32.add (i32.const 524353) (local.get $seq_pos))) (i32.const 8))))
                                    (local.set $seq_pos (i32.add (local.get $seq_pos) (i32.const 2)))
                                    (local.set $rep1 (local.get $rep0))
                                    (local.set $rep0 (local.get $offset))
                                  ))))))

                        (if (i32.or
                              (i32.gt_u (i32.add (local.get $lit_pos) (local.get $ll)) (local.get $lit_len))
                              (i32.gt_u (i32.add (i32.add (local.get $opos) (local.get $ll)) (local.get $ml)) (local.get $expected_size)))
                          (then (return (i32.const -1))))

                        (call $copy_bytes
                          (i32.add (i32.const 262208) (local.get $opos))
                          (i32.add (i32.const 524352) (i32.add (local.get $lit_start) (local.get $lit_pos)))
                          (local.get $ll))
                        (local.set $lit_pos (i32.add (local.get $lit_pos) (local.get $ll)))
                        (local.set $opos (i32.add (local.get $opos) (local.get $ll)))

                        (if (i32.or
                              (i32.eqz (local.get $offset))
                              (i32.gt_u (local.get $offset) (i32.sub (local.get $opos) (local.get $block_out_start))))
                          (then (return (i32.const -1))))

                        ;; Forward byte-by-byte match copy (handles overlapping matches)
                        (local.set $match_src (i32.sub (local.get $opos) (local.get $offset)))
                        (local.set $k (i32.const 0))
                        (block $mc_done
                          (loop $mc_loop
                            (br_if $mc_done (i32.ge_u (local.get $k) (local.get $ml)))
                            (i32.store8
                              (i32.add (i32.const 262208) (i32.add (local.get $opos) (local.get $k)))
                              (i32.load8_u (i32.add (i32.const 262208) (i32.add (local.get $match_src) (local.get $k)))))
                            (local.set $k (i32.add (local.get $k) (i32.const 1)))
                            (br $mc_loop)
                          ))
                        (local.set $opos (i32.add (local.get $opos) (local.get $ml)))

                        (local.set $s (i32.add (local.get $s) (i32.const 1)))
                        (br $seq_loop)
                      ))

                    (local.set $rem_lit (i32.sub (local.get $lit_len) (local.get $lit_pos)))
                    (if (i32.gt_u (i32.add (local.get $opos) (local.get $rem_lit)) (local.get $expected_size))
                      (then (return (i32.const -1))))
                    (call $copy_bytes
                      (i32.add (i32.const 262208) (local.get $opos))
                      (i32.add (i32.const 524352) (i32.add (local.get $lit_start) (local.get $lit_pos)))
                      (local.get $rem_lit))
                    (local.set $opos (i32.add (local.get $opos) (local.get $rem_lit)))

                    (if (i32.ne (local.get $seq_pos) (local.get $block_end))
                      (then (return (i32.const -1))))
                    (local.set $cpos (local.get $block_end))
                  )
                  (else
                    (return (i32.const -1))
                  ))))))
        (br $blk_loop)
      ))

    (if (i32.or (i32.ne (local.get $opos) (local.get $expected_size))
                (i32.ne (local.get $cpos) (local.get $body_end)))
      (then (return (i32.const -1))))
    (if (i32.ne (call $xxhash32 (i32.const 262208) (local.get $opos))
                (i32.load (i32.add (i32.const 524352) (local.get $body_end))))
      (then (return (i32.const -1))))
    (local.get $opos))

  (func (export "zstd_roundtrip") (param $input_len i32) (result i32)
    (local $comp_len i32) (local $restored_len i32)
    (local $i i32) (local $comp_hash i32) (local $rest_hash i32)

    (i32.store (i32.const 0) (i32.const 0))
    (i32.store (i32.const 4) (i32.const 0))
    (i32.store (i32.const 8) (i32.const 0))
    (i32.store (i32.const 12) (i32.const 0))

    (if (i32.gt_u (local.get $input_len) (i32.const 262144))
      (then (return (i32.const 0))))

    (local.set $comp_len (call $compress_frame (local.get $input_len)))
    (local.set $restored_len (call $decompress_frame (local.get $comp_len)))
    (if (i32.ne (local.get $restored_len) (local.get $input_len))
      (then (return (i32.const 0))))

    (local.set $i (i32.const 0))
    (block $cmp_done
      (loop $cmp_loop
        (br_if $cmp_done (i32.ge_u (local.get $i) (local.get $input_len)))
        (if (i32.ne
              (i32.load8_u (i32.add (i32.const 262208) (local.get $i)))
              (i32.load8_u (i32.add (i32.const 64) (local.get $i))))
          (then (return (i32.const 0))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $cmp_loop)
      ))

    (local.set $comp_hash (call $fnv1a32 (i32.const 524352) (local.get $comp_len)))
    (local.set $rest_hash (call $fnv1a32 (i32.const 262208) (local.get $restored_len)))
    (i32.store (i32.const 0) (local.get $comp_len))
    (i32.store (i32.const 4) (local.get $restored_len))
    (i32.store (i32.const 8) (local.get $comp_hash))
    (i32.store (i32.const 12) (local.get $rest_hash))
    (i32.xor (local.get $comp_hash) (local.get $rest_hash)))
)
