// nbody_simd.ts — Track B AssemblyScript SIMD128 kernel for simulation.nbody-cloth.v1.
//
// Bit-identical f64x2 SIMD128 N-body gravitational integrator:
// - Newton's 3rd law symmetry (i < j) with 4-outer-i x 2-inner-j f64x2 register blocking,
//   halving pairwise sqrt/div count and quartering body-j memory traffic while preserving
//   strict ascending neighbor accumulation order 0..k-1, k+1..n-1 for every body k.
// - Precomputes gm[j] = gravity * mass[j] once into out scratch.
// - Vectorized f64x2 leapfrog Kick-Drift-Kick integration and v128 slab copy.
// Zero allocations, zero static data segments, zero runtime imports.

@inline
function pairScalar(
  i: u32,
  j: u32,
  gm: usize,
  px: usize,
  py: usize,
  pz: usize,
  ax: usize,
  ay: usize,
  az: usize,
  soft2: f64,
): void {
  const ib: usize = (<usize>i) << 3;
  const jb: usize = (<usize>j) << 3;
  const dx: f64 = load<f64>(px + jb) - load<f64>(px + ib);
  const dy: f64 = load<f64>(py + jb) - load<f64>(py + ib);
  const dz: f64 = load<f64>(pz + jb) - load<f64>(pz + ib);
  const inv: f64 = 1.0 / Math.sqrt(((dx * dx + dy * dy) + dz * dz) + soft2);
  const scIJ: f64 = ((load<f64>(gm + jb) * inv) * inv) * inv;
  const scJI: f64 = ((load<f64>(gm + ib) * inv) * inv) * inv;
  store<f64>(ax + ib, load<f64>(ax + ib) + dx * scIJ);
  store<f64>(ay + ib, load<f64>(ay + ib) + dy * scIJ);
  store<f64>(az + ib, load<f64>(az + ib) + dz * scIJ);
  store<f64>(ax + jb, load<f64>(ax + jb) - dx * scJI);
  store<f64>(ay + jb, load<f64>(ay + jb) - dy * scJI);
  store<f64>(az + jb, load<f64>(az + jb) - dz * scJI);
}

function computeAccelerations(
  gm: usize,
  px: usize,
  py: usize,
  pz: usize,
  ax: usize,
  ay: usize,
  az: usize,
  n: u32,
  soft2: f64,
): void {
  const vOne: v128 = f64x2(1.0, 1.0);
  const vZero: v128 = f64x2(0.0, 0.0);
  const vSoft2: v128 = f64x2.splat(soft2);

  let z: u32 = 0;
  for (; z + 2 <= n; z += 2) {
    const zb: usize = (<usize>z) << 3;
    v128.store(ax + zb, vZero);
    v128.store(ay + zb, vZero);
    v128.store(az + zb, vZero);
  }
  for (; z < n; z++) {
    const zb: usize = (<usize>z) << 3;
    store<f64>(ax + zb, 0.0);
    store<f64>(ay + zb, 0.0);
    store<f64>(az + zb, 0.0);
  }

  let i: u32 = 0;
  for (; i + 4 <= n; i += 4) {
    pairScalar(i + 0, i + 1, gm, px, py, pz, ax, ay, az, soft2);
    pairScalar(i + 0, i + 2, gm, px, py, pz, ax, ay, az, soft2);
    pairScalar(i + 0, i + 3, gm, px, py, pz, ax, ay, az, soft2);
    pairScalar(i + 1, i + 2, gm, px, py, pz, ax, ay, az, soft2);
    pairScalar(i + 1, i + 3, gm, px, py, pz, ax, ay, az, soft2);
    pairScalar(i + 2, i + 3, gm, px, py, pz, ax, ay, az, soft2);

    const ib: usize = (<usize>i) << 3;
    let sx0: f64 = load<f64>(ax + ib, 0);
    let sy0: f64 = load<f64>(ay + ib, 0);
    let sz0: f64 = load<f64>(az + ib, 0);
    let sx1: f64 = load<f64>(ax + ib, 8);
    let sy1: f64 = load<f64>(ay + ib, 8);
    let sz1: f64 = load<f64>(az + ib, 8);
    let sx2: f64 = load<f64>(ax + ib, 16);
    let sy2: f64 = load<f64>(ay + ib, 16);
    let sz2: f64 = load<f64>(az + ib, 16);
    let sx3: f64 = load<f64>(ax + ib, 24);
    let sy3: f64 = load<f64>(ay + ib, 24);
    let sz3: f64 = load<f64>(az + ib, 24);

    const x01: v128 = v128.load(px + ib, 0);
    const x23: v128 = v128.load(px + ib, 16);
    const y01: v128 = v128.load(py + ib, 0);
    const y23: v128 = v128.load(py + ib, 16);
    const z01: v128 = v128.load(pz + ib, 0);
    const z23: v128 = v128.load(pz + ib, 16);
    const g01: v128 = v128.load(gm + ib, 0);
    const g23: v128 = v128.load(gm + ib, 16);

    const vx0: v128 = i64x2.shuffle(x01, x01, 0, 0);
    const vy0: v128 = i64x2.shuffle(y01, y01, 0, 0);
    const vz0: v128 = i64x2.shuffle(z01, z01, 0, 0);
    const vx1: v128 = i64x2.shuffle(x01, x01, 1, 1);
    const vy1: v128 = i64x2.shuffle(y01, y01, 1, 1);
    const vz1: v128 = i64x2.shuffle(z01, z01, 1, 1);
    const vx2: v128 = i64x2.shuffle(x23, x23, 0, 0);
    const vy2: v128 = i64x2.shuffle(y23, y23, 0, 0);
    const vz2: v128 = i64x2.shuffle(z23, z23, 0, 0);
    const vx3: v128 = i64x2.shuffle(x23, x23, 1, 1);
    const vy3: v128 = i64x2.shuffle(y23, y23, 1, 1);
    const vz3: v128 = i64x2.shuffle(z23, z23, 1, 1);

    const vg0: v128 = i64x2.shuffle(g01, g01, 0, 0);
    const vg1: v128 = i64x2.shuffle(g01, g01, 1, 1);
    const vg2: v128 = i64x2.shuffle(g23, g23, 0, 0);
    const vg3: v128 = i64x2.shuffle(g23, g23, 1, 1);

    let j: u32 = i + 4;
    for (; j + 2 <= n; j += 2) {
      const jb: usize = (<usize>j) << 3;
      const pxj: v128 = v128.load(px + jb);
      const pyj: v128 = v128.load(py + jb);
      const pzj: v128 = v128.load(pz + jb);
      const gmj: v128 = v128.load(gm + jb);

      const dx0: v128 = f64x2.sub(pxj, vx0);
      const dy0: v128 = f64x2.sub(pyj, vy0);
      const dz0: v128 = f64x2.sub(pzj, vz0);
      const dx1: v128 = f64x2.sub(pxj, vx1);
      const dy1: v128 = f64x2.sub(pyj, vy1);
      const dz1: v128 = f64x2.sub(pzj, vz1);
      const dx2: v128 = f64x2.sub(pxj, vx2);
      const dy2: v128 = f64x2.sub(pyj, vy2);
      const dz2: v128 = f64x2.sub(pzj, vz2);
      const dx3: v128 = f64x2.sub(pxj, vx3);
      const dy3: v128 = f64x2.sub(pyj, vy3);
      const dz3: v128 = f64x2.sub(pzj, vz3);

      const d20: v128 = f64x2.add(f64x2.add(f64x2.add(f64x2.mul(dx0, dx0), f64x2.mul(dy0, dy0)), f64x2.mul(dz0, dz0)), vSoft2);
      const d21: v128 = f64x2.add(f64x2.add(f64x2.add(f64x2.mul(dx1, dx1), f64x2.mul(dy1, dy1)), f64x2.mul(dz1, dz1)), vSoft2);
      const d22: v128 = f64x2.add(f64x2.add(f64x2.add(f64x2.mul(dx2, dx2), f64x2.mul(dy2, dy2)), f64x2.mul(dz2, dz2)), vSoft2);
      const d23: v128 = f64x2.add(f64x2.add(f64x2.add(f64x2.mul(dx3, dx3), f64x2.mul(dy3, dy3)), f64x2.mul(dz3, dz3)), vSoft2);

      const inv0: v128 = f64x2.div(vOne, f64x2.sqrt(d20));
      const inv1: v128 = f64x2.div(vOne, f64x2.sqrt(d21));
      const inv2: v128 = f64x2.div(vOne, f64x2.sqrt(d22));
      const inv3: v128 = f64x2.div(vOne, f64x2.sqrt(d23));

      let ajx: v128 = v128.load(ax + jb);
      let ajy: v128 = v128.load(ay + jb);
      let ajz: v128 = v128.load(az + jb);

      // Row 0
      {
        const scIJ: v128 = f64x2.mul(f64x2.mul(f64x2.mul(gmj, inv0), inv0), inv0);
        const scJI: v128 = f64x2.mul(f64x2.mul(f64x2.mul(vg0, inv0), inv0), inv0);
        const fx: v128 = f64x2.mul(dx0, scIJ);
        const fy: v128 = f64x2.mul(dy0, scIJ);
        const fz: v128 = f64x2.mul(dz0, scIJ);
        sx0 = (sx0 + f64x2.extract_lane(fx, 0)) + f64x2.extract_lane(fx, 1);
        sy0 = (sy0 + f64x2.extract_lane(fy, 0)) + f64x2.extract_lane(fy, 1);
        sz0 = (sz0 + f64x2.extract_lane(fz, 0)) + f64x2.extract_lane(fz, 1);
        ajx = f64x2.sub(ajx, f64x2.mul(dx0, scJI));
        ajy = f64x2.sub(ajy, f64x2.mul(dy0, scJI));
        ajz = f64x2.sub(ajz, f64x2.mul(dz0, scJI));
      }
      // Row 1
      {
        const scIJ: v128 = f64x2.mul(f64x2.mul(f64x2.mul(gmj, inv1), inv1), inv1);
        const scJI: v128 = f64x2.mul(f64x2.mul(f64x2.mul(vg1, inv1), inv1), inv1);
        const fx: v128 = f64x2.mul(dx1, scIJ);
        const fy: v128 = f64x2.mul(dy1, scIJ);
        const fz: v128 = f64x2.mul(dz1, scIJ);
        sx1 = (sx1 + f64x2.extract_lane(fx, 0)) + f64x2.extract_lane(fx, 1);
        sy1 = (sy1 + f64x2.extract_lane(fy, 0)) + f64x2.extract_lane(fy, 1);
        sz1 = (sz1 + f64x2.extract_lane(fz, 0)) + f64x2.extract_lane(fz, 1);
        ajx = f64x2.sub(ajx, f64x2.mul(dx1, scJI));
        ajy = f64x2.sub(ajy, f64x2.mul(dy1, scJI));
        ajz = f64x2.sub(ajz, f64x2.mul(dz1, scJI));
      }
      // Row 2
      {
        const scIJ: v128 = f64x2.mul(f64x2.mul(f64x2.mul(gmj, inv2), inv2), inv2);
        const scJI: v128 = f64x2.mul(f64x2.mul(f64x2.mul(vg2, inv2), inv2), inv2);
        const fx: v128 = f64x2.mul(dx2, scIJ);
        const fy: v128 = f64x2.mul(dy2, scIJ);
        const fz: v128 = f64x2.mul(dz2, scIJ);
        sx2 = (sx2 + f64x2.extract_lane(fx, 0)) + f64x2.extract_lane(fx, 1);
        sy2 = (sy2 + f64x2.extract_lane(fy, 0)) + f64x2.extract_lane(fy, 1);
        sz2 = (sz2 + f64x2.extract_lane(fz, 0)) + f64x2.extract_lane(fz, 1);
        ajx = f64x2.sub(ajx, f64x2.mul(dx2, scJI));
        ajy = f64x2.sub(ajy, f64x2.mul(dy2, scJI));
        ajz = f64x2.sub(ajz, f64x2.mul(dz2, scJI));
      }
      // Row 3
      {
        const scIJ: v128 = f64x2.mul(f64x2.mul(f64x2.mul(gmj, inv3), inv3), inv3);
        const scJI: v128 = f64x2.mul(f64x2.mul(f64x2.mul(vg3, inv3), inv3), inv3);
        const fx: v128 = f64x2.mul(dx3, scIJ);
        const fy: v128 = f64x2.mul(dy3, scIJ);
        const fz: v128 = f64x2.mul(dz3, scIJ);
        sx3 = (sx3 + f64x2.extract_lane(fx, 0)) + f64x2.extract_lane(fx, 1);
        sy3 = (sy3 + f64x2.extract_lane(fy, 0)) + f64x2.extract_lane(fy, 1);
        sz3 = (sz3 + f64x2.extract_lane(fz, 0)) + f64x2.extract_lane(fz, 1);
        ajx = f64x2.sub(ajx, f64x2.mul(dx3, scJI));
        ajy = f64x2.sub(ajy, f64x2.mul(dy3, scJI));
        ajz = f64x2.sub(ajz, f64x2.mul(dz3, scJI));
      }

      v128.store(ax + jb, ajx);
      v128.store(ay + jb, ajy);
      v128.store(az + jb, ajz);
    }

    store<f64>(ax + ib, sx0, 0);
    store<f64>(ay + ib, sy0, 0);
    store<f64>(az + ib, sz0, 0);
    store<f64>(ax + ib, sx1, 8);
    store<f64>(ay + ib, sy1, 8);
    store<f64>(az + ib, sz1, 8);
    store<f64>(ax + ib, sx2, 16);
    store<f64>(ay + ib, sy2, 16);
    store<f64>(az + ib, sz2, 16);
    store<f64>(ax + ib, sx3, 24);
    store<f64>(ay + ib, sy3, 24);
    store<f64>(az + ib, sz3, 24);

    if (j < n) {
      pairScalar(i + 0, j, gm, px, py, pz, ax, ay, az, soft2);
      pairScalar(i + 1, j, gm, px, py, pz, ax, ay, az, soft2);
      pairScalar(i + 2, j, gm, px, py, pz, ax, ay, az, soft2);
      pairScalar(i + 3, j, gm, px, py, pz, ax, ay, az, soft2);
    }
  }

  for (; i < n; i++) {
    for (let j: u32 = i + 1; j < n; j++) {
      pairScalar(i, j, gm, px, py, pz, ax, ay, az, soft2);
    }
  }
}

@inline
function copySlabSimd(out: usize, src: usize, n: u32, cursor: u32): u32 {
  let at: u32 = cursor;
  let i: u32 = 0;
  for (; i + 2 <= n; i += 2, at += 2) {
    v128.store(out + ((<usize>at) << 3), v128.load(src + ((<usize>i) << 3)));
  }
  for (; i < n; i++, at++) {
    store<f64>(out + ((<usize>at) << 3), load<f64>(src + ((<usize>i) << 3)));
  }
  return at;
}

export function nbody_step(
  mass: usize,
  px: usize,
  py: usize,
  pz: usize,
  vx: usize,
  vy: usize,
  vz: usize,
  ax: usize,
  ay: usize,
  az: usize,
  out: usize,
  count: u32,
  steps: u32,
  dt: f64,
  gravity: f64,
  soft2: f64,
): void {
  const n: u32 = count;
  const vDt: v128 = f64x2.splat(dt);
  const vHalf: v128 = f64x2(0.5, 0.5);
  const vGrav: v128 = f64x2.splat(gravity);

  // Precompute gm[i] = gravity * mass[i] into out scratch (overwritten at end).
  const gm: usize = out;
  {
    let i: u32 = 0;
    for (; i + 2 <= n; i += 2) {
      const o: usize = (<usize>i) << 3;
      v128.store(gm + o, f64x2.mul(vGrav, v128.load(mass + o)));
    }
    for (; i < n; i++) {
      const o: usize = (<usize>i) << 3;
      store<f64>(gm + o, gravity * load<f64>(mass + o));
    }
  }

  computeAccelerations(gm, px, py, pz, ax, ay, az, n, soft2);

  for (let step: u32 = 1; step <= steps; step++) {
    let i: u32 = 0;
    for (; i + 2 <= n; i += 2) {
      const o: usize = (<usize>i) << 3;
      const nvx: v128 = f64x2.add(v128.load(vx + o), f64x2.mul(f64x2.mul(v128.load(ax + o), vDt), vHalf));
      const nvy: v128 = f64x2.add(v128.load(vy + o), f64x2.mul(f64x2.mul(v128.load(ay + o), vDt), vHalf));
      const nvz: v128 = f64x2.add(v128.load(vz + o), f64x2.mul(f64x2.mul(v128.load(az + o), vDt), vHalf));
      v128.store(vx + o, nvx);
      v128.store(vy + o, nvy);
      v128.store(vz + o, nvz);
      v128.store(px + o, f64x2.add(v128.load(px + o), f64x2.mul(nvx, vDt)));
      v128.store(py + o, f64x2.add(v128.load(py + o), f64x2.mul(nvy, vDt)));
      v128.store(pz + o, f64x2.add(v128.load(pz + o), f64x2.mul(nvz, vDt)));
    }
    for (; i < n; i++) {
      const o: usize = (<usize>i) << 3;
      const nvx: f64 = load<f64>(vx + o) + load<f64>(ax + o) * dt * 0.5;
      const nvy: f64 = load<f64>(vy + o) + load<f64>(ay + o) * dt * 0.5;
      const nvz: f64 = load<f64>(vz + o) + load<f64>(az + o) * dt * 0.5;
      store<f64>(vx + o, nvx);
      store<f64>(vy + o, nvy);
      store<f64>(vz + o, nvz);
      store<f64>(px + o, load<f64>(px + o) + nvx * dt);
      store<f64>(py + o, load<f64>(py + o) + nvy * dt);
      store<f64>(pz + o, load<f64>(pz + o) + nvz * dt);
    }

    computeAccelerations(gm, px, py, pz, ax, ay, az, n, soft2);

    i = 0;
    for (; i + 2 <= n; i += 2) {
      const o: usize = (<usize>i) << 3;
      v128.store(vx + o, f64x2.add(v128.load(vx + o), f64x2.mul(f64x2.mul(v128.load(ax + o), vDt), vHalf)));
      v128.store(vy + o, f64x2.add(v128.load(vy + o), f64x2.mul(f64x2.mul(v128.load(ay + o), vDt), vHalf)));
      v128.store(vz + o, f64x2.add(v128.load(vz + o), f64x2.mul(f64x2.mul(v128.load(az + o), vDt), vHalf)));
    }
    for (; i < n; i++) {
      const o: usize = (<usize>i) << 3;
      store<f64>(vx + o, load<f64>(vx + o) + load<f64>(ax + o) * dt * 0.5);
      store<f64>(vy + o, load<f64>(vy + o) + load<f64>(ay + o) * dt * 0.5);
      store<f64>(vz + o, load<f64>(vz + o) + load<f64>(az + o) * dt * 0.5);
    }
  }

  let cursor: u32 = 0;
  cursor = copySlabSimd(out, px, n, cursor);
  cursor = copySlabSimd(out, py, n, cursor);
  cursor = copySlabSimd(out, pz, n, cursor);
  cursor = copySlabSimd(out, vx, n, cursor);
  cursor = copySlabSimd(out, vy, n, cursor);
  copySlabSimd(out, vz, n, cursor);
}
