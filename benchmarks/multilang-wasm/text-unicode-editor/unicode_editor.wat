;; text.unicode-editor.v1 — Hand-written Track A scalar WAT kernel
;; Deterministic Unicode 15.1 Editor Pipeline: NFD decomposition, CCC reorder,
;; NFC composition, UAX #29 Extended Grapheme Cluster segmentation, full case folding,
;; and multilingual substring search.
;; Bit-identical to benchmarks/multilang-wasm/text-unicode-editor/unicode_editor.c
;;
;; Linear Memory Layout (51 pages = 3,342,336 bytes):
;;   0       .. 911     : CANON_DECOMP (76 x 3 x u32, read-only)
;;   912     .. 1519    : CANON_COMP   (76 x 2 x u32, read-only)
;;   1520    .. 1611    : NEEDLE_0..3  (23 x u32, read-only)
;;   2048    .. 2071    : result_buf   (6 x u32 = 24 bytes)
;;   4096    .. 266239  : input_buf    (65,536 x u32 = 262,144 bytes)
;;   266240  .. 1314815 : nfd_buf      (262,144 x u32 = 1,048,576 bytes)
;;   1314816 .. 1839103 : nfc_buf      (131,072 x u32 = 524,288 bytes)
;;   1839104 .. 2887679 : fold_buf     (262,144 x u32 = 1,048,576 bytes)
;;   2887680 .. 3018751 : gcb_buf      (131,072 x u8)
;;   3018752 .. 3149823 : incb_buf     (131,072 x u8)
;;   3149824 .. 3280895 : ext_pict_buf (131,072 x u8)

(module
  (memory (export "memory") 51)

  ;; CANON_DECOMP @ 0 (76 * 3 u32 = 912 bytes)
  (data (i32.const 0)
    "\c0\00\00\00\41\00\00\00\00\03\00\00\c1\00\00\00\41\00\00\00\01\03\00\00\c2\00\00\00\41\00\00\00"
    "\02\03\00\00\c3\00\00\00\41\00\00\00\03\03\00\00\c4\00\00\00\41\00\00\00\08\03\00\00\c5\00\00\00"
    "\41\00\00\00\0a\03\00\00\c7\00\00\00\43\00\00\00\27\03\00\00\c8\00\00\00\45\00\00\00\00\03\00\00"
    "\c9\00\00\00\45\00\00\00\01\03\00\00\ca\00\00\00\45\00\00\00\02\03\00\00\cb\00\00\00\45\00\00\00"
    "\08\03\00\00\cc\00\00\00\49\00\00\00\00\03\00\00\cd\00\00\00\49\00\00\00\01\03\00\00\ce\00\00\00"
    "\49\00\00\00\02\03\00\00\cf\00\00\00\49\00\00\00\08\03\00\00\d1\00\00\00\4e\00\00\00\03\03\00\00"
    "\d2\00\00\00\4f\00\00\00\00\03\00\00\d3\00\00\00\4f\00\00\00\01\03\00\00\d4\00\00\00\4f\00\00\00"
    "\02\03\00\00\d5\00\00\00\4f\00\00\00\03\03\00\00\d6\00\00\00\4f\00\00\00\08\03\00\00\d9\00\00\00"
    "\55\00\00\00\00\03\00\00\da\00\00\00\55\00\00\00\01\03\00\00\db\00\00\00\55\00\00\00\02\03\00\00"
    "\dc\00\00\00\55\00\00\00\08\03\00\00\dd\00\00\00\59\00\00\00\01\03\00\00\e0\00\00\00\61\00\00\00"
    "\00\03\00\00\e1\00\00\00\61\00\00\00\01\03\00\00\e2\00\00\00\61\00\00\00\02\03\00\00\e3\00\00\00"
    "\61\00\00\00\03\03\00\00\e4\00\00\00\61\00\00\00\08\03\00\00\e5\00\00\00\61\00\00\00\0a\03\00\00"
    "\e7\00\00\00\63\00\00\00\27\03\00\00\e8\00\00\00\65\00\00\00\00\03\00\00\e9\00\00\00\65\00\00\00"
    "\01\03\00\00\ea\00\00\00\65\00\00\00\02\03\00\00\eb\00\00\00\65\00\00\00\08\03\00\00\ec\00\00\00"
    "\69\00\00\00\00\03\00\00\ed\00\00\00\69\00\00\00\01\03\00\00\ee\00\00\00\69\00\00\00\02\03\00\00"
    "\ef\00\00\00\69\00\00\00\08\03\00\00\f1\00\00\00\6e\00\00\00\03\03\00\00\f2\00\00\00\6f\00\00\00"
    "\00\03\00\00\f3\00\00\00\6f\00\00\00\01\03\00\00\f4\00\00\00\6f\00\00\00\02\03\00\00\f5\00\00\00"
    "\6f\00\00\00\03\03\00\00\f6\00\00\00\6f\00\00\00\08\03\00\00\f9\00\00\00\75\00\00\00\00\03\00\00"
    "\fa\00\00\00\75\00\00\00\01\03\00\00\fb\00\00\00\75\00\00\00\02\03\00\00\fc\00\00\00\75\00\00\00"
    "\08\03\00\00\fd\00\00\00\79\00\00\00\01\03\00\00\ff\00\00\00\79\00\00\00\08\03\00\00\1e\01\00\00"
    "\47\00\00\00\06\03\00\00\1f\01\00\00\67\00\00\00\06\03\00\00\30\01\00\00\49\00\00\00\07\03\00\00"
    "\86\03\00\00\91\03\00\00\01\03\00\00\88\03\00\00\95\03\00\00\01\03\00\00\89\03\00\00\97\03\00\00"
    "\01\03\00\00\8a\03\00\00\99\03\00\00\01\03\00\00\8c\03\00\00\9f\03\00\00\01\03\00\00\8e\03\00\00"
    "\a5\03\00\00\01\03\00\00\8f\03\00\00\a9\03\00\00\01\03\00\00\aa\03\00\00\99\03\00\00\08\03\00\00"
    "\ab\03\00\00\a5\03\00\00\08\03\00\00\ac\03\00\00\b1\03\00\00\01\03\00\00\ad\03\00\00\b5\03\00\00"
    "\01\03\00\00\ae\03\00\00\b7\03\00\00\01\03\00\00\af\03\00\00\b9\03\00\00\01\03\00\00\ca\03\00\00"
    "\b9\03\00\00\08\03\00\00\cb\03\00\00\c5\03\00\00\08\03\00\00\cc\03\00\00\bf\03\00\00\01\03\00\00"
    "\cd\03\00\00\c5\03\00\00\01\03\00\00\ce\03\00\00\c9\03\00\00\01\03\00\00\92\1e\00\00\5a\00\00\00"
    "\23\03\00\00\93\1e\00\00\7a\00\00\00\23\03\00\00")
  ;; CANON_COMP @ 912 (76 * 2 u32 = 608 bytes)
  (data (i32.const 912)
    "\00\03\41\00\c0\00\00\00\01\03\41\00\c1\00\00\00\02\03\41\00\c2\00\00\00\03\03\41\00\c3\00\00\00"
    "\08\03\41\00\c4\00\00\00\0a\03\41\00\c5\00\00\00\27\03\43\00\c7\00\00\00\00\03\45\00\c8\00\00\00"
    "\01\03\45\00\c9\00\00\00\02\03\45\00\ca\00\00\00\08\03\45\00\cb\00\00\00\06\03\47\00\1e\01\00\00"
    "\00\03\49\00\cc\00\00\00\01\03\49\00\cd\00\00\00\02\03\49\00\ce\00\00\00\07\03\49\00\30\01\00\00"
    "\08\03\49\00\cf\00\00\00\03\03\4e\00\d1\00\00\00\00\03\4f\00\d2\00\00\00\01\03\4f\00\d3\00\00\00"
    "\02\03\4f\00\d4\00\00\00\03\03\4f\00\d5\00\00\00\08\03\4f\00\d6\00\00\00\00\03\55\00\d9\00\00\00"
    "\01\03\55\00\da\00\00\00\02\03\55\00\db\00\00\00\08\03\55\00\dc\00\00\00\01\03\59\00\dd\00\00\00"
    "\23\03\5a\00\92\1e\00\00\00\03\61\00\e0\00\00\00\01\03\61\00\e1\00\00\00\02\03\61\00\e2\00\00\00"
    "\03\03\61\00\e3\00\00\00\08\03\61\00\e4\00\00\00\0a\03\61\00\e5\00\00\00\27\03\63\00\e7\00\00\00"
    "\00\03\65\00\e8\00\00\00\01\03\65\00\e9\00\00\00\02\03\65\00\ea\00\00\00\08\03\65\00\eb\00\00\00"
    "\06\03\67\00\1f\01\00\00\00\03\69\00\ec\00\00\00\01\03\69\00\ed\00\00\00\02\03\69\00\ee\00\00\00"
    "\08\03\69\00\ef\00\00\00\03\03\6e\00\f1\00\00\00\00\03\6f\00\f2\00\00\00\01\03\6f\00\f3\00\00\00"
    "\02\03\6f\00\f4\00\00\00\03\03\6f\00\f5\00\00\00\08\03\6f\00\f6\00\00\00\00\03\75\00\f9\00\00\00"
    "\01\03\75\00\fa\00\00\00\02\03\75\00\fb\00\00\00\08\03\75\00\fc\00\00\00\01\03\79\00\fd\00\00\00"
    "\08\03\79\00\ff\00\00\00\23\03\7a\00\93\1e\00\00\01\03\91\03\86\03\00\00\01\03\95\03\88\03\00\00"
    "\01\03\97\03\89\03\00\00\01\03\99\03\8a\03\00\00\08\03\99\03\aa\03\00\00\01\03\9f\03\8c\03\00\00"
    "\01\03\a5\03\8e\03\00\00\08\03\a5\03\ab\03\00\00\01\03\a9\03\8f\03\00\00\01\03\b1\03\ac\03\00\00"
    "\01\03\b5\03\ad\03\00\00\01\03\b7\03\ae\03\00\00\01\03\b9\03\af\03\00\00\08\03\b9\03\ca\03\00\00"
    "\01\03\bf\03\cc\03\00\00\01\03\c5\03\cd\03\00\00\08\03\c5\03\cb\03\00\00\01\03\c9\03\ce\03\00\00")
  ;; NEEDLE_0 @ 1520 ("strasse", 7 u32)
  (data (i32.const 1520)
    "\73\00\00\00\74\00\00\00\72\00\00\00\61\00\00\00\73\00\00\00\73\00\00\00\65\00\00\00")
  ;; NEEDLE_1 @ 1548 ("fiancée", 7 u32)
  (data (i32.const 1548)
    "\66\00\00\00\69\00\00\00\61\00\00\00\6e\00\00\00\63\00\00\00\e9\00\00\00\65\00\00\00")
  ;; NEEDLE_2 @ 1576 (Greek needle, 7 u32)
  (data (i32.const 1576)
    "\c3\03\00\00\af\03\00\00\c3\03\00\00\c5\03\00\00\c6\03\00\00\bf\03\00\00\c3\03\00\00")
  ;; NEEDLE_3 @ 1604 (Hangul needle, 2 u32)
  (data (i32.const 1604)
    "\5c\d5\00\00\00\ae\00\00")

  (global $g_hash (mut i32) (i32.const 0))

  (func (export "get_input_ptr") (result i32)
    (i32.const 4096))

  (func (export "get_result_ptr") (result i32)
    (i32.const 2048))

  (func $fnv_mix_u32 (param $h i32) (param $v i32) (result i32)
    (local.set $h (i32.mul (i32.xor (local.get $h) (i32.and (local.get $v) (i32.const 0xff))) (i32.const 0x01000193)))
    (local.set $h (i32.mul (i32.xor (local.get $h) (i32.and (i32.shr_u (local.get $v) (i32.const 8)) (i32.const 0xff))) (i32.const 0x01000193)))
    (local.set $h (i32.mul (i32.xor (local.get $h) (i32.and (i32.shr_u (local.get $v) (i32.const 16)) (i32.const 0xff))) (i32.const 0x01000193)))
    (i32.mul (i32.xor (local.get $h) (i32.and (i32.shr_u (local.get $v) (i32.const 24)) (i32.const 0xff))) (i32.const 0x01000193)))

  (func $get_ccc (param $cp i32) (result i32)
    (if (i32.lt_u (local.get $cp) (i32.const 0x0300)) (then (return (i32.const 0))))
    (if (i32.le_u (local.get $cp) (i32.const 0x036f))
      (then
        (if (i32.le_u (local.get $cp) (i32.const 0x0314)) (then (return (i32.const 230))))
        (if (i32.eq (local.get $cp) (i32.const 0x0315)) (then (return (i32.const 232))))
        (if (i32.le_u (local.get $cp) (i32.const 0x0319)) (then (return (i32.const 220))))
        (if (i32.eq (local.get $cp) (i32.const 0x031a)) (then (return (i32.const 232))))
        (if (i32.eq (local.get $cp) (i32.const 0x031b)) (then (return (i32.const 216))))
        (if (i32.le_u (local.get $cp) (i32.const 0x0320)) (then (return (i32.const 220))))
        (if (i32.le_u (local.get $cp) (i32.const 0x0322)) (then (return (i32.const 202))))
        (if (i32.le_u (local.get $cp) (i32.const 0x0326)) (then (return (i32.const 220))))
        (if (i32.le_u (local.get $cp) (i32.const 0x0328)) (then (return (i32.const 202))))
        (if (i32.le_u (local.get $cp) (i32.const 0x0333)) (then (return (i32.const 220))))
        (if (i32.le_u (local.get $cp) (i32.const 0x0338)) (then (return (i32.const 1))))
        (if (i32.le_u (local.get $cp) (i32.const 0x033c)) (then (return (i32.const 220))))
        (if (i32.le_u (local.get $cp) (i32.const 0x0344)) (then (return (i32.const 230))))
        (if (i32.eq (local.get $cp) (i32.const 0x0345)) (then (return (i32.const 240))))
        (if (i32.le_u (local.get $cp) (i32.const 0x034c)) (then (return (i32.const 230))))
        (if (i32.le_u (local.get $cp) (i32.const 0x034e)) (then (return (i32.const 220))))
        (if (i32.eq (local.get $cp) (i32.const 0x034f)) (then (return (i32.const 0))))
        (if (i32.le_u (local.get $cp) (i32.const 0x0352)) (then (return (i32.const 230))))
        (if (i32.le_u (local.get $cp) (i32.const 0x0356)) (then (return (i32.const 220))))
        (if (i32.eq (local.get $cp) (i32.const 0x0357)) (then (return (i32.const 230))))
        (if (i32.eq (local.get $cp) (i32.const 0x0358)) (then (return (i32.const 232))))
        (if (i32.le_u (local.get $cp) (i32.const 0x035a)) (then (return (i32.const 220))))
        (if (i32.eq (local.get $cp) (i32.const 0x035b)) (then (return (i32.const 230))))
        (if (i32.eq (local.get $cp) (i32.const 0x035c)) (then (return (i32.const 233))))
        (if (i32.le_u (local.get $cp) (i32.const 0x035e)) (then (return (i32.const 234))))
        (if (i32.eq (local.get $cp) (i32.const 0x035f)) (then (return (i32.const 233))))
        (if (i32.le_u (local.get $cp) (i32.const 0x0361)) (then (return (i32.const 234))))
        (if (i32.eq (local.get $cp) (i32.const 0x0362)) (then (return (i32.const 233))))
        (return (i32.const 230))
      ))
    (if (i32.and (i32.ge_u (local.get $cp) (i32.const 0x05b0)) (i32.le_u (local.get $cp) (i32.const 0x05c2)))
      (then
        (if (i32.le_u (local.get $cp) (i32.const 0x05bb))
          (then (return (i32.add (i32.const 10) (i32.sub (local.get $cp) (i32.const 0x05b0))))))
        (if (i32.eq (local.get $cp) (i32.const 0x05bc)) (then (return (i32.const 21))))
        (if (i32.eq (local.get $cp) (i32.const 0x05bd)) (then (return (i32.const 22))))
        (if (i32.eq (local.get $cp) (i32.const 0x05bf)) (then (return (i32.const 23))))
        (if (i32.eq (local.get $cp) (i32.const 0x05c1)) (then (return (i32.const 24))))
        (if (i32.eq (local.get $cp) (i32.const 0x05c2)) (then (return (i32.const 25))))
        (return (i32.const 0))
      ))
    (if (i32.or
          (i32.or (i32.eq (local.get $cp) (i32.const 0x094d)) (i32.eq (local.get $cp) (i32.const 0x09cd)))
          (i32.or
            (i32.or (i32.eq (local.get $cp) (i32.const 0x0acd)) (i32.eq (local.get $cp) (i32.const 0x0b4d)))
            (i32.or
              (i32.eq (local.get $cp) (i32.const 0x0bcd))
              (i32.or (i32.eq (local.get $cp) (i32.const 0x0c4d)) (i32.eq (local.get $cp) (i32.const 0x0d4d))))))
      (then (return (i32.const 9))))
    (i32.const 0))

  (func $canon_decomp_index (param $cp i32) (result i32)
    (local $lo i32) (local $hi i32) (local $mid i32) (local $key i32)
    (if (i32.or (i32.lt_u (local.get $cp) (i32.const 0x00c0)) (i32.gt_u (local.get $cp) (i32.const 0x1e93)))
      (then (return (i32.const -1))))
    (local.set $lo (i32.const 0))
    (local.set $hi (i32.const 75))
    (block $done
      (loop $loop
        (br_if $done (i32.gt_s (local.get $lo) (local.get $hi)))
        (local.set $mid (i32.shr_s (i32.add (local.get $lo) (local.get $hi)) (i32.const 1)))
        (local.set $key (i32.load (i32.mul (local.get $mid) (i32.const 12))))
        (if (i32.lt_u (local.get $cp) (local.get $key))
          (then (local.set $hi (i32.sub (local.get $mid) (i32.const 1))))
          (else
            (if (i32.gt_u (local.get $cp) (local.get $key))
              (then (local.set $lo (i32.add (local.get $mid) (i32.const 1))))
              (else (return (local.get $mid))))))
        (br $loop)
      ))
    (i32.const -1))

  (func $canon_compose (param $a i32) (param $b i32) (result i32)
    (local $s_idx i32) (local $target i32) (local $lo i32) (local $hi i32) (local $mid i32) (local $key i32)
    ;; Hangul L + V -> LV
    (if (i32.and
          (i32.and (i32.ge_u (local.get $a) (i32.const 0x1100)) (i32.lt_u (local.get $a) (i32.const 0x1113)))
          (i32.and (i32.ge_u (local.get $b) (i32.const 0x1161)) (i32.lt_u (local.get $b) (i32.const 0x1176))))
      (then
        (return
          (i32.add
            (i32.const 0xac00)
            (i32.add
              (i32.mul (i32.sub (local.get $a) (i32.const 0x1100)) (i32.const 588))
              (i32.mul (i32.sub (local.get $b) (i32.const 0x1161)) (i32.const 28)))))))
    ;; Hangul LV + T -> LVT
    (if (i32.and (i32.ge_u (local.get $a) (i32.const 0xac00)) (i32.lt_u (local.get $a) (i32.const 0xd7a4)))
      (then
        (local.set $s_idx (i32.sub (local.get $a) (i32.const 0xac00)))
        (if (i32.and
              (i32.eqz (i32.rem_u (local.get $s_idx) (i32.const 28)))
              (i32.and (i32.gt_u (local.get $b) (i32.const 0x11a7)) (i32.lt_u (local.get $b) (i32.const 0x11c3))))
          (then (return (i32.add (local.get $a) (i32.sub (local.get $b) (i32.const 0x11a7))))))))
    (if (i32.or
          (i32.or (i32.lt_u (local.get $b) (i32.const 0x0300)) (i32.gt_u (local.get $b) (i32.const 0x0327)))
          (i32.gt_u (local.get $a) (i32.const 0x03ff)))
      (then (return (i32.const 0))))
    (local.set $target (i32.or (i32.shl (local.get $a) (i32.const 16)) (local.get $b)))
    (local.set $lo (i32.const 0))
    (local.set $hi (i32.const 75))
    (block $done
      (loop $loop
        (br_if $done (i32.gt_s (local.get $lo) (local.get $hi)))
        (local.set $mid (i32.shr_s (i32.add (local.get $lo) (local.get $hi)) (i32.const 1)))
        (local.set $key (i32.load (i32.add (i32.const 912) (i32.shl (local.get $mid) (i32.const 3)))))
        (if (i32.lt_u (local.get $target) (local.get $key))
          (then (local.set $hi (i32.sub (local.get $mid) (i32.const 1))))
          (else
            (if (i32.gt_u (local.get $target) (local.get $key))
              (then (local.set $lo (i32.add (local.get $mid) (i32.const 1))))
              (else (return (i32.load (i32.add (i32.const 916) (i32.shl (local.get $mid) (i32.const 3)))))))))
        (br $loop)
      ))
    (i32.const 0))

  (func $get_gcb (param $cp i32) (result i32)
    (if (i32.eq (local.get $cp) (i32.const 0x000d)) (then (return (i32.const 1)))) ;; GCB_CR
    (if (i32.eq (local.get $cp) (i32.const 0x000a)) (then (return (i32.const 2)))) ;; GCB_LF
    (if (i32.or
          (i32.or (i32.lt_u (local.get $cp) (i32.const 0x0020))
                  (i32.and (i32.ge_u (local.get $cp) (i32.const 0x007f)) (i32.le_u (local.get $cp) (i32.const 0x009f))))
          (i32.or (i32.eq (local.get $cp) (i32.const 0x200b))
                  (i32.or (i32.eq (local.get $cp) (i32.const 0x2028)) (i32.eq (local.get $cp) (i32.const 0x2029)))))
      (then (return (i32.const 3)))) ;; GCB_CONTROL
    (if (i32.lt_u (local.get $cp) (i32.const 0x0300)) (then (return (i32.const 0))))
    (if (i32.le_u (local.get $cp) (i32.const 0x036f)) (then (return (i32.const 4)))) ;; GCB_EXTEND
    (if (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0591)) (i32.le_u (local.get $cp) (i32.const 0x05c7)))
      (then
        (if (i32.or
              (i32.or (i32.le_u (local.get $cp) (i32.const 0x05bd)) (i32.eq (local.get $cp) (i32.const 0x05bf)))
              (i32.or
                (i32.or (i32.eq (local.get $cp) (i32.const 0x05c1)) (i32.eq (local.get $cp) (i32.const 0x05c2)))
                (i32.or (i32.eq (local.get $cp) (i32.const 0x05c4))
                        (i32.or (i32.eq (local.get $cp) (i32.const 0x05c5)) (i32.eq (local.get $cp) (i32.const 0x05c7))))))
          (then (return (i32.const 4))))
        (return (i32.const 0))
      ))
    (if (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0600)) (i32.le_u (local.get $cp) (i32.const 0x0605)))
      (then (return (i32.const 7)))) ;; GCB_PREPEND
    (if (i32.or
          (i32.and (i32.ge_u (local.get $cp) (i32.const 0x064b)) (i32.le_u (local.get $cp) (i32.const 0x065f)))
          (i32.eq (local.get $cp) (i32.const 0x0670)))
      (then (return (i32.const 4))))
    (if (i32.or
          (i32.or (i32.eq (local.get $cp) (i32.const 0x06dd)) (i32.eq (local.get $cp) (i32.const 0x070f)))
          (i32.or (i32.eq (local.get $cp) (i32.const 0x0890))
                  (i32.or (i32.eq (local.get $cp) (i32.const 0x0891)) (i32.eq (local.get $cp) (i32.const 0x08e2)))))
      (then (return (i32.const 7))))

    (if (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0900)) (i32.le_u (local.get $cp) (i32.const 0x0d7f)))
      (then
        (if (i32.or
              (i32.or (i32.eq (local.get $cp) (i32.const 0x0901)) (i32.eq (local.get $cp) (i32.const 0x0902)))
              (i32.or
                (i32.or (i32.eq (local.get $cp) (i32.const 0x093c))
                        (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0941)) (i32.le_u (local.get $cp) (i32.const 0x0948))))
                (i32.or
                  (i32.or (i32.eq (local.get $cp) (i32.const 0x094d))
                          (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0951)) (i32.le_u (local.get $cp) (i32.const 0x0957))))
                  (i32.or (i32.eq (local.get $cp) (i32.const 0x0962)) (i32.eq (local.get $cp) (i32.const 0x0963))))))
          (then (return (i32.const 4))))
        (if (i32.or
              (i32.or (i32.eq (local.get $cp) (i32.const 0x0903)) (i32.eq (local.get $cp) (i32.const 0x093b)))
              (i32.or
                (i32.and (i32.ge_u (local.get $cp) (i32.const 0x093e)) (i32.le_u (local.get $cp) (i32.const 0x0940)))
                (i32.or
                  (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0949)) (i32.le_u (local.get $cp) (i32.const 0x094c)))
                  (i32.or (i32.eq (local.get $cp) (i32.const 0x094e)) (i32.eq (local.get $cp) (i32.const 0x094f))))))
          (then (return (i32.const 8)))) ;; GCB_SPACING_MARK
        (if (i32.or
              (i32.or (i32.eq (local.get $cp) (i32.const 0x0981)) (i32.eq (local.get $cp) (i32.const 0x09bc)))
              (i32.or
                (i32.or (i32.eq (local.get $cp) (i32.const 0x09be))
                        (i32.and (i32.ge_u (local.get $cp) (i32.const 0x09c1)) (i32.le_u (local.get $cp) (i32.const 0x09c4))))
                (i32.or
                  (i32.or (i32.eq (local.get $cp) (i32.const 0x09cd)) (i32.eq (local.get $cp) (i32.const 0x09d7)))
                  (i32.or (i32.eq (local.get $cp) (i32.const 0x09e2)) (i32.eq (local.get $cp) (i32.const 0x09e3))))))
          (then (return (i32.const 4))))
        (if (i32.or
              (i32.or (i32.eq (local.get $cp) (i32.const 0x0982)) (i32.eq (local.get $cp) (i32.const 0x0983)))
              (i32.or
                (i32.or (i32.eq (local.get $cp) (i32.const 0x09bf)) (i32.eq (local.get $cp) (i32.const 0x09c0)))
                (i32.or
                  (i32.or (i32.eq (local.get $cp) (i32.const 0x09c7)) (i32.eq (local.get $cp) (i32.const 0x09c8)))
                  (i32.or (i32.eq (local.get $cp) (i32.const 0x09cb)) (i32.eq (local.get $cp) (i32.const 0x09cc))))))
          (then (return (i32.const 8))))
        (if (i32.or
              (i32.or (i32.eq (local.get $cp) (i32.const 0x0b82)) (i32.eq (local.get $cp) (i32.const 0x0bbe)))
              (i32.or (i32.eq (local.get $cp) (i32.const 0x0bc0))
                      (i32.or (i32.eq (local.get $cp) (i32.const 0x0bcd)) (i32.eq (local.get $cp) (i32.const 0x0bd7)))))
          (then (return (i32.const 4))))
        (if (i32.or
              (i32.or (i32.eq (local.get $cp) (i32.const 0x0bbf))
                      (i32.or (i32.eq (local.get $cp) (i32.const 0x0bc1)) (i32.eq (local.get $cp) (i32.const 0x0bc2))))
              (i32.or
                (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0bc6)) (i32.le_u (local.get $cp) (i32.const 0x0bc8)))
                (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0bca)) (i32.le_u (local.get $cp) (i32.const 0x0bcc)))))
          (then (return (i32.const 8))))
        (if (i32.or
              (i32.or (i32.eq (local.get $cp) (i32.const 0x0c00))
                      (i32.or (i32.eq (local.get $cp) (i32.const 0x0c04)) (i32.eq (local.get $cp) (i32.const 0x0c3c))))
              (i32.or
                (i32.or
                  (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0c3e)) (i32.le_u (local.get $cp) (i32.const 0x0c40)))
                  (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0c46)) (i32.le_u (local.get $cp) (i32.const 0x0c48))))
                (i32.or
                  (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0c4a)) (i32.le_u (local.get $cp) (i32.const 0x0c4d)))
                  (i32.or
                    (i32.or (i32.eq (local.get $cp) (i32.const 0x0c55)) (i32.eq (local.get $cp) (i32.const 0x0c56)))
                    (i32.or (i32.eq (local.get $cp) (i32.const 0x0c62)) (i32.eq (local.get $cp) (i32.const 0x0c63)))))))
          (then (return (i32.const 4))))
        (if (i32.or
              (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0c01)) (i32.le_u (local.get $cp) (i32.const 0x0c03)))
              (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0c41)) (i32.le_u (local.get $cp) (i32.const 0x0c44))))
          (then (return (i32.const 8))))
        (if (i32.or
              (i32.or (i32.eq (local.get $cp) (i32.const 0x0d00)) (i32.eq (local.get $cp) (i32.const 0x0d01)))
              (i32.or
                (i32.or (i32.eq (local.get $cp) (i32.const 0x0d3b))
                        (i32.or (i32.eq (local.get $cp) (i32.const 0x0d3c)) (i32.eq (local.get $cp) (i32.const 0x0d3e))))
                (i32.or
                  (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0d41)) (i32.le_u (local.get $cp) (i32.const 0x0d44)))
                  (i32.or
                    (i32.or (i32.eq (local.get $cp) (i32.const 0x0d4d)) (i32.eq (local.get $cp) (i32.const 0x0d57)))
                    (i32.or (i32.eq (local.get $cp) (i32.const 0x0d62)) (i32.eq (local.get $cp) (i32.const 0x0d63)))))))
          (then (return (i32.const 4))))
        (if (i32.or
              (i32.or (i32.eq (local.get $cp) (i32.const 0x0d02)) (i32.eq (local.get $cp) (i32.const 0x0d03)))
              (i32.or
                (i32.or (i32.eq (local.get $cp) (i32.const 0x0d3f)) (i32.eq (local.get $cp) (i32.const 0x0d40)))
                (i32.or
                  (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0d46)) (i32.le_u (local.get $cp) (i32.const 0x0d48)))
                  (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0d4a)) (i32.le_u (local.get $cp) (i32.const 0x0d4c))))))
          (then (return (i32.const 8))))
        (if (i32.eq (local.get $cp) (i32.const 0x0d4e)) (then (return (i32.const 7))))
        (return (i32.const 0))
      ))

    (if (i32.and (i32.ge_u (local.get $cp) (i32.const 0x1100)) (i32.le_u (local.get $cp) (i32.const 0x11ff)))
      (then
        (if (i32.le_u (local.get $cp) (i32.const 0x115f)) (then (return (i32.const 9))))  ;; GCB_L
        (if (i32.le_u (local.get $cp) (i32.const 0x11a7)) (then (return (i32.const 10)))) ;; GCB_V
        (return (i32.const 11)) ;; GCB_T
      ))
    (if (i32.eq (local.get $cp) (i32.const 0x200c)) (then (return (i32.const 4))))
    (if (i32.eq (local.get $cp) (i32.const 0x200d)) (then (return (i32.const 5)))) ;; GCB_ZWJ
    (if (i32.and (i32.ge_u (local.get $cp) (i32.const 0xa960)) (i32.le_u (local.get $cp) (i32.const 0xa97c)))
      (then (return (i32.const 9))))
    (if (i32.and (i32.ge_u (local.get $cp) (i32.const 0xac00)) (i32.lt_u (local.get $cp) (i32.const 0xd7a4)))
      (then
        (return (select (i32.const 12) (i32.const 13)
                  (i32.eqz (i32.rem_u (i32.sub (local.get $cp) (i32.const 0xac00)) (i32.const 28)))))))
    (if (i32.and (i32.ge_u (local.get $cp) (i32.const 0xd7b0)) (i32.le_u (local.get $cp) (i32.const 0xd7c6)))
      (then (return (i32.const 10))))
    (if (i32.and (i32.ge_u (local.get $cp) (i32.const 0xd7cb)) (i32.le_u (local.get $cp) (i32.const 0xd7fb)))
      (then (return (i32.const 11))))
    (if (i32.and (i32.ge_u (local.get $cp) (i32.const 0xfe00)) (i32.le_u (local.get $cp) (i32.const 0xfe0f)))
      (then (return (i32.const 4))))
    (if (i32.and (i32.ge_u (local.get $cp) (i32.const 0x1f1e6)) (i32.le_u (local.get $cp) (i32.const 0x1f1ff)))
      (then (return (i32.const 6)))) ;; GCB_RI
    (if (i32.and (i32.ge_u (local.get $cp) (i32.const 0x1f3fb)) (i32.le_u (local.get $cp) (i32.const 0x1f3ff)))
      (then (return (i32.const 4))))
    (if (i32.and (i32.ge_u (local.get $cp) (i32.const 0xe0100)) (i32.le_u (local.get $cp) (i32.const 0xe01ef)))
      (then (return (i32.const 4))))
    (i32.const 0))

  (func $get_incb (param $cp i32) (param $gcb i32) (result i32)
    (if (i32.or
          (i32.or (i32.eq (local.get $cp) (i32.const 0x094d)) (i32.eq (local.get $cp) (i32.const 0x09cd)))
          (i32.or
            (i32.or (i32.eq (local.get $cp) (i32.const 0x0acd)) (i32.eq (local.get $cp) (i32.const 0x0b4d)))
            (i32.or (i32.eq (local.get $cp) (i32.const 0x0c4d)) (i32.eq (local.get $cp) (i32.const 0x0d4d)))))
      (then (return (i32.const 1)))) ;; INCB_LINKER
    (if (i32.or
          (i32.or
            (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0915)) (i32.le_u (local.get $cp) (i32.const 0x0939)))
            (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0958)) (i32.le_u (local.get $cp) (i32.const 0x095f))))
          (i32.or
            (i32.or
              (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0995)) (i32.le_u (local.get $cp) (i32.const 0x09b9)))
              (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0a95)) (i32.le_u (local.get $cp) (i32.const 0x0ab9))))
            (i32.or
              (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0b15)) (i32.le_u (local.get $cp) (i32.const 0x0b39)))
              (i32.or
                (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0c15)) (i32.le_u (local.get $cp) (i32.const 0x0c39)))
                (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0d15)) (i32.le_u (local.get $cp) (i32.const 0x0d3a)))))))
      (then (return (i32.const 2)))) ;; INCB_CONSONANT
    (if (i32.or (i32.eq (local.get $cp) (i32.const 0x200c))
                (i32.or (i32.eq (local.get $cp) (i32.const 0x200d)) (i32.eq (local.get $gcb) (i32.const 4))))
      (then (return (i32.const 3)))) ;; INCB_EXTEND
    (i32.const 0))

  (func $is_ext_pict (param $cp i32) (result i32)
    (if (i32.lt_u (local.get $cp) (i32.const 0x2600)) (then (return (i32.const 0))))
    (if (i32.le_u (local.get $cp) (i32.const 0x27bf)) (then (return (i32.const 1))))
    (if (i32.and (i32.ge_u (local.get $cp) (i32.const 0x1f300)) (i32.le_u (local.get $cp) (i32.const 0x1f5ff)))
      (then
        (if (i32.and (i32.ge_u (local.get $cp) (i32.const 0x1f3fb)) (i32.le_u (local.get $cp) (i32.const 0x1f3ff)))
          (then (return (i32.const 0))))
        (return (i32.const 1))
      ))
    (if (i32.and (i32.ge_u (local.get $cp) (i32.const 0x1f600)) (i32.le_u (local.get $cp) (i32.const 0x1f64f)))
      (then (return (i32.const 1))))
    (if (i32.and (i32.ge_u (local.get $cp) (i32.const 0x1f680)) (i32.le_u (local.get $cp) (i32.const 0x1f6ff)))
      (then (return (i32.const 1))))
    (if (i32.and (i32.ge_u (local.get $cp) (i32.const 0x1f900)) (i32.le_u (local.get $cp) (i32.const 0x1f9ff)))
      (then (return (i32.const 1))))
    (if (i32.and (i32.ge_u (local.get $cp) (i32.const 0x1fa70)) (i32.le_u (local.get $cp) (i32.const 0x1faff)))
      (then (return (i32.const 1))))
    (i32.const 0))

  (func $search_needle (param $folded_len i32) (param $needle i32) (param $nlen i32) (param $needle_idx i32) (result i32)
    (local $hits i32) (local $h i32) (local $limit i32) (local $first i32)
    (local $i i32) (local $j i32) (local $matched i32)

    (local.set $hits (i32.const 0))
    (local.set $h (global.get $g_hash))
    (if (i32.ge_u (local.get $folded_len) (local.get $nlen))
      (then
        (local.set $limit (i32.sub (local.get $folded_len) (local.get $nlen)))
        (local.set $first (i32.load (local.get $needle)))
        (local.set $i (i32.const 0))
        (block $s_done
          (loop $s_loop
            (br_if $s_done (i32.gt_u (local.get $i) (local.get $limit)))
            (if (i32.eq (i32.load (i32.add (i32.const 1839104) (i32.shl (local.get $i) (i32.const 2)))) (local.get $first))
              (then
                (local.set $matched (i32.const 1))
                (local.set $j (i32.const 1))
                (block $m_done
                  (loop $m_loop
                    (br_if $m_done (i32.ge_u (local.get $j) (local.get $nlen)))
                    (if (i32.ne
                          (i32.load (i32.add (i32.const 1839104) (i32.shl (i32.add (local.get $i) (local.get $j)) (i32.const 2))))
                          (i32.load (i32.add (local.get $needle) (i32.shl (local.get $j) (i32.const 2)))))
                      (then
                        (local.set $matched (i32.const 0))
                        (br $m_done)
                      ))
                    (local.set $j (i32.add (local.get $j) (i32.const 1)))
                    (br $m_loop)
                  ))
                (if (local.get $matched)
                  (then
                    (local.set $hits (i32.add (local.get $hits) (i32.const 1)))
                    (local.set $h (call $fnv_mix_u32 (local.get $h) (i32.or (i32.shl (local.get $needle_idx) (i32.const 24)) (local.get $i))))
                  ))
              ))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (br $s_loop)
          ))))
    (global.set $g_hash (local.get $h))
    (local.get $hits))

  (func (export "unicode_editor") (param $cp_len i32) (result i32)
    (local $i i32) (local $cp i32) (local $nfd_len i32) (local $s_idx i32) (local $t i32) (local $idx i32)
    (local $ccc i32) (local $cur i32) (local $prev_ccc i32) (local $tmp i32)
    (local $nfc_len i32) (local $starter_idx i32) (local $starter i32) (local $ch i32) (local $composed i32)
    (local $h i32) (local $g i32) (local $grapheme_count i32)
    (local $before i32) (local $after i32) (local $should_break i32)
    (local $saw_linker i32) (local $ri_run i32)
    (local $folded_len i32) (local $search_hits i32)

    (if (i32.gt_u (local.get $cp_len) (i32.const 65536))
      (then (local.set $cp_len (i32.const 65536))))

    ;; 1. Canonical NFD decomposition -> nfd_buf (266240)
    (local.set $nfd_len (i32.const 0))
    (local.set $i (i32.const 0))
    (block $nfd_done
      (loop $nfd_loop
        (br_if $nfd_done (i32.ge_u (local.get $i) (local.get $cp_len)))
        (local.set $cp (i32.load (i32.add (i32.const 4096) (i32.shl (local.get $i) (i32.const 2)))))
        (if (i32.and (i32.ge_u (local.get $cp) (i32.const 0xac00)) (i32.lt_u (local.get $cp) (i32.const 0xd7a4)))
          (then
            (local.set $s_idx (i32.sub (local.get $cp) (i32.const 0xac00)))
            (i32.store (i32.add (i32.const 266240) (i32.shl (local.get $nfd_len) (i32.const 2)))
              (i32.add (i32.const 0x1100) (i32.div_u (local.get $s_idx) (i32.const 588))))
            (local.set $nfd_len (i32.add (local.get $nfd_len) (i32.const 1)))
            (i32.store (i32.add (i32.const 266240) (i32.shl (local.get $nfd_len) (i32.const 2)))
              (i32.add (i32.const 0x1161) (i32.div_u (i32.rem_u (local.get $s_idx) (i32.const 588)) (i32.const 28))))
            (local.set $nfd_len (i32.add (local.get $nfd_len) (i32.const 1)))
            (local.set $t (i32.add (i32.const 0x11a7) (i32.rem_u (local.get $s_idx) (i32.const 28))))
            (if (i32.ne (local.get $t) (i32.const 0x11a7))
              (then
                (i32.store (i32.add (i32.const 266240) (i32.shl (local.get $nfd_len) (i32.const 2))) (local.get $t))
                (local.set $nfd_len (i32.add (local.get $nfd_len) (i32.const 1)))
              ))
          )
          (else
            (local.set $idx (call $canon_decomp_index (local.get $cp)))
            (if (i32.ge_s (local.get $idx) (i32.const 0))
              (then
                (i32.store (i32.add (i32.const 266240) (i32.shl (local.get $nfd_len) (i32.const 2)))
                  (i32.load (i32.add (i32.const 4) (i32.mul (local.get $idx) (i32.const 12)))))
                (local.set $nfd_len (i32.add (local.get $nfd_len) (i32.const 1)))
                (i32.store (i32.add (i32.const 266240) (i32.shl (local.get $nfd_len) (i32.const 2)))
                  (i32.load (i32.add (i32.const 8) (i32.mul (local.get $idx) (i32.const 12)))))
                (local.set $nfd_len (i32.add (local.get $nfd_len) (i32.const 1)))
              )
              (else
                (i32.store (i32.add (i32.const 266240) (i32.shl (local.get $nfd_len) (i32.const 2))) (local.get $cp))
                (local.set $nfd_len (i32.add (local.get $nfd_len) (i32.const 1)))
              ))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $nfd_loop)
      ))

    ;; 2. Canonical Combining Class (CCC) bubble reorder
    (local.set $i (i32.const 1))
    (block $ccc_done
      (loop $ccc_loop
        (br_if $ccc_done (i32.ge_u (local.get $i) (local.get $nfd_len)))
        (local.set $ccc (call $get_ccc (i32.load (i32.add (i32.const 266240) (i32.shl (local.get $i) (i32.const 2))))))
        (if (i32.ne (local.get $ccc) (i32.const 0))
          (then
            (local.set $cur (local.get $i))
            (block $sw_done
              (loop $sw_loop
                (br_if $sw_done (i32.eqz (local.get $cur)))
                (local.set $tmp (i32.load (i32.add (i32.const 266240) (i32.shl (i32.sub (local.get $cur) (i32.const 1)) (i32.const 2)))))
                (local.set $prev_ccc (call $get_ccc (local.get $tmp)))
                (br_if $sw_done (i32.or (i32.eqz (local.get $prev_ccc)) (i32.le_u (local.get $prev_ccc) (local.get $ccc))))
                (i32.store (i32.add (i32.const 266240) (i32.shl (i32.sub (local.get $cur) (i32.const 1)) (i32.const 2)))
                  (i32.load (i32.add (i32.const 266240) (i32.shl (local.get $cur) (i32.const 2)))))
                (i32.store (i32.add (i32.const 266240) (i32.shl (local.get $cur) (i32.const 2))) (local.get $tmp))
                (local.set $cur (i32.sub (local.get $cur) (i32.const 1)))
                (br $sw_loop)
              ))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $ccc_loop)
      ))

    ;; 3. Canonical NFC composition -> nfc_buf (1314816)
    (local.set $nfc_len (i32.const 0))
    (if (i32.gt_u (local.get $nfd_len) (i32.const 0))
      (then
        (local.set $starter (i32.load (i32.const 266240)))
        (i32.store (i32.const 1314816) (local.get $starter))
        (local.set $nfc_len (i32.const 1))
        (local.set $starter_idx (i32.const 0))
        (local.set $prev_ccc (call $get_ccc (local.get $starter)))
        (local.set $i (i32.const 1))
        (block $nfc_done
          (loop $nfc_loop
            (br_if $nfc_done (i32.ge_u (local.get $i) (local.get $nfd_len)))
            (local.set $ch (i32.load (i32.add (i32.const 266240) (i32.shl (local.get $i) (i32.const 2)))))
            (local.set $ccc (call $get_ccc (local.get $ch)))
            (local.set $composed (i32.const 0))
            (if (i32.or (i32.eqz (local.get $prev_ccc)) (i32.lt_u (local.get $prev_ccc) (local.get $ccc)))
              (then (local.set $composed (call $canon_compose (local.get $starter) (local.get $ch)))))
            (if (i32.ne (local.get $composed) (i32.const 0))
              (then
                (i32.store (i32.add (i32.const 1314816) (i32.shl (local.get $starter_idx) (i32.const 2))) (local.get $composed))
                (local.set $starter (local.get $composed))
              )
              (else
                (if (i32.eqz (local.get $ccc))
                  (then
                    (local.set $starter_idx (local.get $nfc_len))
                    (local.set $starter (local.get $ch))
                  ))
                (i32.store (i32.add (i32.const 1314816) (i32.shl (local.get $nfc_len) (i32.const 2))) (local.get $ch))
                (local.set $nfc_len (i32.add (local.get $nfc_len) (i32.const 1)))
                (local.set $prev_ccc (local.get $ccc))
              ))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (br $nfc_loop)
          ))))

    ;; Fold NFD + NFC into FNV-1a hash
    (local.set $h (i32.const 0x811c9dc5))
    (local.set $i (i32.const 0))
    (block $hnfd_done
      (loop $hnfd_loop
        (br_if $hnfd_done (i32.ge_u (local.get $i) (local.get $nfd_len)))
        (local.set $h (call $fnv_mix_u32 (local.get $h) (i32.load (i32.add (i32.const 266240) (i32.shl (local.get $i) (i32.const 2))))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $hnfd_loop)
      ))
    (local.set $h (call $fnv_mix_u32 (local.get $h) (local.get $nfd_len)))

    (local.set $i (i32.const 0))
    (block $hnfc_done
      (loop $hnfc_loop
        (br_if $hnfc_done (i32.ge_u (local.get $i) (local.get $nfc_len)))
        (local.set $h (call $fnv_mix_u32 (local.get $h) (i32.load (i32.add (i32.const 1314816) (i32.shl (local.get $i) (i32.const 2))))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $hnfc_loop)
      ))
    (local.set $h (call $fnv_mix_u32 (local.get $h) (local.get $nfc_len)))

    ;; 4. UAX #29 Extended Grapheme Cluster segmentation
    (local.set $i (i32.const 0))
    (block $prop_done
      (loop $prop_loop
        (br_if $prop_done (i32.ge_u (local.get $i) (local.get $nfc_len)))
        (local.set $cp (i32.load (i32.add (i32.const 1314816) (i32.shl (local.get $i) (i32.const 2)))))
        (local.set $g (call $get_gcb (local.get $cp)))
        (i32.store8 (i32.add (i32.const 2887680) (local.get $i)) (local.get $g))
        (i32.store8 (i32.add (i32.const 3018752) (local.get $i)) (call $get_incb (local.get $cp) (local.get $g)))
        (i32.store8 (i32.add (i32.const 3149824) (local.get $i)) (call $is_ext_pict (local.get $cp)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $prop_loop)
      ))

    (local.set $grapheme_count (i32.const 0))
    (if (i32.gt_u (local.get $nfc_len) (i32.const 0))
      (then
        (local.set $grapheme_count (i32.const 1))
        (local.set $h (call $fnv_mix_u32 (local.get $h) (i32.const 0)))
        (local.set $i (i32.const 1))
        (block $gb_done
          (loop $gb_loop
            (br_if $gb_done (i32.ge_u (local.get $i) (local.get $nfc_len)))
            (local.set $before (i32.load8_u (i32.add (i32.const 2887679) (local.get $i))))
            (local.set $after  (i32.load8_u (i32.add (i32.const 2887680) (local.get $i))))
            (local.set $should_break (i32.const 1))

            (if (i32.and (i32.eq (local.get $before) (i32.const 1)) (i32.eq (local.get $after) (i32.const 2)))
              (then (local.set $should_break (i32.const 0)))
              (else
                (if (i32.or
                      (i32.or (i32.eq (local.get $before) (i32.const 3))
                              (i32.or (i32.eq (local.get $before) (i32.const 1)) (i32.eq (local.get $before) (i32.const 2))))
                      (i32.or (i32.eq (local.get $after) (i32.const 3))
                              (i32.or (i32.eq (local.get $after) (i32.const 1)) (i32.eq (local.get $after) (i32.const 2)))))
                  (then (local.set $should_break (i32.const 1)))
                  (else
                    (if (i32.and (i32.eq (local.get $before) (i32.const 9))
                          (i32.or
                            (i32.or (i32.eq (local.get $after) (i32.const 9)) (i32.eq (local.get $after) (i32.const 10)))
                            (i32.or (i32.eq (local.get $after) (i32.const 12)) (i32.eq (local.get $after) (i32.const 13)))))
                      (then (local.set $should_break (i32.const 0)))
                      (else
                        (if (i32.and
                              (i32.or (i32.eq (local.get $before) (i32.const 12)) (i32.eq (local.get $before) (i32.const 10)))
                              (i32.or (i32.eq (local.get $after) (i32.const 10)) (i32.eq (local.get $after) (i32.const 11))))
                          (then (local.set $should_break (i32.const 0)))
                          (else
                            (if (i32.and
                                  (i32.or (i32.eq (local.get $before) (i32.const 13)) (i32.eq (local.get $before) (i32.const 11)))
                                  (i32.eq (local.get $after) (i32.const 11)))
                              (then (local.set $should_break (i32.const 0)))
                              (else
                                (if (i32.or (i32.eq (local.get $after) (i32.const 4))
                                            (i32.or (i32.eq (local.get $after) (i32.const 5)) (i32.eq (local.get $after) (i32.const 8))))
                                  (then (local.set $should_break (i32.const 0)))
                                  (else
                                    (if (i32.eq (local.get $before) (i32.const 7))
                                      (then (local.set $should_break (i32.const 0)))
                                      (else
                                        (if (i32.eq (i32.load8_u (i32.add (i32.const 3018752) (local.get $i))) (i32.const 2))
                                          (then
                                            ;; GB9c Indic Conjunct Break
                                            (local.set $cur (i32.sub (local.get $i) (i32.const 1)))
                                            (local.set $saw_linker (i32.const 0))
                                            (block $ic_done
                                              (loop $ic_loop
                                                (br_if $ic_done (i32.lt_s (local.get $cur) (i32.const 0)))
                                                (local.set $g (i32.load8_u (i32.add (i32.const 3018752) (local.get $cur))))
                                                (br_if $ic_done (i32.and (i32.ne (local.get $g) (i32.const 3)) (i32.ne (local.get $g) (i32.const 1))))
                                                (if (i32.eq (local.get $g) (i32.const 1)) (then (local.set $saw_linker (i32.const 1))))
                                                (local.set $cur (i32.sub (local.get $cur) (i32.const 1)))
                                                (br $ic_loop)
                                              ))
                                            (if (i32.and
                                                  (local.get $saw_linker)
                                                  (i32.and (i32.ge_s (local.get $cur) (i32.const 0))
                                                           (i32.eq (i32.load8_u (i32.add (i32.const 3018752) (local.get $cur))) (i32.const 2))))
                                              (then (local.set $should_break (i32.const 0))))
                                          ))))))))))))))))

            ;; GB11 Extended_Pictographic ZWJ sequence
            (if (i32.and
                  (local.get $should_break)
                  (i32.and (i32.load8_u (i32.add (i32.const 3149824) (local.get $i)))
                           (i32.eq (local.get $before) (i32.const 5))))
              (then
                (local.set $cur (i32.sub (local.get $i) (i32.const 2)))
                (block $ep_done
                  (loop $ep_loop
                    (br_if $ep_done (i32.lt_s (local.get $cur) (i32.const 0)))
                    (br_if $ep_done (i32.ne (i32.load8_u (i32.add (i32.const 2887680) (local.get $cur))) (i32.const 4)))
                    (local.set $cur (i32.sub (local.get $cur) (i32.const 1)))
                    (br $ep_loop)
                  ))
                (if (i32.and (i32.ge_s (local.get $cur) (i32.const 0))
                             (i32.load8_u (i32.add (i32.const 3149824) (local.get $cur))))
                  (then (local.set $should_break (i32.const 0))))
              ))

            ;; GB12/13 Regional Indicator pairs
            (if (i32.and
                  (local.get $should_break)
                  (i32.and (i32.eq (local.get $before) (i32.const 6)) (i32.eq (local.get $after) (i32.const 6))))
              (then
                (local.set $ri_run (i32.const 0))
                (local.set $cur (i32.sub (local.get $i) (i32.const 1)))
                (block $ri_done
                  (loop $ri_loop
                    (br_if $ri_done (i32.lt_s (local.get $cur) (i32.const 0)))
                    (br_if $ri_done (i32.ne (i32.load8_u (i32.add (i32.const 2887680) (local.get $cur))) (i32.const 6)))
                    (local.set $ri_run (i32.add (local.get $ri_run) (i32.const 1)))
                    (local.set $cur (i32.sub (local.get $cur) (i32.const 1)))
                    (br $ri_loop)
                  ))
                (if (i32.and (local.get $ri_run) (i32.const 1))
                  (then (local.set $should_break (i32.const 0))))
              ))

            (if (local.get $should_break)
              (then
                (local.set $grapheme_count (i32.add (local.get $grapheme_count) (i32.const 1)))
                (local.set $h (call $fnv_mix_u32 (local.get $h) (local.get $i)))
              ))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (br $gb_loop)
          ))))
    (local.set $h (call $fnv_mix_u32 (local.get $h) (local.get $grapheme_count)))

    ;; 5. Full Unicode 15.1 case folding -> fold_buf (1839104)
    (local.set $folded_len (i32.const 0))
    (local.set $i (i32.const 0))
    (block $cf_done
      (loop $cf_loop
        (br_if $cf_done (i32.ge_u (local.get $i) (local.get $nfc_len)))
        (local.set $cp (i32.load (i32.add (i32.const 1314816) (i32.shl (local.get $i) (i32.const 2)))))
        (block $cf_next
          (if (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0041)) (i32.le_u (local.get $cp) (i32.const 0x005a)))
            (then
              (i32.store (i32.add (i32.const 1839104) (i32.shl (local.get $folded_len) (i32.const 2))) (i32.add (local.get $cp) (i32.const 0x20)))
              (local.set $folded_len (i32.add (local.get $folded_len) (i32.const 1)))
              (br $cf_next)
            ))
          (if (i32.or
                (i32.and (i32.ge_u (local.get $cp) (i32.const 0x00c0)) (i32.le_u (local.get $cp) (i32.const 0x00d6)))
                (i32.and (i32.ge_u (local.get $cp) (i32.const 0x00d8)) (i32.le_u (local.get $cp) (i32.const 0x00de))))
            (then
              (i32.store (i32.add (i32.const 1839104) (i32.shl (local.get $folded_len) (i32.const 2))) (i32.add (local.get $cp) (i32.const 0x20)))
              (local.set $folded_len (i32.add (local.get $folded_len) (i32.const 1)))
              (br $cf_next)
            ))
          (if (i32.eq (local.get $cp) (i32.const 0x00df))
            (then
              (i32.store (i32.add (i32.const 1839104) (i32.shl (local.get $folded_len) (i32.const 2))) (i32.const 0x0073))
              (i32.store (i32.add (i32.const 1839108) (i32.shl (local.get $folded_len) (i32.const 2))) (i32.const 0x0073))
              (local.set $folded_len (i32.add (local.get $folded_len) (i32.const 2)))
              (br $cf_next)
            ))
          (if (i32.eq (local.get $cp) (i32.const 0x011e))
            (then
              (i32.store (i32.add (i32.const 1839104) (i32.shl (local.get $folded_len) (i32.const 2))) (i32.const 0x011f))
              (local.set $folded_len (i32.add (local.get $folded_len) (i32.const 1)))
              (br $cf_next)
            ))
          (if (i32.eq (local.get $cp) (i32.const 0x0130))
            (then
              (i32.store (i32.add (i32.const 1839104) (i32.shl (local.get $folded_len) (i32.const 2))) (i32.const 0x0069))
              (i32.store (i32.add (i32.const 1839108) (i32.shl (local.get $folded_len) (i32.const 2))) (i32.const 0x0307))
              (local.set $folded_len (i32.add (local.get $folded_len) (i32.const 2)))
              (br $cf_next)
            ))
          (if (i32.or
                (i32.and (i32.ge_u (local.get $cp) (i32.const 0x0391)) (i32.le_u (local.get $cp) (i32.const 0x03a1)))
                (i32.and (i32.ge_u (local.get $cp) (i32.const 0x03a3)) (i32.le_u (local.get $cp) (i32.const 0x03ab))))
            (then
              (i32.store (i32.add (i32.const 1839104) (i32.shl (local.get $folded_len) (i32.const 2))) (i32.add (local.get $cp) (i32.const 0x20)))
              (local.set $folded_len (i32.add (local.get $folded_len) (i32.const 1)))
              (br $cf_next)
            ))
          (if (i32.eq (local.get $cp) (i32.const 0x03c2))
            (then
              (i32.store (i32.add (i32.const 1839104) (i32.shl (local.get $folded_len) (i32.const 2))) (i32.const 0x03c3))
              (local.set $folded_len (i32.add (local.get $folded_len) (i32.const 1)))
              (br $cf_next)
            ))
          (if (i32.eq (local.get $cp) (i32.const 0x1e92))
            (then
              (i32.store (i32.add (i32.const 1839104) (i32.shl (local.get $folded_len) (i32.const 2))) (i32.const 0x1e93))
              (local.set $folded_len (i32.add (local.get $folded_len) (i32.const 1)))
              (br $cf_next)
            ))
          (if (i32.eq (local.get $cp) (i32.const 0xfb00))
            (then
              (i32.store (i32.add (i32.const 1839104) (i32.shl (local.get $folded_len) (i32.const 2))) (i32.const 0x0066))
              (i32.store (i32.add (i32.const 1839108) (i32.shl (local.get $folded_len) (i32.const 2))) (i32.const 0x0066))
              (local.set $folded_len (i32.add (local.get $folded_len) (i32.const 2)))
              (br $cf_next)
            ))
          (if (i32.eq (local.get $cp) (i32.const 0xfb01))
            (then
              (i32.store (i32.add (i32.const 1839104) (i32.shl (local.get $folded_len) (i32.const 2))) (i32.const 0x0066))
              (i32.store (i32.add (i32.const 1839108) (i32.shl (local.get $folded_len) (i32.const 2))) (i32.const 0x0069))
              (local.set $folded_len (i32.add (local.get $folded_len) (i32.const 2)))
              (br $cf_next)
            ))
          (if (i32.eq (local.get $cp) (i32.const 0xfb02))
            (then
              (i32.store (i32.add (i32.const 1839104) (i32.shl (local.get $folded_len) (i32.const 2))) (i32.const 0x0066))
              (i32.store (i32.add (i32.const 1839108) (i32.shl (local.get $folded_len) (i32.const 2))) (i32.const 0x006c))
              (local.set $folded_len (i32.add (local.get $folded_len) (i32.const 2)))
              (br $cf_next)
            ))
          (if (i32.eq (local.get $cp) (i32.const 0xfb03))
            (then
              (i32.store (i32.add (i32.const 1839104) (i32.shl (local.get $folded_len) (i32.const 2))) (i32.const 0x0066))
              (i32.store (i32.add (i32.const 1839108) (i32.shl (local.get $folded_len) (i32.const 2))) (i32.const 0x0066))
              (i32.store (i32.add (i32.const 1839112) (i32.shl (local.get $folded_len) (i32.const 2))) (i32.const 0x0069))
              (local.set $folded_len (i32.add (local.get $folded_len) (i32.const 3)))
              (br $cf_next)
            ))
          (if (i32.eq (local.get $cp) (i32.const 0xfb04))
            (then
              (i32.store (i32.add (i32.const 1839104) (i32.shl (local.get $folded_len) (i32.const 2))) (i32.const 0x0066))
              (i32.store (i32.add (i32.const 1839108) (i32.shl (local.get $folded_len) (i32.const 2))) (i32.const 0x0066))
              (i32.store (i32.add (i32.const 1839112) (i32.shl (local.get $folded_len) (i32.const 2))) (i32.const 0x006c))
              (local.set $folded_len (i32.add (local.get $folded_len) (i32.const 3)))
              (br $cf_next)
            ))
          (if (i32.or (i32.eq (local.get $cp) (i32.const 0xfb05)) (i32.eq (local.get $cp) (i32.const 0xfb06)))
            (then
              (i32.store (i32.add (i32.const 1839104) (i32.shl (local.get $folded_len) (i32.const 2))) (i32.const 0x0073))
              (i32.store (i32.add (i32.const 1839108) (i32.shl (local.get $folded_len) (i32.const 2))) (i32.const 0x0074))
              (local.set $folded_len (i32.add (local.get $folded_len) (i32.const 2)))
              (br $cf_next)
            ))
          (i32.store (i32.add (i32.const 1839104) (i32.shl (local.get $folded_len) (i32.const 2))) (local.get $cp))
          (local.set $folded_len (i32.add (local.get $folded_len) (i32.const 1)))
        )
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $cf_loop)
      ))

    (local.set $i (i32.const 0))
    (block $hcf_done
      (loop $hcf_loop
        (br_if $hcf_done (i32.ge_u (local.get $i) (local.get $folded_len)))
        (local.set $h (call $fnv_mix_u32 (local.get $h) (i32.load (i32.add (i32.const 1839104) (i32.shl (local.get $i) (i32.const 2))))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $hcf_loop)
      ))
    (local.set $h (call $fnv_mix_u32 (local.get $h) (local.get $folded_len)))

    ;; 6. Multi-needle substring search (4 multilingual needles)
    (global.set $g_hash (local.get $h))
    (local.set $search_hits
      (i32.add
        (i32.add
          (call $search_needle (local.get $folded_len) (i32.const 1520) (i32.const 7) (i32.const 0))
          (call $search_needle (local.get $folded_len) (i32.const 1548) (i32.const 7) (i32.const 1)))
        (i32.add
          (call $search_needle (local.get $folded_len) (i32.const 1576) (i32.const 7) (i32.const 2))
          (call $search_needle (local.get $folded_len) (i32.const 1604) (i32.const 2) (i32.const 3)))))
    (local.set $h (call $fnv_mix_u32 (global.get $g_hash) (local.get $search_hits)))

    (i32.store (i32.const 2048) (local.get $nfd_len))
    (i32.store (i32.const 2052) (local.get $nfc_len))
    (i32.store (i32.const 2056) (local.get $grapheme_count))
    (i32.store (i32.const 2060) (local.get $folded_len))
    (i32.store (i32.const 2064) (local.get $search_hits))
    (i32.store (i32.const 2068) (local.get $h))
    (local.get $h))
)
