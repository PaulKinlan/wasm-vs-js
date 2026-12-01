;; simulation.rigid-body-2d.v1 — kernel: rigid_engine (Track B Raw WAT SIMD128)
;; Bit-identical to Track A rigid_wat.wasm across all 6,000 checkpoint floats and all 13 counters.
;;
;; Memory layout (256 pages = 16,777,216 bytes):
;;   0     .. 2047   : x[512]           (f32, padded to 512 for remainder-free SIMD)
;;   2048  .. 4095   : y[512]           (f32)
;;   4096  .. 6143   : angle[512]       (f32)
;;   6144  .. 8191   : vx[512]          (f32)
;;   8192  .. 10239  : vy[512]          (f32)
;;   10240 .. 12287  : omega[512]       (f32)
;;   12288 .. 14335  : inv_mass[512]    (f32)
;;   14336 .. 16383  : inv_inertia[512] (f32)
;;   16384 .. 18431  : half_x[512]      (f32)
;;   18432 .. 20479  : half_y[512]      (f32)
;;   20480 .. 22527  : torque[512]      (f32)
;;   22528 .. 24575  : cosine[512]      (f32)
;;   24576 .. 26623  : sine[512]        (f32)
;;   26624 .. 28671  : extent_x[512]    (f32)
;;   28672 .. 30719  : extent_y[512]    (f32)
;;   30720 .. 32767  : neg_ground_ry[512](f32; -ground_ry; slots 500..511 = -1e20 sentinel)
;;   32768 .. 34815  : min_x_buf[512]   (f32)
;;   34816 .. 36863  : max_x_buf[512]   (f32)
;;   36864 .. 39167  : sorted_min_x[576](f32; slots 500..531 = +inf sentinel)
;;   39168 .. 40383  : joint_data[19*16](64B/joint: a,b,lax,lay,lbx,lby,rest,stiff,rax,ray,rbx,rby,ima,imb,den,0)
;;   41472 .. 43775  : sorted_y[576]    (f32; slots 500..531 = +1e20 sentinel)
;;   43776 .. 46079  : sorted_ey[576]   (f32; slots 500..531 = -1.0 sentinel)
;;   46080 .. 48383  : order[576]       (u32; stores byte offset id << 2)
;;   48384 .. 64767  : body_sat[512*8]  (32B/body: [cos, -sin, sin, cos, hx, hy, hx*r2, hy*r2])
;;   65536 .. 88239  : fixture          (22,704 bytes) -> fixture_ptr() = 65536
;;   88240 .. 160303 : result           (64B header + 18,000 f32 checkpoints) -> result_ptr() = 88240
;;   160320.. 225855 : pair_ab[8192*2]  (8B/pair: [a_off, b_off], +256B overflow guard before cache)
;;   262144.. 524287 : sat_cache[4096]  (64B/entry: tag, ima, imb, den, ax_v, ay_v, radius_v)

(module
  (memory (export "memory") 256)

  (func (export "fixture_ptr") (result i32)
    i32.const 65536)

  (func (export "result_ptr") (result i32)
    i32.const 88240)

  ;; Exact f32x4 angle wrap into [-PI, PI] matching Track A while-loops
  (func $wrap_f32x4 (param $a v128) (result v128)
    (local $m v128)
    (local $v_pi v128) (local $v_mpi v128) (local $v_tau v128)
    v128.const i32x4 0x40490fdb 0x40490fdb 0x40490fdb 0x40490fdb
    local.set $v_pi
    v128.const i32x4 0xc0490fdb 0xc0490fdb 0xc0490fdb 0xc0490fdb
    local.set $v_mpi
    v128.const i32x4 0x40c90fdb 0x40c90fdb 0x40c90fdb 0x40c90fdb
    local.set $v_tau

    local.get $a
    local.get $v_pi
    f32x4.gt
    local.tee $m
    v128.any_true
    if
      loop $gt_loop
        local.get $a
        local.get $v_tau
        f32x4.sub
        local.get $a
        local.get $m
        v128.bitselect
        local.tee $a
        local.get $v_pi
        f32x4.gt
        local.tee $m
        v128.any_true
        br_if $gt_loop
      end
    end

    local.get $a
    local.get $v_mpi
    f32x4.lt
    local.tee $m
    v128.any_true
    if
      loop $lt_loop
        local.get $a
        local.get $v_tau
        f32x4.add
        local.get $a
        local.get $m
        v128.bitselect
        local.tee $a
        local.get $v_mpi
        f32x4.lt
        local.tee $m
        v128.any_true
        br_if $lt_loop
      end
    end
    local.get $a)

  ;; Exact f32x4 quantization: (float)(int32)(s < 0 ? s - 0.5 : s + 0.5) / 1000.0
  (func $quantize_f32x4 (param $a v128) (result v128)
    (local $s v128) (local $v_1000 v128)
    v128.const f32x4 1000.0 1000.0 1000.0 1000.0
    local.set $v_1000
    local.get $a
    local.get $v_1000
    f32x4.mul
    local.tee $s
    v128.const f32x4 -0.5 -0.5 -0.5 -0.5
    v128.const f32x4 0.5 0.5 0.5 0.5
    local.get $s
    v128.const f32x4 0.0 0.0 0.0 0.0
    f32x4.lt
    v128.bitselect
    f32x4.add
    i32x4.trunc_sat_f32x4_s
    f32x4.convert_i32x4_s
    local.get $v_1000
    f32x4.div)

  ;; Hoisted once per timestep: trig polynomial, AABB extents, ground_ry, packed body_sat
  ;; ([c, -s, s, c] and [hx, hy, hx*r2, hy*r2]), sorted_ey sync, and rotated joint anchors.
  (func $update_basis (param $joint_end i32)
    (local $i i32) (local $sat i32) (local $jp i32)
    (local $ja i32) (local $jb i32)
    (local $ca f32) (local $sa f32) (local $cb f32) (local $sb f32)
    (local $lax f32) (local $lay f32) (local $lbx f32) (local $lby f32)
    (local $a v128) (local $a2 v128)
    (local $c v128) (local $s v128) (local $ms v128)
    (local $ac v128) (local $as v128) (local $hx v128) (local $hy v128)
    (local $su v128) (local $sv v128)
    (local $cms_lo v128) (local $cms_hi v128) (local $sc_lo v128) (local $sc_hi v128)
    (local $h_lo v128) (local $h_hi v128)
    (local $r2 v128) (local $hu v128) (local $hv v128)
    (local $hs_lo v128) (local $hs_hi v128)
    (local $v_one v128) (local $v_mone v128) (local $v_zero v128)
    (local $v_c1 v128) (local $v_c2 v128) (local $v_c3 v128)
    (local $v_s1 v128) (local $v_s2 v128) (local $v_s3 v128)

    v128.const f32x4 1.0 1.0 1.0 1.0
    local.set $v_one
    v128.const f32x4 -1.0 -1.0 -1.0 -1.0
    local.set $v_mone
    v128.const f32x4 0.0 0.0 0.0 0.0
    local.set $v_zero
    v128.const i32x4 0xbf000000 0xbf000000 0xbf000000 0xbf000000
    local.set $v_c1
    v128.const i32x4 0x3d2aaaab 0x3d2aaaab 0x3d2aaaab 0x3d2aaaab
    local.set $v_c2
    v128.const i32x4 0xbab60b61 0xbab60b61 0xbab60b61 0xbab60b61
    local.set $v_c3
    v128.const i32x4 0xbe2aaaab 0xbe2aaaab 0xbe2aaaab 0xbe2aaaab
    local.set $v_s1
    v128.const i32x4 0x3c088889 0x3c088889 0x3c088889 0x3c088889
    local.set $v_s2
    v128.const i32x4 0xb9500d01 0xb9500d01 0xb9500d01 0xb9500d01
    local.set $v_s3

    i32.const 0
    local.set $i
    i32.const 0
    local.set $sat
    loop $L_basis
      local.get $i
      v128.load offset=4096
      call $wrap_f32x4
      local.tee $a
      local.get $a
      f32x4.mul
      local.set $a2

      local.get $v_one
      local.get $a2
      local.get $v_c1
      local.get $a2
      local.get $v_c2
      local.get $a2
      local.get $v_c3
      f32x4.mul
      f32x4.add
      f32x4.mul
      f32x4.add
      f32x4.mul
      f32x4.add
      local.set $c

      local.get $a
      local.get $a
      local.get $a2
      f32x4.mul
      local.get $v_s1
      local.get $a2
      local.get $v_s2
      local.get $a2
      local.get $v_s3
      f32x4.mul
      f32x4.add
      f32x4.mul
      f32x4.add
      f32x4.mul
      f32x4.add
      local.set $s

      local.get $i
      local.get $c
      v128.store offset=22528
      local.get $i
      local.get $s
      v128.store offset=24576

      local.get $c
      f32x4.abs
      local.set $ac
      local.get $s
      f32x4.abs
      local.set $as
      local.get $i
      v128.load offset=16384
      local.set $hx
      local.get $i
      v128.load offset=18432
      local.set $hy

      local.get $i
      local.get $ac
      local.get $hx
      f32x4.mul
      local.get $as
      local.get $hy
      f32x4.mul
      f32x4.add
      v128.store offset=26624

      local.get $i
      local.get $as
      local.get $hx
      f32x4.mul
      local.get $ac
      local.get $hy
      f32x4.mul
      f32x4.add
      v128.store offset=28672

      local.get $v_mone
      local.get $v_one
      local.get $s
      local.get $v_zero
      f32x4.gt
      v128.bitselect
      local.set $su

      local.get $v_mone
      local.get $v_one
      local.get $c
      local.get $v_zero
      f32x4.gt
      v128.bitselect
      local.set $sv

      local.get $i
      local.get $su
      local.get $hx
      f32x4.mul
      local.get $s
      f32x4.mul
      local.get $sv
      local.get $hy
      f32x4.mul
      local.get $c
      f32x4.mul
      f32x4.add
      f32x4.neg
      v128.store offset=30720

      ;; Pack rot = [c, -s, s, c] at body_sat + 0
      local.get $s
      f32x4.neg
      local.set $ms

      local.get $c
      local.get $ms
      i8x16.shuffle 0 1 2 3 16 17 18 19 4 5 6 7 20 21 22 23
      local.set $cms_lo
      local.get $c
      local.get $ms
      i8x16.shuffle 8 9 10 11 24 25 26 27 12 13 14 15 28 29 30 31
      local.set $cms_hi
      local.get $s
      local.get $c
      i8x16.shuffle 0 1 2 3 16 17 18 19 4 5 6 7 20 21 22 23
      local.set $sc_lo
      local.get $s
      local.get $c
      i8x16.shuffle 8 9 10 11 24 25 26 27 12 13 14 15 28 29 30 31
      local.set $sc_hi

      local.get $sat
      local.get $cms_lo
      local.get $sc_lo
      i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23
      v128.store offset=48384
      local.get $sat
      local.get $cms_lo
      local.get $sc_lo
      i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31
      v128.store offset=48416
      local.get $sat
      local.get $cms_hi
      local.get $sc_hi
      i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23
      v128.store offset=48448
      local.get $sat
      local.get $cms_hi
      local.get $sc_hi
      i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31
      v128.store offset=48480

      ;; Pack hs = [hx, hy, hx*r2, hy*r2] at body_sat + 16
      local.get $c
      local.get $c
      f32x4.mul
      local.get $s
      local.get $s
      f32x4.mul
      f32x4.add
      local.set $r2

      local.get $hx
      local.get $r2
      f32x4.mul
      local.set $hu
      local.get $hy
      local.get $r2
      f32x4.mul
      local.set $hv

      local.get $hx
      local.get $hy
      i8x16.shuffle 0 1 2 3 16 17 18 19 4 5 6 7 20 21 22 23
      local.set $h_lo
      local.get $hx
      local.get $hy
      i8x16.shuffle 8 9 10 11 24 25 26 27 12 13 14 15 28 29 30 31
      local.set $h_hi
      local.get $hu
      local.get $hv
      i8x16.shuffle 0 1 2 3 16 17 18 19 4 5 6 7 20 21 22 23
      local.set $hs_lo
      local.get $hu
      local.get $hv
      i8x16.shuffle 8 9 10 11 24 25 26 27 12 13 14 15 28 29 30 31
      local.set $hs_hi

      local.get $sat
      local.get $h_lo
      local.get $hs_lo
      i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23
      v128.store offset=48400
      local.get $sat
      local.get $h_lo
      local.get $hs_lo
      i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31
      v128.store offset=48432
      local.get $sat
      local.get $h_hi
      local.get $hs_hi
      i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23
      v128.store offset=48464
      local.get $sat
      local.get $h_hi
      local.get $hs_hi
      i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31
      v128.store offset=48496

      local.get $sat
      i32.const 128
      i32.add
      local.set $sat

      local.get $i
      i32.const 16
      i32.add
      local.tee $i
      i32.const 2000
      i32.ne
      br_if $L_basis
    end

    ;; Sync sorted_ey[k] = extent_y[order[k]] once per timestep
    i32.const 0
    local.set $i
    loop $L_sync_ey
      local.get $i
      local.get $i
      i32.load offset=46080
      f32.load offset=28672
      f32.store offset=43776
      local.get $i
      local.get $i
      i32.load offset=46084
      f32.load offset=28672
      f32.store offset=43780
      local.get $i
      local.get $i
      i32.load offset=46088
      f32.load offset=28672
      f32.store offset=43784
      local.get $i
      local.get $i
      i32.load offset=46092
      f32.load offset=28672
      f32.store offset=43788
      local.get $i
      i32.const 16
      i32.add
      local.tee $i
      i32.const 2000
      i32.ne
      br_if $L_sync_ey
    end

    ;; Precompute rotated joint anchor offsets [rax, ray, rbx, rby] once per timestep
    local.get $joint_end
    i32.const 39168
    i32.gt_u
    if
      i32.const 39168
      local.set $jp
      loop $L_jrot
        local.get $jp
        i32.load offset=0
        local.set $ja
        local.get $jp
        i32.load offset=4
        local.set $jb
        local.get $jp
        f32.load offset=8
        local.set $lax
        local.get $jp
        f32.load offset=12
        local.set $lay
        local.get $jp
        f32.load offset=16
        local.set $lbx
        local.get $jp
        f32.load offset=20
        local.set $lby

        local.get $ja
        f32.load offset=22528
        local.set $ca
        local.get $ja
        f32.load offset=24576
        local.set $sa
        local.get $jb
        f32.load offset=22528
        local.set $cb
        local.get $jb
        f32.load offset=24576
        local.set $sb

        local.get $jp
        local.get $lax
        local.get $ca
        f32.mul
        local.get $lay
        local.get $sa
        f32.neg
        f32.mul
        f32.add
        f32.store offset=32

        local.get $jp
        local.get $lax
        local.get $sa
        f32.mul
        local.get $lay
        local.get $ca
        f32.mul
        f32.add
        f32.store offset=36

        local.get $jp
        local.get $lbx
        local.get $cb
        f32.mul
        local.get $lby
        local.get $sb
        f32.neg
        f32.mul
        f32.add
        f32.store offset=40

        local.get $jp
        local.get $lbx
        local.get $sb
        f32.mul
        local.get $lby
        local.get $cb
        f32.mul
        f32.add
        f32.store offset=44

        local.get $jp
        i32.const 64
        i32.add
        local.tee $jp
        local.get $joint_end
        i32.ne
        br_if $L_jrot
      end
    end)

  ;; Quantize x, y, angle (wrapped), vx, vy, omega for all 500 bodies
  (func $quantize_state_all
    (local $i i32)
    i32.const 0
    local.set $i
    loop $L_qall
      local.get $i
      local.get $i
      v128.load offset=0
      call $quantize_f32x4
      v128.store offset=0

      local.get $i
      local.get $i
      v128.load offset=2048
      call $quantize_f32x4
      v128.store offset=2048

      local.get $i
      local.get $i
      v128.load offset=4096
      call $wrap_f32x4
      call $quantize_f32x4
      v128.store offset=4096

      local.get $i
      local.get $i
      v128.load offset=6144
      call $quantize_f32x4
      v128.store offset=6144

      local.get $i
      local.get $i
      v128.load offset=8192
      call $quantize_f32x4
      v128.store offset=8192

      local.get $i
      local.get $i
      v128.load offset=10240
      call $quantize_f32x4
      v128.store offset=10240

      local.get $i
      i32.const 16
      i32.add
      local.tee $i
      i32.const 2000
      i32.ne
      br_if $L_qall
    end)

  ;; Quantize vx, vy, omega for all 500 bodies (velocity iterations)
  (func $quantize_vel
    (local $i i32) (local $s v128)
    (local $v_1000 v128) (local $v_zero v128) (local $v_half v128) (local $v_mhalf v128)
    v128.const f32x4 1000.0 1000.0 1000.0 1000.0
    local.set $v_1000
    v128.const f32x4 0.0 0.0 0.0 0.0
    local.set $v_zero
    v128.const f32x4 0.5 0.5 0.5 0.5
    local.set $v_half
    v128.const f32x4 -0.5 -0.5 -0.5 -0.5
    local.set $v_mhalf

    i32.const 0
    local.set $i
    loop $L_qvel
      local.get $i
      local.get $i
      v128.load offset=6144
      local.get $v_1000
      f32x4.mul
      local.tee $s
      local.get $v_mhalf
      local.get $v_half
      local.get $s
      local.get $v_zero
      f32x4.lt
      v128.bitselect
      f32x4.add
      i32x4.trunc_sat_f32x4_s
      f32x4.convert_i32x4_s
      local.get $v_1000
      f32x4.div
      v128.store offset=6144

      local.get $i
      local.get $i
      v128.load offset=8192
      local.get $v_1000
      f32x4.mul
      local.tee $s
      local.get $v_mhalf
      local.get $v_half
      local.get $s
      local.get $v_zero
      f32x4.lt
      v128.bitselect
      f32x4.add
      i32x4.trunc_sat_f32x4_s
      f32x4.convert_i32x4_s
      local.get $v_1000
      f32x4.div
      v128.store offset=8192

      local.get $i
      local.get $i
      v128.load offset=10240
      local.get $v_1000
      f32x4.mul
      local.tee $s
      local.get $v_mhalf
      local.get $v_half
      local.get $s
      local.get $v_zero
      f32x4.lt
      v128.bitselect
      f32x4.add
      i32x4.trunc_sat_f32x4_s
      f32x4.convert_i32x4_s
      local.get $v_1000
      f32x4.div
      v128.store offset=10240

      local.get $i
      i32.const 16
      i32.add
      local.tee $i
      i32.const 2000
      i32.ne
      br_if $L_qvel
    end)

  ;; Hot path (7,680 calls): 2x-unrolled pipelined SIMD128 quantize of x & y across 512 padded slots
  (func $quantize_state_xy
    (local $i i32)
    (local $s0 v128) (local $s1 v128) (local $s2 v128) (local $s3 v128)
    (local $v_1000 v128) (local $v_zero v128) (local $v_half v128) (local $v_mhalf v128)
    v128.const f32x4 1000.0 1000.0 1000.0 1000.0
    local.set $v_1000
    v128.const f32x4 0.0 0.0 0.0 0.0
    local.set $v_zero
    v128.const f32x4 0.5 0.5 0.5 0.5
    local.set $v_half
    v128.const f32x4 -0.5 -0.5 -0.5 -0.5
    local.set $v_mhalf

    i32.const 0
    local.set $i
    loop $L_qxy
      local.get $i
      v128.load offset=0
      local.get $v_1000
      f32x4.mul
      local.set $s0

      local.get $i
      v128.load offset=16
      local.get $v_1000
      f32x4.mul
      local.set $s1

      local.get $i
      v128.load offset=2048
      local.get $v_1000
      f32x4.mul
      local.set $s2

      local.get $i
      v128.load offset=2064
      local.get $v_1000
      f32x4.mul
      local.set $s3

      local.get $i
      local.get $s0
      local.get $v_mhalf
      local.get $v_half
      local.get $s0
      local.get $v_zero
      f32x4.lt
      v128.bitselect
      f32x4.add
      i32x4.trunc_sat_f32x4_s
      f32x4.convert_i32x4_s
      local.get $v_1000
      f32x4.div
      v128.store offset=0

      local.get $i
      local.get $s1
      local.get $v_mhalf
      local.get $v_half
      local.get $s1
      local.get $v_zero
      f32x4.lt
      v128.bitselect
      f32x4.add
      i32x4.trunc_sat_f32x4_s
      f32x4.convert_i32x4_s
      local.get $v_1000
      f32x4.div
      v128.store offset=16

      local.get $i
      local.get $s2
      local.get $v_mhalf
      local.get $v_half
      local.get $s2
      local.get $v_zero
      f32x4.lt
      v128.bitselect
      f32x4.add
      i32x4.trunc_sat_f32x4_s
      f32x4.convert_i32x4_s
      local.get $v_1000
      f32x4.div
      v128.store offset=2048

      local.get $i
      local.get $s3
      local.get $v_mhalf
      local.get $v_half
      local.get $s3
      local.get $v_zero
      f32x4.lt
      v128.bitselect
      f32x4.add
      i32x4.trunc_sat_f32x4_s
      f32x4.convert_i32x4_s
      local.get $v_1000
      f32x4.div
      v128.store offset=2064

      local.get $i
      i32.const 32
      i32.add
      local.tee $i
      i32.const 2048
      i32.ne
      br_if $L_qxy
    end)

  ;; Broadphase stage 1: compute min_x_buf & max_x_buf across 512 padded slots (4x unrolled SIMD)
  (func $bp_minmax
    (local $i i32) (local $vx v128) (local $ex v128)
    i32.const 0
    local.set $i
    loop $L_minmax
      local.get $i
      v128.load offset=0
      local.set $vx
      local.get $i
      v128.load offset=26624
      local.set $ex
      local.get $i
      local.get $vx
      local.get $ex
      f32x4.sub
      v128.store offset=32768
      local.get $i
      local.get $vx
      local.get $ex
      f32x4.add
      v128.store offset=34816

      local.get $i
      v128.load offset=16
      local.set $vx
      local.get $i
      v128.load offset=26640
      local.set $ex
      local.get $i
      local.get $vx
      local.get $ex
      f32x4.sub
      v128.store offset=32784
      local.get $i
      local.get $vx
      local.get $ex
      f32x4.add
      v128.store offset=34832

      local.get $i
      v128.load offset=32
      local.set $vx
      local.get $i
      v128.load offset=26656
      local.set $ex
      local.get $i
      local.get $vx
      local.get $ex
      f32x4.sub
      v128.store offset=32800
      local.get $i
      local.get $vx
      local.get $ex
      f32x4.add
      v128.store offset=34848

      local.get $i
      v128.load offset=48
      local.set $vx
      local.get $i
      v128.load offset=26672
      local.set $ex
      local.get $i
      local.get $vx
      local.get $ex
      f32x4.sub
      v128.store offset=32816
      local.get $i
      local.get $vx
      local.get $ex
      f32x4.add
      v128.store offset=34864

      local.get $i
      i32.const 64
      i32.add
      local.tee $i
      i32.const 2048
      i32.ne
      br_if $L_minmax
    end)

  ;; Broadphase stage 2: 4-wide fast-path insertion sort fused with sorted_y gather & sorted_ey maintenance
  (func $bp_sort
    (local $k i32) (local $j i32) (local $end i32) (local $at i32)
    (local $id i32) (local $id0 i32) (local $id1 i32) (local $id2 i32) (local $id3 i32) (local $p i32)
    (local $prev_k f32) (local $key f32) (local $pk f32) (local $ey_id f32) (local $y_id f32)
    (local $k0 f32) (local $k1 f32) (local $k2 f32) (local $k3 f32)

    ;; Handle body 0
    i32.const 0
    i32.load offset=46080
    local.tee $id
    f32.load offset=32768
    local.set $prev_k
    i32.const 0
    local.get $prev_k
    f32.store offset=36864
    i32.const 0
    local.get $id
    f32.load offset=2048
    f32.store offset=41472

    ;; Handle bodies 1..3 (offsets 4, 8, 12) with scalar insertion so main loop is exact 496 = 124 * 4
    i32.const 4
    local.set $j
    loop $L_sort_head
      local.get $j
      i32.load offset=46080
      local.tee $id
      f32.load offset=32768
      local.set $key
      local.get $id
      f32.load offset=2048
      local.set $y_id
      block $B_hnext
        local.get $prev_k
        local.get $key
        f32.lt
        if
          local.get $j
          local.get $key
          f32.store offset=36864
          local.get $j
          local.get $y_id
          f32.store offset=41472
          local.get $key
          local.set $prev_k
          br $B_hnext
        end
        local.get $prev_k
        local.get $key
        f32.eq
        if
          local.get $j
          i32.load offset=46076
          local.get $id
          i32.lt_u
          if
            local.get $j
            local.get $key
            f32.store offset=36864
            local.get $j
            local.get $y_id
            f32.store offset=41472
            local.get $key
            local.set $prev_k
            br $B_hnext
          end
        end
        local.get $j
        f32.load offset=43776
        local.set $ey_id
        local.get $j
        local.set $at
        block $B_hins
          loop $L_hins
            local.get $at
            i32.eqz
            br_if $B_hins
            local.get $at
            f32.load offset=36860
            local.tee $pk
            local.get $key
            f32.lt
            br_if $B_hins
            local.get $at
            i32.load offset=46076
            local.set $p
            local.get $pk
            local.get $key
            f32.eq
            if
              local.get $p
              local.get $id
              i32.lt_u
              br_if $B_hins
            end
            local.get $at
            local.get $pk
            f32.store offset=36864
            local.get $at
            local.get $p
            i32.store offset=46080
            local.get $at
            local.get $at
            f32.load offset=41468
            f32.store offset=41472
            local.get $at
            local.get $at
            f32.load offset=43772
            f32.store offset=43776
            local.get $at
            i32.const 4
            i32.sub
            local.set $at
            br $L_hins
          end
        end
        local.get $at
        local.get $key
        f32.store offset=36864
        local.get $at
        local.get $id
        i32.store offset=46080
        local.get $at
        local.get $y_id
        f32.store offset=41472
        local.get $at
        local.get $ey_id
        f32.store offset=43776
        local.get $j
        f32.load offset=36864
        local.set $prev_k
      end
      local.get $j
      i32.const 4
      i32.add
      local.tee $j
      i32.const 16
      i32.ne
      br_if $L_sort_head
    end

    ;; 4-wide fast-path loop for bodies 4..499 (offsets 16..1999)
    i32.const 16
    local.set $k
    loop $L_sort4
      local.get $k
      i32.load offset=46080
      local.tee $id0
      f32.load offset=32768
      local.set $k0
      local.get $k
      i32.load offset=46084
      local.tee $id1
      f32.load offset=32768
      local.set $k1
      local.get $k
      i32.load offset=46088
      local.tee $id2
      f32.load offset=32768
      local.set $k2
      local.get $k
      i32.load offset=46092
      local.tee $id3
      f32.load offset=32768
      local.set $k3

      ;; Strictly increasing check across 4 consecutive keys: 1 branch for 4 bodies (~96% taken)
      local.get $prev_k
      local.get $k0
      f32.lt
      local.get $k0
      local.get $k1
      f32.lt
      i32.and
      local.get $k1
      local.get $k2
      f32.lt
      i32.and
      local.get $k2
      local.get $k3
      f32.lt
      i32.and
      if
        local.get $k
        local.get $k0
        f32.store offset=36864
        local.get $k
        local.get $k1
        f32.store offset=36868
        local.get $k
        local.get $k2
        f32.store offset=36872
        local.get $k
        local.get $k3
        f32.store offset=36876

        local.get $k
        local.get $id0
        f32.load offset=2048
        f32.store offset=41472
        local.get $k
        local.get $id1
        f32.load offset=2048
        f32.store offset=41476
        local.get $k
        local.get $id2
        f32.load offset=2048
        f32.store offset=41480
        local.get $k
        local.get $id3
        f32.load offset=2048
        f32.store offset=41484

        local.get $k3
        local.set $prev_k
      else
        ;; Exact scalar fallback for this 4-element block (handles ties and swaps identically)
        local.get $k
        local.tee $j
        i32.const 16
        i32.add
        local.set $end
        loop $L_sort_slow
          local.get $j
          i32.load offset=46080
          local.tee $id
          f32.load offset=32768
          local.set $key
          local.get $id
          f32.load offset=2048
          local.set $y_id
          block $B_snext
            local.get $prev_k
            local.get $key
            f32.lt
            if
              local.get $j
              local.get $key
              f32.store offset=36864
              local.get $j
              local.get $y_id
              f32.store offset=41472
              local.get $key
              local.set $prev_k
              br $B_snext
            end
            local.get $prev_k
            local.get $key
            f32.eq
            if
              local.get $j
              i32.load offset=46076
              local.get $id
              i32.lt_u
              if
                local.get $j
                local.get $key
                f32.store offset=36864
                local.get $j
                local.get $y_id
                f32.store offset=41472
                local.get $key
                local.set $prev_k
                br $B_snext
              end
            end
            local.get $j
            f32.load offset=43776
            local.set $ey_id
            local.get $j
            local.set $at
            block $B_sins
              loop $L_sins
                local.get $at
                i32.eqz
                br_if $B_sins
                local.get $at
                f32.load offset=36860
                local.tee $pk
                local.get $key
                f32.lt
                br_if $B_sins
                local.get $at
                i32.load offset=46076
                local.set $p
                local.get $pk
                local.get $key
                f32.eq
                if
                  local.get $p
                  local.get $id
                  i32.lt_u
                  br_if $B_sins
                end
                local.get $at
                local.get $pk
                f32.store offset=36864
                local.get $at
                local.get $p
                i32.store offset=46080
                local.get $at
                local.get $at
                f32.load offset=41468
                f32.store offset=41472
                local.get $at
                local.get $at
                f32.load offset=43772
                f32.store offset=43776
                local.get $at
                i32.const 4
                i32.sub
                local.set $at
                br $L_sins
              end
            end
            local.get $at
            local.get $key
            f32.store offset=36864
            local.get $at
            local.get $id
            i32.store offset=46080
            local.get $at
            local.get $y_id
            f32.store offset=41472
            local.get $at
            local.get $ey_id
            f32.store offset=43776
            local.get $j
            f32.load offset=36864
            local.set $prev_k
          end
          local.get $j
          i32.const 4
          i32.add
          local.tee $j
          local.get $end
          i32.ne
          br_if $L_sort_slow
        end
      end

      local.get $k
      i32.const 16
      i32.add
      local.tee $k
      i32.const 2000
      i32.ne
      br_if $L_sort4
    end)

  ;; Broadphase stage 3: 8-wide SIMD128 loop + unconditional 0..7 masked tail (zero tail/r+7 branch mispredicts)
  ;; Returns pair_end byte pointer (>= 160320), or -1 on MAX_PAIRS overflow.
  (func $bp_sweep (result i32)
    (local $l i32) (local $r i32) (local $a i32) (local $mx f32)
    (local $pair_ptr i32) (local $c1 i32) (local $mask i32) (local $lane i32)
    (local $c1_v v128) (local $v_ya v128) (local $v_eya v128) (local $v_mx v128)
    (local $x0 v128) (local $x1 v128)
    (local $y0 v128) (local $y1 v128)
    (local $b0 v128) (local $b1 v128)

    i32.const 160320
    local.set $pair_ptr
    i32.const 0
    local.set $c1
    v128.const i32x4 0 0 0 0
    local.set $c1_v

    i32.const 0
    local.set $l
    loop $L_sweep_outer
      local.get $l
      i32.load offset=46080
      local.tee $a
      f32.load offset=34816
      local.set $mx

      local.get $l
      v128.load32_splat offset=41472
      local.set $v_ya

      local.get $l
      v128.load32_splat offset=43776
      local.set $v_eya

      local.get $l
      i32.const 4
      i32.add
      local.set $r

      ;; 8-wide loop while sorted_min_x[r + 7] <= mx
      block $B_8_done
        loop $L_8
          local.get $r
          f32.load offset=36892
          local.get $mx
          f32.gt
          br_if $B_8_done

          local.get $c1
          i32.const 8
          i32.add
          local.set $c1

          local.get $r
          v128.load offset=41472 align=4
          local.get $v_ya
          f32x4.sub
          f32x4.abs
          local.get $v_eya
          local.get $r
          v128.load offset=43776 align=4
          f32x4.add
          f32x4.le
          local.set $y0

          local.get $r
          v128.load offset=41488 align=4
          local.get $v_ya
          f32x4.sub
          f32x4.abs
          local.get $v_eya
          local.get $r
          v128.load offset=43792 align=4
          f32x4.add
          f32x4.le
          local.set $y1

          local.get $y0
          local.get $y1
          v128.or
          v128.any_true
          if
            local.get $y0
            local.get $y1
            i16x8.narrow_i32x4_s
            i16x8.bitmask
            local.set $mask
            loop $L_emit8
              local.get $mask
              i32.ctz
              local.set $lane
              local.get $mask
              local.get $mask
              i32.const 1
              i32.sub
              i32.and
              local.set $mask

              local.get $pair_ptr
              local.get $a
              i32.store offset=0
              local.get $pair_ptr
              local.get $r
              local.get $lane
              i32.const 2
              i32.shl
              i32.add
              i32.load offset=46080
              i32.store offset=4
              local.get $pair_ptr
              i32.const 8
              i32.add
              local.set $pair_ptr

              local.get $mask
              br_if $L_emit8
            end
            local.get $pair_ptr
            i32.const 225856
            i32.gt_u
            if
              i32.const -1
              return
            end
          end

          local.get $r
          i32.const 32
          i32.add
          local.set $r
          br $L_8
        end
      end

      ;; Unconditional 0..7 masked tail (+inf sentinels yield x0=x1=0 with zero branch mispredicts)
      local.get $mx
      f32x4.splat
      local.set $v_mx

      local.get $r
      v128.load offset=36864 align=4
      local.get $v_mx
      f32x4.le
      local.set $x0

      local.get $r
      v128.load offset=36880 align=4
      local.get $v_mx
      f32x4.le
      local.set $x1

      local.get $c1_v
      local.get $x0
      local.get $x1
      i32x4.add
      i32x4.sub
      local.set $c1_v

      local.get $r
      v128.load offset=41472 align=4
      local.get $v_ya
      f32x4.sub
      f32x4.abs
      local.get $v_eya
      local.get $r
      v128.load offset=43776 align=4
      f32x4.add
      f32x4.le
      local.get $x0
      v128.and
      local.set $b0

      local.get $r
      v128.load offset=41488 align=4
      local.get $v_ya
      f32x4.sub
      f32x4.abs
      local.get $v_eya
      local.get $r
      v128.load offset=43792 align=4
      f32x4.add
      f32x4.le
      local.get $x1
      v128.and
      local.set $b1

      local.get $b0
      local.get $b1
      v128.or
      v128.any_true
      if
        local.get $b0
        local.get $b1
        i16x8.narrow_i32x4_s
        i16x8.bitmask
        local.set $mask
        loop $L_emit_tail
          local.get $mask
          i32.ctz
          local.set $lane
          local.get $mask
          local.get $mask
          i32.const 1
          i32.sub
          i32.and
          local.set $mask

          local.get $pair_ptr
          local.get $a
          i32.store offset=0
          local.get $pair_ptr
          local.get $r
          local.get $lane
          i32.const 2
          i32.shl
          i32.add
          i32.load offset=46080
          i32.store offset=4
          local.get $pair_ptr
          i32.const 8
          i32.add
          local.set $pair_ptr

          local.get $mask
          br_if $L_emit_tail
        end
        local.get $pair_ptr
        i32.const 225856
        i32.gt_u
        if
          i32.const -1
          return
        end
      end

      local.get $l
      i32.const 4
      i32.add
      local.tee $l
      i32.const 2000
      i32.ne
      br_if $L_sweep_outer
    end

    ;; Accumulate result.c[1] (offset 88244)
    i32.const 0
    i32.const 0
    i32.load offset=88244
    local.get $c1
    local.get $c1_v
    i32x4.extract_lane 0
    i32.add
    local.get $c1_v
    i32x4.extract_lane 1
    i32.add
    local.get $c1_v
    i32x4.extract_lane 2
    i32.add
    local.get $c1_v
    i32x4.extract_lane 3
    i32.add
    i32.add
    i32.store offset=88244

    local.get $pair_ptr)

  (func $build_pairs_no_basis (result i32)
    call $bp_minmax
    call $bp_sort
    call $bp_sweep)

  ;; Velocity impulse + Coulomb friction contact solver (b < 0 for ground contact)
  (func $contact_velocity
    (param $nx f32) (param $ny f32) (param $cx f32) (param $cy f32)
    (param $a i32) (param $b i32) (param $rest f32) (param $fric f32)
    (local $rax f32) (local $ray f32) (local $vax f32) (local $vay f32)
    (local $rbx f32) (local $rby f32) (local $vbx f32) (local $vby f32)
    (local $ima f32) (local $iia f32) (local $imb f32) (local $iib f32)
    (local $inv f32) (local $rna f32) (local $rnb f32) (local $denom f32)
    (local $relx f32) (local $rely f32) (local $nv f32)
    (local $imp f32) (local $ix f32) (local $iy f32)
    (local $tx f32) (local $ty f32) (local $rta f32) (local $rtb f32) (local $tden f32)
    (local $ti f32) (local $lo f32) (local $hi f32) (local $fx f32) (local $fy f32)
    (local $oma f32) (local $omb f32)

    local.get $cx
    local.get $a
    f32.load offset=0
    f32.sub
    local.set $rax
    local.get $cy
    local.get $a
    f32.load offset=2048
    f32.sub
    local.set $ray

    local.get $a
    f32.load offset=10240
    local.set $oma
    local.get $a
    f32.load offset=6144
    local.get $oma
    local.get $ray
    f32.mul
    f32.sub
    local.set $vax
    local.get $a
    f32.load offset=8192
    local.get $oma
    local.get $rax
    f32.mul
    f32.add
    local.set $vay

    local.get $a
    f32.load offset=12288
    local.tee $ima
    local.set $inv
    local.get $a
    f32.load offset=14336
    local.set $iia

    f32.const 0.0
    local.set $rbx
    f32.const 0.0
    local.set $rby
    f32.const 0.0
    local.set $vbx
    f32.const 0.0
    local.set $vby

    local.get $b
    i32.const 0
    i32.ge_s
    if
      local.get $cx
      local.get $b
      f32.load offset=0
      f32.sub
      local.set $rbx
      local.get $cy
      local.get $b
      f32.load offset=2048
      f32.sub
      local.set $rby
      local.get $b
      f32.load offset=10240
      local.set $omb
      local.get $b
      f32.load offset=6144
      local.get $omb
      local.get $rby
      f32.mul
      f32.sub
      local.set $vbx
      local.get $b
      f32.load offset=8192
      local.get $omb
      local.get $rbx
      f32.mul
      f32.add
      local.set $vby
      local.get $b
      f32.load offset=12288
      local.tee $imb
      local.get $inv
      f32.add
      local.set $inv
      local.get $b
      f32.load offset=14336
      local.set $iib
    end

    local.get $rax
    local.get $ny
    f32.mul
    local.get $ray
    local.get $nx
    f32.mul
    f32.sub
    local.tee $rna
    local.get $rna
    f32.mul
    local.get $iia
    f32.mul
    local.get $inv
    f32.add
    local.set $denom

    f32.const 0.0
    local.set $rnb
    local.get $b
    i32.const 0
    i32.ge_s
    if
      local.get $rbx
      local.get $ny
      f32.mul
      local.get $rby
      local.get $nx
      f32.mul
      f32.sub
      local.tee $rnb
      local.get $rnb
      f32.mul
      local.get $iib
      f32.mul
      local.get $denom
      f32.add
      local.set $denom
    end

    local.get $vbx
    local.get $vax
    f32.sub
    local.set $relx
    local.get $vby
    local.get $vay
    f32.sub
    local.set $rely

    local.get $relx
    local.get $nx
    f32.mul
    local.get $rely
    local.get $ny
    f32.mul
    f32.add
    local.tee $nv
    f32.const 0.0
    f32.ge
    local.get $denom
    f32.const 0.0
    f32.le
    i32.or
    if
      return
    end

    f32.const 1.0
    local.get $rest
    f32.add
    f32.neg
    local.get $nv
    f32.mul
    local.get $denom
    f32.div
    local.tee $imp
    local.get $nx
    f32.mul
    local.set $ix
    local.get $imp
    local.get $ny
    f32.mul
    local.set $iy

    local.get $a
    local.get $a
    f32.load offset=6144
    local.get $ix
    local.get $ima
    f32.mul
    f32.sub
    f32.store offset=6144

    local.get $a
    local.get $a
    f32.load offset=8192
    local.get $iy
    local.get $ima
    f32.mul
    f32.sub
    f32.store offset=8192

    local.get $a
    local.get $oma
    local.get $rna
    local.get $imp
    f32.mul
    local.get $iia
    f32.mul
    f32.sub
    local.tee $oma
    f32.store offset=10240

    local.get $b
    i32.const 0
    i32.ge_s
    if
      local.get $b
      local.get $b
      f32.load offset=6144
      local.get $ix
      local.get $imb
      f32.mul
      f32.add
      f32.store offset=6144

      local.get $b
      local.get $b
      f32.load offset=8192
      local.get $iy
      local.get $imb
      f32.mul
      f32.add
      f32.store offset=8192

      local.get $b
      local.get $omb
      local.get $rnb
      local.get $imp
      f32.mul
      local.get $iib
      f32.mul
      f32.add
      local.tee $omb
      f32.store offset=10240
    end

    i32.const 0
    i32.const 0
    i32.load offset=88260
    i32.const 1
    i32.add
    i32.store offset=88260

    local.get $rna
    f32.const 0.0
    f32.ne
    if
      i32.const 0
      i32.const 0
      i32.load offset=88268
      i32.const 1
      i32.add
      i32.store offset=88268
    end
    local.get $b
    i32.const 0
    i32.ge_s
    if
      local.get $rnb
      f32.const 0.0
      f32.ne
      if
        i32.const 0
        i32.const 0
        i32.load offset=88268
        i32.const 1
        i32.add
        i32.store offset=88268
      end
    end

    local.get $ny
    f32.neg
    local.set $tx
    local.get $nx
    local.set $ty

    local.get $rax
    local.get $ty
    f32.mul
    local.get $ray
    local.get $tx
    f32.mul
    f32.sub
    local.tee $rta
    local.get $rta
    f32.mul
    local.get $iia
    f32.mul
    local.get $inv
    f32.add
    local.set $tden

    f32.const 0.0
    local.set $rtb
    local.get $b
    i32.const 0
    i32.ge_s
    if
      local.get $rbx
      local.get $ty
      f32.mul
      local.get $rby
      local.get $tx
      f32.mul
      f32.sub
      local.tee $rtb
      local.get $rtb
      f32.mul
      local.get $iib
      f32.mul
      local.get $tden
      f32.add
      local.set $tden
    end

    local.get $relx
    local.get $tx
    f32.mul
    local.get $rely
    local.get $ty
    f32.mul
    f32.add
    f32.neg
    local.get $tden
    f32.div
    local.set $ti

    local.get $fric
    f32.neg
    local.get $imp
    f32.mul
    local.set $lo
    local.get $fric
    local.get $imp
    f32.mul
    local.set $hi

    local.get $lo
    local.get $hi
    local.get $ti
    local.get $ti
    local.get $hi
    f32.gt
    select
    local.get $ti
    local.get $lo
    f32.lt
    select
    local.tee $ti

    local.get $tx
    f32.mul
    local.set $fx
    local.get $ti
    local.get $ty
    f32.mul
    local.set $fy

    local.get $a
    local.get $a
    f32.load offset=6144
    local.get $fx
    local.get $ima
    f32.mul
    f32.sub
    f32.store offset=6144

    local.get $a
    local.get $a
    f32.load offset=8192
    local.get $fy
    local.get $ima
    f32.mul
    f32.sub
    f32.store offset=8192

    local.get $a
    local.get $oma
    local.get $rta
    local.get $ti
    f32.mul
    local.get $iia
    f32.mul
    f32.sub
    f32.store offset=10240

    local.get $b
    i32.const 0
    i32.ge_s
    if
      local.get $b
      local.get $b
      f32.load offset=6144
      local.get $fx
      local.get $imb
      f32.mul
      f32.add
      f32.store offset=6144

      local.get $b
      local.get $b
      f32.load offset=8192
      local.get $fy
      local.get $imb
      f32.mul
      f32.add
      f32.store offset=8192

      local.get $b
      local.get $omb
      local.get $rtb
      local.get $ti
      f32.mul
      local.get $iib
      f32.mul
      f32.add
      f32.store offset=10240
    end

    i32.const 0
    i32.const 0
    i32.load offset=88264
    i32.const 1
    i32.add
    i32.store offset=88264)

  ;; Ground velocity pass (SIMD 4-wide filter with ctz bitmask)
  (func $ground_velocity_pass (param $rest f32) (param $fric f32)
    (local $i i32) (local $gmask i32) (local $bi i32)
    (local $c f32) (local $s f32) (local $su f32) (local $sv f32) (local $rx f32)

    i32.const 0
    local.set $i
    loop $L_gv
      local.get $i
      v128.load offset=2048
      local.get $i
      v128.load offset=30720
      f32x4.lt
      i32x4.bitmask
      local.tee $gmask
      if
        loop $L_gv_hit
          local.get $i
          local.get $gmask
          i32.ctz
          i32.const 2
          i32.shl
          i32.add
          local.set $bi
          local.get $gmask
          local.get $gmask
          i32.const 1
          i32.sub
          i32.and
          local.set $gmask

          local.get $bi
          f32.load offset=24576
          local.set $s
          local.get $bi
          f32.load offset=22528
          local.set $c

          f32.const -1.0
          f32.const 1.0
          local.get $s
          f32.const 0.0
          f32.gt
          select
          local.set $su

          f32.const -1.0
          f32.const 1.0
          local.get $c
          f32.const 0.0
          f32.gt
          select
          local.set $sv

          local.get $su
          local.get $bi
          f32.load offset=16384
          f32.mul
          local.get $c
          f32.mul
          local.get $sv
          local.get $bi
          f32.load offset=18432
          f32.mul
          local.get $s
          f32.neg
          f32.mul
          f32.add
          local.set $rx

          i32.const 0
          i32.const 0
          i32.load offset=88252
          i32.const 1
          i32.add
          i32.store offset=88252
          i32.const 0
          i32.const 0
          i32.load offset=88256
          i32.const 1
          i32.add
          i32.store offset=88256

          f32.const 0.0
          f32.const -1.0
          local.get $bi
          f32.load offset=0
          local.get $rx
          f32.add
          f32.const 0.0
          local.get $bi
          i32.const -1
          local.get $rest
          local.get $fric
          call $contact_velocity

          local.get $gmask
          br_if $L_gv_hit
        end
      end

      local.get $i
      i32.const 16
      i32.add
      local.tee $i
      i32.const 2000
      i32.ne
      br_if $L_gv
    end)

  ;; Velocity-pass algebraic SIMD128 4-axis SAT sharing & pre-warming sat_cache
  (func $vel_sat_pass (param $pair_end i32) (param $step_tag i32) (param $rest f32) (param $fric f32)
    (local $ptr i32)
    (local $a i32) (local $b i32) (local $asat i32) (local $bsat i32)
    (local $tag i32) (local $slot i32)
    (local $xa f32) (local $ya f32) (local $xb f32) (local $yb f32)
    (local $ima f32) (local $imb f32)
    (local $v_neg_hi v128) (local $v_zero v128) (local $v_one v128) (local $v_mone v128)
    (local $ra v128) (local $rb v128) (local $hsa v128) (local $hsb v128)
    (local $prod v128) (local $cs v128) (local $sc v128)
    (local $h_self v128) (local $t1 v128) (local $t2 v128)
    (local $radius_v v128) (local $ax_v v128) (local $ay_v v128) (local $d_v v128) (local $overlap_v v128)
    (local $ov1 f32) (local $ov2 f32) (local $lt i32)
    (local $min_ov f32) (local $ax_b f32) (local $ay_b f32) (local $d_b f32)
    (local $sgn f32) (local $nx f32) (local $ny f32)
    (local $sh v128) (local $dx_t v128) (local $dy_t v128)
    (local $cx f32) (local $cy f32)

    local.get $pair_end
    i32.const 160320
    i32.le_u
    if
      return
    end

    v128.const i32x4 0 0 0x80000000 0x80000000
    local.set $v_neg_hi
    v128.const f32x4 0.0 0.0 0.0 0.0
    local.set $v_zero
    v128.const f32x4 1.0 1.0 1.0 1.0
    local.set $v_one
    v128.const f32x4 -1.0 -1.0 -1.0 -1.0
    local.set $v_mone

    i32.const 160320
    local.set $ptr
    loop $L_vsat
      local.get $ptr
      i32.load offset=0
      local.set $a
      local.get $ptr
      i32.load offset=4
      local.set $b

      local.get $a
      i32.const 37
      i32.mul
      local.get $b
      i32.add
      i32.const 0x3ffc
      i32.and
      i32.const 4
      i32.shl
      local.tee $slot
      i32.load offset=262144

      local.get $step_tag
      local.get $a
      i32.const 7
      i32.shl
      i32.or
      local.get $b
      i32.const 2
      i32.shr_u
      i32.or
      local.tee $tag

      i32.eq
      if
        local.get $slot
        v128.load offset=262160
        local.set $ax_v
        local.get $slot
        v128.load offset=262176
        local.set $ay_v
        local.get $slot
        v128.load offset=262192
        local.set $radius_v
      else
        local.get $a
        i32.const 3
        i32.shl
        local.set $asat
        local.get $b
        i32.const 3
        i32.shl
        local.set $bsat

        local.get $asat
        v128.load offset=48384
        local.set $ra
        local.get $bsat
        v128.load offset=48384
        local.set $rb

        local.get $ra
        local.get $rb
        local.get $rb
        i8x16.shuffle 0 1 2 3 0 1 2 3 8 9 10 11 8 9 10 11
        f32x4.mul
        local.tee $prod
        local.get $prod
        local.get $prod
        i8x16.shuffle 8 9 10 11 12 13 14 15 0 1 2 3 4 5 6 7
        f32x4.add
        f32x4.abs
        local.tee $cs
        local.get $cs
        i8x16.shuffle 4 5 6 7 0 1 2 3 12 13 14 15 8 9 10 11
        local.set $sc

        local.get $asat
        v128.load offset=48400
        local.set $hsa
        local.get $bsat
        v128.load offset=48400
        local.set $hsb

        local.get $hsa
        local.get $hsb
        i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31
        local.set $h_self

        local.get $hsb
        local.get $hsa
        i8x16.shuffle 0 1 2 3 0 1 2 3 16 17 18 19 16 17 18 19
        local.get $cs
        f32x4.mul
        local.set $t1

        local.get $hsb
        local.get $hsa
        i8x16.shuffle 4 5 6 7 4 5 6 7 20 21 22 23 20 21 22 23
        local.get $sc
        f32x4.mul
        local.set $t2

        local.get $h_self
        local.get $t1
        f32x4.add
        local.get $t2
        f32x4.add
        local.get $t1
        local.get $t2
        f32x4.add
        local.get $h_self
        f32x4.add
        i8x16.shuffle 0 1 2 3 4 5 6 7 24 25 26 27 28 29 30 31
        local.set $radius_v

        local.get $ra
        local.get $rb
        i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23
        local.set $ax_v
        local.get $ra
        local.get $rb
        i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31
        local.set $ay_v

        local.get $slot
        local.get $tag
        i32.store offset=262144
        local.get $a
        f32.load offset=12288
        local.set $ima
        local.get $b
        f32.load offset=12288
        local.set $imb
        local.get $slot
        local.get $ima
        f32.store offset=262148
        local.get $slot
        local.get $imb
        f32.store offset=262152
        local.get $slot
        local.get $ima
        local.get $imb
        f32.add
        f32.store offset=262156
        local.get $slot
        local.get $ax_v
        v128.store offset=262160
        local.get $slot
        local.get $ay_v
        v128.store offset=262176
        local.get $slot
        local.get $radius_v
        v128.store offset=262192
      end

      local.get $radius_v
      local.get $b
      f32.load offset=0
      local.tee $xb
      local.get $a
      f32.load offset=0
      local.tee $xa
      f32.sub
      f32x4.splat
      local.get $ax_v
      f32x4.mul
      local.get $b
      f32.load offset=2048
      local.tee $yb
      local.get $a
      f32.load offset=2048
      local.tee $ya
      f32.sub
      f32x4.splat
      local.get $ay_v
      f32x4.mul
      f32x4.add
      local.tee $d_v
      f32x4.abs
      f32x4.sub
      local.tee $overlap_v

      local.get $v_zero
      f32x4.le
      v128.any_true
      i32.eqz
      if
        local.get $overlap_v
        f32x4.extract_lane 0
        local.set $min_ov
        local.get $ax_v
        f32x4.extract_lane 0
        local.set $ax_b
        local.get $ay_v
        f32x4.extract_lane 0
        local.set $ay_b
        local.get $d_v
        f32x4.extract_lane 0
        local.set $d_b

        local.get $overlap_v
        f32x4.extract_lane 1
        local.tee $ov1
        local.get $min_ov
        f32.lt
        local.set $lt
        local.get $ov1
        local.get $min_ov
        local.get $lt
        select
        local.set $min_ov
        local.get $ax_v
        f32x4.extract_lane 1
        local.get $ax_b
        local.get $lt
        select
        local.set $ax_b
        local.get $ay_v
        f32x4.extract_lane 1
        local.get $ay_b
        local.get $lt
        select
        local.set $ay_b
        local.get $d_v
        f32x4.extract_lane 1
        local.get $d_b
        local.get $lt
        select
        local.set $d_b

        local.get $overlap_v
        f32x4.extract_lane 2
        local.tee $ov2
        local.get $min_ov
        f32.lt
        local.set $lt
        local.get $ov2
        local.get $min_ov
        local.get $lt
        select
        local.set $min_ov
        local.get $ax_v
        f32x4.extract_lane 2
        local.get $ax_b
        local.get $lt
        select
        local.set $ax_b
        local.get $ay_v
        f32x4.extract_lane 2
        local.get $ay_b
        local.get $lt
        select
        local.set $ay_b
        local.get $d_v
        f32x4.extract_lane 2
        local.get $d_b
        local.get $lt
        select
        local.set $d_b

        local.get $overlap_v
        f32x4.extract_lane 3
        local.get $min_ov
        f32.lt
        local.set $lt
        local.get $ax_v
        f32x4.extract_lane 3
        local.get $ax_b
        local.get $lt
        select
        local.set $ax_b
        local.get $ay_v
        f32x4.extract_lane 3
        local.get $ay_b
        local.get $lt
        select
        local.set $ay_b
        local.get $d_v
        f32x4.extract_lane 3
        local.get $d_b
        local.get $lt
        select
        local.set $d_b

        f32.const -1.0
        f32.const 1.0
        local.get $d_b
        f32.const 0.0
        f32.lt
        select
        local.set $sgn

        local.get $ax_b
        local.get $sgn
        f32.mul
        local.set $nx
        local.get $ay_b
        local.get $sgn
        f32.mul
        local.set $ny

        ;; SIMD support points using [hxa, hya, hxb, hyb] loaded from body_sat + 16
        local.get $v_mone
        local.get $v_one
        local.get $nx
        f32x4.splat
        local.get $v_neg_hi
        v128.xor
        local.get $ax_v
        f32x4.mul
        local.get $ny
        f32x4.splat
        local.get $v_neg_hi
        v128.xor
        local.get $ay_v
        f32x4.mul
        f32x4.add
        local.get $v_zero
        f32x4.lt
        v128.bitselect
        local.get $b
        i32.const 3
        i32.shl
        local.get $a
        i32.const 3
        i32.shl
        v128.load64_zero offset=48400
        v128.load64_lane offset=48400 1
        f32x4.mul
        local.tee $sh

        local.get $ax_v
        f32x4.mul
        local.set $dx_t
        local.get $sh
        local.get $ay_v
        f32x4.mul
        local.set $dy_t

        local.get $xa
        local.get $dx_t
        f32x4.extract_lane 0
        f32.add
        local.get $dx_t
        f32x4.extract_lane 1
        f32.add
        local.get $xb
        local.get $dx_t
        f32x4.extract_lane 2
        f32.add
        local.get $dx_t
        f32x4.extract_lane 3
        f32.add
        f32.add
        f32.const 0.5
        f32.mul
        local.set $cx

        local.get $ya
        local.get $dy_t
        f32x4.extract_lane 0
        f32.add
        local.get $dy_t
        f32x4.extract_lane 1
        f32.add
        local.get $yb
        local.get $dy_t
        f32x4.extract_lane 2
        f32.add
        local.get $dy_t
        f32x4.extract_lane 3
        f32.add
        f32.add
        f32.const 0.5
        f32.mul
        local.set $cy

        i32.const 0
        i32.const 0
        i32.load offset=88252
        i32.const 1
        i32.add
        i32.store offset=88252
        i32.const 0
        i32.const 0
        i32.load offset=88256
        i32.const 1
        i32.add
        i32.store offset=88256

        local.get $nx
        local.get $ny
        local.get $cx
        local.get $cy
        local.get $a
        local.get $b
        local.get $rest
        local.get $fric
        call $contact_velocity
      end

      local.get $ptr
      i32.const 8
      i32.add
      local.tee $ptr
      local.get $pair_end
      i32.ne
      br_if $L_vsat
    end)

  ;; 32-wide fast-skip SIMD128 ground position pass across 512 padded slots (16 iters, zero remainder)
  (func $ground_position_pass
    (local $i i32) (local $hits i32) (local $gmask i32) (local $bi i32)
    (local $c0 v128) (local $c1 v128) (local $c2 v128) (local $c3 v128)
    (local $c4 v128) (local $c5 v128) (local $c6 v128) (local $c7 v128)
    (local $o0 v128) (local $o1 v128)
    (local $yb f32) (local $depth f32) (local $im f32)

    i32.const 0
    local.set $hits
    i32.const 0
    local.set $i

    loop $L_gp
      local.get $i
      v128.load offset=2048
      local.get $i
      v128.load offset=30720
      f32x4.lt
      local.set $c0

      local.get $i
      v128.load offset=2064
      local.get $i
      v128.load offset=30736
      f32x4.lt
      local.set $c1

      local.get $i
      v128.load offset=2080
      local.get $i
      v128.load offset=30752
      f32x4.lt
      local.set $c2

      local.get $i
      v128.load offset=2096
      local.get $i
      v128.load offset=30768
      f32x4.lt
      local.set $c3

      local.get $i
      v128.load offset=2112
      local.get $i
      v128.load offset=30784
      f32x4.lt
      local.set $c4

      local.get $i
      v128.load offset=2128
      local.get $i
      v128.load offset=30800
      f32x4.lt
      local.set $c5

      local.get $i
      v128.load offset=2144
      local.get $i
      v128.load offset=30816
      f32x4.lt
      local.set $c6

      local.get $i
      v128.load offset=2160
      local.get $i
      v128.load offset=30832
      f32x4.lt
      local.set $c7

      local.get $c0
      local.get $c1
      v128.or
      local.get $c2
      local.get $c3
      v128.or
      v128.or
      local.tee $o0
      local.get $c4
      local.get $c5
      v128.or
      local.get $c6
      local.get $c7
      v128.or
      v128.or
      local.tee $o1
      v128.or
      v128.any_true
      if
        local.get $o0
        v128.any_true
        if
          local.get $c0
          local.get $c1
          i16x8.narrow_i32x4_s
          local.get $c2
          local.get $c3
          i16x8.narrow_i32x4_s
          i8x16.narrow_i16x8_s
          i8x16.bitmask
          local.set $gmask
          loop $L_gp_hit0
            local.get $i
            local.get $gmask
            i32.ctz
            i32.const 2
            i32.shl
            i32.add
            local.set $bi
            local.get $gmask
            local.get $gmask
            i32.const 1
            i32.sub
            i32.and
            local.set $gmask
            local.get $hits
            i32.const 1
            i32.add
            local.set $hits

            local.get $bi
            f32.load offset=2048
            local.tee $yb
            local.get $bi
            f32.load offset=30720
            f32.neg
            f32.add
            f32.neg
            f32.const 0.001
            f32.sub
            local.tee $depth
            f32.const 0.0
            f32.gt
            if
              local.get $bi
              f32.load offset=12288
              local.tee $im
              f32.const 0.0
              f32.gt
              if
                local.get $bi
                local.get $yb
                local.get $depth
                local.get $im
                f32.div
                f32.neg
                local.get $im
                f32.mul
                f32.sub
                f32.store offset=2048
              end
            end
            local.get $gmask
            br_if $L_gp_hit0
          end
        end

        local.get $o1
        v128.any_true
        if
          local.get $c4
          local.get $c5
          i16x8.narrow_i32x4_s
          local.get $c6
          local.get $c7
          i16x8.narrow_i32x4_s
          i8x16.narrow_i16x8_s
          i8x16.bitmask
          local.set $gmask
          loop $L_gp_hit1
            local.get $i
            i32.const 64
            i32.add
            local.get $gmask
            i32.ctz
            i32.const 2
            i32.shl
            i32.add
            local.set $bi
            local.get $gmask
            local.get $gmask
            i32.const 1
            i32.sub
            i32.and
            local.set $gmask
            local.get $hits
            i32.const 1
            i32.add
            local.set $hits

            local.get $bi
            f32.load offset=2048
            local.tee $yb
            local.get $bi
            f32.load offset=30720
            f32.neg
            f32.add
            f32.neg
            f32.const 0.001
            f32.sub
            local.tee $depth
            f32.const 0.0
            f32.gt
            if
              local.get $bi
              f32.load offset=12288
              local.tee $im
              f32.const 0.0
              f32.gt
              if
                local.get $bi
                local.get $yb
                local.get $depth
                local.get $im
                f32.div
                f32.neg
                local.get $im
                f32.mul
                f32.sub
                f32.store offset=2048
              end
            end
            local.get $gmask
            br_if $L_gp_hit1
          end
        end
      end

      local.get $i
      i32.const 128
      i32.add
      local.tee $i
      i32.const 2048
      i32.ne
      br_if $L_gp
    end

    i32.const 0
    i32.const 0
    i32.load offset=88252
    local.get $hits
    i32.add
    i32.store offset=88252
    i32.const 0
    i32.const 0
    i32.load offset=88256
    local.get $hits
    i32.add
    i32.store offset=88256)

  ;; Hot path (2.2M SAT pairs): per-timestep 4096-entry zero-collision pair geometry cache
  ;; ((a*37+b) & 0x3ffc) << 4 + single-mul orthogonal dot on miss + f32x4.pmin slop fast-path.
  (func $pos_sat_pass (param $pair_end i32) (param $step_tag i32) (result i32)
    (local $ptr i32) (local $hits i32)
    (local $a i32) (local $b i32) (local $asat i32) (local $bsat i32)
    (local $tag i32) (local $slot i32)
    (local $xa f32) (local $ya f32) (local $xb f32) (local $yb f32)
    (local $ra v128) (local $rb v128) (local $hsa v128) (local $hsb v128)
    (local $prod v128) (local $cs v128) (local $sc v128)
    (local $h_self v128) (local $t1 v128) (local $t2 v128)
    (local $radius_v v128) (local $ax_v v128) (local $ay_v v128) (local $d_v v128)
    (local $overlap_v v128) (local $v_zero v128) (local $v_slop v128)
    (local $depth f32)
    (local $ov1 f32) (local $ov2 f32) (local $ov3 f32) (local $lt i32)
    (local $cur_min f32) (local $ax_b f32) (local $ay_b f32) (local $d_b f32)
    (local $ima f32) (local $imb f32) (local $den f32)
    (local $sgn f32) (local $imp f32) (local $ix f32) (local $iy f32)

    local.get $pair_end
    i32.const 160320
    i32.le_u
    if
      i32.const 0
      return
    end

    v128.const f32x4 0.0 0.0 0.0 0.0
    local.set $v_zero
    v128.const f32x4 0.001 0.001 0.001 0.001
    local.set $v_slop
    i32.const 0
    local.set $hits
    i32.const 160320
    local.set $ptr

    loop $L_psat
      local.get $ptr
      i32.load offset=0
      local.set $a
      local.get $ptr
      i32.load offset=4
      local.set $b

      ;; Direct-mapped 4096-entry cache lookup (64B/entry at 262144, hash a*37+b)
      local.get $a
      i32.const 37
      i32.mul
      local.get $b
      i32.add
      i32.const 0x3ffc
      i32.and
      i32.const 4
      i32.shl
      local.tee $slot
      i32.load offset=262144

      local.get $step_tag
      local.get $a
      i32.const 7
      i32.shl
      i32.or
      local.get $b
      i32.const 2
      i32.shr_u
      i32.or
      local.tee $tag

      i32.eq
      if
        local.get $slot
        v128.load offset=262160
        local.set $ax_v
        local.get $slot
        v128.load offset=262176
        local.set $ay_v
        local.get $slot
        v128.load offset=262192
        local.set $radius_v
      else
        local.get $a
        i32.const 3
        i32.shl
        local.set $asat
        local.get $b
        i32.const 3
        i32.shl
        local.set $bsat

        local.get $asat
        v128.load offset=48384
        local.set $ra
        local.get $bsat
        v128.load offset=48384
        local.set $rb

        local.get $ra
        local.get $rb
        local.get $rb
        i8x16.shuffle 0 1 2 3 0 1 2 3 8 9 10 11 8 9 10 11
        f32x4.mul
        local.tee $prod
        local.get $prod
        local.get $prod
        i8x16.shuffle 8 9 10 11 12 13 14 15 0 1 2 3 4 5 6 7
        f32x4.add
        f32x4.abs
        local.tee $cs
        local.get $cs
        i8x16.shuffle 4 5 6 7 0 1 2 3 12 13 14 15 8 9 10 11
        local.set $sc

        local.get $asat
        v128.load offset=48400
        local.set $hsa
        local.get $bsat
        v128.load offset=48400
        local.set $hsb

        local.get $hsa
        local.get $hsb
        i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31
        local.set $h_self

        local.get $hsb
        local.get $hsa
        i8x16.shuffle 0 1 2 3 0 1 2 3 16 17 18 19 16 17 18 19
        local.get $cs
        f32x4.mul
        local.set $t1

        local.get $hsb
        local.get $hsa
        i8x16.shuffle 4 5 6 7 4 5 6 7 20 21 22 23 20 21 22 23
        local.get $sc
        f32x4.mul
        local.set $t2

        local.get $h_self
        local.get $t1
        f32x4.add
        local.get $t2
        f32x4.add
        local.get $t1
        local.get $t2
        f32x4.add
        local.get $h_self
        f32x4.add
        i8x16.shuffle 0 1 2 3 4 5 6 7 24 25 26 27 28 29 30 31
        local.set $radius_v

        local.get $ra
        local.get $rb
        i8x16.shuffle 0 1 2 3 4 5 6 7 16 17 18 19 20 21 22 23
        local.set $ax_v
        local.get $ra
        local.get $rb
        i8x16.shuffle 8 9 10 11 12 13 14 15 24 25 26 27 28 29 30 31
        local.set $ay_v

        local.get $slot
        local.get $tag
        i32.store offset=262144
        local.get $a
        f32.load offset=12288
        local.set $ima
        local.get $b
        f32.load offset=12288
        local.set $imb
        local.get $slot
        local.get $ima
        f32.store offset=262148
        local.get $slot
        local.get $imb
        f32.store offset=262152
        local.get $slot
        local.get $ima
        local.get $imb
        f32.add
        f32.store offset=262156
        local.get $slot
        local.get $ax_v
        v128.store offset=262160
        local.get $slot
        local.get $ay_v
        v128.store offset=262176
        local.get $slot
        local.get $radius_v
        v128.store offset=262192
      end

      ;; Project separation (xb - xa, yb - ya) onto 4 axes & compute overlap_v
      local.get $radius_v
      local.get $b
      f32.load offset=0
      local.tee $xb
      local.get $a
      f32.load offset=0
      local.tee $xa
      f32.sub
      f32x4.splat
      local.get $ax_v
      f32x4.mul
      local.get $b
      f32.load offset=2048
      local.tee $yb
      local.get $a
      f32.load offset=2048
      local.tee $ya
      f32.sub
      f32x4.splat
      local.get $ay_v
      f32x4.mul
      f32x4.add
      local.tee $d_v
      f32x4.abs
      f32x4.sub
      local.set $overlap_v

      ;; Parallel low-latency hit accounting & slop fast-path (no pmin/shuffle chain!)
      local.get $hits
      local.get $overlap_v
      local.get $v_zero
      f32x4.gt
      i32x4.all_true
      i32.add
      local.set $hits

      local.get $overlap_v
      local.get $v_slop
      f32x4.le
      v128.any_true
      i32.eqz
      if
        ;; All 4 overlaps > 0.001f: branchless argmin using select (fcsel)
        local.get $overlap_v
        f32x4.extract_lane 0
        local.set $cur_min
        local.get $ax_v
        f32x4.extract_lane 0
        local.set $ax_b
        local.get $ay_v
        f32x4.extract_lane 0
        local.set $ay_b
        local.get $d_v
        f32x4.extract_lane 0
        local.set $d_b

        local.get $overlap_v
        f32x4.extract_lane 1
        local.tee $ov1
        local.get $cur_min
        f32.lt
        local.set $lt
        local.get $ov1
        local.get $cur_min
        local.get $lt
        select
        local.set $cur_min
        local.get $ax_v
        f32x4.extract_lane 1
        local.get $ax_b
        local.get $lt
        select
        local.set $ax_b
        local.get $ay_v
        f32x4.extract_lane 1
        local.get $ay_b
        local.get $lt
        select
        local.set $ay_b
        local.get $d_v
        f32x4.extract_lane 1
        local.get $d_b
        local.get $lt
        select
        local.set $d_b

        local.get $overlap_v
        f32x4.extract_lane 2
        local.tee $ov2
        local.get $cur_min
        f32.lt
        local.set $lt
        local.get $ov2
        local.get $cur_min
        local.get $lt
        select
        local.set $cur_min
        local.get $ax_v
        f32x4.extract_lane 2
        local.get $ax_b
        local.get $lt
        select
        local.set $ax_b
        local.get $ay_v
        f32x4.extract_lane 2
        local.get $ay_b
        local.get $lt
        select
        local.set $ay_b
        local.get $d_v
        f32x4.extract_lane 2
        local.get $d_b
        local.get $lt
        select
        local.set $d_b

        local.get $overlap_v
        f32x4.extract_lane 3
        local.tee $ov3
        local.get $cur_min
        f32.lt
        local.set $lt
        local.get $ov3
        local.get $cur_min
        local.get $lt
        select
        f32.const 0.001
        f32.sub
        local.set $depth
        local.get $ax_v
        f32x4.extract_lane 3
        local.get $ax_b
        local.get $lt
        select
        local.set $ax_b
        local.get $ay_v
        f32x4.extract_lane 3
        local.get $ay_b
        local.get $lt
        select
        local.set $ay_b
        local.get $d_v
        f32x4.extract_lane 3
        local.get $d_b
        local.get $lt
        select
        local.set $d_b

        local.get $slot
        f32.load offset=262156
        local.tee $den
        f32.const 0.0
        f32.gt
        if
          local.get $slot
          f32.load offset=262148
          local.set $ima
          local.get $slot
          f32.load offset=262152
          local.set $imb

          f32.const -1.0
          f32.const 1.0
          local.get $d_b
          f32.const 0.0
          f32.lt
          select
          local.set $sgn

          local.get $depth
          f32.const 0.05
          local.get $depth
          f32.const 0.05
          f32.lt
          select
          local.get $den
          f32.div
          local.tee $imp

          local.get $ax_b
          local.get $sgn
          f32.mul
          f32.mul
          local.set $ix

          local.get $imp
          local.get $ay_b
          local.get $sgn
          f32.mul
          f32.mul
          local.set $iy

          local.get $a
          local.get $xa
          local.get $ix
          local.get $ima
          f32.mul
          f32.sub
          f32.store offset=0

          local.get $a
          local.get $ya
          local.get $iy
          local.get $ima
          f32.mul
          f32.sub
          f32.store offset=2048

          local.get $b
          local.get $xb
          local.get $ix
          local.get $imb
          f32.mul
          f32.add
          f32.store offset=0

          local.get $b
          local.get $yb
          local.get $iy
          local.get $imb
          f32.mul
          f32.add
          f32.store offset=2048
        end
      end

      local.get $ptr
      i32.const 8
      i32.add
      local.tee $ptr
      local.get $pair_end
      i32.ne
      br_if $L_psat
    end

    local.get $hits)

  ;; Joint velocity pass using precomputed rotated anchors [rax, ray, rbx, rby]
  (func $joint_velocity_pass (param $joint_end i32)
    (local $jp i32) (local $a i32) (local $b i32)
    (local $rax f32) (local $ray f32) (local $rbx f32) (local $rby f32)
    (local $dx f32) (local $dy f32) (local $len f32) (local $nx f32) (local $ny f32)
    (local $oma f32) (local $omb f32)
    (local $vax f32) (local $vay f32) (local $vbx f32) (local $vby f32)
    (local $rna f32) (local $rnb f32)
    (local $ima f32) (local $imb f32) (local $iia f32) (local $iib f32)
    (local $den f32) (local $imp f32) (local $ix f32) (local $iy f32)
    (local $solved i32)

    local.get $joint_end
    i32.const 39168
    i32.le_u
    if
      return
    end

    i32.const 0
    local.set $solved
    i32.const 39168
    local.set $jp
    loop $L_jv
      local.get $jp
      i32.load offset=0
      local.set $a
      local.get $jp
      i32.load offset=4
      local.set $b
      local.get $jp
      f32.load offset=32
      local.set $rax
      local.get $jp
      f32.load offset=36
      local.set $ray
      local.get $jp
      f32.load offset=40
      local.set $rbx
      local.get $jp
      f32.load offset=44
      local.set $rby

      local.get $b
      f32.load offset=0
      local.get $rbx
      f32.add
      local.get $a
      f32.load offset=0
      local.get $rax
      f32.add
      f32.sub
      local.set $dx

      local.get $b
      f32.load offset=2048
      local.get $rby
      f32.add
      local.get $a
      f32.load offset=2048
      local.get $ray
      f32.add
      f32.sub
      local.set $dy

      local.get $dx
      local.get $dx
      f32.mul
      local.get $dy
      local.get $dy
      f32.mul
      f32.add
      f32.sqrt
      local.tee $len
      f32.const 0.000001
      f32.gt
      if
        local.get $dx
        local.get $len
        f32.div
        local.set $nx
        local.get $dy
        local.get $len
        f32.div
        local.set $ny
      else
        f32.const 1.0
        local.set $nx
        f32.const 0.0
        local.set $ny
      end

      local.get $a
      f32.load offset=10240
      local.set $oma
      local.get $b
      f32.load offset=10240
      local.set $omb

      local.get $a
      f32.load offset=6144
      local.get $oma
      local.get $ray
      f32.mul
      f32.sub
      local.set $vax
      local.get $a
      f32.load offset=8192
      local.get $oma
      local.get $rax
      f32.mul
      f32.add
      local.set $vay

      local.get $b
      f32.load offset=6144
      local.get $omb
      local.get $rby
      f32.mul
      f32.sub
      local.set $vbx
      local.get $b
      f32.load offset=8192
      local.get $omb
      local.get $rbx
      f32.mul
      f32.add
      local.set $vby

      local.get $rax
      local.get $ny
      f32.mul
      local.get $ray
      local.get $nx
      f32.mul
      f32.sub
      local.set $rna

      local.get $rbx
      local.get $ny
      f32.mul
      local.get $rby
      local.get $nx
      f32.mul
      f32.sub
      local.set $rnb

      local.get $jp
      f32.load offset=48
      local.set $ima
      local.get $jp
      f32.load offset=52
      local.set $imb

      local.get $jp
      f32.load offset=56
      local.get $rna
      local.get $rna
      f32.mul
      local.get $a
      f32.load offset=14336
      local.tee $iia
      f32.mul
      f32.add
      local.get $rnb
      local.get $rnb
      f32.mul
      local.get $b
      f32.load offset=14336
      local.tee $iib
      f32.mul
      f32.add
      local.tee $den
      f32.const 0.0
      f32.gt
      if
        local.get $vbx
        local.get $vax
        f32.sub
        local.get $nx
        f32.mul
        local.get $vby
        local.get $vay
        f32.sub
        local.get $ny
        f32.mul
        f32.add
        f32.neg
        local.get $den
        f32.div
        local.tee $imp
        local.get $nx
        f32.mul
        local.set $ix
        local.get $imp
        local.get $ny
        f32.mul
        local.set $iy

        local.get $a
        local.get $a
        f32.load offset=6144
        local.get $ix
        local.get $ima
        f32.mul
        f32.sub
        f32.store offset=6144
        local.get $a
        local.get $a
        f32.load offset=8192
        local.get $iy
        local.get $ima
        f32.mul
        f32.sub
        f32.store offset=8192
        local.get $a
        local.get $oma
        local.get $rna
        local.get $imp
        f32.mul
        local.get $iia
        f32.mul
        f32.sub
        f32.store offset=10240

        local.get $b
        local.get $b
        f32.load offset=6144
        local.get $ix
        local.get $imb
        f32.mul
        f32.add
        f32.store offset=6144
        local.get $b
        local.get $b
        f32.load offset=8192
        local.get $iy
        local.get $imb
        f32.mul
        f32.add
        f32.store offset=8192
        local.get $b
        local.get $omb
        local.get $rnb
        local.get $imp
        f32.mul
        local.get $iib
        f32.mul
        f32.add
        f32.store offset=10240

        local.get $solved
        i32.const 1
        i32.add
        local.set $solved
      end

      local.get $jp
      i32.const 64
      i32.add
      local.tee $jp
      local.get $joint_end
      i32.ne
      br_if $L_jv
    end

    i32.const 0
    i32.const 0
    i32.load offset=88272
    local.get $solved
    i32.add
    i32.store offset=88272)

  ;; Joint position pass using precomputed rotated anchors + inv_mass + den_pos (one 64B line/joint)
  (func $joint_position_pass (param $joint_end i32)
    (local $jp i32) (local $a i32) (local $b i32)
    (local $xa f32) (local $ya f32) (local $xb f32) (local $yb f32)
    (local $dx f32) (local $dy f32) (local $len f32) (local $nx f32) (local $ny f32)
    (local $den f32) (local $diff f32) (local $imp f32) (local $ix f32) (local $iy f32)
    (local $solved i32)

    local.get $joint_end
    i32.const 39168
    i32.le_u
    if
      return
    end

    i32.const 0
    local.set $solved
    i32.const 39168
    local.set $jp
    loop $L_jp
      local.get $jp
      i32.load offset=0
      local.set $a
      local.get $jp
      i32.load offset=4
      local.set $b

      local.get $b
      f32.load offset=0
      local.tee $xb
      local.get $jp
      f32.load offset=40
      f32.add
      local.get $a
      f32.load offset=0
      local.tee $xa
      local.get $jp
      f32.load offset=32
      f32.add
      f32.sub
      local.set $dx

      local.get $b
      f32.load offset=2048
      local.tee $yb
      local.get $jp
      f32.load offset=44
      f32.add
      local.get $a
      f32.load offset=2048
      local.tee $ya
      local.get $jp
      f32.load offset=36
      f32.add
      f32.sub
      local.set $dy

      local.get $dx
      local.get $dx
      f32.mul
      local.get $dy
      local.get $dy
      f32.mul
      f32.add
      f32.sqrt
      local.tee $len
      f32.const 0.000001
      f32.gt
      if
        local.get $dx
        local.get $len
        f32.div
        local.set $nx
        local.get $dy
        local.get $len
        f32.div
        local.set $ny
      else
        f32.const 1.0
        local.set $nx
        f32.const 0.0
        local.set $ny
      end

      local.get $jp
      f32.load offset=56
      local.tee $den
      f32.const 0.0
      f32.gt
      if
        local.get $len
        local.get $jp
        f32.load offset=24
        f32.sub
        local.set $diff

        f32.const -0.05
        f32.const 0.05
        local.get $diff
        local.get $diff
        f32.const 0.05
        f32.gt
        select
        local.get $diff
        f32.const -0.05
        f32.lt
        select
        local.get $jp
        f32.load offset=28
        f32.mul
        local.get $den
        f32.div
        local.tee $imp
        local.get $nx
        f32.mul
        local.set $ix
        local.get $imp
        local.get $ny
        f32.mul
        local.set $iy

        local.get $a
        local.get $xa
        local.get $ix
        local.get $jp
        f32.load offset=48
        f32.mul
        f32.add
        f32.store offset=0
        local.get $a
        local.get $ya
        local.get $iy
        local.get $jp
        f32.load offset=48
        f32.mul
        f32.add
        f32.store offset=2048

        local.get $b
        local.get $xb
        local.get $ix
        local.get $jp
        f32.load offset=52
        f32.mul
        f32.sub
        f32.store offset=0
        local.get $b
        local.get $yb
        local.get $iy
        local.get $jp
        f32.load offset=52
        f32.mul
        f32.sub
        f32.store offset=2048

        local.get $solved
        i32.const 1
        i32.add
        local.set $solved
      end

      local.get $jp
      i32.const 64
      i32.add
      local.tee $jp
      local.get $joint_end
      i32.ne
      br_if $L_jp
    end

    i32.const 0
    i32.const 0
    i32.load offset=88272
    local.get $solved
    i32.add
    i32.store offset=88272)

  ;; Write checkpoint cp (3,000 f32s = 12,000 bytes) into result.checkpoints (offset 88304)
  (func $snapshot (param $cp i32)
    (local $i i32) (local $out i32)
    local.get $cp
    i32.const 12000
    i32.mul
    i32.const 88304
    i32.add
    local.set $out

    i32.const 0
    local.set $i
    loop $L_snap
      local.get $out
      local.get $i
      f32.load offset=0
      f32.store offset=0
      local.get $out
      local.get $i
      f32.load offset=2048
      f32.store offset=4
      local.get $out
      local.get $i
      f32.load offset=4096
      f32.store offset=8
      local.get $out
      local.get $i
      f32.load offset=6144
      f32.store offset=12
      local.get $out
      local.get $i
      f32.load offset=8192
      f32.store offset=16
      local.get $out
      local.get $i
      f32.load offset=10240
      f32.store offset=20

      local.get $out
      i32.const 24
      i32.add
      local.set $out
      local.get $i
      i32.const 4
      i32.add
      local.tee $i
      i32.const 2000
      i32.ne
      br_if $L_snap
    end)

  ;; Main entry point: run(timesteps, checkpoint_every) -> 0 (ok), 1 (bad header/args), 2 (pair overflow)
  (func (export "run") (param $timesteps i32) (param $checkpoint_every i32) (result i32)
    (local $joint_count i32) (local $joint_end i32)
    (local $vel_iters i32) (local $pos_iters i32) (local $torque_steps i32)
    (local $dt f32) (local $gravity f32) (local $rest f32) (local $fric f32)
    (local $ld f32) (local $ad f32)
    (local $i i32) (local $src i32) (local $jp i32) (local $ja i32) (local $jb i32)
    (local $ima f32) (local $imb f32)
    (local $step i32) (local $step_tag i32) (local $it i32) (local $cp i32)
    (local $pair_end i32) (local $pairs i32) (local $sat_hits i32) (local $t_cnt i32)
    (local $v_dt v128) (local $v_gdt v128) (local $v_ld v128) (local $v_ad v128) (local $v_zero v128)
    (local $v_vx v128) (local $v_vy v128) (local $v_om v128) (local $v_tq v128) (local $nz v128)
    (local $v_inf v128) (local $v_big v128) (local $v_neg v128)

    ;; Validate header & arguments
    i32.const 0
    i32.load offset=65544
    i32.const 2
    i32.ne
    if
      i32.const 1
      return
    end
    i32.const 0
    i32.load offset=65548
    i32.const 500
    i32.ne
    if
      i32.const 1
      return
    end
    i32.const 0
    i32.load offset=65552
    local.tee $joint_count
    i32.const 19
    i32.gt_u
    if
      i32.const 1
      return
    end
    local.get $timesteps
    i32.eqz
    local.get $timesteps
    i32.const 1800
    i32.gt_u
    i32.or
    local.get $checkpoint_every
    i32.eqz
    i32.or
    if
      i32.const 1
      return
    end
    local.get $timesteps
    local.get $checkpoint_every
    i32.add
    i32.const 1
    i32.sub
    local.get $checkpoint_every
    i32.div_u
    i32.const 6
    i32.gt_u
    if
      i32.const 1
      return
    end

    ;; Read config header
    i32.const 0
    i32.load offset=65560
    local.set $vel_iters
    i32.const 0
    i32.load offset=65564
    local.set $pos_iters
    i32.const 0
    i32.load offset=65604
    local.set $torque_steps
    i32.const 0
    f32.load offset=65576
    local.set $dt
    i32.const 0
    f32.load offset=65580
    local.set $gravity
    i32.const 0
    f32.load offset=65584
    local.set $rest
    i32.const 0
    f32.load offset=65588
    local.set $fric
    i32.const 0
    f32.load offset=65596
    local.set $ld
    i32.const 0
    f32.load offset=65600
    local.set $ad

    ;; Zero 64-byte result header
    v128.const i32x4 0 0 0 0
    local.set $v_zero
    i32.const 0
    local.get $v_zero
    v128.store offset=88240
    i32.const 0
    local.get $v_zero
    v128.store offset=88256
    i32.const 0
    local.get $v_zero
    v128.store offset=88272
    i32.const 0
    local.get $v_zero
    v128.store offset=88288

    ;; Unpack 500 bodies from fixture (offset 65632, stride 44)
    i32.const 0
    local.set $i
    i32.const 65632
    local.set $src
    loop $L_init_bodies
      local.get $i
      local.get $src
      f32.load offset=0
      f32.store offset=0
      local.get $i
      local.get $src
      f32.load offset=4
      f32.store offset=2048
      local.get $i
      local.get $src
      f32.load offset=8
      f32.store offset=4096
      local.get $i
      local.get $src
      f32.load offset=12
      f32.store offset=6144
      local.get $i
      local.get $src
      f32.load offset=16
      f32.store offset=8192
      local.get $i
      local.get $src
      f32.load offset=20
      f32.store offset=10240
      local.get $i
      local.get $src
      f32.load offset=24
      f32.store offset=12288
      local.get $i
      local.get $src
      f32.load offset=28
      f32.store offset=14336
      local.get $i
      local.get $src
      f32.load offset=32
      f32.store offset=16384
      local.get $i
      local.get $src
      f32.load offset=36
      f32.store offset=18432
      local.get $i
      local.get $src
      f32.load offset=40
      f32.store offset=20480
      local.get $i
      local.get $i
      i32.store offset=46080

      local.get $src
      i32.const 44
      i32.add
      local.set $src
      local.get $i
      i32.const 4
      i32.add
      local.tee $i
      i32.const 2000
      i32.ne
      br_if $L_init_bodies
    end

    ;; Initialize SIMD tail sentinels once per run
    v128.const i32x4 0x7f800000 0x7f800000 0x7f800000 0x7f800000
    local.set $v_inf
    v128.const i32x4 0x60ad78ec 0x60ad78ec 0x60ad78ec 0x60ad78ec
    local.set $v_big
    v128.const f32x4 -1.0 -1.0 -1.0 -1.0
    local.set $v_neg

    i32.const 2000
    local.set $i
    loop $L_pad_body
      local.get $i
      local.get $v_zero
      v128.store offset=0
      local.get $i
      local.get $v_zero
      v128.store offset=2048
      local.get $i
      v128.const i32x4 0xe0ad78ec 0xe0ad78ec 0xe0ad78ec 0xe0ad78ec
      v128.store offset=30720
      local.get $i
      i32.const 16
      i32.add
      local.tee $i
      i32.const 2048
      i32.ne
      br_if $L_pad_body
    end

    i32.const 2000
    local.set $i
    loop $L_pad_sorted
      local.get $i
      local.get $v_inf
      v128.store offset=36864
      local.get $i
      local.get $v_big
      v128.store offset=41472
      local.get $i
      local.get $v_neg
      v128.store offset=43776
      local.get $i
      i32.const 16
      i32.add
      local.tee $i
      i32.const 2128
      i32.ne
      br_if $L_pad_sorted
    end

    ;; Unpack joints into 64B-aligned joint_data at 39168
    i32.const 39168
    local.get $joint_count
    i32.const 6
    i32.shl
    i32.add
    local.set $joint_end

    local.get $joint_count
    if
      i32.const 87632
      local.set $src
      i32.const 39168
      local.set $jp
      loop $L_init_joints
        local.get $jp
        local.get $src
        i32.load offset=0
        i32.const 2
        i32.shl
        local.tee $ja
        i32.store offset=0

        local.get $jp
        local.get $src
        i32.load offset=4
        i32.const 2
        i32.shl
        local.tee $jb
        i32.store offset=4

        local.get $jp
        local.get $src
        v128.load offset=8 align=4
        v128.store offset=8 align=4

        local.get $jp
        local.get $src
        i64.load offset=24 align=4
        i64.store offset=24 align=4

        local.get $ja
        f32.load offset=12288
        local.set $ima
        local.get $jb
        f32.load offset=12288
        local.set $imb

        local.get $jp
        local.get $ima
        f32.store offset=48
        local.get $jp
        local.get $imb
        f32.store offset=52
        local.get $jp
        local.get $ima
        local.get $imb
        f32.add
        f32.store offset=56

        local.get $src
        i32.const 32
        i32.add
        local.set $src
        local.get $jp
        i32.const 64
        i32.add
        local.tee $jp
        local.get $joint_end
        i32.ne
        br_if $L_init_joints
      end
    end

    ;; Clear 4096 SAT cache tags once per run (guarantees clean consecutive runs)
    i32.const 0
    local.set $i
    loop $L_clear_cache
      local.get $i
      i32.const 0
      i32.store offset=262144
      local.get $i
      i32.const 64
      i32.add
      local.tee $i
      i32.const 262144
      i32.ne
      br_if $L_clear_cache
    end

    ;; Pre-splat integration constants
    local.get $dt
    f32x4.splat
    local.set $v_dt
    local.get $gravity
    local.get $dt
    f32.mul
    f32x4.splat
    local.set $v_gdt
    local.get $ld
    f32x4.splat
    local.set $v_ld
    local.get $ad
    f32x4.splat
    local.set $v_ad

    i32.const 0
    local.set $cp
    i32.const 0
    local.set $step
    i32.const 0x40000
    local.set $step_tag

    loop $L_step
      local.get $step
      local.get $torque_steps
      i32.lt_u
      if
        i32.const 0
        local.set $t_cnt
        i32.const 0
        local.set $i
        loop $L_int_tq
          local.get $i
          v128.load offset=8192
          local.get $v_gdt
          f32x4.add
          local.set $v_vy

          local.get $i
          v128.load offset=20480
          local.set $v_tq
          local.get $i
          v128.load offset=10240
          local.set $v_om

          local.get $v_tq
          local.get $v_zero
          f32x4.ne
          local.tee $nz
          i32x4.bitmask
          i32.popcnt
          local.get $t_cnt
          i32.add
          local.set $t_cnt

          local.get $v_om
          local.get $v_tq
          local.get $i
          v128.load offset=14336
          f32x4.mul
          local.get $v_dt
          f32x4.mul
          f32x4.add
          local.get $v_om
          local.get $nz
          v128.bitselect
          local.get $v_ad
          f32x4.mul
          local.set $v_om

          local.get $i
          v128.load offset=6144
          local.get $v_ld
          f32x4.mul
          local.set $v_vx

          local.get $v_vy
          local.get $v_ld
          f32x4.mul
          local.set $v_vy

          local.get $i
          local.get $v_vx
          v128.store offset=6144
          local.get $i
          local.get $v_vy
          v128.store offset=8192
          local.get $i
          local.get $v_om
          v128.store offset=10240

          local.get $i
          local.get $i
          v128.load offset=0
          local.get $v_vx
          local.get $v_dt
          f32x4.mul
          f32x4.add
          v128.store offset=0

          local.get $i
          local.get $i
          v128.load offset=2048
          local.get $v_vy
          local.get $v_dt
          f32x4.mul
          f32x4.add
          v128.store offset=2048

          local.get $i
          local.get $i
          v128.load offset=4096
          local.get $v_om
          local.get $v_dt
          f32x4.mul
          f32x4.add
          call $wrap_f32x4
          v128.store offset=4096

          local.get $i
          i32.const 16
          i32.add
          local.tee $i
          i32.const 2000
          i32.ne
          br_if $L_int_tq
        end
        i32.const 0
        i32.const 0
        i32.load offset=88276
        local.get $t_cnt
        i32.add
        i32.store offset=88276
      else
        i32.const 0
        local.set $i
        loop $L_int_notq
          local.get $i
          v128.load offset=6144
          local.get $v_ld
          f32x4.mul
          local.set $v_vx

          local.get $i
          v128.load offset=8192
          local.get $v_gdt
          f32x4.add
          local.get $v_ld
          f32x4.mul
          local.set $v_vy

          local.get $i
          v128.load offset=10240
          local.get $v_ad
          f32x4.mul
          local.set $v_om

          local.get $i
          local.get $v_vx
          v128.store offset=6144
          local.get $i
          local.get $v_vy
          v128.store offset=8192
          local.get $i
          local.get $v_om
          v128.store offset=10240

          local.get $i
          local.get $i
          v128.load offset=0
          local.get $v_vx
          local.get $v_dt
          f32x4.mul
          f32x4.add
          v128.store offset=0

          local.get $i
          local.get $i
          v128.load offset=2048
          local.get $v_vy
          local.get $v_dt
          f32x4.mul
          f32x4.add
          v128.store offset=2048

          local.get $i
          local.get $i
          v128.load offset=4096
          local.get $v_om
          local.get $v_dt
          f32x4.mul
          f32x4.add
          call $wrap_f32x4
          v128.store offset=4096

          local.get $i
          i32.const 16
          i32.add
          local.tee $i
          i32.const 2000
          i32.ne
          br_if $L_int_notq
        end
      end

      call $quantize_state_all
      local.get $joint_end
      call $update_basis
      call $build_pairs_no_basis
      local.tee $pair_end
      i32.const -1
      i32.eq
      if
        i32.const 2
        return
      end
      local.get $pair_end
      i32.const 160320
      i32.sub
      i32.const 3
      i32.shr_u
      local.set $pairs

      local.get $vel_iters
      if
        i32.const 0
        local.set $it
        loop $L_vel
          i32.const 0
          i32.const 0
          i32.load offset=88280
          i32.const 1
          i32.add
          i32.store offset=88280

          local.get $rest
          local.get $fric
          call $ground_velocity_pass

          i32.const 0
          i32.const 0
          i32.load offset=88248
          local.get $pairs
          i32.add
          i32.store offset=88248

          local.get $pair_end
          local.get $step_tag
          local.get $rest
          local.get $fric
          call $vel_sat_pass

          local.get $joint_end
          call $joint_velocity_pass

          call $quantize_vel

          local.get $it
          i32.const 1
          i32.add
          local.tee $it
          local.get $vel_iters
          i32.ne
          br_if $L_vel
        end
      end

      local.get $pos_iters
      if
        i32.const 0
        local.set $it
        loop $L_pos
          i32.const 0
          i32.const 0
          i32.load offset=88284
          i32.const 1
          i32.add
          i32.store offset=88284

          call $build_pairs_no_basis
          local.tee $pair_end
          i32.const -1
          i32.eq
          if
            i32.const 2
            return
          end
          local.get $pair_end
          i32.const 160320
          i32.sub
          i32.const 3
          i32.shr_u
          local.set $pairs

          call $ground_position_pass

          i32.const 0
          i32.const 0
          i32.load offset=88248
          local.get $pairs
          i32.add
          i32.store offset=88248

          local.get $pair_end
          local.get $step_tag
          call $pos_sat_pass
          local.set $sat_hits

          i32.const 0
          i32.const 0
          i32.load offset=88252
          local.get $sat_hits
          i32.add
          i32.store offset=88252
          i32.const 0
          i32.const 0
          i32.load offset=88256
          local.get $sat_hits
          i32.add
          i32.store offset=88256

          local.get $joint_end
          call $joint_position_pass

          call $ground_position_pass
          call $quantize_state_xy

          local.get $it
          i32.const 1
          i32.add
          local.tee $it
          local.get $pos_iters
          i32.ne
          br_if $L_pos
        end
      end

      i32.const 0
      i32.const 0
      i32.load offset=88240
      i32.const 1
      i32.add
      i32.store offset=88240

      local.get $step
      i32.const 1
      i32.add
      local.tee $step
      local.get $checkpoint_every
      i32.rem_u
      i32.eqz
      local.get $step
      local.get $timesteps
      i32.eq
      i32.or
      if
        local.get $cp
        call $snapshot
        local.get $cp
        i32.const 1
        i32.add
        local.set $cp
      end

      local.get $step_tag
      i32.const 0x40000
      i32.add
      local.set $step_tag

      local.get $step
      local.get $timesteps
      i32.ne
      br_if $L_step
    end

    i32.const 0
    local.get $cp
    i32.const 3000
    i32.mul
    i32.store offset=88288

    i32.const 0)
)
