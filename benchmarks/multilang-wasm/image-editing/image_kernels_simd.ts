// image_kernels_simd.ts — Track B AssemblyScript SIMD128 kernels for image-editing.v1.
//
// Fixed page-0 ABI layout (bytes):
//   source RGBA = 0, output RGBA = 16384, visited mask / luma = 32768,
//   stack / horizontal u16 = 36864, nine u32 counters = 49152.
//
// Bit-identical to Track A image_kernels.ts across both output buffers and all 9 ABI
// counters:
// - flood_fill: register-held counters with exact algebraic identities, power-of-2
//   bitmask + interior 4-neighbor fast path (packed (index<<16)|x for general widths),
//   and branchless u8x16 saturating-sub 4-channel threshold check.
// - luma_gaussian_pipeline: 16-pixel u16x8 RGB-to-luma, 8-pixel aligned u16x8
//   horizontal [1,2,1] blur with boundary shuffles, and 8-pixel vertical [1,2,1]
//   blur + RGBA alpha-splicing i8x16.shuffle.
// Zero allocations, zero static data segments, zero runtime imports.

const SRC: usize = 0;
const OUT: usize = 16384;
const MASK_LUMA: usize = 32768;
const STACK_HORIZ: usize = 36864;
const COUNTERS: usize = 49152;
const FLOOD_THRESHOLD: i8 = 12;
const FLOOD_REPLACE_RGBA: u32 = 0xbfe68b22; // (34, 139, 230, 191) LE

@inline
function writeCounters(
  operations: u32,
  readBytes: u32,
  writeBytes: u32,
  visitedPixels: u32,
  changedPixels: u32,
  neighborTests: u32,
  stackPushes: u32,
  stackPops: u32,
  maxFrontier: u32,
): void {
  store<u32>(COUNTERS, operations, 0);
  store<u32>(COUNTERS, readBytes, 4);
  store<u32>(COUNTERS, writeBytes, 8);
  store<u32>(COUNTERS, visitedPixels, 12);
  store<u32>(COUNTERS, changedPixels, 16);
  store<u32>(COUNTERS, neighborTests, 20);
  store<u32>(COUNTERS, stackPushes, 24);
  store<u32>(COUNTERS, stackPops, 28);
  store<u32>(COUNTERS, maxFrontier, 32);
}

export function flood_fill(width: u32, height: u32, seedX: u32, seedY: u32): void {
  const seedIndex: u32 = seedY * width + seedX;
  const seedPx: u32 = load<u32>(SRC + ((<usize>seedIndex) << 2));

  if (seedPx == FLOOD_REPLACE_RGBA) {
    writeCounters(4, 4, 0, 0, 0, 0, 0, 0, 0);
    return;
  }

  const vSeed: v128 = i32x4.splat(<i32>seedPx);
  const vThresh: v128 = i8x16.splat(FLOOD_THRESHOLD);
  const vHi: v128 = i8x16.add_sat_u(vSeed, vThresh);
  const vLo: v128 = i8x16.sub_sat_u(vSeed, vThresh);

  let stackSize: u32 = 1;
  let maxFrontier: u32 = 1;
  let stackPops: u32 = 0;
  let changedPixels: u32 = 0;
  let neighborTests: u32 = 0;

  store<u8>(MASK_LUMA + <usize>seedIndex, 1);
  const total: u32 = width * height;
  const lastRow: u32 = total - width;
  const wM1: u32 = width - 1;

  if ((width & wM1) == 0) {
    store<u32>(STACK_HORIZ, seedIndex);
    while (stackSize != 0) {
      stackSize -= 1;
      const index: u32 = load<u32>(STACK_HORIZ + ((<usize>stackSize) << 2));
      stackPops += 1;

      const pxOff: usize = (<usize>index) << 2;
      const vPx: v128 = v128.load32_zero(SRC + pxOff);
      const bad: v128 = v128.or(i8x16.sub_sat_u(vPx, vHi), i8x16.sub_sat_u(vLo, vPx));
      if (i32x4.extract_lane(bad, 0) == 0) {
        store<u32>(OUT + pxOff, FLOOD_REPLACE_RGBA);
        changedPixels += 1;

        const x: u32 = index & wM1;
        if (index >= width && index < lastRow && x > 0 && x < wM1) {
          neighborTests += 4;
          const n0: u32 = index - width;
          const n1: u32 = index + 1;
          const n2: u32 = index + width;
          const n3: u32 = index - 1;
          if (load<u8>(MASK_LUMA + <usize>n0) == 0) {
            store<u8>(MASK_LUMA + <usize>n0, 1);
            store<u32>(STACK_HORIZ + ((<usize>stackSize) << 2), n0);
            stackSize += 1;
          }
          if (load<u8>(MASK_LUMA + <usize>n1) == 0) {
            store<u8>(MASK_LUMA + <usize>n1, 1);
            store<u32>(STACK_HORIZ + ((<usize>stackSize) << 2), n1);
            stackSize += 1;
          }
          if (load<u8>(MASK_LUMA + <usize>n2) == 0) {
            store<u8>(MASK_LUMA + <usize>n2, 1);
            store<u32>(STACK_HORIZ + ((<usize>stackSize) << 2), n2);
            stackSize += 1;
          }
          if (load<u8>(MASK_LUMA + <usize>n3) == 0) {
            store<u8>(MASK_LUMA + <usize>n3, 1);
            store<u32>(STACK_HORIZ + ((<usize>stackSize) << 2), n3);
            stackSize += 1;
          }
        } else {
          if (index >= width) {
            neighborTests += 1;
            const n: u32 = index - width;
            if (load<u8>(MASK_LUMA + <usize>n) == 0) {
              store<u8>(MASK_LUMA + <usize>n, 1);
              store<u32>(STACK_HORIZ + ((<usize>stackSize) << 2), n);
              stackSize += 1;
            }
          }
          if (x < wM1) {
            neighborTests += 1;
            const n: u32 = index + 1;
            if (load<u8>(MASK_LUMA + <usize>n) == 0) {
              store<u8>(MASK_LUMA + <usize>n, 1);
              store<u32>(STACK_HORIZ + ((<usize>stackSize) << 2), n);
              stackSize += 1;
            }
          }
          if (index < lastRow) {
            neighborTests += 1;
            const n: u32 = index + width;
            if (load<u8>(MASK_LUMA + <usize>n) == 0) {
              store<u8>(MASK_LUMA + <usize>n, 1);
              store<u32>(STACK_HORIZ + ((<usize>stackSize) << 2), n);
              stackSize += 1;
            }
          }
          if (x > 0) {
            neighborTests += 1;
            const n: u32 = index - 1;
            if (load<u8>(MASK_LUMA + <usize>n) == 0) {
              store<u8>(MASK_LUMA + <usize>n, 1);
              store<u32>(STACK_HORIZ + ((<usize>stackSize) << 2), n);
              stackSize += 1;
            }
          }
        }
        if (stackSize > maxFrontier) maxFrontier = stackSize;
      }
    }
  } else {
    store<u32>(STACK_HORIZ, (seedIndex << 16) | seedX);
    while (stackSize != 0) {
      stackSize -= 1;
      const packed: u32 = load<u32>(STACK_HORIZ + ((<usize>stackSize) << 2));
      const index: u32 = packed >> 16;
      const x: u32 = packed & 0xffff;
      stackPops += 1;

      const pxOff: usize = (<usize>index) << 2;
      const vPx: v128 = v128.load32_zero(SRC + pxOff);
      const bad: v128 = v128.or(i8x16.sub_sat_u(vPx, vHi), i8x16.sub_sat_u(vLo, vPx));
      if (i32x4.extract_lane(bad, 0) == 0) {
        store<u32>(OUT + pxOff, FLOOD_REPLACE_RGBA);
        changedPixels += 1;

        if (index >= width) {
          neighborTests += 1;
          const n: u32 = index - width;
          if (load<u8>(MASK_LUMA + <usize>n) == 0) {
            store<u8>(MASK_LUMA + <usize>n, 1);
            store<u32>(STACK_HORIZ + ((<usize>stackSize) << 2), (n << 16) | x);
            stackSize += 1;
          }
        }
        if (x < wM1) {
          neighborTests += 1;
          const n: u32 = index + 1;
          if (load<u8>(MASK_LUMA + <usize>n) == 0) {
            store<u8>(MASK_LUMA + <usize>n, 1);
            store<u32>(STACK_HORIZ + ((<usize>stackSize) << 2), (n << 16) | (x + 1));
            stackSize += 1;
          }
        }
        if (index < lastRow) {
          neighborTests += 1;
          const n: u32 = index + width;
          if (load<u8>(MASK_LUMA + <usize>n) == 0) {
            store<u8>(MASK_LUMA + <usize>n, 1);
            store<u32>(STACK_HORIZ + ((<usize>stackSize) << 2), (n << 16) | x);
            stackSize += 1;
          }
        }
        if (x > 0) {
          neighborTests += 1;
          const n: u32 = index - 1;
          if (load<u8>(MASK_LUMA + <usize>n) == 0) {
            store<u8>(MASK_LUMA + <usize>n, 1);
            store<u32>(STACK_HORIZ + ((<usize>stackSize) << 2), (n << 16) | (x - 1));
            stackSize += 1;
          }
        }
        if (stackSize > maxFrontier) maxFrontier = stackSize;
      }
    }
  }

  const stackPushes: u32 = stackPops;
  const operations: u32 = 4 + stackPops * 8 + neighborTests;
  const readBytes: u32 = 4 + stackPops * 8 + neighborTests;
  const writeBytes: u32 = stackPushes * 5 + changedPixels * 4;
  writeCounters(
    operations,
    readBytes,
    writeBytes,
    stackPops,
    changedPixels,
    neighborTests,
    stackPushes,
    stackPops,
    maxFrontier,
  );
}

export function luma_gaussian_pipeline(width: u32, height: u32): void {
  const pixels: u32 = width * height;

  // Pass 1: Integer luma (77*R + 150*G + 29*B + 128) >> 8, 16 pixels/iter.
  const k77: v128 = i16x8(77, 77, 77, 77, 77, 77, 77, 77);
  const k150: v128 = i16x8(150, 150, 150, 150, 150, 150, 150, 150);
  const k29: v128 = i16x8(29, 29, 29, 29, 29, 29, 29, 29);
  const k128: v128 = i16x8(128, 128, 128, 128, 128, 128, 128, 128);

  let i: u32 = 0;
  for (; i + 16 <= pixels; i += 16) {
    const p: usize = SRC + ((<usize>i) << 2);
    const p0: v128 = v128.load(p, 0);
    const p1: v128 = v128.load(p, 16);
    const p2: v128 = v128.load(p, 32);
    const p3: v128 = v128.load(p, 48);

    const rg0: v128 = i8x16.shuffle(p0, p1, 0, 4, 8, 12, 16, 20, 24, 28, 1, 5, 9, 13, 17, 21, 25, 29);
    const b0: v128 = i8x16.shuffle(p0, p1, 2, 6, 10, 14, 18, 22, 26, 30, 0, 0, 0, 0, 0, 0, 0, 0);
    const s0: v128 = i16x8.add(
      i16x8.add(
        i16x8.mul(i16x8.extend_low_i8x16_u(rg0), k77),
        i16x8.mul(i16x8.extend_high_i8x16_u(rg0), k150),
      ),
      i16x8.add(
        i16x8.mul(i16x8.extend_low_i8x16_u(b0), k29),
        k128,
      ),
    );
    const l0: v128 = i16x8.shr_u(s0, 8);

    const rg1: v128 = i8x16.shuffle(p2, p3, 0, 4, 8, 12, 16, 20, 24, 28, 1, 5, 9, 13, 17, 21, 25, 29);
    const b1: v128 = i8x16.shuffle(p2, p3, 2, 6, 10, 14, 18, 22, 26, 30, 0, 0, 0, 0, 0, 0, 0, 0);
    const s1: v128 = i16x8.add(
      i16x8.add(
        i16x8.mul(i16x8.extend_low_i8x16_u(rg1), k77),
        i16x8.mul(i16x8.extend_high_i8x16_u(rg1), k150),
      ),
      i16x8.add(
        i16x8.mul(i16x8.extend_low_i8x16_u(b1), k29),
        k128,
      ),
    );
    const l1: v128 = i16x8.shr_u(s1, 8);

    v128.store(MASK_LUMA + <usize>i, i8x16.narrow_i16x8_u(l0, l1));
  }
  for (; i < pixels; i += 1) {
    const o: usize = SRC + ((<usize>i) << 2);
    const v: u32 = (77 * (<u32>load<u8>(o)) + 150 * (<u32>load<u8>(o + 1)) + 29 * (<u32>load<u8>(o + 2)) + 128) >> 8;
    store<u8>(MASK_LUMA + <usize>i, <u8>v);
  }

  // Pass 2: Horizontal [1, 2, 1] per row, 8 pixels/iter in u16x8.
  for (let y: u32 = 0; y < height; y += 1) {
    const rowOff: usize = <usize>(y * width);
    const lrow: usize = MASK_LUMA + rowOff;
    const hrow: usize = STACK_HORIZ + (rowOff << 1);
    if (width >= 9) {
      const m0: v128 = v128.load8x8_u(lrow);
      const l0: v128 = i16x8.shuffle(m0, m0, 0, 0, 1, 2, 3, 4, 5, 6);
      const r0: v128 = v128.load8x8_u(lrow + 1);
      v128.store(hrow, i16x8.add(i16x8.add(l0, r0), i16x8.shl(m0, 1)));

      let x: u32 = 8;
      for (; x + 8 < width; x += 8) {
        const vL: v128 = v128.load8x8_u(lrow + <usize>(x - 1));
        const vM: v128 = v128.load8x8_u(lrow + <usize>x);
        const vR: v128 = v128.load8x8_u(lrow + <usize>(x + 1));
        v128.store(hrow + ((<usize>x) << 1), i16x8.add(i16x8.add(vL, vR), i16x8.shl(vM, 1)));
      }
      const tail: u32 = width - 8;
      const vLt: v128 = v128.load8x8_u(lrow + <usize>(tail - 1));
      const vMt: v128 = v128.load8x8_u(lrow + <usize>tail);
      const vRt: v128 = i16x8.shuffle(vMt, vMt, 1, 2, 3, 4, 5, 6, 7, 7);
      v128.store(hrow + ((<usize>tail) << 1), i16x8.add(i16x8.add(vLt, vRt), i16x8.shl(vMt, 1)));
    } else if (width == 1) {
      store<u16>(hrow, <u16>((<u32>load<u8>(lrow)) << 2));
    } else {
      store<u16>(hrow, <u16>(3 * (<u32>load<u8>(lrow)) + (<u32>load<u8>(lrow + 1))));
      for (let x: u32 = 1; x + 1 < width; x += 1) {
        store<u16>(
          hrow + ((<usize>x) << 1),
          <u16>((<u32>load<u8>(lrow + <usize>(x - 1))) + 2 * (<u32>load<u8>(lrow + <usize>x)) + (<u32>load<u8>(lrow + <usize>(x + 1)))),
        );
      }
      store<u16>(
        hrow + ((<usize>(width - 1)) << 1),
        <u16>((<u32>load<u8>(lrow + <usize>(width - 2))) + 3 * (<u32>load<u8>(lrow + <usize>(width - 1)))),
      );
    }
  }

  // Pass 3: Vertical [1, 2, 1] + RGBA pack, 8 pixels/iter.
  const k8: v128 = i16x8(8, 8, 8, 8, 8, 8, 8, 8);
  for (let y: u32 = 0; y < height; y += 1) {
    const ty: u32 = y == 0 ? 0 : y - 1;
    const by: u32 = y + 1 >= height ? y : y + 1;
    const trow: usize = STACK_HORIZ + ((<usize>(ty * width)) << 1);
    const mrow: usize = STACK_HORIZ + ((<usize>(y * width)) << 1);
    const brow: usize = STACK_HORIZ + ((<usize>(by * width)) << 1);
    const srow: usize = SRC + ((<usize>(y * width)) << 2);
    const orow: usize = OUT + ((<usize>(y * width)) << 2);

    let x: u32 = 0;
    for (; x + 8 <= width; x += 8) {
      const xb2: usize = (<usize>x) << 1;
      const xb4: usize = (<usize>x) << 2;
      const vT: v128 = v128.load(trow + xb2);
      const vM: v128 = v128.load(mrow + xb2);
      const vB: v128 = v128.load(brow + xb2);
      const val: v128 = i16x8.shr_u(
        i16x8.add(i16x8.add(vT, vB), i16x8.add(i16x8.shl(vM, 1), k8)),
        4,
      );
      const s0: v128 = v128.load(srow + xb4, 0);
      const s1: v128 = v128.load(srow + xb4, 16);
      const o0: v128 = i8x16.shuffle(val, s0, 0, 0, 0, 19, 2, 2, 2, 23, 4, 4, 4, 27, 6, 6, 6, 31);
      const o1: v128 = i8x16.shuffle(val, s1, 8, 8, 8, 19, 10, 10, 10, 23, 12, 12, 12, 27, 14, 14, 14, 31);
      v128.store(orow + xb4, o0, 0);
      v128.store(orow + xb4, o1, 16);
    }
    for (; x < width; x += 1) {
      const xb2: usize = (<usize>x) << 1;
      const xb4: usize = (<usize>x) << 2;
      const v: u8 = <u8>(((<u32>load<u16>(trow + xb2)) + 2 * (<u32>load<u16>(mrow + xb2)) + (<u32>load<u16>(brow + xb2)) + 8) >> 4);
      store<u8>(orow + xb4, v, 0);
      store<u8>(orow + xb4, v, 1);
      store<u8>(orow + xb4, v, 2);
      store<u8>(orow + xb4, load<u8>(srow + xb4 + 3), 3);
    }
  }

  writeCounters(pixels * 19, pixels * 13, pixels * 7, pixels, 0, 0, 0, 0, 0);
}
