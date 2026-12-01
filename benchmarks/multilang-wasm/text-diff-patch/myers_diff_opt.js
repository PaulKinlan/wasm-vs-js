// Track B JavaScript optimization for text.diff-patch.v1:
// Eliminates per-step Int32Array.slice() trace copies (246 KB/call) and
// per-edit [op, x, y] tuple array allocations (~535 heap objects/call) by
// storing only the active d+1 Myers diagonals in a triangularly packed
// Int32Array workspace and writing edit operations directly into pre-allocated
// Uint32Array output buffers in reverse order before a single in-place reverse.
// Equivalence class: bit-identical (identical count, op/x/y arrays, ed, digest 0xc040d82f).

let wsCap = 0;
let wsOutOp = new Uint32Array(0);
let wsOutX = new Uint32Array(0);
let wsOutY = new Uint32Array(0);
let wsTrace = new Int32Array(4096);

function ensureWorkspace(cap) {
  if (cap > wsCap) {
    wsCap = cap;
    wsOutOp = new Uint32Array(cap);
    wsOutX = new Uint32Array(cap);
    wsOutY = new Uint32Array(cap);
  }
}

function ensureTrace(need) {
  if (need > wsTrace.length) {
    let nextCap = wsTrace.length;
    while (nextCap < need) nextCap <<= 1;
    const grown = new Int32Array(nextCap);
    grown.set(wsTrace);
    wsTrace = grown;
  }
}

export function myersDiffOpt(base, target) {
  const baseLen = base.length;
  const targetLen = target.length;
  const max = baseLen + targetLen;
  const cap = max + 1;
  ensureWorkspace(cap);

  const outOp = wsOutOp;
  const outX = wsOutX;
  const outY = wsOutY;

  let prefix = 0;
  const minLen = baseLen < targetLen ? baseLen : targetLen;
  while (prefix < minLen && base[prefix] === target[prefix]) prefix++;

  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix &&
    base[baseLen - 1 - suffix] === target[targetLen - 1 - suffix]
  ) {
    suffix++;
  }

  const n = baseLen - prefix - suffix;
  const m = targetLen - prefix - suffix;

  let count = 0;
  for (let i = 0; i < suffix; i++) {
    outOp[count] = 0;
    outX[count] = baseLen - 1 - i;
    outY[count] = targetLen - 1 - i;
    count++;
  }

  let ed = 0;
  if (n === 0) {
    for (let y = m - 1; y >= 0; y--) {
      outOp[count] = 2;
      outX[count] = prefix;
      outY[count] = prefix + y;
      count++;
    }
    ed = m;
  } else if (m === 0) {
    for (let x = n - 1; x >= 0; x--) {
      outOp[count] = 1;
      outX[count] = prefix + x;
      outY[count] = prefix;
      count++;
    }
    ed = n;
  } else {
    // Triangularly packed Myers trace: row d stores the d+1 diagonals k = -d, -d+2, ..., d
    // at trace[rowBase + idx] where rowBase = (d * (d + 1)) >> 1 and idx = (k + d) >> 1.
    let trace = wsTrace;

    // d = 0 (k = 0)
    let x0 = 0;
    while (x0 < n && x0 < m && base[prefix + x0] === target[prefix + x0]) x0++;
    trace[0] = x0;

    if (x0 < n || x0 < m) {
      let prevBase = 0;
      outer: for (let d = 1; d <= max; d++) {
        const curBase = prevBase + d;
        const need = curBase + d + 1;
        if (need > trace.length) {
          ensureTrace(need);
          trace = wsTrace;
        }

        // idx = 0 (k = -d): forced down move from k + 1 = -(d - 1) -> trace[prevBase]
        {
          let x = trace[prevBase];
          let y = x + d;
          while (x < n && y < m && base[prefix + x] === target[prefix + y]) {
            x++;
            y++;
          }
          trace[curBase] = x;
          if (x >= n && y >= m) {
            ed = d;
            break outer;
          }
        }

        // Interior diagonals: idx = 1 .. d - 1, k = -d + 2 * idx
        for (let idx = 1; idx < d; idx++) {
          const vLeft = trace[prevBase + idx - 1];
          const vRight = trace[prevBase + idx];
          let x = vLeft < vRight ? vRight : vLeft + 1;
          let y = x - (idx + idx - d);
          while (x < n && y < m && base[prefix + x] === target[prefix + y]) {
            x++;
            y++;
          }
          trace[curBase + idx] = x;
          if (x >= n && y >= m) {
            ed = d;
            break outer;
          }
        }

        // idx = d (k = d): forced right move from k - 1 = d - 1 -> trace[prevBase + d - 1] + 1
        {
          let x = trace[prevBase + d - 1] + 1;
          let y = x - d;
          while (x < n && y < m && base[prefix + x] === target[prefix + y]) {
            x++;
            y++;
          }
          trace[curBase + d] = x;
          if (x >= n && y >= m) {
            ed = d;
            break outer;
          }
        }

        prevBase = curBase;
      }

      // Backtrack from (n, m) using triangularly packed trace rows.
      let x = n;
      let y = m;
      for (let d = ed; d > 0; d--) {
        const prevBase = ((d - 1) * d) >>> 1;
        const k = x - y;
        const idx = (k + d) >> 1;
        let down;
        if (idx === 0) {
          down = true;
        } else if (idx === d) {
          down = false;
        } else {
          down = trace[prevBase + idx - 1] < trace[prevBase + idx];
        }
        const previousK = down ? k + 1 : k - 1;
        const previousX = down ? trace[prevBase + idx] : trace[prevBase + idx - 1];
        const previousY = previousX - previousK;

        while (x > previousX && y > previousY) {
          x--;
          y--;
          outOp[count] = 0;
          outX[count] = prefix + x;
          outY[count] = prefix + y;
          count++;
        }
        if (down) {
          y--;
          outOp[count] = 2;
          outX[count] = prefix + x;
          outY[count] = prefix + y;
          count++;
        } else {
          x--;
          outOp[count] = 1;
          outX[count] = prefix + x;
          outY[count] = prefix + y;
          count++;
        }
      }
    }
  }

  for (let i = prefix - 1; i >= 0; i--) {
    outOp[count] = 0;
    outX[count] = i;
    outY[count] = i;
    count++;
  }

  // Reverse outOp, outX, outY in place over [0, count).
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    let t = outOp[lo]; outOp[lo] = outOp[hi]; outOp[hi] = t;
    t = outX[lo]; outX[lo] = outX[hi]; outX[hi] = t;
    t = outY[lo]; outY[lo] = outY[hi]; outY[hi] = t;
    lo++;
    hi--;
  }

  const copy = new Uint32Array(count);
  copy.set(outOp.subarray(0, count));
  const copyX = new Uint32Array(count);
  copyX.set(outX.subarray(0, count));
  const copyY = new Uint32Array(count);
  copyY.set(outY.subarray(0, count));
  return { count, outOp: copy, outX: copyX, outY: copyY, ed };
}
