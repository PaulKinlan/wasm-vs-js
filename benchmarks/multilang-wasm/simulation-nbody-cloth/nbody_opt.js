// Track B JavaScript optimization for simulation.nbody-cloth.v1:
// Applies Newton's 3rd law symmetry (i < j) with 4-outer-i register blocking
// (halving pairwise Math.sqrt and reciprocal divisions and quartering body-j
// loads and force scatter stores while strictly preserving ascending neighbor
// accumulation order 0..k-1, k+1..N-1 for every body k), precomputes
// gm[j] = gravity * mass[j] once into a reusable Float64Array workspace,
// eliminates closure context captures, and fuses leapfrog kick-drift-kick integration.
// Equivalence class: bit-identical (0 ULP deviation, Object.is agreement).

export function createNbodyOptWorkspace(n) {
  return {
    ax: new Float64Array(n),
    ay: new Float64Array(n),
    az: new Float64Array(n),
    gm: new Float64Array(n),
  };
}

let defaultWorkspace = null;

function computeAccelerations(px, py, pz, gm, ax, ay, az, n, soft2) {
  for (let k = 0; k < n; k++) {
    ax[k] = 0;
    ay[k] = 0;
    az[k] = 0;
  }

  let i = 0;
  for (; i + 3 < n; i += 4) {
    const i1 = i + 1, i2 = i + 2, i3 = i + 3;
    const x0 = px[i], y0 = py[i], z0 = pz[i], gm0 = gm[i];
    const x1 = px[i1], y1 = py[i1], z1 = pz[i1], gm1 = gm[i1];
    const x2 = px[i2], y2 = py[i2], z2 = pz[i2], gm2 = gm[i2];
    const x3 = px[i3], y3 = py[i3], z3 = pz[i3], gm3 = gm[i3];

    let sx0 = ax[i], sy0 = ay[i], sz0 = az[i];
    let sx1 = ax[i1], sy1 = ay[i1], sz1 = az[i1];
    let sx2 = ax[i2], sy2 = ay[i2], sz2 = az[i2];
    let sx3 = ax[i3], sy3 = ay[i3], sz3 = az[i3];

    // 6 internal pairs in exact ascending order: (0,1), (0,2), (0,3), (1,2), (1,3), (2,3)
    {
      let dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
      let inv = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz + soft2);
      let sa = gm1 * inv * inv * inv, sb = gm0 * inv * inv * inv;
      sx0 += dx * sa; sy0 += dy * sa; sz0 += dz * sa;
      sx1 += -dx * sb; sy1 += -dy * sb; sz1 += -dz * sb;

      dx = x2 - x0; dy = y2 - y0; dz = z2 - z0;
      inv = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz + soft2);
      sa = gm2 * inv * inv * inv; sb = gm0 * inv * inv * inv;
      sx0 += dx * sa; sy0 += dy * sa; sz0 += dz * sa;
      sx2 += -dx * sb; sy2 += -dy * sb; sz2 += -dz * sb;

      dx = x3 - x0; dy = y3 - y0; dz = z3 - z0;
      inv = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz + soft2);
      sa = gm3 * inv * inv * inv; sb = gm0 * inv * inv * inv;
      sx0 += dx * sa; sy0 += dy * sa; sz0 += dz * sa;
      sx3 += -dx * sb; sy3 += -dy * sb; sz3 += -dz * sb;

      dx = x2 - x1; dy = y2 - y1; dz = z2 - z1;
      inv = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz + soft2);
      sa = gm2 * inv * inv * inv; sb = gm1 * inv * inv * inv;
      sx1 += dx * sa; sy1 += dy * sa; sz1 += dz * sa;
      sx2 += -dx * sb; sy2 += -dy * sb; sz2 += -dz * sb;

      dx = x3 - x1; dy = y3 - y1; dz = z3 - z1;
      inv = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz + soft2);
      sa = gm3 * inv * inv * inv; sb = gm1 * inv * inv * inv;
      sx1 += dx * sa; sy1 += dy * sa; sz1 += dz * sa;
      sx3 += -dx * sb; sy3 += -dy * sb; sz3 += -dz * sb;

      dx = x3 - x2; dy = y3 - y2; dz = z3 - z2;
      inv = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz + soft2);
      sa = gm3 * inv * inv * inv; sb = gm2 * inv * inv * inv;
      sx2 += dx * sa; sy2 += dy * sa; sz2 += dz * sa;
      sx3 += -dx * sb; sy3 += -dy * sb; sz3 += -dz * sb;
    }

    // 4-way outer blocked inner loop over j = i+4 .. n-1
    for (let j = i + 4; j < n; j++) {
      const xj = px[j], yj = py[j], zj = pz[j], gmj = gm[j];

      const dx0 = xj - x0, dy0 = yj - y0, dz0 = zj - z0;
      const inv0 = 1 / Math.sqrt(dx0 * dx0 + dy0 * dy0 + dz0 * dz0 + soft2);
      const s0 = gmj * inv0 * inv0 * inv0;
      sx0 += dx0 * s0; sy0 += dy0 * s0; sz0 += dz0 * s0;
      const r0 = gm0 * inv0 * inv0 * inv0;

      const dx1 = xj - x1, dy1 = yj - y1, dz1 = zj - z1;
      const inv1 = 1 / Math.sqrt(dx1 * dx1 + dy1 * dy1 + dz1 * dz1 + soft2);
      const s1 = gmj * inv1 * inv1 * inv1;
      sx1 += dx1 * s1; sy1 += dy1 * s1; sz1 += dz1 * s1;
      const r1 = gm1 * inv1 * inv1 * inv1;

      const dx2 = xj - x2, dy2 = yj - y2, dz2 = zj - z2;
      const inv2 = 1 / Math.sqrt(dx2 * dx2 + dy2 * dy2 + dz2 * dz2 + soft2);
      const s2 = gmj * inv2 * inv2 * inv2;
      sx2 += dx2 * s2; sy2 += dy2 * s2; sz2 += dz2 * s2;
      const r2 = gm2 * inv2 * inv2 * inv2;

      const dx3 = xj - x3, dy3 = yj - y3, dz3 = zj - z3;
      const inv3 = 1 / Math.sqrt(dx3 * dx3 + dy3 * dy3 + dz3 * dz3 + soft2);
      const s3 = gmj * inv3 * inv3 * inv3;
      sx3 += dx3 * s3; sy3 += dy3 * s3; sz3 += dz3 * s3;
      const r3 = gm3 * inv3 * inv3 * inv3;

      // Strict ascending order for body j: i, i+1, i+2, i+3
      ax[j] = (((ax[j] + -dx0 * r0) + -dx1 * r1) + -dx2 * r2) + -dx3 * r3;
      ay[j] = (((ay[j] + -dy0 * r0) + -dy1 * r1) + -dy2 * r2) + -dy3 * r3;
      az[j] = (((az[j] + -dz0 * r0) + -dz1 * r1) + -dz2 * r2) + -dz3 * r3;
    }

    ax[i] = sx0; ay[i] = sy0; az[i] = sz0;
    ax[i1] = sx1; ay[i1] = sy1; az[i1] = sz1;
    ax[i2] = sx2; ay[i2] = sy2; az[i2] = sz2;
    ax[i3] = sx3; ay[i3] = sy3; az[i3] = sz3;
  }

  for (; i < n; i++) {
    const xi = px[i], yi = py[i], zi = pz[i], gmi = gm[i];
    let sx = ax[i], sy = ay[i], sz = az[i];
    for (let j = i + 1; j < n; j++) {
      const dx = px[j] - xi, dy = py[j] - yi, dz = pz[j] - zi;
      const inv = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz + soft2);
      const si = gm[j] * inv * inv * inv;
      sx += dx * si; sy += dy * si; sz += dz * si;
      const sj = gmi * inv * inv * inv;
      ax[j] += -dx * sj; ay[j] += -dy * sj; az[j] += -dz * sj;
    }
    ax[i] = sx; ay[i] = sy; az[i] = sz;
  }
}

export function nbodyStepOptF64(
  f,
  n = f.px.length,
  steps = 30,
  dt = 0.01,
  gravity = 0.0001,
  soft2 = 0.0001,
  workspace = null,
) {
  let ws = workspace;
  if (!ws) {
    if (!defaultWorkspace || defaultWorkspace.ax.length < n) {
      defaultWorkspace = createNbodyOptWorkspace(n);
    }
    ws = defaultWorkspace;
  }
  const { ax, ay, az, gm } = ws;
  const { mass, px, py, pz, vx, vy, vz } = f;

  for (let i = 0; i < n; i++) {
    gm[i] = gravity * mass[i];
  }

  computeAccelerations(px, py, pz, gm, ax, ay, az, n, soft2);
  for (let step = 1; step <= steps; step++) {
    for (let i = 0; i < n; i++) {
      const nvx = vx[i] + ax[i] * dt * 0.5;
      const nvy = vy[i] + ay[i] * dt * 0.5;
      const nvz = vz[i] + az[i] * dt * 0.5;
      vx[i] = nvx;
      vy[i] = nvy;
      vz[i] = nvz;
      px[i] += nvx * dt;
      py[i] += nvy * dt;
      pz[i] += nvz * dt;
    }
    computeAccelerations(px, py, pz, gm, ax, ay, az, n, soft2);
    for (let i = 0; i < n; i++) {
      vx[i] += ax[i] * dt * 0.5;
      vy[i] += ay[i] * dt * 0.5;
      vz[i] += az[i] * dt * 0.5;
    }
  }
}
