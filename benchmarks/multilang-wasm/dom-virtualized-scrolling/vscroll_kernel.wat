;; Virtualized DOM Scrolling kernel — Raw WAT / Linear-Memory Wasm
;;
;; Bit-identical mirror of vscroll_kernel.c and
;; public/benchmarks/dom-virtualized-scrolling/engine.js.
;;
;; Memory layout (16 pages = 1,048,576 bytes):
;;   PREFIX_OFF  = 0       (f64[100001] = 800,008 bytes)
;;   ACTIONS_OFF = 800016  (u32[4096]   =  16,384 bytes)
;;   RESULTS_OFF = 816400  (u32[6144]   =  24,576 bytes)

(module
  (memory (export "memory") 16)

  (func (export "get_prefix_ptr") (result i32)
    (i32.const 0)
  )

  (func (export "get_actions_ptr") (result i32)
    (i32.const 800016)
  )

  (func (export "get_results_ptr") (result i32)
    (i32.const 816400)
  )

  (func (export "vscroll_trace") (param $actions_len i32) (result i32)
    (local $count i32)
    (local $total i32)
    (local $a i32)
    (local $act_addr i32)
    (local $scroll_top f64)
    (local $scroll_bottom f64)
    (local $lo i32)
    (local $hi i32)
    (local $mid i32)
    (local $start_idx i32)
    (local $end_idx i32)
    (local $vis i32)
    (local $out_addr i32)

    ;; clamp actions_len <= 2048
    (local.set $count
      (select
        (i32.const 2048)
        (local.get $actions_len)
        (i32.gt_u (local.get $actions_len) (i32.const 2048))
      )
    )
    (local.set $total (i32.const 0))
    (local.set $a (i32.const 0))

    (block $done
      (loop $action_loop
        (br_if $done (i32.ge_u (local.get $a) (local.get $count)))

        ;; act_addr = 800016 + (a << 3)
        (local.set $act_addr
          (i32.add (i32.const 800016) (i32.shl (local.get $a) (i32.const 3)))
        )
        (local.set $scroll_top
          (f64.convert_i32_u (i32.load (local.get $act_addr)))
        )
        (local.set $scroll_bottom
          (f64.add
            (local.get $scroll_top)
            (f64.convert_i32_u (i32.load offset=4 (local.get $act_addr)))
          )
        )

        ;; Binary search: greatest index in [0..99999] with prefix[mid] <= scroll_top
        (local.set $lo (i32.const 0))
        (local.set $hi (i32.const 99999))
        (local.set $start_idx (i32.const 0))
        (block $bs_done
          (loop $bs_loop
            (br_if $bs_done (i32.gt_s (local.get $lo) (local.get $hi)))
            (local.set $mid
              (i32.shr_s (i32.add (local.get $lo) (local.get $hi)) (i32.const 1))
            )
            (if (f64.le (f64.load (i32.shl (local.get $mid) (i32.const 3))) (local.get $scroll_top))
              (then
                (local.set $start_idx (local.get $mid))
                (local.set $lo (i32.add (local.get $mid) (i32.const 1)))
              )
              (else
                (local.set $hi (i32.sub (local.get $mid) (i32.const 1)))
              )
            )
            (br $bs_loop)
          )
        )

        ;; Scan forward while end_idx < 100000 && prefix[end_idx] < scroll_bottom
        (local.set $end_idx (local.get $start_idx))
        (block $scan_done
          (loop $scan_loop
            (br_if $scan_done (i32.ge_u (local.get $end_idx) (i32.const 100000)))
            (br_if $scan_done
              (f64.ge
                (f64.load (i32.shl (local.get $end_idx) (i32.const 3)))
                (local.get $scroll_bottom)
              )
            )
            (local.set $end_idx (i32.add (local.get $end_idx) (i32.const 1)))
            (br $scan_loop)
          )
        )

        ;; visible = max(1, end_idx - start_idx)
        (local.set $vis (i32.sub (local.get $end_idx) (local.get $start_idx)))
        (if (i32.lt_u (local.get $vis) (i32.const 1))
          (then (local.set $vis (i32.const 1)))
        )

        ;; results[a * 3 .. a * 3 + 2]
        (local.set $out_addr
          (i32.add (i32.const 816400) (i32.mul (local.get $a) (i32.const 12)))
        )
        (i32.store (local.get $out_addr) (local.get $start_idx))
        (i32.store offset=4 (local.get $out_addr) (local.get $end_idx))
        (i32.store offset=8 (local.get $out_addr) (local.get $vis))

        (local.set $total (i32.add (local.get $total) (local.get $vis)))
        (local.set $a (i32.add (local.get $a) (i32.const 1)))
        (br $action_loop)
      )
    )

    (local.get $total)
  )
)
