// myers_diff_gc.ts — AssemblyScript (--runtime incremental) managed-GC kernel
// for text.diff-patch.v1.
//
// Same ABI and oracle as myers_diff.ts / myers_diff.c, mirroring JavaScript's
// managed heap allocations in benchmarks/v2/text-diff-patch/workload.js:
//   - Allocates a managed `Int32Array` frontier `v` and an `Array<Int32Array>`
//     `trace` that clones `v` at every edit-distance step `d` (31 managed
//     `Int32Array` snapshots).
//   - Backtracks into a managed `Array<EditOp>` (~535 managed `EditOp` class
//     instances), reverses into the caller's output buffers (`outOp`/`outX`/
//     `outY`), writes `editDistance` and `frontierSteps`, pops local roots,
//     and calls `__collect()`.
//
// Memory layout contract (compiled with --memoryBase 12582912 --initialMemory 256):
//   - [0 .. ~9.0 MiB):       adapter writes base/target/scratch/out buffers
//   - [12582912 .. 16777216): AS static data + shadow stack + TLSF/ITCMS GC heap
//   - 256 pages = 16 MiB (identical to Track A manifest; 4 MiB clean GC heap).

class EditOp {
  op: u32;
  x: u32;
  y: u32;

  constructor(op: u32, x: u32, y: u32) {
    this.op = op;
    this.x = x;
    this.y = y;
  }
}

function cloneFrontier(v: Int32Array): Int32Array {
  const copy = new Int32Array(v.length);
  memory.copy(copy.dataStart, v.dataStart, (<usize>v.length) << 2);
  return copy;
}

function runDiff(
  base: usize,
  baseLen: u32,
  target: usize,
  targetLen: u32,
  outOp: usize,
  outX: usize,
  outY: usize,
  outCap: u32,
  scratchU32: u32,
  outEditDistance: usize,
  outFrontierSteps: usize,
): u32 {
  let prefix: u32 = 0;
  while (
    prefix < baseLen && prefix < targetLen &&
    load<u32>(base + (<usize>prefix) * 4) == load<u32>(target + (<usize>prefix) * 4)
  ) prefix++;
  let suffix: u32 = 0;
  while (
    suffix < baseLen - prefix && suffix < targetLen - prefix &&
    load<u32>(base + (<usize>(baseLen - 1 - suffix)) * 4) ==
      load<u32>(target + (<usize>(targetLen - 1 - suffix)) * 4)
  ) suffix++;

  const n: u32 = baseLen - prefix - suffix;
  const m: u32 = targetLen - prefix - suffix;
  const max: u32 = n + m;
  const vstride: i32 = <i32>(2 * max + 1);

  const rev = new Array<EditOp>();
  let editDistance: u32 = 0;
  let frontierSteps: u32 = 0;

  // Suffix equal ops first (mirrors JS push order).
  for (let index: u32 = 0; index < suffix; index++) {
    if (<u32>rev.length >= outCap) break;
    rev.push(new EditOp(0, baseLen - 1 - index, targetLen - 1 - index));
  }

  if (n == 0) {
    for (let y: u32 = m; y > 0; y--) {
      if (<u32>rev.length >= outCap) break;
      rev.push(new EditOp(2, prefix, prefix + (y - 1)));
    }
    editDistance = m;
  } else if (m == 0) {
    for (let x: u32 = n; x > 0; x--) {
      if (<u32>rev.length >= outCap) break;
      rev.push(new EditOp(1, prefix + (x - 1), prefix));
    }
    editDistance = n;
  } else {
    const offset: i32 = <i32>max;
    const v = new Int32Array(vstride);
    const trace = new Array<Int32Array>();
    unchecked(v[offset + 1] = 0);

    for (let d: u32 = 0; d <= max; d++) {
      let done: bool = false;
      for (let kk: u32 = 0; kk <= 2 * d; kk += 2) {
        const k: i32 = <i32>kk - <i32>d;
        frontierSteps++;
        let x: i32;
        if (
          k == -(<i32>d) ||
          (k != <i32>d &&
            unchecked(v[offset + k - 1]) < unchecked(v[offset + k + 1]))
        ) {
          x = unchecked(v[offset + k + 1]);
        } else {
          x = unchecked(v[offset + k - 1]) + 1;
        }
        let y: i32 = x - k;
        while (
          <u32>x < n && <u32>y < m &&
          load<u32>(base + (<usize>(prefix + <u32>x)) * 4) ==
            load<u32>(target + (<usize>(prefix + <u32>y)) * 4)
        ) {
          x++;
          y++;
        }
        unchecked(v[offset + k] = x);
        if (<u32>x >= n && <u32>y >= m) {
          trace.push(cloneFrontier(v));
          editDistance = d;
          done = true;
          break;
        }
      }
      if (done) break;
      trace.push(cloneFrontier(v));
    }

    let x: i32 = <i32>n;
    let y: i32 = <i32>m;
    for (let d: u32 = editDistance; d > 0; d--) {
      const prior = unchecked(trace[<i32>(d - 1)]);
      const k: i32 = x - y;
      const down: bool = k == -(<i32>d) ||
        (k != <i32>d &&
          unchecked(prior[offset + k - 1]) < unchecked(prior[offset + k + 1]));
      const previousK: i32 = down ? k + 1 : k - 1;
      const previousX: i32 = unchecked(prior[offset + previousK]);
      const previousY: i32 = previousX - previousK;
      while (x > previousX && y > previousY) {
        x--;
        y--;
        if (<u32>rev.length >= outCap) break;
        rev.push(new EditOp(0, prefix + <u32>x, prefix + <u32>y));
      }
      if (down) {
        y--;
        if (<u32>rev.length >= outCap) break;
        rev.push(new EditOp(2, prefix + <u32>x, prefix + <u32>y));
      } else {
        x--;
        if (<u32>rev.length >= outCap) break;
        rev.push(new EditOp(1, prefix + <u32>x, prefix + <u32>y));
      }
    }
  }

  for (let index: u32 = prefix; index > 0; index--) {
    if (<u32>rev.length >= outCap) break;
    rev.push(new EditOp(0, index - 1, index - 1));
  }

  const count: u32 = <u32>rev.length;
  for (let i: u32 = 0; i < count; i++) {
    const e = unchecked(rev[<i32>(count - 1 - i)]);
    store<u32>(outOp + (<usize>i) * 4, e.op);
    store<u32>(outX + (<usize>i) * 4, e.x);
    store<u32>(outY + (<usize>i) * 4, e.y);
  }

  store<u32>(outEditDistance, editDistance);
  store<u32>(outFrontierSteps, frontierSteps);
  if (scratchU32 == 0) return 0;
  return count;
}

export function myers_diff(
  base: usize,
  baseLen: u32,
  target: usize,
  targetLen: u32,
  outOp: usize,
  outX: usize,
  outY: usize,
  outCap: u32,
  scratch: usize,
  scratchU32: u32,
  outEditDistance: usize,
  outFrontierSteps: usize,
): u32 {
  const count = runDiff(
    base,
    baseLen,
    target,
    targetLen,
    outOp,
    outX,
    outY,
    outCap,
    scratchU32,
    outEditDistance,
    outFrontierSteps,
  );
  __collect();
  return count;
}
