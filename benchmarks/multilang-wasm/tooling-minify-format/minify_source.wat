;; tooling.minify-format.v1 — Hand-written Track A scalar WAT kernel
;; Multi-language source minifier (JS, CSS, HTML) with FNV-1a output digest
;; Bit-identical to benchmarks/multilang-wasm/tooling-minify-format/minify_source.c
;;
;; Linear Memory Layout (25 pages = 1,638,400 bytes):
;;   0      .. 19      : result_buffer (5 x u32 = 20 bytes)
;;   64     .. 786495  : input_buffer  (786,432 bytes)
;;   786496 .. 1572927 : output_buffer (786,432 bytes)

(module
  (memory (export "memory") 25)

  (global $g_out_pos (mut i32) (i32.const 0))
  (global $g_comments_stripped (mut i32) (i32.const 0))
  (global $g_token_count (mut i32) (i32.const 0))

  (func (export "get_input_ptr") (result i32)
    (i32.const 64))

  (func (export "get_output_ptr") (result i32)
    (i32.const 786496))

  (func (export "get_result_ptr") (result i32)
    (i32.const 0))

  (func $is_ws (param $b i32) (result i32)
    (i32.or
      (i32.or (i32.eq (local.get $b) (i32.const 32)) (i32.eq (local.get $b) (i32.const 9)))
      (i32.or
        (i32.or (i32.eq (local.get $b) (i32.const 10)) (i32.eq (local.get $b) (i32.const 13)))
        (i32.eq (local.get $b) (i32.const 12)))))

  (func $is_ident (param $b i32) (result i32)
    (i32.or
      (i32.or
        (i32.and (i32.ge_u (local.get $b) (i32.const 97)) (i32.le_u (local.get $b) (i32.const 122)))
        (i32.and (i32.ge_u (local.get $b) (i32.const 65)) (i32.le_u (local.get $b) (i32.const 90))))
      (i32.or
        (i32.and (i32.ge_u (local.get $b) (i32.const 48)) (i32.le_u (local.get $b) (i32.const 57)))
        (i32.or
          (i32.or (i32.eq (local.get $b) (i32.const 95)) (i32.eq (local.get $b) (i32.const 36)))
          (i32.ge_u (local.get $b) (i32.const 128))))))

  (func $to_lower (param $b i32) (result i32)
    (if (i32.and (i32.ge_u (local.get $b) (i32.const 65)) (i32.le_u (local.get $b) (i32.const 90)))
      (then (return (i32.add (local.get $b) (i32.const 32)))))
    (local.get $b))

  (func $is_css_punct (param $b i32) (result i32)
    (i32.or
      (i32.or
        (i32.or (i32.eq (local.get $b) (i32.const 123)) (i32.eq (local.get $b) (i32.const 125)))
        (i32.or (i32.eq (local.get $b) (i32.const 58))  (i32.eq (local.get $b) (i32.const 59))))
      (i32.or
        (i32.or (i32.eq (local.get $b) (i32.const 44))  (i32.eq (local.get $b) (i32.const 62)))
        (i32.or (i32.eq (local.get $b) (i32.const 43))  (i32.eq (local.get $b) (i32.const 126))))))

  (func $emit (param $b i32)
    (local $p i32)
    (local.set $p (global.get $g_out_pos))
    (if (i32.lt_u (local.get $p) (i32.const 786432))
      (then
        (i32.store8 (i32.add (i32.const 786496) (local.get $p)) (local.get $b))
        (global.set $g_out_pos (i32.add (local.get $p) (i32.const 1)))
      )))

  (func $maybe_js_space (param $pending i32) (param $last i32) (param $cur i32)
    (if (i32.and (local.get $pending) (i32.ne (local.get $last) (i32.const 0)))
      (then
        (if (i32.or
              (i32.and (call $is_ident (local.get $last)) (call $is_ident (local.get $cur)))
              (i32.or
                (i32.and (i32.eq (local.get $last) (i32.const 43)) (i32.eq (local.get $cur) (i32.const 43)))
                (i32.or
                  (i32.and (i32.eq (local.get $last) (i32.const 45)) (i32.eq (local.get $cur) (i32.const 45)))
                  (i32.and (i32.eq (local.get $last) (i32.const 47)) (i32.eq (local.get $cur) (i32.const 47))))))
          (then (call $emit (i32.const 32)))))))

  (func $match_ci_pre_open (param $pos i32) (param $end i32) (result i32)
    (local $next i32)
    (if (i32.gt_u (i32.add (local.get $pos) (i32.const 4)) (local.get $end))
      (then (return (i32.const 0))))
    (if (i32.ne (i32.load8_u (i32.add (i32.const 64) (local.get $pos))) (i32.const 60))
      (then (return (i32.const 0))))
    (if (i32.ne (call $to_lower (i32.load8_u (i32.add (i32.const 65) (local.get $pos)))) (i32.const 112))
      (then (return (i32.const 0))))
    (if (i32.ne (call $to_lower (i32.load8_u (i32.add (i32.const 66) (local.get $pos)))) (i32.const 114))
      (then (return (i32.const 0))))
    (if (i32.ne (call $to_lower (i32.load8_u (i32.add (i32.const 67) (local.get $pos)))) (i32.const 101))
      (then (return (i32.const 0))))
    (if (i32.eq (i32.add (local.get $pos) (i32.const 4)) (local.get $end))
      (then (return (i32.const 1))))
    (local.set $next (i32.load8_u (i32.add (i32.const 68) (local.get $pos))))
    (i32.or
      (i32.or (i32.eq (local.get $next) (i32.const 62)) (call $is_ws (local.get $next)))
      (i32.eq (local.get $next) (i32.const 47))))

  (func $match_ci_pre_close (param $pos i32) (param $end i32) (result i32)
    (if (i32.gt_u (i32.add (local.get $pos) (i32.const 6)) (local.get $end))
      (then (return (i32.const 0))))
    (i32.and
      (i32.and
        (i32.eq (i32.load8_u (i32.add (i32.const 64) (local.get $pos))) (i32.const 60))
        (i32.eq (i32.load8_u (i32.add (i32.const 65) (local.get $pos))) (i32.const 47)))
      (i32.and
        (i32.and
          (i32.eq (call $to_lower (i32.load8_u (i32.add (i32.const 66) (local.get $pos)))) (i32.const 112))
          (i32.eq (call $to_lower (i32.load8_u (i32.add (i32.const 67) (local.get $pos)))) (i32.const 114)))
        (i32.and
          (i32.eq (call $to_lower (i32.load8_u (i32.add (i32.const 68) (local.get $pos)))) (i32.const 101))
          (i32.eq (i32.load8_u (i32.add (i32.const 69) (local.get $pos))) (i32.const 62))))))

  (func $minify_js (param $start i32) (param $end i32)
    (local $i i32) (local $b i32) (local $c i32) (local $q i32)
    (local $last_byte i32) (local $pending_space i32)

    (local.set $i (local.get $start))
    (local.set $last_byte (i32.const 0))
    (local.set $pending_space (i32.const 0))

    (block $done
      (loop $main
        (br_if $done (i32.ge_u (local.get $i) (local.get $end)))
        (local.set $b (i32.load8_u (i32.add (i32.const 64) (local.get $i))))

        ;; Whitespace
        (if (call $is_ws (local.get $b))
          (then
            (block $ws_done
              (loop $ws_loop
                (br_if $ws_done (i32.ge_u (local.get $i) (local.get $end)))
                (br_if $ws_done (i32.eqz (call $is_ws (i32.load8_u (i32.add (i32.const 64) (local.get $i))))))
                (local.set $i (i32.add (local.get $i) (i32.const 1)))
                (br $ws_loop)
              ))
            (local.set $pending_space (i32.const 1))
            (br $main)
          ))

        ;; Line comment //
        (if (i32.and
              (i32.eq (local.get $b) (i32.const 47))
              (i32.and
                (i32.lt_u (i32.add (local.get $i) (i32.const 1)) (local.get $end))
                (i32.eq (i32.load8_u (i32.add (i32.const 65) (local.get $i))) (i32.const 47))))
          (then
            (global.set $g_comments_stripped (i32.add (global.get $g_comments_stripped) (i32.const 1)))
            (local.set $i (i32.add (local.get $i) (i32.const 2)))
            (block $lc_done
              (loop $lc_loop
                (br_if $lc_done (i32.ge_u (local.get $i) (local.get $end)))
                (local.set $c (i32.load8_u (i32.add (i32.const 64) (local.get $i))))
                (br_if $lc_done (i32.or (i32.eq (local.get $c) (i32.const 10)) (i32.eq (local.get $c) (i32.const 13))))
                (local.set $i (i32.add (local.get $i) (i32.const 1)))
                (br $lc_loop)
              ))
            (local.set $pending_space (i32.const 1))
            (br $main)
          ))

        ;; Block comment /* ... */
        (if (i32.and
              (i32.eq (local.get $b) (i32.const 47))
              (i32.and
                (i32.lt_u (i32.add (local.get $i) (i32.const 1)) (local.get $end))
                (i32.eq (i32.load8_u (i32.add (i32.const 65) (local.get $i))) (i32.const 42))))
          (then
            (global.set $g_comments_stripped (i32.add (global.get $g_comments_stripped) (i32.const 1)))
            (local.set $i (i32.add (local.get $i) (i32.const 2)))
            (block $bc_done
              (loop $bc_loop
                (br_if $bc_done (i32.ge_u (i32.add (local.get $i) (i32.const 1)) (local.get $end)))
                (br_if $bc_done
                  (i32.and
                    (i32.eq (i32.load8_u (i32.add (i32.const 64) (local.get $i))) (i32.const 42))
                    (i32.eq (i32.load8_u (i32.add (i32.const 65) (local.get $i))) (i32.const 47))))
                (local.set $i (i32.add (local.get $i) (i32.const 1)))
                (br $bc_loop)
              ))
            (if (i32.lt_u (i32.add (local.get $i) (i32.const 1)) (local.get $end))
              (then (local.set $i (i32.add (local.get $i) (i32.const 2))))
              (else (local.set $i (local.get $end))))
            (local.set $pending_space (i32.const 1))
            (br $main)
          ))

        ;; String or template literal ', ", `
        (if (i32.or
              (i32.or (i32.eq (local.get $b) (i32.const 39)) (i32.eq (local.get $b) (i32.const 34)))
              (i32.eq (local.get $b) (i32.const 96)))
          (then
            (local.set $q (local.get $b))
            (call $maybe_js_space (local.get $pending_space) (local.get $last_byte) (local.get $q))
            (local.set $pending_space (i32.const 0))
            (global.set $g_token_count (i32.add (global.get $g_token_count) (i32.const 1)))
            (call $emit (local.get $q))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (block $str_done
              (loop $str_loop
                (br_if $str_done (i32.ge_u (local.get $i) (local.get $end)))
                (local.set $c (i32.load8_u (i32.add (i32.const 64) (local.get $i))))
                (local.set $i (i32.add (local.get $i) (i32.const 1)))
                (call $emit (local.get $c))
                (if (i32.and (i32.eq (local.get $c) (i32.const 92)) (i32.lt_u (local.get $i) (local.get $end)))
                  (then
                    (call $emit (i32.load8_u (i32.add (i32.const 64) (local.get $i))))
                    (local.set $i (i32.add (local.get $i) (i32.const 1)))
                  )
                  (else
                    (br_if $str_done (i32.eq (local.get $c) (local.get $q)))
                  ))
                (br $str_loop)
              ))
            (local.set $last_byte (local.get $q))
            (local.set $pending_space (i32.const 0))
            (br $main)
          ))

        ;; Identifier / number
        (if (call $is_ident (local.get $b))
          (then
            (call $maybe_js_space (local.get $pending_space) (local.get $last_byte) (local.get $b))
            (local.set $pending_space (i32.const 0))
            (global.set $g_token_count (i32.add (global.get $g_token_count) (i32.const 1)))
            (block $id_done
              (loop $id_loop
                (br_if $id_done (i32.ge_u (local.get $i) (local.get $end)))
                (local.set $c (i32.load8_u (i32.add (i32.const 64) (local.get $i))))
                (br_if $id_done (i32.eqz (call $is_ident (local.get $c))))
                (local.set $i (i32.add (local.get $i) (i32.const 1)))
                (call $emit (local.get $c))
                (local.set $last_byte (local.get $c))
                (br $id_loop)
              ))
            (local.set $pending_space (i32.const 0))
            (br $main)
          ))

        ;; Punctuator / operator
        (call $maybe_js_space (local.get $pending_space) (local.get $last_byte) (local.get $b))
        (local.set $pending_space (i32.const 0))
        (global.set $g_token_count (i32.add (global.get $g_token_count) (i32.const 1)))
        (call $emit (local.get $b))
        (local.set $last_byte (local.get $b))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (local.set $pending_space (i32.const 0))
        (br $main)
      )))

  (func $minify_css (param $start i32) (param $end i32)
    (local $i i32) (local $b i32) (local $c i32) (local $q i32)
    (local $last_byte i32) (local $pending_space i32)

    (local.set $i (local.get $start))
    (local.set $last_byte (i32.const 0))
    (local.set $pending_space (i32.const 0))

    (block $done
      (loop $main
        (br_if $done (i32.ge_u (local.get $i) (local.get $end)))
        (local.set $b (i32.load8_u (i32.add (i32.const 64) (local.get $i))))

        ;; Whitespace
        (if (call $is_ws (local.get $b))
          (then
            (block $ws_done
              (loop $ws_loop
                (br_if $ws_done (i32.ge_u (local.get $i) (local.get $end)))
                (br_if $ws_done (i32.eqz (call $is_ws (i32.load8_u (i32.add (i32.const 64) (local.get $i))))))
                (local.set $i (i32.add (local.get $i) (i32.const 1)))
                (br $ws_loop)
              ))
            (local.set $pending_space (i32.const 1))
            (br $main)
          ))

        ;; Block comment /* ... */
        (if (i32.and
              (i32.eq (local.get $b) (i32.const 47))
              (i32.and
                (i32.lt_u (i32.add (local.get $i) (i32.const 1)) (local.get $end))
                (i32.eq (i32.load8_u (i32.add (i32.const 65) (local.get $i))) (i32.const 42))))
          (then
            (global.set $g_comments_stripped (i32.add (global.get $g_comments_stripped) (i32.const 1)))
            (local.set $i (i32.add (local.get $i) (i32.const 2)))
            (block $bc_done
              (loop $bc_loop
                (br_if $bc_done (i32.ge_u (i32.add (local.get $i) (i32.const 1)) (local.get $end)))
                (br_if $bc_done
                  (i32.and
                    (i32.eq (i32.load8_u (i32.add (i32.const 64) (local.get $i))) (i32.const 42))
                    (i32.eq (i32.load8_u (i32.add (i32.const 65) (local.get $i))) (i32.const 47))))
                (local.set $i (i32.add (local.get $i) (i32.const 1)))
                (br $bc_loop)
              ))
            (if (i32.lt_u (i32.add (local.get $i) (i32.const 1)) (local.get $end))
              (then (local.set $i (i32.add (local.get $i) (i32.const 2))))
              (else (local.set $i (local.get $end))))
            (local.set $pending_space (i32.const 1))
            (br $main)
          ))

        ;; String ' or "
        (if (i32.or (i32.eq (local.get $b) (i32.const 39)) (i32.eq (local.get $b) (i32.const 34)))
          (then
            (local.set $q (local.get $b))
            (if (i32.and
                  (i32.and (local.get $pending_space) (i32.ne (local.get $last_byte) (i32.const 0)))
                  (i32.and (i32.eqz (call $is_css_punct (local.get $last_byte))) (i32.eqz (call $is_css_punct (local.get $q)))))
              (then (call $emit (i32.const 32))))
            (local.set $pending_space (i32.const 0))
            (global.set $g_token_count (i32.add (global.get $g_token_count) (i32.const 1)))
            (call $emit (local.get $q))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (block $str_done
              (loop $str_loop
                (br_if $str_done (i32.ge_u (local.get $i) (local.get $end)))
                (local.set $c (i32.load8_u (i32.add (i32.const 64) (local.get $i))))
                (local.set $i (i32.add (local.get $i) (i32.const 1)))
                (call $emit (local.get $c))
                (if (i32.and (i32.eq (local.get $c) (i32.const 92)) (i32.lt_u (local.get $i) (local.get $end)))
                  (then
                    (call $emit (i32.load8_u (i32.add (i32.const 64) (local.get $i))))
                    (local.set $i (i32.add (local.get $i) (i32.const 1)))
                  )
                  (else
                    (br_if $str_done (i32.eq (local.get $c) (local.get $q)))
                  ))
                (br $str_loop)
              ))
            (local.set $last_byte (local.get $q))
            (local.set $pending_space (i32.const 0))
            (br $main)
          ))

        ;; CSS punctuator
        (if (call $is_css_punct (local.get $b))
          (then
            (local.set $pending_space (i32.const 0))
            (global.set $g_token_count (i32.add (global.get $g_token_count) (i32.const 1)))
            (call $emit (local.get $b))
            (local.set $last_byte (local.get $b))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (br $main)
          ))

        ;; Other CSS token run
        (if (i32.and
              (i32.and (local.get $pending_space) (i32.ne (local.get $last_byte) (i32.const 0)))
              (i32.and (i32.eqz (call $is_css_punct (local.get $last_byte))) (i32.eqz (call $is_css_punct (local.get $b)))))
          (then (call $emit (i32.const 32))))
        (local.set $pending_space (i32.const 0))
        (global.set $g_token_count (i32.add (global.get $g_token_count) (i32.const 1)))
        (block $tok_done
          (loop $tok_loop
            (br_if $tok_done (i32.ge_u (local.get $i) (local.get $end)))
            (local.set $c (i32.load8_u (i32.add (i32.const 64) (local.get $i))))
            (br_if $tok_done (call $is_ws (local.get $c)))
            (br_if $tok_done (call $is_css_punct (local.get $c)))
            (br_if $tok_done (i32.or (i32.eq (local.get $c) (i32.const 39)) (i32.eq (local.get $c) (i32.const 34))))
            (br_if $tok_done
              (i32.and
                (i32.eq (local.get $c) (i32.const 47))
                (i32.and
                  (i32.lt_u (i32.add (local.get $i) (i32.const 1)) (local.get $end))
                  (i32.eq (i32.load8_u (i32.add (i32.const 65) (local.get $i))) (i32.const 42)))))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (call $emit (local.get $c))
            (local.set $last_byte (local.get $c))
            (br $tok_loop)
          ))
        (local.set $pending_space (i32.const 0))
        (br $main)
      )))

  (func $minify_html (param $start i32) (param $end i32)
    (local $i i32) (local $k i32) (local $c i32) (local $q i32) (local $sc i32)
    (local $last_tag_byte i32) (local $tag_pending_space i32)
    (local $text_start i32) (local $text_end i32)
    (local $p i32) (local $lead_has_nl i32) (local $trail_has_nl i32) (local $in_ws i32)

    (local.set $i (local.get $start))
    (block $done
      (loop $main
        (br_if $done (i32.ge_u (local.get $i) (local.get $end)))

        ;; HTML comment <!-- ... -->
        (if (i32.and
              (i32.le_u (i32.add (local.get $i) (i32.const 4)) (local.get $end))
              (i32.and
                (i32.and
                  (i32.eq (i32.load8_u (i32.add (i32.const 64) (local.get $i))) (i32.const 60))
                  (i32.eq (i32.load8_u (i32.add (i32.const 65) (local.get $i))) (i32.const 33)))
                (i32.and
                  (i32.eq (i32.load8_u (i32.add (i32.const 66) (local.get $i))) (i32.const 45))
                  (i32.eq (i32.load8_u (i32.add (i32.const 67) (local.get $i))) (i32.const 45)))))
          (then
            (global.set $g_comments_stripped (i32.add (global.get $g_comments_stripped) (i32.const 1)))
            (local.set $i (i32.add (local.get $i) (i32.const 4)))
            (block $hc_done
              (loop $hc_loop
                (br_if $hc_done (i32.ge_u (i32.add (local.get $i) (i32.const 2)) (local.get $end)))
                (br_if $hc_done
                  (i32.and
                    (i32.eq (i32.load8_u (i32.add (i32.const 64) (local.get $i))) (i32.const 45))
                    (i32.and
                      (i32.eq (i32.load8_u (i32.add (i32.const 65) (local.get $i))) (i32.const 45))
                      (i32.eq (i32.load8_u (i32.add (i32.const 66) (local.get $i))) (i32.const 62)))))
                (local.set $i (i32.add (local.get $i) (i32.const 1)))
                (br $hc_loop)
              ))
            (if (i32.lt_u (i32.add (local.get $i) (i32.const 2)) (local.get $end))
              (then (local.set $i (i32.add (local.get $i) (i32.const 3))))
              (else (local.set $i (local.get $end))))
            (br $main)
          ))

        ;; <pre> ... </pre> verbatim block
        (if (call $match_ci_pre_open (local.get $i) (local.get $end))
          (then
            (global.set $g_token_count (i32.add (global.get $g_token_count) (i32.const 1)))
            (call $emit (i32.load8_u (i32.add (i32.const 64) (local.get $i))))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (block $pre_done
              (loop $pre_loop
                (br_if $pre_done (i32.ge_u (local.get $i) (local.get $end)))
                (if (call $match_ci_pre_close (local.get $i) (local.get $end))
                  (then
                    (local.set $k (i32.const 0))
                    (loop $pre_cl
                      (call $emit (i32.load8_u (i32.add (i32.const 64) (local.get $i))))
                      (local.set $i (i32.add (local.get $i) (i32.const 1)))
                      (local.set $k (i32.add (local.get $k) (i32.const 1)))
                      (br_if $pre_cl (i32.lt_u (local.get $k) (i32.const 6)))
                    )
                    (global.set $g_token_count (i32.add (global.get $g_token_count) (i32.const 1)))
                    (br $pre_done)
                  ))
                (call $emit (i32.load8_u (i32.add (i32.const 64) (local.get $i))))
                (local.set $i (i32.add (local.get $i) (i32.const 1)))
                (br $pre_loop)
              ))
            (br $main)
          ))

        ;; HTML tag < ... >
        (if (i32.eq (i32.load8_u (i32.add (i32.const 64) (local.get $i))) (i32.const 60))
          (then
            (global.set $g_token_count (i32.add (global.get $g_token_count) (i32.const 1)))
            (call $emit (i32.const 60))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (local.set $last_tag_byte (i32.const 60))
            (local.set $tag_pending_space (i32.const 0))
            (block $tag_done
              (loop $tag_loop
                (br_if $tag_done (i32.ge_u (local.get $i) (local.get $end)))
                (local.set $c (i32.load8_u (i32.add (i32.const 64) (local.get $i))))
                (if (i32.eq (local.get $c) (i32.const 62))
                  (then
                    (call $emit (i32.const 62))
                    (local.set $i (i32.add (local.get $i) (i32.const 1)))
                    (br $tag_done)
                  ))
                (if (call $is_ws (local.get $c))
                  (then
                    (block $tws_done
                      (loop $tws_loop
                        (br_if $tws_done (i32.ge_u (local.get $i) (local.get $end)))
                        (br_if $tws_done (i32.eqz (call $is_ws (i32.load8_u (i32.add (i32.const 64) (local.get $i))))))
                        (local.set $i (i32.add (local.get $i) (i32.const 1)))
                        (br $tws_loop)
                      ))
                    (local.set $tag_pending_space (i32.const 1))
                    (br $tag_loop)
                  ))
                (if (i32.eq (local.get $c) (i32.const 61))
                  (then
                    (local.set $tag_pending_space (i32.const 0))
                    (call $emit (i32.const 61))
                    (local.set $last_tag_byte (i32.const 61))
                    (local.set $i (i32.add (local.get $i) (i32.const 1)))
                    (br $tag_loop)
                  ))
                (if (i32.or (i32.eq (local.get $c) (i32.const 34)) (i32.eq (local.get $c) (i32.const 39)))
                  (then
                    (local.set $q (local.get $c))
                    (if (i32.and
                          (local.get $tag_pending_space)
                          (i32.and (i32.ne (local.get $last_tag_byte) (i32.const 60))
                                   (i32.ne (local.get $last_tag_byte) (i32.const 61))))
                      (then (call $emit (i32.const 32))))
                    (local.set $tag_pending_space (i32.const 0))
                    (call $emit (local.get $q))
                    (local.set $i (i32.add (local.get $i) (i32.const 1)))
                    (block $tstr_done
                      (loop $tstr_loop
                        (br_if $tstr_done (i32.ge_u (local.get $i) (local.get $end)))
                        (local.set $sc (i32.load8_u (i32.add (i32.const 64) (local.get $i))))
                        (local.set $i (i32.add (local.get $i) (i32.const 1)))
                        (call $emit (local.get $sc))
                        (br_if $tstr_done (i32.eq (local.get $sc) (local.get $q)))
                        (br $tstr_loop)
                      ))
                    (local.set $last_tag_byte (local.get $q))
                    (br $tag_loop)
                  ))
                (if (i32.and
                      (local.get $tag_pending_space)
                      (i32.and (i32.ne (local.get $last_tag_byte) (i32.const 60))
                               (i32.ne (local.get $last_tag_byte) (i32.const 61))))
                  (then (call $emit (i32.const 32))))
                (local.set $tag_pending_space (i32.const 0))
                (call $emit (local.get $c))
                (local.set $last_tag_byte (local.get $c))
                (local.set $i (i32.add (local.get $i) (i32.const 1)))
                (br $tag_loop)
              ))
            (br $main)
          ))

        ;; HTML text node
        (local.set $text_start (local.get $i))
        (local.set $text_end (local.get $i))
        (block $te_done
          (loop $te_loop
            (br_if $te_done (i32.ge_u (local.get $text_end) (local.get $end)))
            (br_if $te_done (i32.eq (i32.load8_u (i32.add (i32.const 64) (local.get $text_end))) (i32.const 60)))
            (local.set $text_end (i32.add (local.get $text_end) (i32.const 1)))
            (br $te_loop)
          ))

        (local.set $p (local.get $text_start))
        (local.set $lead_has_nl (i32.const 0))
        (block $lw_done
          (loop $lw_loop
            (br_if $lw_done (i32.ge_u (local.get $p) (local.get $text_end)))
            (local.set $c (i32.load8_u (i32.add (i32.const 64) (local.get $p))))
            (br_if $lw_done (i32.eqz (call $is_ws (local.get $c))))
            (if (i32.or (i32.eq (local.get $c) (i32.const 10)) (i32.eq (local.get $c) (i32.const 13)))
              (then (local.set $lead_has_nl (i32.const 1))))
            (local.set $p (i32.add (local.get $p) (i32.const 1)))
            (br $lw_loop)
          ))

        (if (i32.lt_u (local.get $p) (local.get $text_end))
          (then
            (local.set $q (local.get $text_end))
            (local.set $trail_has_nl (i32.const 0))
            (block $tw_done
              (loop $tw_loop
                (br_if $tw_done (i32.le_u (local.get $q) (local.get $p)))
                (local.set $c (i32.load8_u (i32.add (i32.const 63) (local.get $q))))
                (br_if $tw_done (i32.eqz (call $is_ws (local.get $c))))
                (if (i32.or (i32.eq (local.get $c) (i32.const 10)) (i32.eq (local.get $c) (i32.const 13)))
                  (then (local.set $trail_has_nl (i32.const 1))))
                (local.set $q (i32.sub (local.get $q) (i32.const 1)))
                (br $tw_loop)
              ))
            (global.set $g_token_count (i32.add (global.get $g_token_count) (i32.const 1)))
            (if (i32.and (i32.gt_u (local.get $p) (local.get $text_start)) (i32.eqz (local.get $lead_has_nl)))
              (then (call $emit (i32.const 32))))
            (local.set $in_ws (i32.const 0))
            (local.set $k (local.get $p))
            (block $tx_done
              (loop $tx_loop
                (br_if $tx_done (i32.ge_u (local.get $k) (local.get $q)))
                (local.set $c (i32.load8_u (i32.add (i32.const 64) (local.get $k))))
                (if (call $is_ws (local.get $c))
                  (then
                    (if (i32.eqz (local.get $in_ws))
                      (then
                        (call $emit (i32.const 32))
                        (local.set $in_ws (i32.const 1))
                      ))
                  )
                  (else
                    (call $emit (local.get $c))
                    (local.set $in_ws (i32.const 0))
                  ))
                (local.set $k (i32.add (local.get $k) (i32.const 1)))
                (br $tx_loop)
              ))
            (if (i32.and (i32.lt_u (local.get $q) (local.get $text_end)) (i32.eqz (local.get $trail_has_nl)))
              (then (call $emit (i32.const 32))))
          ))
        (local.set $i (local.get $text_end))
        (br $main)
      )))

  (func $zero_result
    (i32.store (i32.const 0) (i32.const 0))
    (i32.store (i32.const 4) (i32.const 0))
    (i32.store (i32.const 8) (i32.const 0))
    (i32.store (i32.const 12) (i32.const 0))
    (i32.store (i32.const 16) (i32.const 0)))

  (func (export "minify_source") (param $input_len i32) (result i32)
    (local $num_files i32) (local $f i32) (local $hdr i32)
    (local $kind i32) (local $off i32) (local $len i32) (local $end i32)
    (local $hash i32) (local $i i32) (local $out_len i32)

    (global.set $g_out_pos (i32.const 0))
    (global.set $g_comments_stripped (i32.const 0))
    (global.set $g_token_count (i32.const 0))

    (if (i32.or (i32.lt_u (local.get $input_len) (i32.const 4))
                (i32.gt_u (local.get $input_len) (i32.const 786432)))
      (then
        (call $zero_result)
        (return (i32.const 0))
      ))

    (local.set $num_files (i32.load (i32.const 64)))
    (if (i32.gt_u (local.get $num_files)
                  (i32.div_u (i32.sub (local.get $input_len) (i32.const 4)) (i32.const 12)))
      (then
        (call $zero_result)
        (return (i32.const 0))
      ))

    (local.set $f (i32.const 0))
    (block $files_done
      (loop $files_loop
        (br_if $files_done (i32.ge_u (local.get $f) (local.get $num_files)))
        (local.set $hdr (i32.add (i32.const 68) (i32.mul (local.get $f) (i32.const 12))))
        (local.set $kind (i32.load offset=0 (local.get $hdr)))
        (local.set $off  (i32.load offset=4 (local.get $hdr)))
        (local.set $len  (i32.load offset=8 (local.get $hdr)))

        (br_if $files_done
          (i32.or (i32.gt_u (local.get $off) (local.get $input_len))
                  (i32.gt_u (local.get $len) (i32.sub (local.get $input_len) (local.get $off)))))

        (if (i32.gt_u (local.get $f) (i32.const 0))
          (then (call $emit (i32.const 10))))

        (local.set $end (i32.add (local.get $off) (local.get $len)))
        (if (i32.eq (local.get $kind) (i32.const 0))
          (then (call $minify_js (local.get $off) (local.get $end)))
          (else
            (if (i32.eq (local.get $kind) (i32.const 1))
              (then (call $minify_css (local.get $off) (local.get $end)))
              (else
                (if (i32.eq (local.get $kind) (i32.const 2))
                  (then (call $minify_html (local.get $off) (local.get $end))))))))

        (local.set $f (i32.add (local.get $f) (i32.const 1)))
        (br $files_loop)
      ))

    (local.set $out_len (global.get $g_out_pos))
    (local.set $hash (i32.const 0x811c9dc5))
    (local.set $i (i32.const 0))
    (block $hash_done
      (loop $hash_loop
        (br_if $hash_done (i32.ge_u (local.get $i) (local.get $out_len)))
        (local.set $hash
          (i32.mul
            (i32.xor (local.get $hash) (i32.load8_u (i32.add (i32.const 786496) (local.get $i))))
            (i32.const 0x01000193)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $hash_loop)
      ))

    (i32.store (i32.const 0) (local.get $input_len))
    (i32.store (i32.const 4) (local.get $out_len))
    (i32.store (i32.const 8) (global.get $g_comments_stripped))
    (i32.store (i32.const 12) (global.get $g_token_count))
    (i32.store (i32.const 16) (local.get $hash))
    (local.get $out_len))
)
