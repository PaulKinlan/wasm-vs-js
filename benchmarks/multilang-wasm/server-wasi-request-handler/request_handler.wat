;; server.wasi-request-handler.v1 — Hand-written Track A scalar WAT kernel
;; Deterministic WASI-Style Order Request Handler: JSON parser, RFC 2104 HMAC-SHA-256,
;; 256-SKU seeded inventory state machine, and canonical JSON response FNV-1a digest.
;; Bit-identical to benchmarks/multilang-wasm/server-wasi-request-handler/request_handler.c
;;
;; Linear Memory Layout (5 pages = 327,680 bytes):
;;   0    .. 31     : HMAC_KEY (32 bytes, read-only)
;;   32   .. 287    : SHA256_K (64 x u32 = 256 bytes, read-only)
;;   288  .. 455    : JSON response string literals (read-only)
;;   512  .. 535    : result_buf (6 x u32 = 24 bytes)
;;   544  .. 1567   : inv_price  (256 x u32 = 1,024 bytes)
;;   1568 .. 2591   : inv_stock  (256 x u32 = 1,024 bytes)
;;   2592 .. 2847   : sha_w      (64 x u32 = 256 bytes)
;;   2848 .. 2879   : sha_state  (8 x u32 = 32 bytes)
;;   2880 .. 2943   : hmac_pad   (64 bytes)
;;   2944 .. 3007   : sha_block  (64 bytes)
;;   3008 .. 3039   : hmac_inner (32 bytes)
;;   3040 .. 3071   : sig_bytes  (32 bytes)
;;   3072 .. 3103   : mac_out    (32 bytes)
;;   3104 .. 3167   : msg_buf    (64 bytes)
;;   3168 .. 3295   : resp_buf   (128 bytes)
;;   4096 .. 266239 : input_buf  (262,144 bytes)

(module
  (memory (export "memory") 5)

  ;; Read-only HMAC_KEY (32 bytes at 0)
  (data (i32.const 0) "wasm-vs-js-benchmark-test-key-32")

  ;; Read-only SHA256_K (64 little-endian u32 words at 32)
  (data (i32.const 32)
    "\98\2f\8a\42\91\44\37\71\cf\fb\c0\b5\a5\db\b5\e9\5b\c2\56\39\f1\11\f1\59\a4\82\3f\92\d5\5e\1c\ab"
    "\98\aa\07\d8\01\5b\83\12\be\85\31\24\c3\7d\0c\55\74\5d\be\72\fe\b1\de\80\a7\06\dc\9b\74\f1\9b\c1"
    "\c1\69\9b\e4\86\47\be\ef\c6\9d\c1\0f\cc\a1\0c\24\6f\2c\e9\2d\aa\84\74\4a\dc\a9\b0\5c\da\88\f9\76"
    "\52\51\3e\98\6d\c6\31\a8\c8\27\03\b0\c7\7f\59\bf\f3\0b\e0\c6\47\91\a7\d5\51\63\ca\06\67\29\29\14"
    "\85\0a\b7\27\38\21\1b\2e\fc\6d\2c\4d\13\0d\38\53\54\73\0a\65\bb\0a\6a\76\2e\c9\c2\81\85\2c\72\92"
    "\a1\e8\bf\a2\4b\66\1a\a8\70\8b\4b\c2\a3\51\6c\c7\19\e8\92\d1\24\06\99\d6\85\35\0e\f4\70\a0\6a\10"
    "\16\c1\a4\19\08\6c\37\1e\4c\77\48\27\b5\bc\b0\34\b3\0c\1c\39\4a\aa\d8\4e\4f\ca\9c\5b\f3\6f\2e\68"
    "\ee\82\8f\74\6f\63\a5\78\14\78\c8\84\08\02\c7\8c\fa\ff\be\90\eb\6c\50\a4\f7\a3\f9\be\f2\78\71\c6")

  ;; Read-only JSON response fragments
  ;; 288 (6B): {"id":
  (data (i32.const 288) "{\22id\22:")
  ;; 296 (38B): ,"status":401,"error":"unauthorized"}\n
  (data (i32.const 296) ",\22status\22:401,\22error\22:\22unauthorized\22}\0a")
  ;; 336 (20B): ,"status":200,"sku":
  (data (i32.const 336) ",\22status\22:200,\22sku\22:")
  ;; 360 (7B): ,"qty":
  (data (i32.const 360) ",\22qty\22:")
  ;; 368 (9B): ,"total":
  (data (i32.const 368) ",\22total\22:")
  ;; 384 (9B): ,"stock":
  (data (i32.const 384) ",\22stock\22:")
  ;; 400 (20B): ,"status":409,"sku":
  (data (i32.const 400) ",\22status\22:409,\22sku\22:")
  ;; 424 (32B): ,"error":"out_of_stock","stock":
  (data (i32.const 424) ",\22error\22:\22out_of_stock\22,\22stock\22:")

  (func (export "get_input_ptr") (result i32)
    (i32.const 4096))

  (func (export "get_result_ptr") (result i32)
    (i32.const 512))

  (func $sha256_reset
    (i32.store (i32.const 2848) (i32.const 0x6a09e667))
    (i32.store (i32.const 2852) (i32.const 0xbb67ae85))
    (i32.store (i32.const 2856) (i32.const 0x3c6ef372))
    (i32.store (i32.const 2860) (i32.const 0xa54ff53a))
    (i32.store (i32.const 2864) (i32.const 0x510e527f))
    (i32.store (i32.const 2868) (i32.const 0x9b05688c))
    (i32.store (i32.const 2872) (i32.const 0x1f83d9ab))
    (i32.store (i32.const 2876) (i32.const 0x5be0cd19)))

  ;; Compress 64-byte block at $block into sha_state (2848) using sha_w (2592)
  (func $sha256_compress (param $block i32)
    (local $i i32) (local $j i32)
    (local $w15 i32) (local $w2 i32) (local $s0 i32) (local $s1 i32)
    (local $a i32) (local $b i32) (local $c i32) (local $d i32)
    (local $e i32) (local $f i32) (local $g i32) (local $h i32)
    (local $S1 i32) (local $ch i32) (local $temp1 i32)
    (local $S0 i32) (local $maj i32) (local $temp2 i32)

    (local.set $i (i32.const 0))
    (loop $l_load_w
      (local.set $j (i32.add (local.get $block) (i32.shl (local.get $i) (i32.const 2))))
      (i32.store (i32.add (i32.const 2592) (i32.shl (local.get $i) (i32.const 2)))
        (i32.or
          (i32.or
            (i32.shl (i32.load8_u offset=0 (local.get $j)) (i32.const 24))
            (i32.shl (i32.load8_u offset=1 (local.get $j)) (i32.const 16)))
          (i32.or
            (i32.shl (i32.load8_u offset=2 (local.get $j)) (i32.const 8))
            (i32.load8_u offset=3 (local.get $j)))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $l_load_w (i32.lt_u (local.get $i) (i32.const 16)))
    )

    (local.set $i (i32.const 16))
    (loop $l_ext_w
      (local.set $w15 (i32.load (i32.add (i32.const 2592) (i32.shl (i32.sub (local.get $i) (i32.const 15)) (i32.const 2)))))
      (local.set $w2  (i32.load (i32.add (i32.const 2592) (i32.shl (i32.sub (local.get $i) (i32.const 2))  (i32.const 2)))))
      (local.set $s0
        (i32.xor
          (i32.xor (i32.rotr (local.get $w15) (i32.const 7)) (i32.rotr (local.get $w15) (i32.const 18)))
          (i32.shr_u (local.get $w15) (i32.const 3))))
      (local.set $s1
        (i32.xor
          (i32.xor (i32.rotr (local.get $w2) (i32.const 17)) (i32.rotr (local.get $w2) (i32.const 19)))
          (i32.shr_u (local.get $w2) (i32.const 10))))
      (i32.store (i32.add (i32.const 2592) (i32.shl (local.get $i) (i32.const 2)))
        (i32.add
          (i32.add
            (i32.load (i32.add (i32.const 2592) (i32.shl (i32.sub (local.get $i) (i32.const 16)) (i32.const 2))))
            (local.get $s0))
          (i32.add
            (i32.load (i32.add (i32.const 2592) (i32.shl (i32.sub (local.get $i) (i32.const 7)) (i32.const 2))))
            (local.get $s1))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $l_ext_w (i32.lt_u (local.get $i) (i32.const 64)))
    )

    (local.set $a (i32.load (i32.const 2848)))
    (local.set $b (i32.load (i32.const 2852)))
    (local.set $c (i32.load (i32.const 2856)))
    (local.set $d (i32.load (i32.const 2860)))
    (local.set $e (i32.load (i32.const 2864)))
    (local.set $f (i32.load (i32.const 2868)))
    (local.set $g (i32.load (i32.const 2872)))
    (local.set $h (i32.load (i32.const 2876)))

    (local.set $i (i32.const 0))
    (loop $l_rounds
      (local.set $S1
        (i32.xor
          (i32.xor (i32.rotr (local.get $e) (i32.const 6)) (i32.rotr (local.get $e) (i32.const 11)))
          (i32.rotr (local.get $e) (i32.const 25))))
      (local.set $ch
        (i32.xor
          (i32.and (local.get $e) (local.get $f))
          (i32.and (i32.xor (local.get $e) (i32.const -1)) (local.get $g))))
      (local.set $temp1
        (i32.add
          (i32.add (i32.add (local.get $h) (local.get $S1)) (local.get $ch))
          (i32.add
            (i32.load (i32.add (i32.const 32) (i32.shl (local.get $i) (i32.const 2))))
            (i32.load (i32.add (i32.const 2592) (i32.shl (local.get $i) (i32.const 2)))))))
      (local.set $S0
        (i32.xor
          (i32.xor (i32.rotr (local.get $a) (i32.const 2)) (i32.rotr (local.get $a) (i32.const 13)))
          (i32.rotr (local.get $a) (i32.const 22))))
      (local.set $maj
        (i32.xor
          (i32.xor (i32.and (local.get $a) (local.get $b)) (i32.and (local.get $a) (local.get $c)))
          (i32.and (local.get $b) (local.get $c))))
      (local.set $temp2 (i32.add (local.get $S0) (local.get $maj)))

      (local.set $h (local.get $g))
      (local.set $g (local.get $f))
      (local.set $f (local.get $e))
      (local.set $e (i32.add (local.get $d) (local.get $temp1)))
      (local.set $d (local.get $c))
      (local.set $c (local.get $b))
      (local.set $b (local.get $a))
      (local.set $a (i32.add (local.get $temp1) (local.get $temp2)))

      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $l_rounds (i32.lt_u (local.get $i) (i32.const 64)))
    )

    (i32.store (i32.const 2848) (i32.add (i32.load (i32.const 2848)) (local.get $a)))
    (i32.store (i32.const 2852) (i32.add (i32.load (i32.const 2852)) (local.get $b)))
    (i32.store (i32.const 2856) (i32.add (i32.load (i32.const 2856)) (local.get $c)))
    (i32.store (i32.const 2860) (i32.add (i32.load (i32.const 2860)) (local.get $d)))
    (i32.store (i32.const 2864) (i32.add (i32.load (i32.const 2864)) (local.get $e)))
    (i32.store (i32.const 2868) (i32.add (i32.load (i32.const 2868)) (local.get $f)))
    (i32.store (i32.const 2872) (i32.add (i32.load (i32.const 2872)) (local.get $g)))
    (i32.store (i32.const 2876) (i32.add (i32.load (i32.const 2876)) (local.get $h))))

  ;; Finish short SHA-256 block (<56 bytes) using sha_block (2944) -> 32-byte BE $out
  (func $sha256_finish_short (param $data i32) (param $len i32) (param $total_bits i32) (param $out i32)
    (local $i i32) (local $v i32)

    ;; Zero sha_block (64 bytes = 16 u32s at 2944)
    (local.set $i (i32.const 0))
    (loop $l_z
      (i32.store (i32.add (i32.const 2944) (i32.shl (local.get $i) (i32.const 2))) (i32.const 0))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $l_z (i32.lt_u (local.get $i) (i32.const 16)))
    )

    (local.set $i (i32.const 0))
    (block $cp_done
      (loop $cp_loop
        (br_if $cp_done (i32.ge_u (local.get $i) (local.get $len)))
        (i32.store8 (i32.add (i32.const 2944) (local.get $i)) (i32.load8_u (i32.add (local.get $data) (local.get $i))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $cp_loop)
      ))

    (i32.store8 (i32.add (i32.const 2944) (local.get $len)) (i32.const 0x80))
    (i32.store8 (i32.const 3004) (i32.shr_u (local.get $total_bits) (i32.const 24)))
    (i32.store8 (i32.const 3005) (i32.shr_u (local.get $total_bits) (i32.const 16)))
    (i32.store8 (i32.const 3006) (i32.shr_u (local.get $total_bits) (i32.const 8)))
    (i32.store8 (i32.const 3007) (local.get $total_bits))

    (call $sha256_compress (i32.const 2944))

    (local.set $i (i32.const 0))
    (loop $l_out
      (local.set $v (i32.load (i32.add (i32.const 2848) (i32.shl (local.get $i) (i32.const 2)))))
      (i32.store8 (i32.add (local.get $out) (i32.shl (local.get $i) (i32.const 2))) (i32.shr_u (local.get $v) (i32.const 24)))
      (i32.store8 (i32.add (local.get $out) (i32.add (i32.shl (local.get $i) (i32.const 2)) (i32.const 1))) (i32.shr_u (local.get $v) (i32.const 16)))
      (i32.store8 (i32.add (local.get $out) (i32.add (i32.shl (local.get $i) (i32.const 2)) (i32.const 2))) (i32.shr_u (local.get $v) (i32.const 8)))
      (i32.store8 (i32.add (local.get $out) (i32.add (i32.shl (local.get $i) (i32.const 2)) (i32.const 3))) (local.get $v))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $l_out (i32.lt_u (local.get $i) (i32.const 8)))
    ))

  ;; HMAC-SHA-256(msg_buf=3104, msg_len) -> mac_out=3072
  (func $hmac_sha256 (param $msg_len i32)
    (local $i i32)

    ;; Inner hash: SHA256((key ^ 0x36) || msg) -> hmac_inner (3008)
    (call $sha256_reset)
    (local.set $i (i32.const 0))
    (loop $l_ip1
      (i32.store8 (i32.add (i32.const 2880) (local.get $i))
        (i32.xor (i32.load8_u (local.get $i)) (i32.const 0x36)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $l_ip1 (i32.lt_u (local.get $i) (i32.const 32)))
    )
    (loop $l_ip2
      (i32.store8 (i32.add (i32.const 2880) (local.get $i)) (i32.const 0x36))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $l_ip2 (i32.lt_u (local.get $i) (i32.const 64)))
    )
    (call $sha256_compress (i32.const 2880))
    (call $sha256_finish_short (i32.const 3104) (local.get $msg_len)
      (i32.shl (i32.add (i32.const 64) (local.get $msg_len)) (i32.const 3))
      (i32.const 3008))

    ;; Outer hash: SHA256((key ^ 0x5c) || hmac_inner) -> mac_out (3072)
    (call $sha256_reset)
    (local.set $i (i32.const 0))
    (loop $l_op1
      (i32.store8 (i32.add (i32.const 2880) (local.get $i))
        (i32.xor (i32.load8_u (local.get $i)) (i32.const 0x5c)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $l_op1 (i32.lt_u (local.get $i) (i32.const 32)))
    )
    (loop $l_op2
      (i32.store8 (i32.add (i32.const 2880) (local.get $i)) (i32.const 0x5c))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $l_op2 (i32.lt_u (local.get $i) (i32.const 64)))
    )
    (call $sha256_compress (i32.const 2880))
    (call $sha256_finish_short (i32.const 3008) (i32.const 32) (i32.const 768) (i32.const 3072)))

  (func $write_lit (param $buf i32) (param $pos i32) (param $lit i32) (param $len i32) (result i32)
    (local $i i32)
    (local.set $i (i32.const 0))
    (block $done
      (loop $loop
        (br_if $done (i32.ge_u (local.get $i) (local.get $len)))
        (i32.store8 (i32.add (local.get $buf) (local.get $pos))
          (i32.load8_u (i32.add (local.get $lit) (local.get $i))))
        (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $loop)
      ))
    (local.get $pos))

  (func $write_uint (param $buf i32) (param $pos i32) (param $val i32) (result i32)
    (local $start i32) (local $q i32) (local $lo i32) (local $hi i32) (local $tmp i32)
    (if (i32.eqz (local.get $val))
      (then
        (i32.store8 (i32.add (local.get $buf) (local.get $pos)) (i32.const 0x30))
        (return (i32.add (local.get $pos) (i32.const 1)))
      ))
    (local.set $start (local.get $pos))
    (loop $l_dig
      (local.set $q (i32.div_u (local.get $val) (i32.const 10)))
      (i32.store8 (i32.add (local.get $buf) (local.get $pos))
        (i32.add (i32.const 0x30) (i32.sub (local.get $val) (i32.mul (local.get $q) (i32.const 10)))))
      (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
      (local.set $val (local.get $q))
      (br_if $l_dig (i32.gt_u (local.get $val) (i32.const 0)))
    )
    (local.set $lo (local.get $start))
    (local.set $hi (i32.sub (local.get $pos) (i32.const 1)))
    (block $rev_done
      (loop $rev_loop
        (br_if $rev_done (i32.ge_u (local.get $lo) (local.get $hi)))
        (local.set $tmp (i32.load8_u (i32.add (local.get $buf) (local.get $lo))))
        (i32.store8 (i32.add (local.get $buf) (local.get $lo))
          (i32.load8_u (i32.add (local.get $buf) (local.get $hi))))
        (i32.store8 (i32.add (local.get $buf) (local.get $hi)) (local.get $tmp))
        (local.set $lo (i32.add (local.get $lo) (i32.const 1)))
        (local.set $hi (i32.sub (local.get $hi) (i32.const 1)))
        (br $rev_loop)
      ))
    (local.get $pos))

  (func $hex_val (param $b i32) (result i32)
    (if (i32.and (i32.ge_u (local.get $b) (i32.const 0x30)) (i32.le_u (local.get $b) (i32.const 0x39)))
      (then (return (i32.sub (local.get $b) (i32.const 0x30)))))
    (if (i32.and (i32.ge_u (local.get $b) (i32.const 0x61)) (i32.le_u (local.get $b) (i32.const 0x66)))
      (then (return (i32.add (i32.sub (local.get $b) (i32.const 0x61)) (i32.const 10)))))
    (if (i32.and (i32.ge_u (local.get $b) (i32.const 0x41)) (i32.le_u (local.get $b) (i32.const 0x46)))
      (then (return (i32.add (i32.sub (local.get $b) (i32.const 0x41)) (i32.const 10)))))
    (i32.const -1))

  (func $skip_lws (param $p i32) (param $end i32) (result i32)
    (local $c i32)
    (block $done
      (loop $loop
        (br_if $done (i32.ge_u (local.get $p) (local.get $end)))
        (local.set $c (i32.load8_u (i32.add (i32.const 4096) (local.get $p))))
        (br_if $done
          (i32.eqz
            (i32.or (i32.eq (local.get $c) (i32.const 0x20))
                    (i32.or (i32.eq (local.get $c) (i32.const 0x09))
                            (i32.eq (local.get $c) (i32.const 0x0d))))))
        (local.set $p (i32.add (local.get $p) (i32.const 1)))
        (br $loop)
      ))
    (local.get $p))

  (func (export "request_handler") (param $input_len i32) (result i32)
    (local $sku i32) (local $pos i32) (local $line_start i32) (local $line_end i32)
    (local $p i32) (local $c i32)
    (local $total_reqs i32) (local $ok_count i32) (local $auth_fail_count i32)
    (local $oos_count i32) (local $revenue_cents_lo i32) (local $response_hash i32)
    (local $req_id i32) (local $qty i32) (local $seen_mask i32)
    (local $sig_valid i32) (local $parse_ok i32)
    (local $k_start i32) (local $k_len i32) (local $key_kind i32)
    (local $val i32) (local $s_start i32) (local $s_len i32)
    (local $ok_hex i32) (local $i i32) (local $hi i32) (local $lo i32)
    (local $auth_ok i32) (local $mlen i32) (local $diff i32)
    (local $rlen i32) (local $remaining i32) (local $total i32)
    (local $stock_addr i32)

    (if (i32.gt_u (local.get $input_len) (i32.const 262144))
      (then (local.set $input_len (i32.const 262144))))

    ;; Seed 256-SKU inventory table
    (local.set $sku (i32.const 0))
    (loop $l_seed
      (i32.store (i32.add (i32.const 544) (i32.shl (local.get $sku) (i32.const 2)))
        (i32.add (i32.const 199)
          (i32.mul
            (i32.rem_u (i32.add (i32.mul (local.get $sku) (i32.const 37)) (i32.const 13)) (i32.const 50))
            (i32.const 100))))
      (i32.store (i32.add (i32.const 1568) (i32.shl (local.get $sku) (i32.const 2)))
        (i32.add (i32.const 8)
          (i32.rem_u (i32.add (i32.mul (local.get $sku) (i32.const 17)) (i32.const 5)) (i32.const 24))))
      (local.set $sku (i32.add (local.get $sku) (i32.const 1)))
      (br_if $l_seed (i32.lt_u (local.get $sku) (i32.const 256)))
    )

    (local.set $total_reqs (i32.const 0))
    (local.set $ok_count (i32.const 0))
    (local.set $auth_fail_count (i32.const 0))
    (local.set $oos_count (i32.const 0))
    (local.set $revenue_cents_lo (i32.const 0))
    (local.set $response_hash (i32.const 0x811c9dc5))
    (local.set $pos (i32.const 0))

    (block $lines_done
      (loop $lines_loop
        (br_if $lines_done (i32.ge_u (local.get $pos) (local.get $input_len)))
        (local.set $line_start (local.get $pos))
        (block $eol_done
          (loop $eol_loop
            (br_if $eol_done (i32.ge_u (local.get $pos) (local.get $input_len)))
            (br_if $eol_done (i32.eq (i32.load8_u (i32.add (i32.const 4096) (local.get $pos))) (i32.const 0x0a)))
            (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
            (br $eol_loop)
          ))
        (local.set $line_end (local.get $pos))
        (if (i32.and (i32.lt_u (local.get $pos) (local.get $input_len))
                     (i32.eq (i32.load8_u (i32.add (i32.const 4096) (local.get $pos))) (i32.const 0x0a)))
          (then (local.set $pos (i32.add (local.get $pos) (i32.const 1)))))

        (local.set $p (call $skip_lws (local.get $line_start) (local.get $line_end)))
        (br_if $lines_loop (i32.ge_u (local.get $p) (local.get $line_end)))

        (local.set $total_reqs (i32.add (local.get $total_reqs) (i32.const 1)))
        (local.set $req_id (i32.const 0))
        (local.set $sku (i32.const 0))
        (local.set $qty (i32.const 0))
        (local.set $seen_mask (i32.const 0))
        (local.set $sig_valid (i32.const 0))
        (local.set $parse_ok (i32.const 1))

        (if (i32.ne (i32.load8_u (i32.add (i32.const 4096) (local.get $p))) (i32.const 0x7b))
          (then (local.set $parse_ok (i32.const 0)))
          (else
            (local.set $p (i32.add (local.get $p) (i32.const 1)))
            (block $obj_done
              (loop $obj_loop
                (br_if $obj_done (i32.ge_u (local.get $p) (local.get $line_end)))
                (local.set $p (call $skip_lws (local.get $p) (local.get $line_end)))
                (if (i32.and (i32.lt_u (local.get $p) (local.get $line_end))
                             (i32.eq (i32.load8_u (i32.add (i32.const 4096) (local.get $p))) (i32.const 0x7d)))
                  (then
                    (local.set $p (i32.add (local.get $p) (i32.const 1)))
                    (br $obj_done)
                  ))
                (if (i32.or (i32.ge_u (local.get $p) (local.get $line_end))
                            (i32.ne (i32.load8_u (i32.add (i32.const 4096) (local.get $p))) (i32.const 0x22)))
                  (then
                    (local.set $parse_ok (i32.const 0))
                    (br $obj_done)
                  ))
                (local.set $p (i32.add (local.get $p) (i32.const 1)))
                (local.set $k_start (local.get $p))
                (block $k_done
                  (loop $k_loop
                    (br_if $k_done (i32.ge_u (local.get $p) (local.get $line_end)))
                    (br_if $k_done (i32.eq (i32.load8_u (i32.add (i32.const 4096) (local.get $p))) (i32.const 0x22)))
                    (local.set $p (i32.add (local.get $p) (i32.const 1)))
                    (br $k_loop)
                  ))
                (if (i32.ge_u (local.get $p) (local.get $line_end))
                  (then
                    (local.set $parse_ok (i32.const 0))
                    (br $obj_done)
                  ))
                (local.set $k_len (i32.sub (local.get $p) (local.get $k_start)))
                (local.set $p (i32.add (local.get $p) (i32.const 1)))

                (local.set $p (call $skip_lws (local.get $p) (local.get $line_end)))
                (if (i32.or (i32.ge_u (local.get $p) (local.get $line_end))
                            (i32.ne (i32.load8_u (i32.add (i32.const 4096) (local.get $p))) (i32.const 0x3a)))
                  (then
                    (local.set $parse_ok (i32.const 0))
                    (br $obj_done)
                  ))
                (local.set $p (call $skip_lws (i32.add (local.get $p) (i32.const 1)) (local.get $line_end)))

                ;; Identify key: 1=id, 2=sku, 3=qty, 4=sig, 0=other
                (local.set $key_kind (i32.const 0))
                (if (i32.and (i32.eq (local.get $k_len) (i32.const 2))
                      (i32.and (i32.eq (i32.load8_u (i32.add (i32.const 4096) (local.get $k_start))) (i32.const 0x69))
                               (i32.eq (i32.load8_u (i32.add (i32.const 4097) (local.get $k_start))) (i32.const 0x64))))
                  (then (local.set $key_kind (i32.const 1)))
                  (else
                    (if (i32.eq (local.get $k_len) (i32.const 3))
                      (then
                        (if (i32.and
                              (i32.eq (i32.load8_u (i32.add (i32.const 4096) (local.get $k_start))) (i32.const 0x73))
                              (i32.and (i32.eq (i32.load8_u (i32.add (i32.const 4097) (local.get $k_start))) (i32.const 0x6b))
                                       (i32.eq (i32.load8_u (i32.add (i32.const 4098) (local.get $k_start))) (i32.const 0x75))))
                          (then (local.set $key_kind (i32.const 2)))
                          (else
                            (if (i32.and
                                  (i32.eq (i32.load8_u (i32.add (i32.const 4096) (local.get $k_start))) (i32.const 0x71))
                                  (i32.and (i32.eq (i32.load8_u (i32.add (i32.const 4097) (local.get $k_start))) (i32.const 0x74))
                                           (i32.eq (i32.load8_u (i32.add (i32.const 4098) (local.get $k_start))) (i32.const 0x79))))
                              (then (local.set $key_kind (i32.const 3)))
                              (else
                                (if (i32.and
                                      (i32.eq (i32.load8_u (i32.add (i32.const 4096) (local.get $k_start))) (i32.const 0x73))
                                      (i32.and (i32.eq (i32.load8_u (i32.add (i32.const 4097) (local.get $k_start))) (i32.const 0x69))
                                               (i32.eq (i32.load8_u (i32.add (i32.const 4098) (local.get $k_start))) (i32.const 0x67))))
                                  (then (local.set $key_kind (i32.const 4))))))))))))

                ;; Parse value by key_kind
                (if (i32.and (i32.ge_u (local.get $key_kind) (i32.const 1)) (i32.le_u (local.get $key_kind) (i32.const 3)))
                  (then
                    (if (i32.ge_u (local.get $p) (local.get $line_end))
                      (then (local.set $parse_ok (i32.const 0)) (br $obj_done)))
                    (local.set $c (i32.load8_u (i32.add (i32.const 4096) (local.get $p))))
                    (if (i32.or (i32.lt_u (local.get $c) (i32.const 0x30)) (i32.gt_u (local.get $c) (i32.const 0x39)))
                      (then (local.set $parse_ok (i32.const 0)) (br $obj_done)))
                    (local.set $val (i32.const 0))
                    (block $num_done
                      (loop $num_loop
                        (br_if $num_done (i32.ge_u (local.get $p) (local.get $line_end)))
                        (local.set $c (i32.load8_u (i32.add (i32.const 4096) (local.get $p))))
                        (br_if $num_done (i32.or (i32.lt_u (local.get $c) (i32.const 0x30)) (i32.gt_u (local.get $c) (i32.const 0x39))))
                        (local.set $val (i32.add (i32.mul (local.get $val) (i32.const 10)) (i32.sub (local.get $c) (i32.const 0x30))))
                        (local.set $p (i32.add (local.get $p) (i32.const 1)))
                        (br $num_loop)
                      ))
                    (if (i32.eq (local.get $key_kind) (i32.const 1))
                      (then
                        (local.set $req_id (local.get $val))
                        (local.set $seen_mask (i32.or (local.get $seen_mask) (i32.const 1)))
                      )
                      (else
                        (if (i32.eq (local.get $key_kind) (i32.const 2))
                          (then
                            (local.set $sku (local.get $val))
                            (local.set $seen_mask (i32.or (local.get $seen_mask) (i32.const 2)))
                          )
                          (else
                            (local.set $qty (local.get $val))
                            (local.set $seen_mask (i32.or (local.get $seen_mask) (i32.const 4)))
                          ))))
                  )
                  (else
                    (if (i32.eq (local.get $key_kind) (i32.const 4))
                      (then
                        (if (i32.or (i32.ge_u (local.get $p) (local.get $line_end))
                                    (i32.ne (i32.load8_u (i32.add (i32.const 4096) (local.get $p))) (i32.const 0x22)))
                          (then (local.set $parse_ok (i32.const 0)) (br $obj_done)))
                        (local.set $p (i32.add (local.get $p) (i32.const 1)))
                        (local.set $s_start (local.get $p))
                        (block $s_done
                          (loop $s_loop
                            (br_if $s_done (i32.ge_u (local.get $p) (local.get $line_end)))
                            (br_if $s_done (i32.eq (i32.load8_u (i32.add (i32.const 4096) (local.get $p))) (i32.const 0x22)))
                            (local.set $p (i32.add (local.get $p) (i32.const 1)))
                            (br $s_loop)
                          ))
                        (if (i32.ge_u (local.get $p) (local.get $line_end))
                          (then (local.set $parse_ok (i32.const 0)) (br $obj_done)))
                        (local.set $s_len (i32.sub (local.get $p) (local.get $s_start)))
                        (local.set $p (i32.add (local.get $p) (i32.const 1)))
                        (if (i32.eq (local.get $s_len) (i32.const 64))
                          (then
                            (local.set $ok_hex (i32.const 1))
                            (local.set $i (i32.const 0))
                            (block $hex_done
                              (loop $hex_loop
                                (br_if $hex_done (i32.ge_u (local.get $i) (i32.const 32)))
                                (local.set $hi (call $hex_val (i32.load8_u (i32.add (i32.const 4096) (i32.add (local.get $s_start) (i32.shl (local.get $i) (i32.const 1)))))))
                                (local.set $lo (call $hex_val (i32.load8_u (i32.add (i32.const 4097) (i32.add (local.get $s_start) (i32.shl (local.get $i) (i32.const 1)))))))
                                (if (i32.or (i32.lt_s (local.get $hi) (i32.const 0)) (i32.lt_s (local.get $lo) (i32.const 0)))
                                  (then
                                    (local.set $ok_hex (i32.const 0))
                                    (br $hex_done)
                                  ))
                                (i32.store8 (i32.add (i32.const 3040) (local.get $i))
                                  (i32.or (i32.shl (local.get $hi) (i32.const 4)) (local.get $lo)))
                                (local.set $i (i32.add (local.get $i) (i32.const 1)))
                                (br $hex_loop)
                              ))
                            (local.set $sig_valid (local.get $ok_hex))
                          )
                          (else
                            (local.set $sig_valid (i32.const 0))
                          ))
                        (local.set $seen_mask (i32.or (local.get $seen_mask) (i32.const 8)))
                      )
                      (else
                        ;; Unknown field: skip string or scalar
                        (if (i32.and (i32.lt_u (local.get $p) (local.get $line_end))
                                     (i32.eq (i32.load8_u (i32.add (i32.const 4096) (local.get $p))) (i32.const 0x22)))
                          (then
                            (local.set $p (i32.add (local.get $p) (i32.const 1)))
                            (block $us_done
                              (loop $us_loop
                                (br_if $us_done (i32.ge_u (local.get $p) (local.get $line_end)))
                                (br_if $us_done (i32.eq (i32.load8_u (i32.add (i32.const 4096) (local.get $p))) (i32.const 0x22)))
                                (local.set $p (i32.add (local.get $p) (i32.const 1)))
                                (br $us_loop)
                              ))
                            (if (i32.lt_u (local.get $p) (local.get $line_end))
                              (then (local.set $p (i32.add (local.get $p) (i32.const 1)))))
                          )
                          (else
                            (block $uv_done
                              (loop $uv_loop
                                (br_if $uv_done (i32.ge_u (local.get $p) (local.get $line_end)))
                                (local.set $c (i32.load8_u (i32.add (i32.const 4096) (local.get $p))))
                                (br_if $uv_done (i32.or (i32.eq (local.get $c) (i32.const 0x2c)) (i32.eq (local.get $c) (i32.const 0x7d))))
                                (local.set $p (i32.add (local.get $p) (i32.const 1)))
                                (br $uv_loop)
                              ))))
                      ))))

                (local.set $p (call $skip_lws (local.get $p) (local.get $line_end)))
                (if (i32.and (i32.lt_u (local.get $p) (local.get $line_end))
                             (i32.eq (i32.load8_u (i32.add (i32.const 4096) (local.get $p))) (i32.const 0x2c)))
                  (then
                    (local.set $p (i32.add (local.get $p) (i32.const 1)))
                  )
                  (else
                    (if (i32.and (i32.lt_u (local.get $p) (local.get $line_end))
                                 (i32.eq (i32.load8_u (i32.add (i32.const 4096) (local.get $p))) (i32.const 0x7d)))
                      (then
                        (local.set $p (i32.add (local.get $p) (i32.const 1)))
                        (br $obj_done)
                      )
                      (else
                        (local.set $parse_ok (i32.const 0))
                        (br $obj_done)
                      ))))
                (br $obj_loop)
              ))))

        ;; Verify HMAC-SHA-256 signature in constant time
        (local.set $auth_ok (i32.const 0))
        (if (i32.and (local.get $parse_ok) (i32.and (i32.eq (local.get $seen_mask) (i32.const 15)) (local.get $sig_valid)))
          (then
            (local.set $mlen (call $write_uint (i32.const 3104) (i32.const 0) (local.get $req_id)))
            (i32.store8 (i32.add (i32.const 3104) (local.get $mlen)) (i32.const 0x3a))
            (local.set $mlen (call $write_uint (i32.const 3104) (i32.add (local.get $mlen) (i32.const 1)) (local.get $sku)))
            (i32.store8 (i32.add (i32.const 3104) (local.get $mlen)) (i32.const 0x3a))
            (local.set $mlen (call $write_uint (i32.const 3104) (i32.add (local.get $mlen) (i32.const 1)) (local.get $qty)))
            (call $hmac_sha256 (local.get $mlen))

            (local.set $diff (i32.const 0))
            (local.set $i (i32.const 0))
            (loop $l_ctcmp
              (local.set $diff
                (i32.or (local.get $diff)
                  (i32.xor
                    (i32.load8_u (i32.add (i32.const 3072) (local.get $i)))
                    (i32.load8_u (i32.add (i32.const 3040) (local.get $i))))))
              (local.set $i (i32.add (local.get $i) (i32.const 1)))
              (br_if $l_ctcmp (i32.lt_u (local.get $i) (i32.const 32)))
            )
            (if (i32.eqz (local.get $diff))
              (then (local.set $auth_ok (i32.const 1))))
          ))

        ;; Render canonical JSON response into resp_buf (3168)
        (local.set $rlen (i32.const 0))
        (if (i32.eqz (local.get $auth_ok))
          (then
            (local.set $auth_fail_count (i32.add (local.get $auth_fail_count) (i32.const 1)))
            (local.set $rlen (call $write_lit (i32.const 3168) (local.get $rlen) (i32.const 288) (i32.const 6)))
            (local.set $rlen (call $write_uint (i32.const 3168) (local.get $rlen) (local.get $req_id)))
            (local.set $rlen (call $write_lit (i32.const 3168) (local.get $rlen) (i32.const 296) (i32.const 38)))
          )
          (else
            (if (i32.and
                  (i32.and (i32.lt_u (local.get $sku) (i32.const 256)) (i32.gt_u (local.get $qty) (i32.const 0)))
                  (i32.ge_u (i32.load (i32.add (i32.const 1568) (i32.shl (local.get $sku) (i32.const 2)))) (local.get $qty)))
              (then
                (local.set $stock_addr (i32.add (i32.const 1568) (i32.shl (local.get $sku) (i32.const 2))))
                (local.set $remaining (i32.sub (i32.load (local.get $stock_addr)) (local.get $qty)))
                (i32.store (local.get $stock_addr) (local.get $remaining))
                (local.set $total
                  (i32.mul (i32.load (i32.add (i32.const 544) (i32.shl (local.get $sku) (i32.const 2)))) (local.get $qty)))
                (local.set $revenue_cents_lo (i32.add (local.get $revenue_cents_lo) (local.get $total)))
                (local.set $ok_count (i32.add (local.get $ok_count) (i32.const 1)))
                (local.set $rlen (call $write_lit (i32.const 3168) (local.get $rlen) (i32.const 288) (i32.const 6)))
                (local.set $rlen (call $write_uint (i32.const 3168) (local.get $rlen) (local.get $req_id)))
                (local.set $rlen (call $write_lit (i32.const 3168) (local.get $rlen) (i32.const 336) (i32.const 20)))
                (local.set $rlen (call $write_uint (i32.const 3168) (local.get $rlen) (local.get $sku)))
                (local.set $rlen (call $write_lit (i32.const 3168) (local.get $rlen) (i32.const 360) (i32.const 7)))
                (local.set $rlen (call $write_uint (i32.const 3168) (local.get $rlen) (local.get $qty)))
                (local.set $rlen (call $write_lit (i32.const 3168) (local.get $rlen) (i32.const 368) (i32.const 9)))
                (local.set $rlen (call $write_uint (i32.const 3168) (local.get $rlen) (local.get $total)))
                (local.set $rlen (call $write_lit (i32.const 3168) (local.get $rlen) (i32.const 384) (i32.const 9)))
                (local.set $rlen (call $write_uint (i32.const 3168) (local.get $rlen) (local.get $remaining)))
                (i32.store8 (i32.add (i32.const 3168) (local.get $rlen)) (i32.const 0x7d))
                (i32.store8 (i32.add (i32.const 3169) (local.get $rlen)) (i32.const 0x0a))
                (local.set $rlen (i32.add (local.get $rlen) (i32.const 2)))
              )
              (else
                (local.set $oos_count (i32.add (local.get $oos_count) (i32.const 1)))
                (if (i32.lt_u (local.get $sku) (i32.const 256))
                  (then (local.set $remaining (i32.load (i32.add (i32.const 1568) (i32.shl (local.get $sku) (i32.const 2))))))
                  (else (local.set $remaining (i32.const 0))))
                (local.set $rlen (call $write_lit (i32.const 3168) (local.get $rlen) (i32.const 288) (i32.const 6)))
                (local.set $rlen (call $write_uint (i32.const 3168) (local.get $rlen) (local.get $req_id)))
                (local.set $rlen (call $write_lit (i32.const 3168) (local.get $rlen) (i32.const 400) (i32.const 20)))
                (local.set $rlen (call $write_uint (i32.const 3168) (local.get $rlen) (local.get $sku)))
                (local.set $rlen (call $write_lit (i32.const 3168) (local.get $rlen) (i32.const 424) (i32.const 32)))
                (local.set $rlen (call $write_uint (i32.const 3168) (local.get $rlen) (local.get $remaining)))
                (i32.store8 (i32.add (i32.const 3168) (local.get $rlen)) (i32.const 0x7d))
                (i32.store8 (i32.add (i32.const 3169) (local.get $rlen)) (i32.const 0x0a))
                (local.set $rlen (i32.add (local.get $rlen) (i32.const 2)))
              ))))

        ;; Fold response bytes into FNV-1a digest
        (local.set $i (i32.const 0))
        (block $h_done
          (loop $h_loop
            (br_if $h_done (i32.ge_u (local.get $i) (local.get $rlen)))
            (local.set $response_hash
              (i32.mul
                (i32.xor (local.get $response_hash) (i32.load8_u (i32.add (i32.const 3168) (local.get $i))))
                (i32.const 0x01000193)))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (br $h_loop)
          ))

        (br $lines_loop)
      ))

    (i32.store (i32.const 512) (local.get $total_reqs))
    (i32.store (i32.const 516) (local.get $ok_count))
    (i32.store (i32.const 520) (local.get $auth_fail_count))
    (i32.store (i32.const 524) (local.get $oos_count))
    (i32.store (i32.const 528) (local.get $revenue_cents_lo))
    (i32.store (i32.const 532) (local.get $response_hash))
    (local.get $response_hash))
)
