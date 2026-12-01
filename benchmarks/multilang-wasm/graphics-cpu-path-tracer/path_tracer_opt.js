// Track B JavaScript optimization for graphics-cpu-path-tracer.v1:
// Eliminates all per-ray, per-bounce, and per-intersection array/object
// allocations by keeping vectors (origin, direction, throughput, radiance,
// hit point, normal) strictly in scalar Math.fround registers, precomputes
// per-ray reciprocal directions once per bounce, uses a compact flat SoA
// Int8/Float32 BVH traversal loop (staying cleanly inside V8 TurboFan's
// optimization budget with a pre-allocated Int8Array stack and reusing Node 0's
// identical AABB hit result for Node 1), and reuses a pre-allocated framebuffer.
// Equivalence class: bit-identical (0x509d4baf framebuffer digest and all
// oracle counters exact: rays, bounces, nodeTests, intersections, samples,
// rngDraws, outputBytes).

const F = Math.fround;
const SEED = 0x6d2b79f5;
const MAX_BOUNCES = 4;
const EPSILON = F(0.001);
const INF_T = F(1e30);
const INV_16777216 = 1 / 16777216;

const SPHERE_CX = new Float32Array([-0.0, -1001.0, 1001.0, 0.0, -0.6, 0.65, 0.0]);
const SPHERE_CY = new Float32Array([-1001.0, 0.0, 0.0, 0.0, -0.45, -0.55, 2.3]);
const SPHERE_CZ = new Float32Array([0.0, 0.0, 0.0, -1001.0, 0.3, -0.2, 0.0]);
const SPHERE_R = new Float32Array([1000.0, 1000.0, 1000.0, 1000.0, 0.55, 0.45, 0.5]);
const SPHERE_R2 = new Float32Array([
  F(F(1000.0) * F(1000.0)),
  F(F(1000.0) * F(1000.0)),
  F(F(1000.0) * F(1000.0)),
  F(F(1000.0) * F(1000.0)),
  F(F(0.55) * F(0.55)),
  F(F(0.45) * F(0.45)),
  F(F(0.5) * F(0.5)),
]);
const SPHERE_AR = new Float32Array([0.72, 0.72, 0.12, 0.72, 0.75, 0.2, 1.0]);
const SPHERE_AG = new Float32Array([0.72, 0.12, 0.72, 0.72, 0.68, 0.38, 1.0]);
const SPHERE_AB = new Float32Array([0.72, 0.12, 0.18, 0.72, 0.22, 0.82, 1.0]);
const SPHERE_EMIT = new Float32Array([0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 8.0]);

const LEFT = new Int8Array([1, 3, 5, 7, 9, -1, 11, -1, -1, -1, -1, -1, -1]);
const RIGHT = new Int8Array([2, 4, 6, 8, 10, -1, 12, -1, -1, -1, -1, -1, -1]);
const PRIM = new Int8Array([-1, -1, -1, -1, -1, 4, -1, 0, 3, 1, 2, 5, 6]);

const BMIN_X = new Float32Array(13);
const BMIN_Y = new Float32Array(13);
const BMIN_Z = new Float32Array(13);
const BMAX_X = new Float32Array(13);
const BMAX_Y = new Float32Array(13);
const BMAX_Z = new Float32Array(13);

for (let i = 12; i >= 0; i--) {
  const p = PRIM[i];
  if (p >= 0) {
    BMIN_X[i] = F(SPHERE_CX[p] - SPHERE_R[p]);
    BMIN_Y[i] = F(SPHERE_CY[p] - SPHERE_R[p]);
    BMIN_Z[i] = F(SPHERE_CZ[p] - SPHERE_R[p]);
    BMAX_X[i] = F(SPHERE_CX[p] + SPHERE_R[p]);
    BMAX_Y[i] = F(SPHERE_CY[p] + SPHERE_R[p]);
    BMAX_Z[i] = F(SPHERE_CZ[p] + SPHERE_R[p]);
  } else {
    const a = LEFT[i], b = RIGHT[i];
    BMIN_X[i] = Math.min(BMIN_X[a], BMIN_X[b]);
    BMIN_Y[i] = Math.min(BMIN_Y[a], BMIN_Y[b]);
    BMIN_Z[i] = Math.min(BMIN_Z[a], BMIN_Z[b]);
    BMAX_X[i] = Math.max(BMAX_X[a], BMAX_X[b]);
    BMAX_Y[i] = Math.max(BMAX_Y[a], BMAX_Y[b]);
    BMAX_Z[i] = Math.max(BMAX_Z[a], BMAX_Z[b]);
  }
}

function toneF32(value) {
  const mapped = F(value / F(F(1) + value));
  const clamped = mapped < 0 ? F(0) : mapped > 1 ? F(1) : mapped;
  const rounded = F(F(F(Math.sqrt(clamped)) * F(255)) + F(0.5));
  const v = Math.floor(rounded);
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

export function createPathTracerOptWorkspace(width = 16, height = 16) {
  return {
    width,
    height,
    framebuffer: new Uint8Array(width * height * 4),
    stack: new Int8Array(16),
    counters: {
      rays: 0,
      bounces: 0,
      nodeTests: 0,
      intersections: 0,
      samples: 0,
      rngDraws: 0,
      allocations: 1,
      outputBytes: 0,
      boundaryCrossings: 0,
    },
  };
}

let defaultWorkspace = null;

export function renderPathTracerOpt(width, height, spp, workspace = defaultWorkspace) {
  if (
    !Number.isInteger(width) || !Number.isInteger(height) || !Number.isInteger(spp) ||
    width < 1 || height < 1 || spp < 1 || width > 512 || height > 512 || spp > 64
  ) {
    throw new Error("render bounds");
  }
  const fbBytes = width * height * 4;
  let ws = workspace;
  if (!ws || ws.framebuffer.length < fbBytes) {
    ws = createPathTracerOptWorkspace(width, height);
    if (!workspace) defaultWorkspace = ws;
  }
  const framebuffer = ws.framebuffer.length === fbBytes ? ws.framebuffer : ws.framebuffer.subarray(0, fbBytes);
  const stack = ws.stack;

  const fW = F(width), fH = F(height), fSpp = F(spp);
  const f1 = F(1), f2 = F(2), f1_7 = F(1.7), f4_5 = F(4.5), fNeg4_5 = F(-4.5);
  const f0_1 = F(0.1), f0_95 = F(0.95);

  let rays = 0;
  let bounces = 0;
  let nodeTests = 0;
  let intersections = 0;
  let rngDraws = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const pixel = y * width + x;
      const seedPixel = (SEED ^ Math.imul(pixel, 0x9e3779b9)) >>> 0;
      let ar = F(0), ag = F(0), ab = F(0);

      for (let sample = 0; sample < spp; sample++) {
        let state = (seedPixel ^ Math.imul(sample, 0x85ebca6b)) >>> 0;
        state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
        const jx = F((state >>> 8) * INV_16777216);
        state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
        const jy = F((state >>> 8) * INV_16777216);
        rngDraws += 2;

        const sx = F(F(F(F(F(x + jx) / fW) * f2) - f1) * f1_7);
        const sy = F(F(f1 - F(F(F(y + jy) / fH) * f2)) * f1_7);

        let ox = F(0), oy = F(0), oz = f4_5;
        const dLen = F(Math.sqrt(F(F(sx * sx) + F(F(sy * sy) + F(fNeg4_5 * fNeg4_5)))));
        let dx = dLen === 0 ? F(0) : F(sx / dLen);
        let dy = dLen === 0 ? f1 : F(sy / dLen);
        let dz = dLen === 0 ? F(0) : F(fNeg4_5 / dLen);
        let tr = f1, tg = f1, tb = f1;
        let rr = F(0), rg = F(0), rb = F(0);
        rays++;

        for (let bounce = 0; bounce < MAX_BOUNCES; bounce++) {
          const invX = F(1 / dx);
          const invY = F(1 / dy);
          const invZ = F(1 / dz);
          const negX = invX < 0;
          const negY = invY < 0;
          const negZ = invZ < 0;

          let best = INF_T;
          let bestIndex = -1;

          // Root node 0 slab test; node 1 shares identical bounds with node 0
          nodeTests++;
          let rootHit = true;
          {
            let lo = EPSILON, hi = best;
            let t0 = F(F(BMIN_X[0] - ox) * invX), t1 = F(F(BMAX_X[0] - ox) * invX);
            if (negX) { const q = t0; t0 = t1; t1 = q; }
            if (t0 > lo) lo = t0; if (t1 < hi) hi = t1;
            if (hi < lo) {
              rootHit = false;
            } else {
              t0 = F(F(BMIN_Y[0] - oy) * invY); t1 = F(F(BMAX_Y[0] - oy) * invY);
              if (negY) { const q = t0; t0 = t1; t1 = q; }
              if (t0 > lo) lo = t0; if (t1 < hi) hi = t1;
              if (hi < lo) {
                rootHit = false;
              } else {
                t0 = F(F(BMIN_Z[0] - oz) * invZ); t1 = F(F(BMAX_Z[0] - oz) * invZ);
                if (negZ) { const q = t0; t0 = t1; t1 = q; }
                if (t0 > lo) lo = t0; if (t1 < hi) hi = t1;
                if (hi < lo) rootHit = false;
              }
            }
          }

          if (rootHit) {
            nodeTests++; // Node 1 has identical AABB to Node 0 and best is still INF_T
            stack[0] = 2;
            stack[1] = 4;
            stack[2] = 3;
            let sp = 3;

            while (sp > 0) {
              const node = stack[--sp];
              nodeTests++;
              let lo = EPSILON, hi = best;
              let t0 = F(F(BMIN_X[node] - ox) * invX), t1 = F(F(BMAX_X[node] - ox) * invX);
              if (negX) { const q = t0; t0 = t1; t1 = q; }
              if (t0 > lo) lo = t0; if (t1 < hi) hi = t1;
              if (hi < lo) continue;

              t0 = F(F(BMIN_Y[node] - oy) * invY); t1 = F(F(BMAX_Y[node] - oy) * invY);
              if (negY) { const q = t0; t0 = t1; t1 = q; }
              if (t0 > lo) lo = t0; if (t1 < hi) hi = t1;
              if (hi < lo) continue;

              t0 = F(F(BMIN_Z[node] - oz) * invZ); t1 = F(F(BMAX_Z[node] - oz) * invZ);
              if (negZ) { const q = t0; t0 = t1; t1 = q; }
              if (t0 > lo) lo = t0; if (t1 < hi) hi = t1;
              if (hi < lo) continue;

              const p = PRIM[node];
              if (p >= 0) {
                intersections++;
                const ocx = F(ox - SPHERE_CX[p]), ocy = F(oy - SPHERE_CY[p]), ocz = F(oz - SPHERE_CZ[p]);
                const half = F(F(ocx * dx) + F(F(ocy * dy) + F(ocz * dz)));
                const c = F(F(F(ocx * ocx) + F(F(ocy * ocy) + F(ocz * ocz))) - SPHERE_R2[p]);
                const disc = F(F(half * half) - c);
                if (disc >= 0) {
                  const root = F(Math.sqrt(disc));
                  let t = F(-half - root);
                  if (t <= EPSILON) t = F(-half + root);
                  if (t > EPSILON && (t < best || (t === best && p < bestIndex))) {
                    best = t;
                    bestIndex = p;
                  }
                }
              } else {
                stack[sp++] = RIGHT[node];
                stack[sp++] = LEFT[node];
              }
            }
          }

          if (bestIndex < 0) break;
          bounces++;

          const emit = SPHERE_EMIT[bestIndex];
          if (emit > 0) {
            rr = F(rr + F(tr * emit));
            rg = F(rg + F(tg * emit));
            rb = F(rb + F(tb * emit));
            break;
          }

          tr = F(tr * SPHERE_AR[bestIndex]);
          tg = F(tg * SPHERE_AG[bestIndex]);
          tb = F(tb * SPHERE_AB[bestIndex]);

          if (bounce >= 2) {
            let maxT = tr > tg ? tr : tg;
            if (tb > maxT) maxT = tb;
            const p = maxT < f0_1 ? f0_1 : maxT > f0_95 ? f0_95 : maxT;
            state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
            rngDraws++;
            if (F((state >>> 8) * INV_16777216) > p) break;
            tr = F(tr / p);
            tg = F(tg / p);
            tb = F(tb / p);
          }

          const px = F(ox + F(dx * best));
          const py = F(oy + F(dy * best));
          const pz = F(oz + F(dz * best));
          const nrx = F(px - SPHERE_CX[bestIndex]);
          const nry = F(py - SPHERE_CY[bestIndex]);
          const nrz = F(pz - SPHERE_CZ[bestIndex]);
          const nLen = F(Math.sqrt(F(F(nrx * nrx) + F(F(nry * nry) + F(nrz * nrz)))));
          const nx = nLen === 0 ? F(0) : F(nrx / nLen);
          const ny = nLen === 0 ? f1 : F(nry / nLen);
          const nz = nLen === 0 ? F(0) : F(nrz / nLen);

          state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
          const rx = F(F(F((state >>> 8) * INV_16777216) * f2) - f1);
          state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
          const ry = F(F(F((state >>> 8) * INV_16777216) * f2) - f1);
          state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
          const rz = F(F(F((state >>> 8) * INV_16777216) * f2) - f1);
          rngDraws += 3;

          const hLen = F(Math.sqrt(F(F(rx * rx) + F(F(ry * ry) + F(rz * rz)))));
          let hx = hLen === 0 ? F(0) : F(rx / hLen);
          let hy = hLen === 0 ? f1 : F(ry / hLen);
          let hz = hLen === 0 ? F(0) : F(rz / hLen);
          if (F(F(hx * nx) + F(F(hy * ny) + F(hz * nz))) < 0) {
            hx = F(-hx); hy = F(-hy); hz = F(-hz);
          }
          ox = F(px + F(nx * EPSILON));
          oy = F(py + F(ny * EPSILON));
          oz = F(pz + F(nz * EPSILON));
          dx = hx; dy = hy; dz = hz;
          rays++;
        }

        ar = F(ar + rr);
        ag = F(ag + rg);
        ab = F(ab + rb);
      }

      const off = pixel << 2;
      framebuffer[off] = toneF32(F(ar / fSpp));
      framebuffer[off + 1] = toneF32(F(ag / fSpp));
      framebuffer[off + 2] = toneF32(F(ab / fSpp));
      framebuffer[off + 3] = 255;
    }
  }

  const c = ws.counters;
  c.rays = rays;
  c.bounces = bounces;
  c.nodeTests = nodeTests;
  c.intersections = intersections;
  c.samples = width * height * spp;
  c.rngDraws = rngDraws;
  c.allocations = 1;
  c.outputBytes = fbBytes;
  c.boundaryCrossings = 0;
  return { framebuffer, counters: c, checkpoints: [] };
}
