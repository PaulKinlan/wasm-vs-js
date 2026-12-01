;; tooling.typescript-rebuild.v1 — Hand-written Track A scalar WAT kernel
;; Incremental TypeScript Rebuild: 1,000-module CSR reverse dependency graph + BFS
;; invalidation, lexing, type stripping, export symbol arity validation, and bundle FNV-1a.
;; Bit-identical to benchmarks/multilang-wasm/tooling-typescript-rebuild/ts_rebuild.c
;;
;; Linear Memory Layout (35 pages = 2,293,760 bytes):
;;   0       .. 63      : Keyword string literals (read-only)
;;   64      .. 87      : result_buffer  (6 x u32 = 24 bytes)
;;   96      .. 111     : digits scratch (16 bytes)
;;   128     .. 4223    : mod_imp_start  (1024 x u32)
;;   4224    .. 8319    : mod_imp_count  (1024 x u32)
;;   8320    .. 41087   : mod_imp_ids    (8192 x u32)
;;   41088   .. 45183   : mod_src_off    (1024 x u32)
;;   45184   .. 49279   : mod_src_len    (1024 x u32)
;;   49280   .. 53375   : rev_deg        (1024 x u32)
;;   53376   .. 57475   : rev_head       (1025 x u32)
;;   57488   .. 61583   : rev_cursor     (1024 x u32)
;;   61584   .. 94351   : rev_edges      (8192 x u32)
;;   94352   .. 95375   : visited        (1024 x u8)
;;   95376   .. 99471   : queue_buf      (1024 x u32)
;;   99472   .. 115855  : sym_hash       (4096 x u32)
;;   115856  .. 124047  : sym_arity      (4096 x u16)
;;   124048  .. 128143  : sym_kind       (4096 x u8)
;;   128144  .. 132239  : sym_used       (4096 x u8)
;;   132240  .. 133263  : tok_kind       (1024 x u8)
;;   133264  .. 137359  : tok_off        (1024 x u32)
;;   137360  .. 141455  : tok_len        (1024 x u32)
;;   143360  .. 1716223 : input_buffer   (1,572,864 bytes)
;;   1716224 .. 2240511 : output_buffer  (524,288 bytes)

(module
  (memory (export "memory") 35)

  ;; Keyword literals (read-only)
  (data (i32.const 0)  "import")    ;; len 6
  (data (i32.const 8)  "type")      ;; len 4
  (data (i32.const 16) "interface") ;; len 9
  (data (i32.const 32) "export")    ;; len 6
  (data (i32.const 40) "function")  ;; len 8
  (data (i32.const 48) "const")     ;; len 5
  (data (i32.const 56) "let")       ;; len 3
  (data (i32.const 60) "var")       ;; len 3

  (global $g_out_pos (mut i32) (i32.const 0))
  (global $g_last_kind (mut i32) (i32.const 0))
  (global $g_last_byte (mut i32) (i32.const 0))

  (func (export "get_input_ptr") (result i32)
    (i32.const 143360))

  (func (export "get_output_ptr") (result i32)
    (i32.const 1716224))

  (func (export "get_result_ptr") (result i32)
    (i32.const 64))

  (func $is_ws (param $b i32) (result i32)
    (i32.or
      (i32.or (i32.eq (local.get $b) (i32.const 32)) (i32.eq (local.get $b) (i32.const 9)))
      (i32.or
        (i32.or (i32.eq (local.get $b) (i32.const 10)) (i32.eq (local.get $b) (i32.const 13)))
        (i32.eq (local.get $b) (i32.const 12)))))

  (func $is_ident_start (param $b i32) (result i32)
    (i32.or
      (i32.or
        (i32.and (i32.ge_u (local.get $b) (i32.const 97)) (i32.le_u (local.get $b) (i32.const 122)))
        (i32.and (i32.ge_u (local.get $b) (i32.const 65)) (i32.le_u (local.get $b) (i32.const 90))))
      (i32.or (i32.eq (local.get $b) (i32.const 95)) (i32.eq (local.get $b) (i32.const 36)))))

  (func $is_digit (param $b i32) (result i32)
    (i32.and (i32.ge_u (local.get $b) (i32.const 48)) (i32.le_u (local.get $b) (i32.const 57))))

  (func $is_ident_cont (param $b i32) (result i32)
    (i32.or (call $is_ident_start (local.get $b)) (call $is_digit (local.get $b))))

  (func $is_word_tok (param $k i32) (result i32)
    (i32.or (i32.eq (local.get $k) (i32.const 1)) (i32.eq (local.get $k) (i32.const 2))))

  (func $fnv1a_slice (param $off i32) (param $len i32) (result i32)
    (local $h i32) (local $i i32)
    (local.set $h (i32.const 0x811c9dc5))
    (local.set $i (i32.const 0))
    (block $done
      (loop $loop
        (br_if $done (i32.ge_u (local.get $i) (local.get $len)))
        (local.set $h
          (i32.mul
            (i32.xor (local.get $h) (i32.load8_u (i32.add (i32.const 143360) (i32.add (local.get $off) (local.get $i)))))
            (i32.const 0x01000193)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $loop)
      ))
    (local.get $h))

  (func $sym_insert (param $h i32) (param $arity i32) (param $kind i32)
    (local $slot i32) (local $step i32)
    (local.set $slot (i32.and (local.get $h) (i32.const 4095)))
    (local.set $step (i32.const 0))
    (block $done
      (loop $loop
        (br_if $done (i32.ge_u (local.get $step) (i32.const 4096)))
        (if (i32.or
              (i32.eqz (i32.load8_u (i32.add (i32.const 128144) (local.get $slot))))
              (i32.eq (i32.load (i32.add (i32.const 99472) (i32.shl (local.get $slot) (i32.const 2)))) (local.get $h)))
          (then
            (i32.store8 (i32.add (i32.const 128144) (local.get $slot)) (i32.const 1))
            (i32.store (i32.add (i32.const 99472) (i32.shl (local.get $slot) (i32.const 2))) (local.get $h))
            (i32.store16 (i32.add (i32.const 115856) (i32.shl (local.get $slot) (i32.const 1))) (local.get $arity))
            (i32.store8 (i32.add (i32.const 124048) (local.get $slot)) (local.get $kind))
            (return)
          ))
        (local.set $slot (i32.and (i32.add (local.get $slot) (i32.const 1)) (i32.const 4095)))
        (local.set $step (i32.add (local.get $step) (i32.const 1)))
        (br $loop)
      )))

  (func $sym_lookup (param $h i32) (result i32)
    (local $slot i32) (local $step i32)
    (local.set $slot (i32.and (local.get $h) (i32.const 4095)))
    (local.set $step (i32.const 0))
    (block $done
      (loop $loop
        (br_if $done (i32.ge_u (local.get $step) (i32.const 4096)))
        (if (i32.eqz (i32.load8_u (i32.add (i32.const 128144) (local.get $slot))))
          (then (return (i32.const -1))))
        (if (i32.eq (i32.load (i32.add (i32.const 99472) (i32.shl (local.get $slot) (i32.const 2)))) (local.get $h))
          (then (return (local.get $slot))))
        (local.set $slot (i32.and (i32.add (local.get $slot) (i32.const 1)) (i32.const 4095)))
        (local.set $step (i32.add (local.get $step) (i32.const 1)))
        (br $loop)
      ))
    (i32.const -1))

  (func $emit_byte (param $b i32)
    (local $p i32)
    (local.set $p (global.get $g_out_pos))
    (if (i32.lt_u (local.get $p) (i32.const 524288))
      (then
        (i32.store8 (i32.add (i32.const 1716224) (local.get $p)) (local.get $b))
        (global.set $g_out_pos (i32.add (local.get $p) (i32.const 1)))
      )))

  (func $emit_banner (param $mod_id i32)
    (local $dlen i32) (local $v i32) (local $i i32)
    (call $emit_byte (i32.const 47))
    (call $emit_byte (i32.const 42))
    (call $emit_byte (i32.const 109))
    (local.set $dlen (i32.const 0))
    (local.set $v (local.get $mod_id))
    (if (i32.eqz (local.get $v))
      (then
        (i32.store8 (i32.const 96) (i32.const 48))
        (local.set $dlen (i32.const 1))
      )
      (else
        (loop $l_d
          (i32.store8 (i32.add (i32.const 96) (local.get $dlen))
            (i32.add (i32.const 48) (i32.rem_u (local.get $v) (i32.const 10))))
          (local.set $dlen (i32.add (local.get $dlen) (i32.const 1)))
          (local.set $v (i32.div_u (local.get $v) (i32.const 10)))
          (br_if $l_d (i32.gt_u (local.get $v) (i32.const 0)))
        )
      ))
    (local.set $i (local.get $dlen))
    (block $e_done
      (loop $e_loop
        (br_if $e_done (i32.eqz (local.get $i)))
        (local.set $i (i32.sub (local.get $i) (i32.const 1)))
        (call $emit_byte (i32.load8_u (i32.add (i32.const 96) (local.get $i))))
        (br $e_loop)
      ))
    (call $emit_byte (i32.const 42))
    (call $emit_byte (i32.const 47))
    (call $emit_byte (i32.const 10)))

  (func $tok_eq (param $ti i32) (param $kw i32) (param $kw_len i32) (result i32)
    (local $off i32) (local $i i32)
    (if (i32.ne (i32.load8_u (i32.add (i32.const 132240) (local.get $ti))) (i32.const 1))
      (then (return (i32.const 0))))
    (if (i32.ne (i32.load (i32.add (i32.const 137360) (i32.shl (local.get $ti) (i32.const 2)))) (local.get $kw_len))
      (then (return (i32.const 0))))
    (local.set $off (i32.load (i32.add (i32.const 133264) (i32.shl (local.get $ti) (i32.const 2)))))
    (local.set $i (i32.const 0))
    (block $done
      (loop $loop
        (br_if $done (i32.ge_u (local.get $i) (local.get $kw_len)))
        (if (i32.ne
              (i32.load8_u (i32.add (i32.const 143360) (i32.add (local.get $off) (local.get $i))))
              (i32.load8_u (i32.add (local.get $kw) (local.get $i))))
          (then (return (i32.const 0))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $loop)
      ))
    (i32.const 1))

  (func $tok_is_punct (param $ti i32) (param $ch i32) (result i32)
    (if (i32.ne (i32.load8_u (i32.add (i32.const 132240) (local.get $ti))) (i32.const 4))
      (then (return (i32.const 0))))
    (i32.eq
      (i32.load8_u (i32.add (i32.const 143360) (i32.load (i32.add (i32.const 133264) (i32.shl (local.get $ti) (i32.const 2))))))
      (local.get $ch)))

  (func $skip_type_until (param $ti i32) (param $ntok i32) (param $mode i32) (result i32)
    (local $d_paren i32) (local $d_brace i32) (local $d_brack i32) (local $d_angle i32)
    (local $c i32)
    (local.set $d_paren (i32.const 0))
    (local.set $d_brace (i32.const 0))
    (local.set $d_brack (i32.const 0))
    (local.set $d_angle (i32.const 0))
    (block $done
      (loop $loop
        (br_if $done (i32.ge_u (local.get $ti) (local.get $ntok)))
        (if (i32.eq (i32.load8_u (i32.add (i32.const 132240) (local.get $ti))) (i32.const 4))
          (then
            (local.set $c
              (i32.load8_u (i32.add (i32.const 143360) (i32.load (i32.add (i32.const 133264) (i32.shl (local.get $ti) (i32.const 2)))))))
            (if (i32.eqz (i32.or (i32.or (local.get $d_paren) (local.get $d_brace)) (i32.or (local.get $d_brack) (local.get $d_angle))))
              (then
                (if (i32.and (i32.eq (local.get $mode) (i32.const 0))
                      (i32.or (i32.eq (local.get $c) (i32.const 44))
                              (i32.or (i32.eq (local.get $c) (i32.const 41)) (i32.eq (local.get $c) (i32.const 61)))))
                  (then (br $done)))
                (if (i32.and (i32.eq (local.get $mode) (i32.const 1))
                      (i32.or (i32.eq (local.get $c) (i32.const 123)) (i32.eq (local.get $c) (i32.const 59))))
                  (then (br $done)))
                (if (i32.and (i32.eq (local.get $mode) (i32.const 2))
                      (i32.or (i32.eq (local.get $c) (i32.const 61))
                              (i32.or (i32.eq (local.get $c) (i32.const 59)) (i32.eq (local.get $c) (i32.const 44)))))
                  (then (br $done)))
                (if (i32.and (i32.eq (local.get $mode) (i32.const 3)) (i32.eq (local.get $c) (i32.const 59)))
                  (then (br $done)))
              ))
            (if (i32.eq (local.get $c) (i32.const 40)) (then (local.set $d_paren (i32.add (local.get $d_paren) (i32.const 1))))
              (else (if (i32.and (i32.eq (local.get $c) (i32.const 41)) (i32.gt_u (local.get $d_paren) (i32.const 0)))
                (then (local.set $d_paren (i32.sub (local.get $d_paren) (i32.const 1))))
                (else (if (i32.eq (local.get $c) (i32.const 123)) (then (local.set $d_brace (i32.add (local.get $d_brace) (i32.const 1))))
                  (else (if (i32.and (i32.eq (local.get $c) (i32.const 125)) (i32.gt_u (local.get $d_brace) (i32.const 0)))
                    (then (local.set $d_brace (i32.sub (local.get $d_brace) (i32.const 1))))
                    (else (if (i32.eq (local.get $c) (i32.const 91)) (then (local.set $d_brack (i32.add (local.get $d_brack) (i32.const 1))))
                      (else (if (i32.and (i32.eq (local.get $c) (i32.const 93)) (i32.gt_u (local.get $d_brack) (i32.const 0)))
                        (then (local.set $d_brack (i32.sub (local.get $d_brack) (i32.const 1))))
                        (else (if (i32.eq (local.get $c) (i32.const 60)) (then (local.set $d_angle (i32.add (local.get $d_angle) (i32.const 1))))
                          (else (if (i32.and (i32.eq (local.get $c) (i32.const 62)) (i32.gt_u (local.get $d_angle) (i32.const 0)))
                            (then (local.set $d_angle (i32.sub (local.get $d_angle) (i32.const 1)))))))))))))))))))
          ))
        (local.set $ti (i32.add (local.get $ti) (i32.const 1)))
        (br $loop)
      ))
    (local.get $ti))

  (func $emit_token (param $ti i32)
    (local $k i32) (local $off i32) (local $len i32) (local $first_b i32) (local $p i32)
    (local.set $k (i32.load8_u (i32.add (i32.const 132240) (local.get $ti))))
    (local.set $off (i32.load (i32.add (i32.const 133264) (i32.shl (local.get $ti) (i32.const 2)))))
    (local.set $len (i32.load (i32.add (i32.const 137360) (i32.shl (local.get $ti) (i32.const 2)))))
    (local.set $first_b (i32.load8_u (i32.add (i32.const 143360) (local.get $off))))
    (if (i32.ne (global.get $g_last_byte) (i32.const 0))
      (then
        (if (i32.or
              (i32.and (call $is_word_tok (global.get $g_last_kind)) (call $is_word_tok (local.get $k)))
              (i32.or
                (i32.and (i32.eq (global.get $g_last_byte) (i32.const 43)) (i32.eq (local.get $first_b) (i32.const 43)))
                (i32.and (i32.eq (global.get $g_last_byte) (i32.const 45)) (i32.eq (local.get $first_b) (i32.const 45)))))
          (then (call $emit_byte (i32.const 32))))))
    (local.set $p (i32.const 0))
    (block $cp_done
      (loop $cp_loop
        (br_if $cp_done (i32.ge_u (local.get $p) (local.get $len)))
        (call $emit_byte (i32.load8_u (i32.add (i32.const 143360) (i32.add (local.get $off) (local.get $p)))))
        (local.set $p (i32.add (local.get $p) (i32.const 1)))
        (br $cp_loop)
      ))
    (global.set $g_last_kind (local.get $k))
    (global.set $g_last_byte (i32.load8_u (i32.add (i32.const 143359) (i32.add (local.get $off) (local.get $len)))))
    (if (i32.and (i32.eq (local.get $k) (i32.const 4))
          (i32.or (i32.eq (local.get $first_b) (i32.const 59))
                  (i32.or (i32.eq (local.get $first_b) (i32.const 123)) (i32.eq (local.get $first_b) (i32.const 125)))))
      (then
        (call $emit_byte (i32.const 10))
        (global.set $g_last_kind (i32.const 0))
        (global.set $g_last_byte (i32.const 0))
      )))

  (func $fail_zero (result i32)
    (i32.store (i32.const 64) (i32.const 0))
    (i32.store (i32.const 68) (i32.const 0))
    (i32.store (i32.const 72) (i32.const 0))
    (i32.store (i32.const 76) (i32.const 0))
    (i32.store (i32.const 80) (i32.const 0))
    (i32.store (i32.const 84) (i32.const 0))
    (i32.const 0))

  (func $is_var_kw (param $ti i32) (result i32)
    (i32.or
      (call $tok_eq (local.get $ti) (i32.const 48) (i32.const 5))
      (i32.or
        (call $tok_eq (local.get $ti) (i32.const 56) (i32.const 3))
        (call $tok_eq (local.get $ti) (i32.const 60) (i32.const 3)))))

  (func (export "ts_rebuild") (param $input_len i32) (result i32)
    (local $module_count i32) (local $edited_id i32)
    (local $m i32) (local $pos i32) (local $total_edges i32)
    (local $imp_count i32) (local $k i32) (local $dep i32) (local $src_off i32) (local $src_len i32)
    (local $sum i32) (local $start i32) (local $cnt i32) (local $cur_slot i32)
    (local $q_head i32) (local $q_tail i32) (local $cur i32) (local $e i32) (local $e_end i32) (local $nxt i32)
    (local $rebuilt_modules i32) (local $i i32)
    (local $stripped_decls i32) (local $exported_symbols i32) (local $validation_errors i32)
    (local $end i32) (local $ntok i32) (local $b i32) (local $q i32) (local $s0 i32) (local $c i32)
    (local $brace_depth i32) (local $ti i32) (local $depth i32)
    (local $is_export i32) (local $fn_hash i32) (local $param_count i32) (local $dp i32)
    (local $is_var_decl i32) (local $is_export_var i32)
    (local $slot i32) (local $p i32) (local $arg_count i32)
    (local $out_len i32) (local $bundle_hash i32)

    (global.set $g_out_pos (i32.const 0))

    (if (i32.or (i32.lt_u (local.get $input_len) (i32.const 8))
                (i32.gt_u (local.get $input_len) (i32.const 1572864)))
      (then (return (call $fail_zero))))

    (local.set $module_count (i32.load (i32.const 143360)))
    (local.set $edited_id (i32.load (i32.const 143364)))
    (if (i32.or
          (i32.or (i32.eqz (local.get $module_count)) (i32.gt_u (local.get $module_count) (i32.const 1024)))
          (i32.ge_u (local.get $edited_id) (local.get $module_count)))
      (then (return (call $fail_zero))))

    ;; Zero rev_deg & visited
    (local.set $m (i32.const 0))
    (loop $l_init
      (i32.store (i32.add (i32.const 49280) (i32.shl (local.get $m) (i32.const 2))) (i32.const 0))
      (i32.store8 (i32.add (i32.const 94352) (local.get $m)) (i32.const 0))
      (local.set $m (i32.add (local.get $m) (i32.const 1)))
      (br_if $l_init (i32.lt_u (local.get $m) (local.get $module_count)))
    )

    ;; Parse module table
    (local.set $pos (i32.const 8))
    (local.set $total_edges (i32.const 0))
    (local.set $m (i32.const 0))
    (loop $l_parse
      (if (i32.gt_u (i32.add (local.get $pos) (i32.const 4)) (local.get $input_len))
        (then (return (call $fail_zero))))
      (local.set $imp_count (i32.load (i32.add (i32.const 143360) (local.get $pos))))
      (local.set $pos (i32.add (local.get $pos) (i32.const 4)))
      (if (i32.or
            (i32.or (i32.gt_u (local.get $imp_count) (i32.const 16))
                    (i32.gt_u (i32.add (i32.add (local.get $pos) (i32.shl (local.get $imp_count) (i32.const 2))) (i32.const 8)) (local.get $input_len)))
            (i32.gt_u (i32.add (local.get $total_edges) (local.get $imp_count)) (i32.const 8192)))
        (then (return (call $fail_zero))))

      (i32.store (i32.add (i32.const 128) (i32.shl (local.get $m) (i32.const 2))) (local.get $total_edges))
      (i32.store (i32.add (i32.const 4224) (i32.shl (local.get $m) (i32.const 2))) (local.get $imp_count))
      (local.set $k (i32.const 0))
      (block $imp_done
        (loop $imp_loop
          (br_if $imp_done (i32.ge_u (local.get $k) (local.get $imp_count)))
          (local.set $dep (i32.load (i32.add (i32.const 143360) (local.get $pos))))
          (local.set $pos (i32.add (local.get $pos) (i32.const 4)))
          (if (i32.ge_u (local.get $dep) (local.get $module_count)) (then (return (call $fail_zero))))
          (i32.store (i32.add (i32.const 8320) (i32.shl (local.get $total_edges) (i32.const 2))) (local.get $dep))
          (local.set $total_edges (i32.add (local.get $total_edges) (i32.const 1)))
          (local.set $cur_slot (i32.add (i32.const 49280) (i32.shl (local.get $dep) (i32.const 2))))
          (i32.store (local.get $cur_slot) (i32.add (i32.load (local.get $cur_slot)) (i32.const 1)))
          (local.set $k (i32.add (local.get $k) (i32.const 1)))
          (br $imp_loop)
        ))

      (local.set $src_off (i32.load (i32.add (i32.const 143360) (local.get $pos))))
      (local.set $src_len (i32.load (i32.add (i32.const 143364) (local.get $pos))))
      (local.set $pos (i32.add (local.get $pos) (i32.const 8)))
      (if (i32.or (i32.gt_u (local.get $src_off) (local.get $input_len))
                  (i32.gt_u (local.get $src_len) (i32.sub (local.get $input_len) (local.get $src_off))))
        (then (return (call $fail_zero))))
      (i32.store (i32.add (i32.const 41088) (i32.shl (local.get $m) (i32.const 2))) (local.get $src_off))
      (i32.store (i32.add (i32.const 45184) (i32.shl (local.get $m) (i32.const 2))) (local.get $src_len))

      (local.set $m (i32.add (local.get $m) (i32.const 1)))
      (br_if $l_parse (i32.lt_u (local.get $m) (local.get $module_count)))
    )

    ;; Build CSR reverse-dependency adjacency graph
    (local.set $sum (i32.const 0))
    (local.set $m (i32.const 0))
    (loop $l_csr_h
      (i32.store (i32.add (i32.const 53376) (i32.shl (local.get $m) (i32.const 2))) (local.get $sum))
      (i32.store (i32.add (i32.const 57488) (i32.shl (local.get $m) (i32.const 2))) (local.get $sum))
      (local.set $sum (i32.add (local.get $sum) (i32.load (i32.add (i32.const 49280) (i32.shl (local.get $m) (i32.const 2))))))
      (local.set $m (i32.add (local.get $m) (i32.const 1)))
      (br_if $l_csr_h (i32.lt_u (local.get $m) (local.get $module_count)))
    )
    (i32.store (i32.add (i32.const 53376) (i32.shl (local.get $module_count) (i32.const 2))) (local.get $sum))

    (local.set $m (i32.const 0))
    (loop $l_csr_e
      (local.set $start (i32.load (i32.add (i32.const 128) (i32.shl (local.get $m) (i32.const 2)))))
      (local.set $cnt   (i32.load (i32.add (i32.const 4224) (i32.shl (local.get $m) (i32.const 2)))))
      (local.set $k (i32.const 0))
      (block $ce_done
        (loop $ce_loop
          (br_if $ce_done (i32.ge_u (local.get $k) (local.get $cnt)))
          (local.set $dep (i32.load (i32.add (i32.const 8320) (i32.shl (i32.add (local.get $start) (local.get $k)) (i32.const 2)))))
          (local.set $cur_slot (i32.add (i32.const 57488) (i32.shl (local.get $dep) (i32.const 2))))
          (local.set $cur (i32.load (local.get $cur_slot)))
          (i32.store (local.get $cur_slot) (i32.add (local.get $cur) (i32.const 1)))
          (i32.store (i32.add (i32.const 61584) (i32.shl (local.get $cur) (i32.const 2))) (local.get $m))
          (local.set $k (i32.add (local.get $k) (i32.const 1)))
          (br $ce_loop)
        ))
      (local.set $m (i32.add (local.get $m) (i32.const 1)))
      (br_if $l_csr_e (i32.lt_u (local.get $m) (local.get $module_count)))
    )

    ;; BFS from edited_id
    (local.set $q_head (i32.const 0))
    (local.set $q_tail (i32.const 1))
    (i32.store8 (i32.add (i32.const 94352) (local.get $edited_id)) (i32.const 1))
    (i32.store (i32.const 95376) (local.get $edited_id))

    (block $bfs_done
      (loop $bfs_loop
        (br_if $bfs_done (i32.ge_u (local.get $q_head) (local.get $q_tail)))
        (local.set $cur (i32.load (i32.add (i32.const 95376) (i32.shl (local.get $q_head) (i32.const 2)))))
        (local.set $q_head (i32.add (local.get $q_head) (i32.const 1)))
        (local.set $e (i32.load (i32.add (i32.const 53376) (i32.shl (local.get $cur) (i32.const 2)))))
        (local.set $e_end (i32.load (i32.add (i32.const 53380) (i32.shl (local.get $cur) (i32.const 2)))))
        (block $adj_done
          (loop $adj_loop
            (br_if $adj_done (i32.ge_u (local.get $e) (local.get $e_end)))
            (local.set $nxt (i32.load (i32.add (i32.const 61584) (i32.shl (local.get $e) (i32.const 2)))))
            (if (i32.eqz (i32.load8_u (i32.add (i32.const 94352) (local.get $nxt))))
              (then
                (i32.store8 (i32.add (i32.const 94352) (local.get $nxt)) (i32.const 1))
                (i32.store (i32.add (i32.const 95376) (i32.shl (local.get $q_tail) (i32.const 2))) (local.get $nxt))
                (local.set $q_tail (i32.add (local.get $q_tail) (i32.const 1)))
              ))
            (local.set $e (i32.add (local.get $e) (i32.const 1)))
            (br $adj_loop)
          ))
        (br $bfs_loop)
      ))
    (local.set $rebuilt_modules (local.get $q_tail))

    ;; Clear sym_used (4096 bytes = 1024 u32s at 128144)
    (local.set $i (i32.const 0))
    (loop $l_clrsym
      (i32.store (i32.add (i32.const 128144) (i32.shl (local.get $i) (i32.const 2))) (i32.const 0))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $l_clrsym (i32.lt_u (local.get $i) (i32.const 1024)))
    )

    (local.set $stripped_decls (i32.const 0))
    (local.set $exported_symbols (i32.const 0))
    (local.set $validation_errors (i32.const 0))

    ;; Rebuild invalidated modules in module_id order
    (local.set $m (i32.const 0))
    (block $mods_done
      (loop $mods_loop
        (br_if $mods_done (i32.ge_u (local.get $m) (local.get $module_count)))
        (if (i32.ne (i32.load8_u (i32.add (i32.const 94352) (local.get $m))) (i32.const 0))
          (then
            ;; Lex module source into tok_kind/tok_off/tok_len
            (local.set $start (i32.load (i32.add (i32.const 41088) (i32.shl (local.get $m) (i32.const 2)))))
            (local.set $end (i32.add (local.get $start) (i32.load (i32.add (i32.const 45184) (i32.shl (local.get $m) (i32.const 2))))))
            (local.set $ntok (i32.const 0))
            (local.set $i (local.get $start))

            (block $lex_done
              (loop $lex_loop
                (br_if $lex_done (i32.or (i32.ge_u (local.get $i) (local.get $end)) (i32.ge_u (local.get $ntok) (i32.const 1024))))
                (local.set $b (i32.load8_u (i32.add (i32.const 143360) (local.get $i))))
                (if (call $is_ws (local.get $b))
                  (then
                    (local.set $i (i32.add (local.get $i) (i32.const 1)))
                    (br $lex_loop)
                  ))
                (if (i32.and (i32.eq (local.get $b) (i32.const 47))
                      (i32.and (i32.lt_u (i32.add (local.get $i) (i32.const 1)) (local.get $end))
                               (i32.eq (i32.load8_u (i32.add (i32.const 143361) (local.get $i))) (i32.const 47))))
                  (then
                    (local.set $i (i32.add (local.get $i) (i32.const 2)))
                    (block $lc_done
                      (loop $lc_loop
                        (br_if $lc_done (i32.ge_u (local.get $i) (local.get $end)))
                        (local.set $c (i32.load8_u (i32.add (i32.const 143360) (local.get $i))))
                        (br_if $lc_done (i32.or (i32.eq (local.get $c) (i32.const 10)) (i32.eq (local.get $c) (i32.const 13))))
                        (local.set $i (i32.add (local.get $i) (i32.const 1)))
                        (br $lc_loop)
                      ))
                    (br $lex_loop)
                  ))
                (if (i32.and (i32.eq (local.get $b) (i32.const 47))
                      (i32.and (i32.lt_u (i32.add (local.get $i) (i32.const 1)) (local.get $end))
                               (i32.eq (i32.load8_u (i32.add (i32.const 143361) (local.get $i))) (i32.const 42))))
                  (then
                    (local.set $i (i32.add (local.get $i) (i32.const 2)))
                    (block $bc_done
                      (loop $bc_loop
                        (br_if $bc_done (i32.ge_u (i32.add (local.get $i) (i32.const 1)) (local.get $end)))
                        (br_if $bc_done
                          (i32.and
                            (i32.eq (i32.load8_u (i32.add (i32.const 143360) (local.get $i))) (i32.const 42))
                            (i32.eq (i32.load8_u (i32.add (i32.const 143361) (local.get $i))) (i32.const 47))))
                        (local.set $i (i32.add (local.get $i) (i32.const 1)))
                        (br $bc_loop)
                      ))
                    (if (i32.lt_u (i32.add (local.get $i) (i32.const 1)) (local.get $end))
                      (then (local.set $i (i32.add (local.get $i) (i32.const 2))))
                      (else (local.set $i (local.get $end))))
                    (br $lex_loop)
                  ))
                (if (i32.or (i32.eq (local.get $b) (i32.const 34)) (i32.eq (local.get $b) (i32.const 39)))
                  (then
                    (local.set $q (local.get $b))
                    (local.set $s0 (local.get $i))
                    (local.set $i (i32.add (local.get $i) (i32.const 1)))
                    (block $st_done
                      (loop $st_loop
                        (br_if $st_done (i32.ge_u (local.get $i) (local.get $end)))
                        (local.set $c (i32.load8_u (i32.add (i32.const 143360) (local.get $i))))
                        (local.set $i (i32.add (local.get $i) (i32.const 1)))
                        (if (i32.and (i32.eq (local.get $c) (i32.const 92)) (i32.lt_u (local.get $i) (local.get $end)))
                          (then (local.set $i (i32.add (local.get $i) (i32.const 1))))
                          (else (br_if $st_done (i32.eq (local.get $c) (local.get $q)))))
                        (br $st_loop)
                      ))
                    (i32.store8 (i32.add (i32.const 132240) (local.get $ntok)) (i32.const 3))
                    (i32.store (i32.add (i32.const 133264) (i32.shl (local.get $ntok) (i32.const 2))) (local.get $s0))
                    (i32.store (i32.add (i32.const 137360) (i32.shl (local.get $ntok) (i32.const 2))) (i32.sub (local.get $i) (local.get $s0)))
                    (local.set $ntok (i32.add (local.get $ntok) (i32.const 1)))
                    (br $lex_loop)
                  ))
                (if (call $is_ident_start (local.get $b))
                  (then
                    (local.set $s0 (local.get $i))
                    (local.set $i (i32.add (local.get $i) (i32.const 1)))
                    (block $id_done
                      (loop $id_loop
                        (br_if $id_done (i32.ge_u (local.get $i) (local.get $end)))
                        (br_if $id_done (i32.eqz (call $is_ident_cont (i32.load8_u (i32.add (i32.const 143360) (local.get $i))))))
                        (local.set $i (i32.add (local.get $i) (i32.const 1)))
                        (br $id_loop)
                      ))
                    (i32.store8 (i32.add (i32.const 132240) (local.get $ntok)) (i32.const 1))
                    (i32.store (i32.add (i32.const 133264) (i32.shl (local.get $ntok) (i32.const 2))) (local.get $s0))
                    (i32.store (i32.add (i32.const 137360) (i32.shl (local.get $ntok) (i32.const 2))) (i32.sub (local.get $i) (local.get $s0)))
                    (local.set $ntok (i32.add (local.get $ntok) (i32.const 1)))
                    (br $lex_loop)
                  ))
                (if (call $is_digit (local.get $b))
                  (then
                    (local.set $s0 (local.get $i))
                    (local.set $i (i32.add (local.get $i) (i32.const 1)))
                    (block $nm_done
                      (loop $nm_loop
                        (br_if $nm_done (i32.ge_u (local.get $i) (local.get $end)))
                        (local.set $c (i32.load8_u (i32.add (i32.const 143360) (local.get $i))))
                        (br_if $nm_done (i32.and (i32.eqz (call $is_ident_cont (local.get $c))) (i32.ne (local.get $c) (i32.const 46))))
                        (local.set $i (i32.add (local.get $i) (i32.const 1)))
                        (br $nm_loop)
                      ))
                    (i32.store8 (i32.add (i32.const 132240) (local.get $ntok)) (i32.const 2))
                    (i32.store (i32.add (i32.const 133264) (i32.shl (local.get $ntok) (i32.const 2))) (local.get $s0))
                    (i32.store (i32.add (i32.const 137360) (i32.shl (local.get $ntok) (i32.const 2))) (i32.sub (local.get $i) (local.get $s0)))
                    (local.set $ntok (i32.add (local.get $ntok) (i32.const 1)))
                    (br $lex_loop)
                  ))
                (i32.store8 (i32.add (i32.const 132240) (local.get $ntok)) (i32.const 4))
                (i32.store (i32.add (i32.const 133264) (i32.shl (local.get $ntok) (i32.const 2))) (local.get $i))
                (i32.store (i32.add (i32.const 137360) (i32.shl (local.get $ntok) (i32.const 2))) (i32.const 1))
                (local.set $ntok (i32.add (local.get $ntok) (i32.const 1)))
                (local.set $i (i32.add (local.get $i) (i32.const 1)))
                (br $lex_loop)
              ))

            (call $emit_banner (local.get $m))
            (global.set $g_last_kind (i32.const 0))
            (global.set $g_last_byte (i32.const 0))
            (local.set $brace_depth (i32.const 0))
            (local.set $ti (i32.const 0))

            (block $tok_done
              (loop $tok_loop
                (br_if $tok_done (i32.ge_u (local.get $ti) (local.get $ntok)))

                ;; 1. import type ... ;
                (if (i32.and (i32.eqz (local.get $brace_depth))
                      (i32.and (call $tok_eq (local.get $ti) (i32.const 0) (i32.const 6))
                        (i32.and (i32.lt_u (i32.add (local.get $ti) (i32.const 1)) (local.get $ntok))
                                 (call $tok_eq (i32.add (local.get $ti) (i32.const 1)) (i32.const 8) (i32.const 4)))))
                  (then
                    (local.set $stripped_decls (i32.add (local.get $stripped_decls) (i32.const 1)))
                    (local.set $ti (i32.add (local.get $ti) (i32.const 2)))
                    (block $it_done
                      (loop $it_loop
                        (br_if $it_done (i32.ge_u (local.get $ti) (local.get $ntok)))
                        (br_if $it_done (call $tok_is_punct (local.get $ti) (i32.const 59)))
                        (local.set $ti (i32.add (local.get $ti) (i32.const 1)))
                        (br $it_loop)
                      ))
                    (if (i32.lt_u (local.get $ti) (local.get $ntok))
                      (then (local.set $ti (i32.add (local.get $ti) (i32.const 1)))))
                    (br $tok_loop)
                  ))

                ;; 2. [export] interface Name ... { ... }
                (if (i32.and (i32.eqz (local.get $brace_depth))
                      (i32.or
                        (call $tok_eq (local.get $ti) (i32.const 16) (i32.const 9))
                        (i32.and (call $tok_eq (local.get $ti) (i32.const 32) (i32.const 6))
                          (i32.and (i32.lt_u (i32.add (local.get $ti) (i32.const 1)) (local.get $ntok))
                                   (call $tok_eq (i32.add (local.get $ti) (i32.const 1)) (i32.const 16) (i32.const 9))))))
                  (then
                    (local.set $stripped_decls (i32.add (local.get $stripped_decls) (i32.const 1)))
                    (if (call $tok_eq (local.get $ti) (i32.const 32) (i32.const 6))
                      (then (local.set $ti (i32.add (local.get $ti) (i32.const 1)))))
                    (local.set $ti (i32.add (local.get $ti) (i32.const 1)))
                    (block $if1_done
                      (loop $if1_loop
                        (br_if $if1_done (i32.ge_u (local.get $ti) (local.get $ntok)))
                        (br_if $if1_done (call $tok_is_punct (local.get $ti) (i32.const 123)))
                        (local.set $ti (i32.add (local.get $ti) (i32.const 1)))
                        (br $if1_loop)
                      ))
                    (if (i32.lt_u (local.get $ti) (local.get $ntok))
                      (then
                        (local.set $depth (i32.const 1))
                        (local.set $ti (i32.add (local.get $ti) (i32.const 1)))
                        (block $if2_done
                          (loop $if2_loop
                            (br_if $if2_done (i32.or (i32.ge_u (local.get $ti) (local.get $ntok)) (i32.eqz (local.get $depth))))
                            (if (call $tok_is_punct (local.get $ti) (i32.const 123))
                              (then (local.set $depth (i32.add (local.get $depth) (i32.const 1))))
                              (else
                                (if (call $tok_is_punct (local.get $ti) (i32.const 125))
                                  (then (local.set $depth (i32.sub (local.get $depth) (i32.const 1)))))))
                            (local.set $ti (i32.add (local.get $ti) (i32.const 1)))
                            (br $if2_loop)
                          ))))
                    (br $tok_loop)
                  ))

                ;; 3. [export] type Name = ... ;
                (if (i32.and (i32.eqz (local.get $brace_depth))
                      (i32.or
                        (call $tok_eq (local.get $ti) (i32.const 8) (i32.const 4))
                        (i32.and (call $tok_eq (local.get $ti) (i32.const 32) (i32.const 6))
                          (i32.and (i32.lt_u (i32.add (local.get $ti) (i32.const 1)) (local.get $ntok))
                                   (call $tok_eq (i32.add (local.get $ti) (i32.const 1)) (i32.const 8) (i32.const 4))))))
                  (then
                    (local.set $stripped_decls (i32.add (local.get $stripped_decls) (i32.const 1)))
                    (if (call $tok_eq (local.get $ti) (i32.const 32) (i32.const 6))
                      (then (local.set $ti (i32.add (local.get $ti) (i32.const 1)))))
                    (local.set $ti (call $skip_type_until (i32.add (local.get $ti) (i32.const 1)) (local.get $ntok) (i32.const 3)))
                    (if (i32.and (i32.lt_u (local.get $ti) (local.get $ntok)) (call $tok_is_punct (local.get $ti) (i32.const 59)))
                      (then (local.set $ti (i32.add (local.get $ti) (i32.const 1)))))
                    (br $tok_loop)
                  ))

                ;; 4. [export] function name(params): RetType {
                (if (i32.or
                      (call $tok_eq (local.get $ti) (i32.const 40) (i32.const 8))
                      (i32.and (call $tok_eq (local.get $ti) (i32.const 32) (i32.const 6))
                        (i32.and (i32.lt_u (i32.add (local.get $ti) (i32.const 1)) (local.get $ntok))
                                 (call $tok_eq (i32.add (local.get $ti) (i32.const 1)) (i32.const 40) (i32.const 8)))))
                  (then
                    (local.set $is_export (call $tok_eq (local.get $ti) (i32.const 32) (i32.const 6)))
                    (if (local.get $is_export)
                      (then
                        (local.set $exported_symbols (i32.add (local.get $exported_symbols) (i32.const 1)))
                        (call $emit_token (local.get $ti))
                        (local.set $ti (i32.add (local.get $ti) (i32.const 1)))
                      ))
                    (call $emit_token (local.get $ti))
                    (local.set $ti (i32.add (local.get $ti) (i32.const 1)))
                    (local.set $fn_hash (i32.const 0))
                    (if (i32.and (i32.lt_u (local.get $ti) (local.get $ntok))
                                 (i32.eq (i32.load8_u (i32.add (i32.const 132240) (local.get $ti))) (i32.const 1)))
                      (then
                        (local.set $fn_hash
                          (call $fnv1a_slice
                            (i32.load (i32.add (i32.const 133264) (i32.shl (local.get $ti) (i32.const 2))))
                            (i32.load (i32.add (i32.const 137360) (i32.shl (local.get $ti) (i32.const 2))))))
                        (call $emit_token (local.get $ti))
                        (local.set $ti (i32.add (local.get $ti) (i32.const 1)))
                      )
                      (else
                        (local.set $validation_errors (i32.add (local.get $validation_errors) (i32.const 1)))
                        (br $tok_loop)
                      ))
                    (if (i32.and (i32.lt_u (local.get $ti) (local.get $ntok)) (call $tok_is_punct (local.get $ti) (i32.const 40)))
                      (then
                        (call $emit_token (local.get $ti))
                        (local.set $ti (i32.add (local.get $ti) (i32.const 1)))
                        (local.set $param_count (i32.const 0))
                        (block $par_done
                          (loop $par_loop
                            (br_if $par_done (i32.ge_u (local.get $ti) (local.get $ntok)))
                            (br_if $par_done (call $tok_is_punct (local.get $ti) (i32.const 41)))
                            (if (i32.eq (i32.load8_u (i32.add (i32.const 132240) (local.get $ti))) (i32.const 1))
                              (then
                                (local.set $param_count (i32.add (local.get $param_count) (i32.const 1)))
                                (call $emit_token (local.get $ti))
                                (local.set $ti (i32.add (local.get $ti) (i32.const 1)))
                                (if (i32.and (i32.lt_u (local.get $ti) (local.get $ntok)) (call $tok_is_punct (local.get $ti) (i32.const 63)))
                                  (then (local.set $ti (i32.add (local.get $ti) (i32.const 1)))))
                                (if (i32.and (i32.lt_u (local.get $ti) (local.get $ntok)) (call $tok_is_punct (local.get $ti) (i32.const 58)))
                                  (then
                                    (local.set $stripped_decls (i32.add (local.get $stripped_decls) (i32.const 1)))
                                    (local.set $ti (call $skip_type_until (i32.add (local.get $ti) (i32.const 1)) (local.get $ntok) (i32.const 0)))
                                  ))
                                (if (i32.and (i32.lt_u (local.get $ti) (local.get $ntok)) (call $tok_is_punct (local.get $ti) (i32.const 61)))
                                  (then
                                    (call $emit_token (local.get $ti))
                                    (local.set $ti (i32.add (local.get $ti) (i32.const 1)))
                                    (local.set $dp (i32.const 0))
                                    (block $def_done
                                      (loop $def_loop
                                        (br_if $def_done (i32.ge_u (local.get $ti) (local.get $ntok)))
                                        (if (i32.eq (i32.load8_u (i32.add (i32.const 132240) (local.get $ti))) (i32.const 4))
                                          (then
                                            (local.set $c
                                              (i32.load8_u (i32.add (i32.const 143360) (i32.load (i32.add (i32.const 133264) (i32.shl (local.get $ti) (i32.const 2)))))))
                                            (br_if $def_done
                                              (i32.and (i32.eqz (local.get $dp))
                                                       (i32.or (i32.eq (local.get $c) (i32.const 44)) (i32.eq (local.get $c) (i32.const 41)))))
                                            (if (i32.or (i32.eq (local.get $c) (i32.const 40))
                                                        (i32.or (i32.eq (local.get $c) (i32.const 123)) (i32.eq (local.get $c) (i32.const 91))))
                                              (then (local.set $dp (i32.add (local.get $dp) (i32.const 1))))
                                              (else
                                                (if (i32.and (i32.gt_u (local.get $dp) (i32.const 0))
                                                      (i32.or (i32.eq (local.get $c) (i32.const 41))
                                                              (i32.or (i32.eq (local.get $c) (i32.const 125)) (i32.eq (local.get $c) (i32.const 93)))))
                                                  (then (local.set $dp (i32.sub (local.get $dp) (i32.const 1)))))))
                                          ))
                                        (call $emit_token (local.get $ti))
                                        (local.set $ti (i32.add (local.get $ti) (i32.const 1)))
                                        (br $def_loop)
                                      ))
                                  ))
                                (if (i32.and (i32.lt_u (local.get $ti) (local.get $ntok)) (call $tok_is_punct (local.get $ti) (i32.const 44)))
                                  (then
                                    (call $emit_token (local.get $ti))
                                    (local.set $ti (i32.add (local.get $ti) (i32.const 1)))
                                  ))
                              )
                              (else
                                (local.set $validation_errors (i32.add (local.get $validation_errors) (i32.const 1)))
                                (call $emit_token (local.get $ti))
                                (local.set $ti (i32.add (local.get $ti) (i32.const 1)))
                              ))
                            (br $par_loop)
                          ))
                        (if (i32.and (i32.lt_u (local.get $ti) (local.get $ntok)) (call $tok_is_punct (local.get $ti) (i32.const 41)))
                          (then
                            (call $emit_token (local.get $ti))
                            (local.set $ti (i32.add (local.get $ti) (i32.const 1)))
                          )
                          (else
                            (local.set $validation_errors (i32.add (local.get $validation_errors) (i32.const 1)))
                          ))
                        (if (local.get $is_export)
                          (then (call $sym_insert (local.get $fn_hash) (local.get $param_count) (i32.const 1))))
                      ))
                    (if (i32.and (i32.lt_u (local.get $ti) (local.get $ntok)) (call $tok_is_punct (local.get $ti) (i32.const 58)))
                      (then
                        (local.set $stripped_decls (i32.add (local.get $stripped_decls) (i32.const 1)))
                        (local.set $ti (call $skip_type_until (i32.add (local.get $ti) (i32.const 1)) (local.get $ntok) (i32.const 1)))
                      ))
                    (br $tok_loop)
                  ))

                ;; 5. [export] (const | let | var) ident [: Type] = ...
                (local.set $is_var_decl (call $is_var_kw (local.get $ti)))
                (local.set $is_export_var
                  (i32.and (call $tok_eq (local.get $ti) (i32.const 32) (i32.const 6))
                    (i32.and (i32.lt_u (i32.add (local.get $ti) (i32.const 1)) (local.get $ntok))
                             (call $is_var_kw (i32.add (local.get $ti) (i32.const 1))))))
                (if (i32.or (local.get $is_var_decl) (local.get $is_export_var))
                  (then
                    (if (local.get $is_export_var)
                      (then
                        (local.set $exported_symbols (i32.add (local.get $exported_symbols) (i32.const 1)))
                        (call $emit_token (local.get $ti))
                        (local.set $ti (i32.add (local.get $ti) (i32.const 1)))
                      ))
                    (call $emit_token (local.get $ti))
                    (local.set $ti (i32.add (local.get $ti) (i32.const 1)))
                    (if (i32.and (i32.lt_u (local.get $ti) (local.get $ntok))
                                 (i32.eq (i32.load8_u (i32.add (i32.const 132240) (local.get $ti))) (i32.const 1)))
                      (then
                        (if (local.get $is_export_var)
                          (then
                            (call $sym_insert
                              (call $fnv1a_slice
                                (i32.load (i32.add (i32.const 133264) (i32.shl (local.get $ti) (i32.const 2))))
                                (i32.load (i32.add (i32.const 137360) (i32.shl (local.get $ti) (i32.const 2)))))
                              (i32.const 0)
                              (i32.const 2))))
                        (call $emit_token (local.get $ti))
                        (local.set $ti (i32.add (local.get $ti) (i32.const 1)))
                        (if (i32.and (i32.lt_u (local.get $ti) (local.get $ntok)) (call $tok_is_punct (local.get $ti) (i32.const 58)))
                          (then
                            (local.set $stripped_decls (i32.add (local.get $stripped_decls) (i32.const 1)))
                            (local.set $ti (call $skip_type_until (i32.add (local.get $ti) (i32.const 1)) (local.get $ntok) (i32.const 2)))
                          ))))
                    (br $tok_loop)
                  ))

                ;; 6. Validate call-site symbol arity against rebuilt export symbol table
                (if (i32.and
                      (i32.eq (i32.load8_u (i32.add (i32.const 132240) (local.get $ti))) (i32.const 1))
                      (i32.and
                        (i32.and (i32.lt_u (i32.add (local.get $ti) (i32.const 1)) (local.get $ntok))
                                 (call $tok_is_punct (i32.add (local.get $ti) (i32.const 1)) (i32.const 40)))
                        (i32.eqz
                          (i32.and (i32.gt_u (local.get $ti) (i32.const 0))
                                   (call $tok_is_punct (i32.sub (local.get $ti) (i32.const 1)) (i32.const 46))))))
                  (then
                    (local.set $slot
                      (call $sym_lookup
                        (call $fnv1a_slice
                          (i32.load (i32.add (i32.const 133264) (i32.shl (local.get $ti) (i32.const 2))))
                          (i32.load (i32.add (i32.const 137360) (i32.shl (local.get $ti) (i32.const 2)))))))
                    (if (i32.and (i32.ge_s (local.get $slot) (i32.const 0))
                                 (i32.eq (i32.load8_u (i32.add (i32.const 124048) (local.get $slot))) (i32.const 1)))
                      (then
                        (local.set $p (i32.add (local.get $ti) (i32.const 2)))
                        (local.set $arg_count (i32.const 0))
                        (if (i32.and (i32.lt_u (local.get $p) (local.get $ntok))
                                     (i32.eqz (call $tok_is_punct (local.get $p) (i32.const 41))))
                          (then
                            (local.set $arg_count (i32.const 1))
                            (local.set $dp (i32.const 0))
                            (block $arg_done
                              (loop $arg_loop
                                (br_if $arg_done (i32.ge_u (local.get $p) (local.get $ntok)))
                                (if (i32.eq (i32.load8_u (i32.add (i32.const 132240) (local.get $p))) (i32.const 4))
                                  (then
                                    (local.set $c
                                      (i32.load8_u (i32.add (i32.const 143360) (i32.load (i32.add (i32.const 133264) (i32.shl (local.get $p) (i32.const 2)))))))
                                    (br_if $arg_done (i32.and (i32.eqz (local.get $dp)) (i32.eq (local.get $c) (i32.const 41))))
                                    (if (i32.and (i32.eqz (local.get $dp)) (i32.eq (local.get $c) (i32.const 44)))
                                      (then (local.set $arg_count (i32.add (local.get $arg_count) (i32.const 1))))
                                      (else
                                        (if (i32.or (i32.eq (local.get $c) (i32.const 40))
                                                    (i32.or (i32.eq (local.get $c) (i32.const 123)) (i32.eq (local.get $c) (i32.const 91))))
                                          (then (local.set $dp (i32.add (local.get $dp) (i32.const 1))))
                                          (else
                                            (if (i32.and (i32.gt_u (local.get $dp) (i32.const 0))
                                                  (i32.or (i32.eq (local.get $c) (i32.const 41))
                                                          (i32.or (i32.eq (local.get $c) (i32.const 125)) (i32.eq (local.get $c) (i32.const 93)))))
                                              (then (local.set $dp (i32.sub (local.get $dp) (i32.const 1)))))))))
                                  ))
                                (local.set $p (i32.add (local.get $p) (i32.const 1)))
                                (br $arg_loop)
                              ))))
                        (if (i32.ne (local.get $arg_count)
                                    (i32.load16_u (i32.add (i32.const 115856) (i32.shl (local.get $slot) (i32.const 1)))))
                          (then (local.set $validation_errors (i32.add (local.get $validation_errors) (i32.const 1)))))
                      ))))

                (if (call $tok_is_punct (local.get $ti) (i32.const 123))
                  (then (local.set $brace_depth (i32.add (local.get $brace_depth) (i32.const 1))))
                  (else
                    (if (i32.and (call $tok_is_punct (local.get $ti) (i32.const 125)) (i32.gt_u (local.get $brace_depth) (i32.const 0)))
                      (then (local.set $brace_depth (i32.sub (local.get $brace_depth) (i32.const 1)))))))

                (call $emit_token (local.get $ti))
                (local.set $ti (i32.add (local.get $ti) (i32.const 1)))
                (br $tok_loop)
              ))
          ))
        (local.set $m (i32.add (local.get $m) (i32.const 1)))
        (br $mods_loop)
      ))

    (if (i32.ne (local.get $validation_errors) (i32.const 0))
      (then (return (call $fail_zero))))

    (local.set $out_len (global.get $g_out_pos))
    (local.set $bundle_hash (i32.const 0x811c9dc5))
    (local.set $i (i32.const 0))
    (block $bh_done
      (loop $bh_loop
        (br_if $bh_done (i32.ge_u (local.get $i) (local.get $out_len)))
        (local.set $bundle_hash
          (i32.mul
            (i32.xor (local.get $bundle_hash) (i32.load8_u (i32.add (i32.const 1716224) (local.get $i))))
            (i32.const 0x01000193)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $bh_loop)
      ))

    (i32.store (i32.const 64) (local.get $module_count))
    (i32.store (i32.const 68) (local.get $rebuilt_modules))
    (i32.store (i32.const 72) (local.get $stripped_decls))
    (i32.store (i32.const 76) (local.get $exported_symbols))
    (i32.store (i32.const 80) (local.get $out_len))
    (i32.store (i32.const 84) (local.get $bundle_hash))
    (local.get $out_len))
)
