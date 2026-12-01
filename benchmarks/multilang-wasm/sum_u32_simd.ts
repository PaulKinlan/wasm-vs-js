// sum_u32_simd.ts - Track B AssemblyScript SIMD128 variant of sum_u32.ts
// 8-way unrolled v128 (i32x4) vector accumulators summing 32 u32 values (128 B)
// per loop iteration with immediate-offset loads, shuffle horizontal reduction,
// and 4-wide/scalar tail handling. Modulo-2^32 addition is strictly associative
// and commutative (0-bit deviation, bit-identical to Track A sum_u32.ts).

export function sum_u32(ptr: usize, len: u32): u32 {
  let a0: v128 = i32x4.splat(0);
  let a1: v128 = i32x4.splat(0);
  let a2: v128 = i32x4.splat(0);
  let a3: v128 = i32x4.splat(0);
  let a4: v128 = i32x4.splat(0);
  let a5: v128 = i32x4.splat(0);
  let a6: v128 = i32x4.splat(0);
  let a7: v128 = i32x4.splat(0);

  let p: usize = ptr;
  const end32: usize = ptr + (<usize>(len & ~31) << 2);
  while (p < end32) {
    a0 = i32x4.add(a0, v128.load(p, 0));
    a1 = i32x4.add(a1, v128.load(p, 16));
    a2 = i32x4.add(a2, v128.load(p, 32));
    a3 = i32x4.add(a3, v128.load(p, 48));
    a4 = i32x4.add(a4, v128.load(p, 64));
    a5 = i32x4.add(a5, v128.load(p, 80));
    a6 = i32x4.add(a6, v128.load(p, 96));
    a7 = i32x4.add(a7, v128.load(p, 112));
    p += 128;
  }

  let acc: v128 = i32x4.add(
    i32x4.add(i32x4.add(a0, a1), i32x4.add(a2, a3)),
    i32x4.add(i32x4.add(a4, a5), i32x4.add(a6, a7)),
  );

  const end4: usize = ptr + (<usize>(len & ~3) << 2);
  while (p < end4) {
    acc = i32x4.add(acc, v128.load(p));
    p += 16;
  }

  const shuf1: v128 = i32x4.shuffle(acc, acc, 2, 3, 0, 1);
  const sum2: v128 = i32x4.add(acc, shuf1);
  let total: u32 = <u32>i32x4.extract_lane(sum2, 0) + <u32>i32x4.extract_lane(sum2, 1);

  const end: usize = ptr + (<usize>len << 2);
  while (p < end) {
    total += load<u32>(p);
    p += 4;
  }
  return total;
}
