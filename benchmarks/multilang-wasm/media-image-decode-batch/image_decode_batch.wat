;; media.image-decode-batch.v1 — Hand-written Track A scalar WAT kernel
;; Multi-format binary image decode batch: PNG (CRC32 + zlib/DEFLATE + Adler32 + Paeth),
;; QOI (64-entry running index + 6 opcodes), and JPEG 8x8 block pipeline (DPCM + RLE + Q12 IDCT + YCbCr).
;; Bit-identical to benchmarks/multilang-wasm/media-image-decode-batch/image_decode_batch.c
;;
;; Linear Memory Layout (36 pages = 2,359,296 bytes):
;;   0      .. 1023    : CRC32_TABLE (256 x u32, read-only)
;;   1024   .. 1081    : LEN_BASE    (29 x u16, read-only)
;;   1088   .. 1116    : LEN_EXTRA   (29 x u8, read-only)
;;   1120   .. 1179    : DIST_BASE   (30 x u16, read-only)
;;   1184   .. 1213    : DIST_EXTRA  (30 x u8, read-only)
;;   1216   .. 1279    : ZIGZAG      (64 x u8, read-only)
;;   1280   .. 1535    : COS_Q12     (64 x i32, read-only)
;;   2048   .. 2063    : RESULT_BUF  (4 x u32 = 16 bytes)
;;   2064   .. 2319    : QOI index   (r/g/b/a, 4 x 64 bytes)
;;   2320   .. 2331    : prev_dc     (3 x i32)
;;   2336   .. 2591    : jblk_block  (64 x i32)
;;   2592   .. 2847    : idct_tmp    (64 x i32)
;;   2848   .. 3039    : plane_y/cb/cr (3 x 64 bytes)
;;   4096   .. 77823   : IDAT_BUF    (73,728 bytes)
;;   77824  .. 151551  : INFLATE_BUF (73,728 bytes)
;;   151552 .. 217087  : RGBA_BUF    (65,536 bytes)
;;   217088 .. 2314239 : INPUT_BUF   (2,097,152 bytes)

(module
  (memory (export "memory") 36)

  ;; CRC32_TABLE @ 0
  (data (i32.const 0)
    "\00\00\00\00\96\30\07\77\2c\61\0e\ee\ba\51\09\99\19\c4\6d\07\8f\f4\6a\70\35\a5\63\e9\a3\95\64\9e"
    "\32\88\db\0e\a4\b8\dc\79\1e\e9\d5\e0\88\d9\d2\97\2b\4c\b6\09\bd\7c\b1\7e\07\2d\b8\e7\91\1d\bf\90"
    "\64\10\b7\1d\f2\20\b0\6a\48\71\b9\f3\de\41\be\84\7d\d4\da\1a\eb\e4\dd\6d\51\b5\d4\f4\c7\85\d3\83"
    "\56\98\6c\13\c0\a8\6b\64\7a\f9\62\fd\ec\c9\65\8a\4f\5c\01\14\d9\6c\06\63\63\3d\0f\fa\f5\0d\08\8d"
    "\c8\20\6e\3b\5e\10\69\4c\e4\41\60\d5\72\71\67\a2\d1\e4\03\3c\47\d4\04\4b\fd\85\0d\d2\6b\b5\0a\a5"
    "\fa\a8\b5\35\6c\98\b2\42\d6\c9\bb\db\40\f9\bc\ac\e3\6c\d8\32\75\5c\df\45\cf\0d\d6\dc\59\3d\d1\ab"
    "\ac\30\d9\26\3a\00\de\51\80\51\d7\c8\16\61\d0\bf\b5\f4\b4\21\23\c4\b3\56\99\95\ba\cf\0f\a5\bd\b8"
    "\9e\b8\02\28\08\88\05\5f\b2\d9\0c\c6\24\e9\0b\b1\87\7c\6f\2f\11\4c\68\58\ab\1d\61\c1\3d\2d\66\b6"
    "\90\41\dc\76\06\71\db\01\bc\20\d2\98\2a\10\d5\ef\89\85\b1\71\1f\b5\b6\06\a5\e4\bf\9f\33\d4\b8\e8"
    "\a2\c9\07\78\34\f9\00\0f\8e\a8\09\96\18\98\0e\e1\bb\0d\6a\7f\2d\3d\6d\08\97\6c\64\91\01\5c\63\e6"
    "\f4\51\6b\6b\62\61\6c\1c\d8\30\65\85\4e\00\62\f2\ed\95\06\6c\7b\a5\01\1b\c1\f4\08\82\57\c4\0f\f5"
    "\c6\d9\b0\65\50\e9\b7\12\ea\b8\be\8b\7c\88\b9\fc\df\1d\dd\62\49\2d\da\15\f3\7c\d3\8c\65\4c\d4\fb"
    "\58\61\b2\4d\ce\51\b5\3a\74\00\bc\a3\e2\30\bb\d4\41\a5\df\4a\d7\95\d8\3d\6d\c4\d1\a4\fb\f4\d6\d3"
    "\6a\e9\69\43\fc\d9\6e\34\46\88\67\ad\d0\b8\60\da\73\2d\04\44\e5\1d\03\33\5f\4c\0a\aa\c9\7c\0d\dd"
    "\3c\71\05\50\aa\41\02\27\10\10\0b\be\86\20\0c\c9\25\b5\68\57\b3\85\6f\20\09\d4\66\b9\9f\e4\61\ce"
    "\0e\f9\de\5e\98\c9\d9\29\22\98\d0\b0\b4\a8\d7\c7\17\3d\b3\59\81\0d\b4\2e\3b\5c\bd\b7\ad\6c\ba\c0"
    "\20\83\b8\ed\b6\b3\bf\9a\0c\e2\b6\03\9a\d2\b1\74\39\47\d5\ea\af\77\d2\9d\15\26\db\04\83\16\dc\73"
    "\12\0b\63\e3\84\3b\64\94\3e\6a\6d\0d\a8\5a\6a\7a\0b\cf\0e\e4\9d\ff\09\93\27\ae\00\0a\b1\9e\07\7d"
    "\44\93\0f\f0\d2\a3\08\87\68\f2\01\1e\fe\c2\06\69\5d\57\62\f7\cb\67\65\80\71\36\6c\19\e7\06\6b\6e"
    "\76\1b\d4\fe\e0\2b\d3\89\5a\7a\da\10\cc\4a\dd\67\6f\df\b9\f9\f9\ef\be\8e\43\be\b7\17\d5\8e\b0\60"
    "\e8\a3\d6\d6\7e\93\d1\a1\c4\c2\d8\38\52\f2\df\4f\f1\67\bb\d1\67\57\bc\a6\dd\06\b5\3f\4b\36\b2\48"
    "\da\2b\0d\d8\4c\1b\0a\af\f6\4a\03\36\60\7a\04\41\c3\ef\60\df\55\df\67\a8\ef\8e\6e\31\79\be\69\46"
    "\8c\b3\61\cb\1a\83\66\bc\a0\d2\6f\25\36\e2\68\52\95\77\0c\cc\03\47\0b\bb\b9\16\02\22\2f\26\05\55"
    "\be\3b\ba\c5\28\0b\bd\b2\92\5a\b4\2b\04\6a\b3\5c\a7\ff\d7\c2\31\cf\d0\b5\8b\9e\d9\2c\1d\ae\de\5b"
    "\b0\c2\64\9b\26\f2\63\ec\9c\a3\6a\75\0a\93\6d\02\a9\06\09\9c\3f\36\0e\eb\85\67\07\72\13\57\00\05"
    "\82\4a\bf\95\14\7a\b8\e2\ae\2b\b1\7b\38\1b\b6\0c\9b\8e\d2\92\0d\be\d5\e5\b7\ef\dc\7c\21\df\db\0b"
    "\d4\d2\d3\86\42\e2\d4\f1\f8\b3\dd\68\6e\83\da\1f\cd\16\be\81\5b\26\b9\f6\e1\77\b0\6f\77\47\b7\18"
    "\e6\5a\08\88\70\6a\0f\ff\ca\3b\06\66\5c\0b\01\11\ff\9e\65\8f\69\ae\62\f8\d3\ff\6b\61\45\cf\6c\16"
    "\78\e2\0a\a0\ee\d2\0d\d7\54\83\04\4e\c2\b3\03\39\61\26\67\a7\f7\16\60\d0\4d\47\69\49\db\77\6e\3e"
    "\4a\6a\d1\ae\dc\5a\d6\d9\66\0b\df\40\f0\3b\d8\37\53\ae\bc\a9\c5\9e\bb\de\7f\cf\b2\47\e9\ff\b5\30"
    "\1c\f2\bd\bd\8a\c2\ba\ca\30\93\b3\53\a6\a3\b4\24\05\36\d0\ba\93\06\d7\cd\29\57\de\54\bf\67\d9\23"
    "\2e\7a\66\b3\b8\4a\61\c4\02\1b\68\5d\94\2b\6f\2a\37\be\0b\b4\a1\8e\0c\c3\1b\df\05\5a\8d\ef\02\2d")
  ;; LEN_BASE @ 1024
  (data (i32.const 1024)
    "\03\00\04\00\05\00\06\00\07\00\08\00\09\00\0a\00\0b\00\0d\00\0f\00\11\00\13\00\17\00\1b\00\1f\00\23\00\2b\00\33\00\3b\00\43\00\53\00\63\00\73\00\83\00\a3\00\c3\00\e3\00\02\01")
  ;; LEN_EXTRA @ 1088
  (data (i32.const 1088)
    "\00\00\00\00\00\00\00\00\01\01\01\01\02\02\02\02\03\03\03\03\04\04\04\04\05\05\05\05\00")
  ;; DIST_BASE @ 1120
  (data (i32.const 1120)
    "\01\00\02\00\03\00\04\00\05\00\07\00\09\00\0d\00\11\00\19\00\21\00\31\00\41\00\61\00\81\00\c1\00\01\01\81\01\01\02\01\03\01\04\01\06\01\08\01\0c\01\10\01\18\01\20\01\30\01\40\01\60")
  ;; DIST_EXTRA @ 1184
  (data (i32.const 1184)
    "\00\00\00\00\01\01\02\02\03\03\04\04\05\05\06\06\07\07\08\08\09\09\0a\0a\0b\0b\0c\0c\0d\0d")
  ;; ZIGZAG @ 1216
  (data (i32.const 1216)
    "\00\01\08\10\09\02\03\0a\11\18\20\19\12\0b\04\05\0c\13\1a\21\28\30\29\22\1b\14\0d\06\07\0e\15\1c\23\2a\31\38\39\32\2b\24\1d\16\0f\17\1e\25\2c\33\3a\3b\34\2d\26\1f\27\2e\35\3c\3d\36\2f\37\3e\3f")
  ;; COS_Q12 @ 1280
  (data (i32.const 1280)
    "\a8\05\00\00\a8\05\00\00\a8\05\00\00\a8\05\00\00\a8\05\00\00\a8\05\00\00\a8\05\00\00\a8\05\00\00"
    "\d9\07\00\00\a7\06\00\00\72\04\00\00\90\01\00\00\70\fe\ff\ff\8e\fb\ff\ff\59\f9\ff\ff\27\f8\ff\ff"
    "\64\07\00\00\10\03\00\00\f0\fc\ff\ff\9c\f8\ff\ff\9c\f8\ff\ff\f0\fc\ff\ff\10\03\00\00\64\07\00\00"
    "\a7\06\00\00\70\fe\ff\ff\27\f8\ff\ff\8e\fb\ff\ff\72\04\00\00\d9\07\00\00\90\01\00\00\59\f9\ff\ff"
    "\a8\05\00\00\58\fa\ff\ff\58\fa\ff\ff\a8\05\00\00\a8\05\00\00\58\fa\ff\ff\58\fa\ff\ff\a8\05\00\00"
    "\72\04\00\00\27\f8\ff\ff\90\01\00\00\a7\06\00\00\59\f9\ff\ff\70\fe\ff\ff\d9\07\00\00\8e\fb\ff\ff"
    "\10\03\00\00\9c\f8\ff\ff\64\07\00\00\f0\fc\ff\ff\f0\fc\ff\ff\64\07\00\00\9c\f8\ff\ff\10\03\00\00"
    "\90\01\00\00\8e\fb\ff\ff\a7\06\00\00\27\f8\ff\ff\d9\07\00\00\59\f9\ff\ff\72\04\00\00\70\fe\ff\ff")

  (global $br_pos (mut i32) (i32.const 0))
  (global $br_buf (mut i32) (i32.const 0))
  (global $br_cnt (mut i32) (i32.const 0))

  (func (export "get_input_ptr") (result i32)
    (i32.const 217088))

  (func (export "get_result_ptr") (result i32)
    (i32.const 2048))

  (func $read_u32_be (param $addr i32) (result i32)
    (i32.or
      (i32.or
        (i32.shl (i32.load8_u offset=0 (local.get $addr)) (i32.const 24))
        (i32.shl (i32.load8_u offset=1 (local.get $addr)) (i32.const 16)))
      (i32.or
        (i32.shl (i32.load8_u offset=2 (local.get $addr)) (i32.const 8))
        (i32.load8_u offset=3 (local.get $addr)))))

  (func $calc_crc32 (param $ptr i32) (param $len i32) (result i32)
    (local $crc i32) (local $end i32)
    (local.set $crc (i32.const -1))
    (local.set $end (i32.add (local.get $ptr) (local.get $len)))
    (block $done
      (loop $loop
        (br_if $done (i32.ge_u (local.get $ptr) (local.get $end)))
        (local.set $crc
          (i32.xor
            (i32.load (i32.shl (i32.and (i32.xor (local.get $crc) (i32.load8_u (local.get $ptr))) (i32.const 0xff)) (i32.const 2)))
            (i32.shr_u (local.get $crc) (i32.const 8))))
        (local.set $ptr (i32.add (local.get $ptr) (i32.const 1)))
        (br $loop)
      ))
    (i32.xor (local.get $crc) (i32.const -1)))

  (func $calc_adler32 (param $buf i32) (param $len i32) (result i32)
    (local $s1 i32) (local $s2 i32) (local $i i32) (local $chunk_end i32)
    (local.set $s1 (i32.const 1))
    (local.set $s2 (i32.const 0))
    (local.set $i (i32.const 0))
    (block $done
      (loop $outer
        (br_if $done (i32.ge_u (local.get $i) (local.get $len)))
        (local.set $chunk_end (i32.add (local.get $i) (i32.const 5552)))
        (if (i32.gt_u (local.get $chunk_end) (local.get $len))
          (then (local.set $chunk_end (local.get $len))))
        (block $c_done
          (loop $c_loop
            (br_if $c_done (i32.ge_u (local.get $i) (local.get $chunk_end)))
            (local.set $s1 (i32.add (local.get $s1) (i32.load8_u (i32.add (local.get $buf) (local.get $i)))))
            (local.set $s2 (i32.add (local.get $s2) (local.get $s1)))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (br $c_loop)
          ))
        (local.set $s1 (i32.rem_u (local.get $s1) (i32.const 65521)))
        (local.set $s2 (i32.rem_u (local.get $s2) (i32.const 65521)))
        (br $outer)
      ))
    (i32.or (i32.shl (local.get $s2) (i32.const 16)) (local.get $s1)))

  (func $paeth_predictor (param $a i32) (param $b i32) (param $c i32) (result i32)
    (local $p i32) (local $pa i32) (local $pb i32) (local $pc i32)
    (local.set $p (i32.sub (i32.add (local.get $a) (local.get $b)) (local.get $c)))
    (local.set $pa (i32.sub (local.get $p) (local.get $a)))
    (if (i32.lt_s (local.get $pa) (i32.const 0)) (then (local.set $pa (i32.sub (i32.const 0) (local.get $pa)))))
    (local.set $pb (i32.sub (local.get $p) (local.get $b)))
    (if (i32.lt_s (local.get $pb) (i32.const 0)) (then (local.set $pb (i32.sub (i32.const 0) (local.get $pb)))))
    (local.set $pc (i32.sub (local.get $p) (local.get $c)))
    (if (i32.lt_s (local.get $pc) (i32.const 0)) (then (local.set $pc (i32.sub (i32.const 0) (local.get $pc)))))
    (if (i32.and (i32.le_s (local.get $pa) (local.get $pb)) (i32.le_s (local.get $pa) (local.get $pc)))
      (then (return (local.get $a))))
    (if (i32.le_s (local.get $pb) (local.get $pc))
      (then (return (local.get $b))))
    (local.get $c))

  (func $clamp255 (param $v i32) (result i32)
    (if (i32.lt_s (local.get $v) (i32.const 0)) (then (return (i32.const 0))))
    (if (i32.gt_s (local.get $v) (i32.const 255)) (then (return (i32.const 255))))
    (local.get $v))

  ;; Read $n LSB-first bits from IDAT_BUF (4096)
  (func $read_bits (param $n i32) (result i32)
    (local $pos i32) (local $buf i32) (local $cnt i32) (local $val i32)
    (local.set $pos (global.get $br_pos))
    (local.set $buf (global.get $br_buf))
    (local.set $cnt (global.get $br_cnt))
    (block $done
      (loop $loop
        (br_if $done (i32.ge_u (local.get $cnt) (local.get $n)))
        (local.set $buf
          (i32.or (local.get $buf)
            (i32.shl (i32.load8_u (i32.add (i32.const 4096) (local.get $pos))) (local.get $cnt))))
        (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
        (local.set $cnt (i32.add (local.get $cnt) (i32.const 8)))
        (br $loop)
      ))
    (local.set $val (i32.and (local.get $buf) (i32.sub (i32.shl (i32.const 1) (local.get $n)) (i32.const 1))))
    (global.set $br_pos (local.get $pos))
    (global.set $br_buf (i32.shr_u (local.get $buf) (local.get $n)))
    (global.set $br_cnt (i32.sub (local.get $cnt) (local.get $n)))
    (local.get $val))

  (func $read_bit (result i32)
    (local $buf i32) (local $cnt i32) (local $b i32)
    (local.set $cnt (global.get $br_cnt))
    (if (i32.eqz (local.get $cnt))
      (then
        (local.set $buf (i32.load8_u (i32.add (i32.const 4096) (global.get $br_pos))))
        (global.set $br_pos (i32.add (global.get $br_pos) (i32.const 1)))
        (local.set $cnt (i32.const 8))
      )
      (else
        (local.set $buf (global.get $br_buf))
      ))
    (local.set $b (i32.and (local.get $buf) (i32.const 1)))
    (global.set $br_buf (i32.shr_u (local.get $buf) (i32.const 1)))
    (global.set $br_cnt (i32.sub (local.get $cnt) (i32.const 1)))
    (local.get $b))

  ;; Decode PNG from INPUT_BUF (217088) + $base_off -> RGBA_BUF (151552)
  (func $decode_png (param $base_off i32) (param $byte_len i32) (param $expected_w i32) (param $expected_h i32) (result i32)
    (local $src i32) (local $cursor i32) (local $end i32)
    (local $idat_len i32) (local $width i32) (local $height i32)
    (local $seen_ihdr i32) (local $seen_iend i32)
    (local $chunk_len i32) (local $type i32) (local $data_off i32)
    (local $k i32) (local $cmf i32) (local $flg i32)
    (local $z_end i32) (local $out_pos i32) (local $expected_raw i32)
    (local $bfinal i32) (local $btype i32) (local $pos i32) (local $len i32) (local $nlen i32)
    (local $v i32) (local $b i32) (local $sym i32)
    (local $lc i32) (local $length i32) (local $le i32)
    (local $dc i32) (local $dist i32) (local $de i32)
    (local $stride i32) (local $y i32) (local $x i32)
    (local $raw_row i32) (local $filter_type i32) (local $out_row i32) (local $prev_row i32)
    (local $pa i32) (local $pb i32) (local $pc i32)

    (if (i32.lt_u (local.get $byte_len) (i32.const 33)) (then (return (i32.const -1))))
    (local.set $src (i32.add (i32.const 217088) (local.get $base_off)))
    ;; Verify 8-byte PNG signature: 89 50 4e 47 0d 0a 1a 0a
    (if (i32.or
          (i32.ne (call $read_u32_be (local.get $src)) (i32.const 0x89504e47))
          (i32.ne (call $read_u32_be (i32.add (local.get $src) (i32.const 4))) (i32.const 0x0d0a1a0a)))
      (then (return (i32.const -2))))

    (local.set $cursor (i32.add (local.get $src) (i32.const 8)))
    (local.set $end (i32.add (local.get $src) (local.get $byte_len)))
    (local.set $idat_len (i32.const 0))
    (local.set $width (i32.const 0))
    (local.set $height (i32.const 0))
    (local.set $seen_ihdr (i32.const 0))
    (local.set $seen_iend (i32.const 0))

    (block $chk_done
      (loop $chk_loop
        (br_if $chk_done (i32.gt_u (i32.add (local.get $cursor) (i32.const 12)) (local.get $end)))
        (local.set $chunk_len (call $read_u32_be (local.get $cursor)))
        (local.set $type (call $read_u32_be (i32.add (local.get $cursor) (i32.const 4))))
        (local.set $data_off (i32.add (local.get $cursor) (i32.const 8)))
        (if (i32.gt_u (i32.add (i32.add (local.get $data_off) (local.get $chunk_len)) (i32.const 4)) (local.get $end))
          (then (return (i32.const -3))))

        (if (i32.ne
              (call $calc_crc32 (i32.add (local.get $cursor) (i32.const 4)) (i32.add (i32.const 4) (local.get $chunk_len)))
              (call $read_u32_be (i32.add (local.get $data_off) (local.get $chunk_len))))
          (then (return (i32.const -4))))

        (if (i32.eq (local.get $type) (i32.const 0x49484452))
          (then
            (if (i32.ne (local.get $chunk_len) (i32.const 13)) (then (return (i32.const -5))))
            (local.set $width (call $read_u32_be (local.get $data_off)))
            (local.set $height (call $read_u32_be (i32.add (local.get $data_off) (i32.const 4))))
            (if (i32.or
                  (i32.or (i32.ne (local.get $width) (local.get $expected_w))
                          (i32.ne (local.get $height) (local.get $expected_h)))
                  (i32.or (i32.ne (i32.load8_u offset=8 (local.get $data_off)) (i32.const 8))
                          (i32.ne (i32.load8_u offset=9 (local.get $data_off)) (i32.const 6))))
              (then (return (i32.const -6))))
            (local.set $seen_ihdr (i32.const 1))
          )
          (else
            (if (i32.eq (local.get $type) (i32.const 0x49444154))
              (then
                (if (i32.gt_u (i32.add (local.get $idat_len) (local.get $chunk_len)) (i32.const 73728))
                  (then (return (i32.const -7))))
                (local.set $k (i32.const 0))
                (block $cp_done
                  (loop $cp_loop
                    (br_if $cp_done (i32.ge_u (local.get $k) (local.get $chunk_len)))
                    (i32.store8 (i32.add (i32.const 4096) (i32.add (local.get $idat_len) (local.get $k)))
                      (i32.load8_u (i32.add (local.get $data_off) (local.get $k))))
                    (local.set $k (i32.add (local.get $k) (i32.const 1)))
                    (br $cp_loop)
                  ))
                (local.set $idat_len (i32.add (local.get $idat_len) (local.get $chunk_len)))
              )
              (else
                (if (i32.eq (local.get $type) (i32.const 0x49454e44))
                  (then
                    (local.set $seen_iend (i32.const 1))
                    (br $chk_done)
                  ))))))

        (local.set $cursor (i32.add (i32.add (local.get $data_off) (local.get $chunk_len)) (i32.const 4)))
        (br $chk_loop)
      ))

    (if (i32.or (i32.or (i32.eqz (local.get $seen_ihdr)) (i32.eqz (local.get $seen_iend)))
                (i32.lt_u (local.get $idat_len) (i32.const 6)))
      (then (return (i32.const -8))))

    (local.set $cmf (i32.load8_u (i32.const 4096)))
    (local.set $flg (i32.load8_u (i32.const 4097)))
    (if (i32.or (i32.ne (i32.and (local.get $cmf) (i32.const 0x0f)) (i32.const 8))
                (i32.ne (i32.rem_u (i32.add (i32.shl (local.get $cmf) (i32.const 8)) (local.get $flg)) (i32.const 31)) (i32.const 0)))
      (then (return (i32.const -9))))

    ;; Inflate zlib stream from IDAT_BUF[2 .. idat_len-4] -> INFLATE_BUF (77824)
    (global.set $br_pos (i32.const 2))
    (global.set $br_buf (i32.const 0))
    (global.set $br_cnt (i32.const 0))
    (local.set $z_end (i32.sub (local.get $idat_len) (i32.const 4)))
    (local.set $out_pos (i32.const 0))
    (local.set $expected_raw (i32.mul (local.get $height) (i32.add (i32.const 1) (i32.shl (local.get $width) (i32.const 2)))))
    (local.set $bfinal (i32.const 0))

    (block $inf_done
      (loop $inf_loop
        (br_if $inf_done (local.get $bfinal))
        (local.set $bfinal (call $read_bits (i32.const 1)))
        (local.set $btype (call $read_bits (i32.const 2)))

        (if (i32.eq (local.get $btype) (i32.const 0))
          (then
            ;; Stored block
            (local.set $pos (i32.sub (global.get $br_pos) (i32.shr_u (global.get $br_cnt) (i32.const 3))))
            (global.set $br_buf (i32.const 0))
            (global.set $br_cnt (i32.const 0))
            (if (i32.gt_u (i32.add (local.get $pos) (i32.const 4)) (local.get $z_end)) (then (return (i32.const -10))))
            (local.set $len (i32.load16_u (i32.add (i32.const 4096) (local.get $pos))))
            (local.set $nlen (i32.load16_u (i32.add (i32.const 4098) (local.get $pos))))
            (local.set $pos (i32.add (local.get $pos) (i32.const 4)))
            (if (i32.ne (i32.and (i32.xor (local.get $len) (local.get $nlen)) (i32.const 0xffff)) (i32.const 0xffff))
              (then (return (i32.const -11))))
            (if (i32.or (i32.gt_u (i32.add (local.get $pos) (local.get $len)) (local.get $z_end))
                        (i32.gt_u (i32.add (local.get $out_pos) (local.get $len)) (i32.const 73728)))
              (then (return (i32.const -12))))
            (local.set $k (i32.const 0))
            (block $st_done
              (loop $st_loop
                (br_if $st_done (i32.ge_u (local.get $k) (local.get $len)))
                (i32.store8 (i32.add (i32.const 77824) (local.get $out_pos))
                  (i32.load8_u (i32.add (i32.const 4096) (local.get $pos))))
                (local.set $out_pos (i32.add (local.get $out_pos) (i32.const 1)))
                (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
                (local.set $k (i32.add (local.get $k) (i32.const 1)))
                (br $st_loop)
              ))
            (global.set $br_pos (local.get $pos))
          )
          (else
            (if (i32.eq (local.get $btype) (i32.const 1))
              (then
                ;; Fixed-Huffman block
                (block $fh_done
                  (loop $fh_loop
                    (local.set $v (i32.const 0))
                    (local.set $b (i32.const 0))
                    (loop $l_7b
                      (local.set $v (i32.or (i32.shl (local.get $v) (i32.const 1)) (call $read_bit)))
                      (local.set $b (i32.add (local.get $b) (i32.const 1)))
                      (br_if $l_7b (i32.lt_u (local.get $b) (i32.const 7)))
                    )
                    (if (i32.le_u (local.get $v) (i32.const 23))
                      (then (local.set $sym (i32.add (i32.const 256) (local.get $v))))
                      (else
                        (local.set $v (i32.or (i32.shl (local.get $v) (i32.const 1)) (call $read_bit)))
                        (if (i32.le_u (local.get $v) (i32.const 191))
                          (then (local.set $sym (i32.sub (local.get $v) (i32.const 48))))
                          (else
                            (if (i32.le_u (local.get $v) (i32.const 199))
                              (then (local.set $sym (i32.add (i32.const 280) (i32.sub (local.get $v) (i32.const 192)))))
                              (else
                                (local.set $v (i32.or (i32.shl (local.get $v) (i32.const 1)) (call $read_bit)))
                                (local.set $sym (i32.add (i32.const 144) (i32.sub (local.get $v) (i32.const 400))))
                              ))))))

                    (if (i32.lt_u (local.get $sym) (i32.const 256))
                      (then
                        (i32.store8 (i32.add (i32.const 77824) (local.get $out_pos)) (local.get $sym))
                        (local.set $out_pos (i32.add (local.get $out_pos) (i32.const 1)))
                      )
                      (else
                        (br_if $fh_done (i32.eq (local.get $sym) (i32.const 256)))
                        (local.set $lc (i32.sub (local.get $sym) (i32.const 257)))
                        (local.set $length (i32.load16_u (i32.add (i32.const 1024) (i32.shl (local.get $lc) (i32.const 1)))))
                        (local.set $le (i32.load8_u (i32.add (i32.const 1088) (local.get $lc))))
                        (if (i32.gt_u (local.get $le) (i32.const 0))
                          (then (local.set $length (i32.add (local.get $length) (call $read_bits (local.get $le))))))

                        (local.set $dc (i32.const 0))
                        (local.set $b (i32.const 0))
                        (loop $l_5b
                          (local.set $dc (i32.or (i32.shl (local.get $dc) (i32.const 1)) (call $read_bit)))
                          (local.set $b (i32.add (local.get $b) (i32.const 1)))
                          (br_if $l_5b (i32.lt_u (local.get $b) (i32.const 5)))
                        )
                        (local.set $dist (i32.load16_u (i32.add (i32.const 1120) (i32.shl (local.get $dc) (i32.const 1)))))
                        (local.set $de (i32.load8_u (i32.add (i32.const 1184) (local.get $dc))))
                        (if (i32.gt_u (local.get $de) (i32.const 0))
                          (then (local.set $dist (i32.add (local.get $dist) (call $read_bits (local.get $de))))))

                        (local.set $k (i32.const 0))
                        (block $lz_done
                          (loop $lz_cp
                            (br_if $lz_done (i32.ge_u (local.get $k) (local.get $length)))
                            (i32.store8 (i32.add (i32.const 77824) (local.get $out_pos))
                              (i32.load8_u (i32.add (i32.const 77824) (i32.sub (local.get $out_pos) (local.get $dist)))))
                            (local.set $out_pos (i32.add (local.get $out_pos) (i32.const 1)))
                            (local.set $k (i32.add (local.get $k) (i32.const 1)))
                            (br $lz_cp)
                          ))
                      ))
                    (br $fh_loop)
                  ))
              )
              (else
                (return (i32.const -13))
              ))))
        (br $inf_loop)
      ))

    (if (i32.ne (local.get $out_pos) (local.get $expected_raw)) (then (return (i32.const -14))))
    (if (i32.ne (call $calc_adler32 (i32.const 77824) (local.get $out_pos))
                (call $read_u32_be (i32.add (i32.const 4096) (i32.sub (local.get $idat_len) (i32.const 4)))))
      (then (return (i32.const -15))))

    ;; PNG scanline unfiltering -> RGBA_BUF (151552)
    (local.set $stride (i32.shl (local.get $width) (i32.const 2)))
    (local.set $y (i32.const 0))
    (block $uf_done
      (loop $uf_y
        (br_if $uf_done (i32.ge_u (local.get $y) (local.get $height)))
        (local.set $raw_row (i32.mul (local.get $y) (i32.add (i32.const 1) (local.get $stride))))
        (local.set $filter_type (i32.load8_u (i32.add (i32.const 77824) (local.get $raw_row))))
        (local.set $out_row (i32.mul (local.get $y) (local.get $stride)))
        (local.set $prev_row (i32.mul (i32.sub (local.get $y) (i32.const 1)) (local.get $stride)))
        (local.set $x (i32.const 0))

        (if (i32.eq (local.get $filter_type) (i32.const 0))
          (then
            (block $f0_done
              (loop $f0
                (br_if $f0_done (i32.ge_u (local.get $x) (local.get $stride)))
                (i32.store8 (i32.add (i32.const 151552) (i32.add (local.get $out_row) (local.get $x)))
                  (i32.load8_u (i32.add (i32.const 77825) (i32.add (local.get $raw_row) (local.get $x)))))
                (local.set $x (i32.add (local.get $x) (i32.const 1)))
                (br $f0)
              ))
          )
          (else
            (if (i32.eq (local.get $filter_type) (i32.const 1))
              (then
                (block $f1_done
                  (loop $f1
                    (br_if $f1_done (i32.ge_u (local.get $x) (local.get $stride)))
                    (if (i32.ge_u (local.get $x) (i32.const 4))
                      (then (local.set $pa (i32.load8_u (i32.add (i32.const 151552) (i32.sub (i32.add (local.get $out_row) (local.get $x)) (i32.const 4))))))
                      (else (local.set $pa (i32.const 0))))
                    (i32.store8 (i32.add (i32.const 151552) (i32.add (local.get $out_row) (local.get $x)))
                      (i32.add (i32.load8_u (i32.add (i32.const 77825) (i32.add (local.get $raw_row) (local.get $x)))) (local.get $pa)))
                    (local.set $x (i32.add (local.get $x) (i32.const 1)))
                    (br $f1)
                  ))
              )
              (else
                (if (i32.eq (local.get $filter_type) (i32.const 2))
                  (then
                    (block $f2_done
                      (loop $f2
                        (br_if $f2_done (i32.ge_u (local.get $x) (local.get $stride)))
                        (if (i32.gt_u (local.get $y) (i32.const 0))
                          (then (local.set $pb (i32.load8_u (i32.add (i32.const 151552) (i32.add (local.get $prev_row) (local.get $x))))))
                          (else (local.set $pb (i32.const 0))))
                        (i32.store8 (i32.add (i32.const 151552) (i32.add (local.get $out_row) (local.get $x)))
                          (i32.add (i32.load8_u (i32.add (i32.const 77825) (i32.add (local.get $raw_row) (local.get $x)))) (local.get $pb)))
                        (local.set $x (i32.add (local.get $x) (i32.const 1)))
                        (br $f2)
                      ))
                  )
                  (else
                    (if (i32.eq (local.get $filter_type) (i32.const 3))
                      (then
                        (block $f3_done
                          (loop $f3
                            (br_if $f3_done (i32.ge_u (local.get $x) (local.get $stride)))
                            (if (i32.ge_u (local.get $x) (i32.const 4))
                              (then (local.set $pa (i32.load8_u (i32.add (i32.const 151552) (i32.sub (i32.add (local.get $out_row) (local.get $x)) (i32.const 4))))))
                              (else (local.set $pa (i32.const 0))))
                            (if (i32.gt_u (local.get $y) (i32.const 0))
                              (then (local.set $pb (i32.load8_u (i32.add (i32.const 151552) (i32.add (local.get $prev_row) (local.get $x))))))
                              (else (local.set $pb (i32.const 0))))
                            (i32.store8 (i32.add (i32.const 151552) (i32.add (local.get $out_row) (local.get $x)))
                              (i32.add
                                (i32.load8_u (i32.add (i32.const 77825) (i32.add (local.get $raw_row) (local.get $x))))
                                (i32.shr_u (i32.add (local.get $pa) (local.get $pb)) (i32.const 1))))
                            (local.set $x (i32.add (local.get $x) (i32.const 1)))
                            (br $f3)
                          ))
                      )
                      (else
                        (if (i32.eq (local.get $filter_type) (i32.const 4))
                          (then
                            (block $f4_done
                              (loop $f4
                                (br_if $f4_done (i32.ge_u (local.get $x) (local.get $stride)))
                                (if (i32.ge_u (local.get $x) (i32.const 4))
                                  (then (local.set $pa (i32.load8_u (i32.add (i32.const 151552) (i32.sub (i32.add (local.get $out_row) (local.get $x)) (i32.const 4))))))
                                  (else (local.set $pa (i32.const 0))))
                                (if (i32.gt_u (local.get $y) (i32.const 0))
                                  (then (local.set $pb (i32.load8_u (i32.add (i32.const 151552) (i32.add (local.get $prev_row) (local.get $x))))))
                                  (else (local.set $pb (i32.const 0))))
                                (if (i32.and (i32.ge_u (local.get $x) (i32.const 4)) (i32.gt_u (local.get $y) (i32.const 0)))
                                  (then (local.set $pc (i32.load8_u (i32.add (i32.const 151552) (i32.sub (i32.add (local.get $prev_row) (local.get $x)) (i32.const 4))))))
                                  (else (local.set $pc (i32.const 0))))
                                (i32.store8 (i32.add (i32.const 151552) (i32.add (local.get $out_row) (local.get $x)))
                                  (i32.add
                                    (i32.load8_u (i32.add (i32.const 77825) (i32.add (local.get $raw_row) (local.get $x))))
                                    (call $paeth_predictor (local.get $pa) (local.get $pb) (local.get $pc))))
                                (local.set $x (i32.add (local.get $x) (i32.const 1)))
                                (br $f4)
                              ))
                          )
                          (else
                            (return (i32.const -16))
                          ))))))))))

        (local.set $y (i32.add (local.get $y) (i32.const 1)))
        (br $uf_y)
      ))
    (i32.const 0))

  ;; Decode QOI from INPUT_BUF (217088) + $base_off -> RGBA_BUF (151552)
  (func $decode_qoi (param $base_off i32) (param $byte_len i32) (param $expected_w i32) (param $expected_h i32) (result i32)
    (local $src i32) (local $width i32) (local $height i32) (local $i i32)
    (local $r i32) (local $g i32) (local $b i32) (local $a i32)
    (local $run i32) (local $p i32) (local $end i32) (local $pixel_count i32)
    (local $b1 i32) (local $b2 i32) (local $tag i32) (local $vg i32) (local $idx i32) (local $off i32)

    (if (i32.lt_u (local.get $byte_len) (i32.const 22)) (then (return (i32.const -1))))
    (local.set $src (i32.add (i32.const 217088) (local.get $base_off)))
    (if (i32.ne (call $read_u32_be (local.get $src)) (i32.const 0x716f6966))
      (then (return (i32.const -2))))
    (local.set $width (call $read_u32_be (i32.add (local.get $src) (i32.const 4))))
    (local.set $height (call $read_u32_be (i32.add (local.get $src) (i32.const 8))))
    (if (i32.or (i32.ne (local.get $width) (local.get $expected_w))
                (i32.ne (local.get $height) (local.get $expected_h)))
      (then (return (i32.const -3))))

    ;; Zero QOI running index (2064..2319 = 64 u32s)
    (local.set $i (i32.const 0))
    (loop $l_z
      (i32.store (i32.add (i32.const 2064) (i32.shl (local.get $i) (i32.const 2))) (i32.const 0))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $l_z (i32.lt_u (local.get $i) (i32.const 64)))
    )

    (local.set $r (i32.const 0))
    (local.set $g (i32.const 0))
    (local.set $b (i32.const 0))
    (local.set $a (i32.const 255))
    (local.set $run (i32.const 0))
    (local.set $p (i32.add (local.get $src) (i32.const 14)))
    (local.set $end (i32.sub (i32.add (local.get $src) (local.get $byte_len)) (i32.const 8)))
    (local.set $pixel_count (i32.mul (local.get $width) (local.get $height)))

    (local.set $i (i32.const 0))
    (block $done
      (loop $loop
        (br_if $done (i32.ge_u (local.get $i) (local.get $pixel_count)))
        (if (i32.gt_u (local.get $run) (i32.const 0))
          (then (local.set $run (i32.sub (local.get $run) (i32.const 1))))
          (else
            (if (i32.lt_u (local.get $p) (local.get $end))
              (then
                (local.set $b1 (i32.load8_u (local.get $p)))
                (local.set $p (i32.add (local.get $p) (i32.const 1)))
                (if (i32.eq (local.get $b1) (i32.const 0xfe))
                  (then
                    (local.set $r (i32.load8_u offset=0 (local.get $p)))
                    (local.set $g (i32.load8_u offset=1 (local.get $p)))
                    (local.set $b (i32.load8_u offset=2 (local.get $p)))
                    (local.set $p (i32.add (local.get $p) (i32.const 3)))
                  )
                  (else
                    (if (i32.eq (local.get $b1) (i32.const 0xff))
                      (then
                        (local.set $r (i32.load8_u offset=0 (local.get $p)))
                        (local.set $g (i32.load8_u offset=1 (local.get $p)))
                        (local.set $b (i32.load8_u offset=2 (local.get $p)))
                        (local.set $a (i32.load8_u offset=3 (local.get $p)))
                        (local.set $p (i32.add (local.get $p) (i32.const 4)))
                      )
                      (else
                        (local.set $tag (i32.and (local.get $b1) (i32.const 0xc0)))
                        (if (i32.eqz (local.get $tag))
                          (then
                            (local.set $r (i32.load8_u (i32.add (i32.const 2064) (local.get $b1))))
                            (local.set $g (i32.load8_u (i32.add (i32.const 2128) (local.get $b1))))
                            (local.set $b (i32.load8_u (i32.add (i32.const 2192) (local.get $b1))))
                            (local.set $a (i32.load8_u (i32.add (i32.const 2256) (local.get $b1))))
                          )
                          (else
                            (if (i32.eq (local.get $tag) (i32.const 0x40))
                              (then
                                (local.set $r (i32.and (i32.sub (i32.add (local.get $r) (i32.and (i32.shr_u (local.get $b1) (i32.const 4)) (i32.const 3))) (i32.const 2)) (i32.const 0xff)))
                                (local.set $g (i32.and (i32.sub (i32.add (local.get $g) (i32.and (i32.shr_u (local.get $b1) (i32.const 2)) (i32.const 3))) (i32.const 2)) (i32.const 0xff)))
                                (local.set $b (i32.and (i32.sub (i32.add (local.get $b) (i32.and (local.get $b1) (i32.const 3))) (i32.const 2)) (i32.const 0xff)))
                              )
                              (else
                                (if (i32.eq (local.get $tag) (i32.const 0x80))
                                  (then
                                    (local.set $b2 (i32.load8_u (local.get $p)))
                                    (local.set $p (i32.add (local.get $p) (i32.const 1)))
                                    (local.set $vg (i32.sub (i32.and (local.get $b1) (i32.const 0x3f)) (i32.const 32)))
                                    (local.set $r (i32.and (i32.add (i32.sub (i32.add (local.get $r) (local.get $vg)) (i32.const 8)) (i32.and (i32.shr_u (local.get $b2) (i32.const 4)) (i32.const 0x0f))) (i32.const 0xff)))
                                    (local.set $g (i32.and (i32.add (local.get $g) (local.get $vg)) (i32.const 0xff)))
                                    (local.set $b (i32.and (i32.add (i32.sub (i32.add (local.get $b) (local.get $vg)) (i32.const 8)) (i32.and (local.get $b2) (i32.const 0x0f))) (i32.const 0xff)))
                                  )
                                  (else
                                    (local.set $run (i32.and (local.get $b1) (i32.const 0x3f)))
                                  ))))))))))

                (local.set $idx
                  (i32.and
                    (i32.add
                      (i32.add (i32.mul (local.get $r) (i32.const 3)) (i32.mul (local.get $g) (i32.const 5)))
                      (i32.add (i32.mul (local.get $b) (i32.const 7)) (i32.mul (local.get $a) (i32.const 11))))
                    (i32.const 63)))
                (i32.store8 (i32.add (i32.const 2064) (local.get $idx)) (local.get $r))
                (i32.store8 (i32.add (i32.const 2128) (local.get $idx)) (local.get $g))
                (i32.store8 (i32.add (i32.const 2192) (local.get $idx)) (local.get $b))
                (i32.store8 (i32.add (i32.const 2256) (local.get $idx)) (local.get $a))
              ))))

        (local.set $off (i32.add (i32.const 151552) (i32.shl (local.get $i) (i32.const 2))))
        (i32.store8 offset=0 (local.get $off) (local.get $r))
        (i32.store8 offset=1 (local.get $off) (local.get $g))
        (i32.store8 offset=2 (local.get $off) (local.get $b))
        (i32.store8 offset=3 (local.get $off) (local.get $a))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $loop)
      ))
    (i32.const 0))

  ;; Separable Q12 integer 2D 8x8 IDCT: jblk_block (2336) -> idct_tmp (2592) -> $out_plane
  (func $idct8x8_to_plane (param $out_plane i32)
    (local $y i32) (local $x i32) (local $u i32) (local $r_off i32) (local $sum i32)

    ;; Row pass: block -> idct_tmp
    (local.set $y (i32.const 0))
    (loop $l_ry
      (local.set $r_off (i32.shl (local.get $y) (i32.const 3)))
      (local.set $x (i32.const 0))
      (loop $l_rx
        (local.set $sum (i32.const 0))
        (local.set $u (i32.const 0))
        (loop $l_ru
          (local.set $sum
            (i32.add (local.get $sum)
              (i32.mul
                (i32.load (i32.add (i32.const 2336) (i32.shl (i32.add (local.get $r_off) (local.get $u)) (i32.const 2))))
                (i32.load (i32.add (i32.const 1280) (i32.shl (i32.add (i32.shl (local.get $u) (i32.const 3)) (local.get $x)) (i32.const 2)))))))
          (local.set $u (i32.add (local.get $u) (i32.const 1)))
          (br_if $l_ru (i32.lt_u (local.get $u) (i32.const 8)))
        )
        (i32.store (i32.add (i32.const 2592) (i32.shl (i32.add (local.get $r_off) (local.get $x)) (i32.const 2)))
          (i32.shr_s (i32.add (local.get $sum) (i32.const 2048)) (i32.const 12)))
        (local.set $x (i32.add (local.get $x) (i32.const 1)))
        (br_if $l_rx (i32.lt_u (local.get $x) (i32.const 8)))
      )
      (local.set $y (i32.add (local.get $y) (i32.const 1)))
      (br_if $l_ry (i32.lt_u (local.get $y) (i32.const 8)))
    )

    ;; Column pass: idct_tmp -> out_plane
    (local.set $x (i32.const 0))
    (loop $l_cx
      (local.set $y (i32.const 0))
      (loop $l_cy
        (local.set $sum (i32.const 0))
        (local.set $u (i32.const 0))
        (loop $l_cv
          (local.set $sum
            (i32.add (local.get $sum)
              (i32.mul
                (i32.load (i32.add (i32.const 2592) (i32.shl (i32.add (i32.shl (local.get $u) (i32.const 3)) (local.get $x)) (i32.const 2))))
                (i32.load (i32.add (i32.const 1280) (i32.shl (i32.add (i32.shl (local.get $u) (i32.const 3)) (local.get $y)) (i32.const 2)))))))
          (local.set $u (i32.add (local.get $u) (i32.const 1)))
          (br_if $l_cv (i32.lt_u (local.get $u) (i32.const 8)))
        )
        (i32.store8 (i32.add (local.get $out_plane) (i32.add (i32.shl (local.get $y) (i32.const 3)) (local.get $x)))
          (call $clamp255 (i32.add (i32.shr_s (i32.add (local.get $sum) (i32.const 2048)) (i32.const 12)) (i32.const 128))))
        (local.set $y (i32.add (local.get $y) (i32.const 1)))
        (br_if $l_cy (i32.lt_u (local.get $y) (i32.const 8)))
      )
      (local.set $x (i32.add (local.get $x) (i32.const 1)))
      (br_if $l_cx (i32.lt_u (local.get $x) (i32.const 8)))
    ))

  ;; Decode JBLK from INPUT_BUF (217088) + $base_off -> RGBA_BUF (151552)
  (func $decode_jblk (param $base_off i32) (param $byte_len i32) (param $expected_w i32) (param $expected_h i32) (result i32)
    (local $src i32) (local $width i32) (local $height i32)
    (local $qt_y i32) (local $qt_c i32) (local $qt i32)
    (local $pos i32) (local $end i32) (local $bw i32) (local $bh i32)
    (local $by i32) (local $bx i32) (local $p i32) (local $i i32)
    (local $dc_delta i32) (local $dc_val i32)
    (local $k i32) (local $tag i32) (local $run i32) (local $vlen i32)
    (local $coeff i32) (local $idx i32)
    (local $y i32) (local $x i32) (local $dst_row i32) (local $p_row i32)
    (local $yv i32) (local $cb i32) (local $cr i32) (local $o i32)

    (if (i32.lt_u (local.get $byte_len) (i32.const 136)) (then (return (i32.const -1))))
    (local.set $src (i32.add (i32.const 217088) (local.get $base_off)))
    (if (i32.ne (call $read_u32_be (local.get $src)) (i32.const 0x4a424c4b))
      (then (return (i32.const -2))))
    (local.set $width (i32.load16_u offset=4 (local.get $src)))
    (local.set $height (i32.load16_u offset=6 (local.get $src)))
    (if (i32.or (i32.ne (local.get $width) (local.get $expected_w))
                (i32.ne (local.get $height) (local.get $expected_h)))
      (then (return (i32.const -3))))

    (local.set $qt_y (i32.add (local.get $src) (i32.const 8)))
    (local.set $qt_c (i32.add (local.get $src) (i32.const 72)))
    (local.set $pos (i32.add (local.get $src) (i32.const 136)))
    (local.set $end (i32.add (local.get $src) (local.get $byte_len)))
    (local.set $bw (i32.shr_u (local.get $width) (i32.const 3)))
    (local.set $bh (i32.shr_u (local.get $height) (i32.const 3)))

    ;; Reset prev_dc[0..2] at 2320
    (i32.store (i32.const 2320) (i32.const 0))
    (i32.store (i32.const 2324) (i32.const 0))
    (i32.store (i32.const 2328) (i32.const 0))

    (local.set $by (i32.const 0))
    (block $by_done
      (loop $by_loop
        (br_if $by_done (i32.ge_u (local.get $by) (local.get $bh)))
        (local.set $bx (i32.const 0))
        (block $bx_done
          (loop $bx_loop
            (br_if $bx_done (i32.ge_u (local.get $bx) (local.get $bw)))

            (local.set $p (i32.const 0))
            (loop $l_plane
              ;; Zero jblk_block (2336, 64 i32s)
              (local.set $i (i32.const 0))
              (loop $l_zb
                (i32.store (i32.add (i32.const 2336) (i32.shl (local.get $i) (i32.const 2))) (i32.const 0))
                (local.set $i (i32.add (local.get $i) (i32.const 1)))
                (br_if $l_zb (i32.lt_u (local.get $i) (i32.const 64)))
              )

              (if (i32.gt_u (i32.add (local.get $pos) (i32.const 2)) (local.get $end))
                (then (return (i32.const -4))))
              (local.set $dc_delta (i32.load16_s (local.get $pos)))
              (local.set $pos (i32.add (local.get $pos) (i32.const 2)))

              (local.set $dc_val
                (i32.add (i32.load (i32.add (i32.const 2320) (i32.shl (local.get $p) (i32.const 2)))) (local.get $dc_delta)))
              (i32.store (i32.add (i32.const 2320) (i32.shl (local.get $p) (i32.const 2))) (local.get $dc_val))
              (local.set $qt (select (local.get $qt_y) (local.get $qt_c) (i32.eqz (local.get $p))))
              (i32.store (i32.const 2336) (i32.mul (local.get $dc_val) (i32.load8_u (local.get $qt))))

              (local.set $k (i32.const 1))
              (block $ac_done
                (loop $ac_loop
                  (br_if $ac_done (i32.ge_u (local.get $k) (i32.const 64)))
                  (if (i32.ge_u (local.get $pos) (local.get $end)) (then (return (i32.const -5))))
                  (local.set $tag (i32.load8_u (local.get $pos)))
                  (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
                  (br_if $ac_done (i32.eqz (local.get $tag)))
                  (if (i32.eq (local.get $tag) (i32.const 0xf0))
                    (then
                      (local.set $k (i32.add (local.get $k) (i32.const 16)))
                      (br $ac_loop)
                    ))
                  (local.set $run (i32.and (i32.shr_u (local.get $tag) (i32.const 4)) (i32.const 0x0f)))
                  (local.set $vlen (i32.and (local.get $tag) (i32.const 0x0f)))
                  (local.set $k (i32.add (local.get $k) (local.get $run)))
                  (if (i32.ge_u (local.get $k) (i32.const 64)) (then (return (i32.const -6))))
                  (if (i32.eq (local.get $vlen) (i32.const 1))
                    (then
                      (local.set $coeff (i32.load8_s (local.get $pos)))
                      (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
                    )
                    (else
                      (local.set $coeff (i32.load16_s (local.get $pos)))
                      (local.set $pos (i32.add (local.get $pos) (i32.const 2)))
                    ))
                  (local.set $idx (i32.load8_u (i32.add (i32.const 1216) (local.get $k))))
                  (i32.store (i32.add (i32.const 2336) (i32.shl (local.get $idx) (i32.const 2)))
                    (i32.mul (local.get $coeff) (i32.load8_u (i32.add (local.get $qt) (local.get $idx)))))
                  (local.set $k (i32.add (local.get $k) (i32.const 1)))
                  (br $ac_loop)
                ))

              (call $idct8x8_to_plane (i32.add (i32.const 2848) (i32.shl (local.get $p) (i32.const 6))))
              (local.set $p (i32.add (local.get $p) (i32.const 1)))
              (br_if $l_plane (i32.lt_u (local.get $p) (i32.const 3)))
            )

            ;; BT.601 YCbCr -> RGBA block write to RGBA_BUF (151552)
            (local.set $y (i32.const 0))
            (loop $l_yc_y
              (local.set $dst_row
                (i32.shl
                  (i32.add
                    (i32.mul (i32.add (i32.shl (local.get $by) (i32.const 3)) (local.get $y)) (local.get $width))
                    (i32.shl (local.get $bx) (i32.const 3)))
                  (i32.const 2)))
              (local.set $p_row (i32.shl (local.get $y) (i32.const 3)))
              (local.set $x (i32.const 0))
              (loop $l_yc_x
                (local.set $yv (i32.load8_u (i32.add (i32.const 2848) (i32.add (local.get $p_row) (local.get $x)))))
                (local.set $cb (i32.sub (i32.load8_u (i32.add (i32.const 2912) (i32.add (local.get $p_row) (local.get $x)))) (i32.const 128)))
                (local.set $cr (i32.sub (i32.load8_u (i32.add (i32.const 2976) (i32.add (local.get $p_row) (local.get $x)))) (i32.const 128)))
                (local.set $o (i32.add (i32.const 151552) (i32.add (local.get $dst_row) (i32.shl (local.get $x) (i32.const 2)))))
                (i32.store8 offset=0 (local.get $o)
                  (call $clamp255 (i32.add (local.get $yv) (i32.shr_s (i32.add (i32.mul (i32.const 1436) (local.get $cr)) (i32.const 512)) (i32.const 10)))))
                (i32.store8 offset=1 (local.get $o)
                  (call $clamp255 (i32.sub (local.get $yv)
                    (i32.shr_s
                      (i32.add (i32.add (i32.mul (i32.const 352) (local.get $cb)) (i32.mul (i32.const 731) (local.get $cr))) (i32.const 512))
                      (i32.const 10)))))
                (i32.store8 offset=2 (local.get $o)
                  (call $clamp255 (i32.add (local.get $yv) (i32.shr_s (i32.add (i32.mul (i32.const 1815) (local.get $cb)) (i32.const 512)) (i32.const 10)))))
                (i32.store8 offset=3 (local.get $o) (i32.const 255))
                (local.set $x (i32.add (local.get $x) (i32.const 1)))
                (br_if $l_yc_x (i32.lt_u (local.get $x) (i32.const 8)))
              )
              (local.set $y (i32.add (local.get $y) (i32.const 1)))
              (br_if $l_yc_y (i32.lt_u (local.get $y) (i32.const 8)))
            )

            (local.set $bx (i32.add (local.get $bx) (i32.const 1)))
            (br $bx_loop)
          ))
        (local.set $by (i32.add (local.get $by) (i32.const 1)))
        (br $by_loop)
      ))
    (i32.const 0))

  (func (export "image_decode_batch") (param $input_len i32) (result i32)
    (local $count i32) (local $images_decoded i32) (local $total_pixels i32) (local $rgba_hash i32)
    (local $i i32) (local $base i32)
    (local $format_id i32) (local $offset i32) (local $byte_len i32) (local $width i32) (local $height i32)
    (local $rgba_bytes i32) (local $status i32) (local $k i32)

    (i32.store (i32.const 2048) (i32.const 0))
    (i32.store (i32.const 2052) (i32.const 0))
    (i32.store (i32.const 2056) (i32.const 0))
    (i32.store (i32.const 2060) (i32.const 0))

    (if (i32.or (i32.lt_u (local.get $input_len) (i32.const 8))
                (i32.gt_u (local.get $input_len) (i32.const 2097152)))
      (then (return (i32.const 0))))
    (if (i32.ne (i32.load (i32.const 217088)) (i32.const 0x31474d49))
      (then (return (i32.const 0))))
    (local.set $count (i32.load (i32.const 217092)))
    (if (i32.gt_u (i32.add (i32.const 8) (i32.mul (local.get $count) (i32.const 20))) (local.get $input_len))
      (then (return (i32.const 0))))

    (local.set $images_decoded (i32.const 0))
    (local.set $total_pixels (i32.const 0))
    (local.set $rgba_hash (i32.const 0x811c9dc5))

    (local.set $i (i32.const 0))
    (block $batch_done
      (loop $batch_loop
        (br_if $batch_done (i32.ge_u (local.get $i) (local.get $count)))
        (local.set $base (i32.add (i32.const 217096) (i32.mul (local.get $i) (i32.const 20))))
        (local.set $format_id (i32.load offset=0 (local.get $base)))
        (local.set $offset    (i32.load offset=4 (local.get $base)))
        (local.set $byte_len  (i32.load offset=8 (local.get $base)))
        (local.set $width     (i32.load offset=12 (local.get $base)))
        (local.set $height    (i32.load offset=16 (local.get $base)))

        (if (i32.gt_u (i32.add (local.get $offset) (local.get $byte_len)) (local.get $input_len))
          (then (return (i32.const 0))))
        (local.set $rgba_bytes (i32.shl (i32.mul (local.get $width) (local.get $height)) (i32.const 2)))
        (if (i32.gt_u (local.get $rgba_bytes) (i32.const 65536))
          (then (return (i32.const 0))))

        (local.set $status (i32.const -1))
        (if (i32.eq (local.get $format_id) (i32.const 1))
          (then (local.set $status (call $decode_png (local.get $offset) (local.get $byte_len) (local.get $width) (local.get $height))))
          (else
            (if (i32.eq (local.get $format_id) (i32.const 2))
              (then (local.set $status (call $decode_qoi (local.get $offset) (local.get $byte_len) (local.get $width) (local.get $height))))
              (else
                (if (i32.eq (local.get $format_id) (i32.const 3))
                  (then (local.set $status (call $decode_jblk (local.get $offset) (local.get $byte_len) (local.get $width) (local.get $height)))))))))

        (if (i32.ne (local.get $status) (i32.const 0)) (then (return (i32.const 0))))

        (local.set $k (i32.const 0))
        (block $h_done
          (loop $h_loop
            (br_if $h_done (i32.ge_u (local.get $k) (local.get $rgba_bytes)))
            (local.set $rgba_hash
              (i32.mul
                (i32.xor (local.get $rgba_hash) (i32.load8_u (i32.add (i32.const 151552) (local.get $k))))
                (i32.const 0x01000193)))
            (local.set $k (i32.add (local.get $k) (i32.const 1)))
            (br $h_loop)
          ))

        (local.set $images_decoded (i32.add (local.get $images_decoded) (i32.const 1)))
        (local.set $total_pixels (i32.add (local.get $total_pixels) (i32.mul (local.get $width) (local.get $height))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $batch_loop)
      ))

    (i32.store (i32.const 2048) (local.get $images_decoded))
    (i32.store (i32.const 2052) (local.get $total_pixels))
    (i32.store (i32.const 2056) (local.get $rgba_hash))
    (local.get $rgba_hash))
)
