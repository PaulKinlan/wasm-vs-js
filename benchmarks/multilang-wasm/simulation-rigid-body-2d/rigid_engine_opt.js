// Track B JavaScript optimization for simulation.rigid-body-2d.v1:
// - Hoists updateBasis() to once per timestep (angles are invariant across all
//   6 velocity and 64 position iterations, cutting trig evaluations 199x),
//   sharing wrapAngle/a^2 between cos and sin and precomputing groundRx/groundRy
//   and OBB self-projection radii (hSelfU, hSelfV).
// - Eliminates all per-call TypedArray allocations (reusable flat workspace) and
//   per-SAT testAxis closure allocations.
// - Replaces indirect sweep-and-prune broadphase with precomputed minX/maxX and
//   cache-packed sortedMinX/sortedMaxX/sortedY/sortedEy arrays.
// - Uses algebraic 4-axis OBB SAT exploiting orthogonality (2 trig dots +
//   precomputed hSelf) with early axis rejection, skips dead contact-point
//   (cx, cy) support math and <=0.001 slop pairs during position iterations, and
//   restricts quantizeState to modified fields (vx/vy/omega in velocity passes,
//   x/y in position passes).
// Equivalence class: bit-identical (0 ULP across all 6,000 checkpoint f32 values,
// exact checkpointDigest 0x3bdf2825, runner digest 1005079664, all 13 counters).

const MAX_PAIRS = 8192;
const HEADER_BYTES = 96;
const BODY_WORDS = 11;
const JOINT_BYTES = 32;
const f = Math.fround;
const PI = f(3.1415927410125732);
const NEG_PI = f(-3.1415927410125732);
const TAU = f(6.2831854820251465);
const C1 = f(-1 / 2), C2 = f(1 / 24), C3 = f(-1 / 720);
const S1 = f(-1 / 6), S2 = f(1 / 120), S3 = f(-1 / 5040);
const F1000 = f(1000);
const F_SLOP = f(0.001);
const F_MAX_CORR = f(0.05);
const F_NEG_MAX_CORR = f(-0.05);
const F_EPS = f(0.000001);
const F_HALF = f(0.5);

function wrapAngle(value) {
  let a = f(value);
  while (a > PI) a = f(a - TAU);
  while (a < NEG_PI) a = f(a + TAU);
  return a;
}

function quantize(value) {
  const scaled = f(value * F1000);
  const rounded = scaled < 0 ? Math.ceil(scaled - 0.5) : Math.floor(scaled + 0.5);
  return f(rounded / 1000);
}

export function createRigidBodyOptWorkspace(maxBodies = 500, maxJoints = 32, maxCheckpoints = 6) {
  return {
    maxBodies,
    maxJoints,
    maxCheckpoints,
    x: new Float32Array(maxBodies),
    y: new Float32Array(maxBodies),
    angle: new Float32Array(maxBodies),
    vx: new Float32Array(maxBodies),
    vy: new Float32Array(maxBodies),
    omega: new Float32Array(maxBodies),
    invMass: new Float32Array(maxBodies),
    invInertia: new Float32Array(maxBodies),
    halfX: new Float32Array(maxBodies),
    halfY: new Float32Array(maxBodies),
    torque: new Float32Array(maxBodies),

    cosine: new Float32Array(maxBodies),
    sine: new Float32Array(maxBodies),
    extentX: new Float32Array(maxBodies),
    extentY: new Float32Array(maxBodies),
    groundRx: new Float32Array(maxBodies),
    groundRy: new Float32Array(maxBodies),
    hSelfU: new Float32Array(maxBodies),
    hSelfV: new Float32Array(maxBodies),

    minX: new Float32Array(maxBodies),
    maxX: new Float32Array(maxBodies),
    sMinX: new Float32Array(maxBodies),
    sMaxX: new Float32Array(maxBodies),
    sY: new Float32Array(maxBodies),
    sEy: new Float32Array(maxBodies),
    order: new Uint32Array(maxBodies),
    pairA: new Uint32Array(MAX_PAIRS),
    pairB: new Uint32Array(MAX_PAIRS),

    jointA: new Uint32Array(maxJoints),
    jointB: new Uint32Array(maxJoints),
    localAx: new Float32Array(maxJoints),
    localAy: new Float32Array(maxJoints),
    localBx: new Float32Array(maxJoints),
    localBy: new Float32Array(maxJoints),
    jointRest: new Float32Array(maxJoints),
    jointStiffness: new Float32Array(maxJoints),

    // Per-timestep cached joint anchor offsets (depend only on angle)
    jRax: new Float32Array(maxJoints),
    jRay: new Float32Array(maxJoints),
    jRbx: new Float32Array(maxJoints),
    jRby: new Float32Array(maxJoints),

    checkpoints: new Float32Array(maxCheckpoints * maxBodies * 6),
  };
}

let defaultWorkspace = null;

function buildPairsOpt(
  bodies,
  x,
  y,
  extentX,
  extentY,
  minX,
  maxX,
  order,
  sMinX,
  sMaxX,
  sY,
  sEy,
  pairA,
  pairB,
  counters,
) {
  for (let id = 0; id < bodies; id++) {
    const xi = x[id];
    const ex = extentX[id];
    minX[id] = f(xi - ex);
    maxX[id] = f(xi + ex);
  }
  for (let index = 1; index < bodies; index++) {
    const id = order[index];
    const key = minX[id];
    let at = index;
    while (at > 0) {
      const prior = order[at - 1];
      const priorKey = minX[prior];
      if (priorKey < key || (priorKey === key && prior < id)) break;
      order[at] = prior;
      at--;
    }
    order[at] = id;
  }
  for (let k = 0; k < bodies; k++) {
    const id = order[k];
    sMinX[k] = minX[id];
    sMaxX[k] = maxX[id];
    sY[k] = y[id];
    sEy[k] = extentY[id];
  }
  let count = 0;
  let bp = 0;
  for (let left = 0; left < bodies; left++) {
    const a = order[left];
    const aMaxX = sMaxX[left];
    const aY = sY[left];
    const aEy = sEy[left];
    let right = left + 1;
    for (; right < bodies; right++) {
      if (sMinX[right] > aMaxX) break;
      bp++;
      const dy = f(sY[right] - aY);
      if ((dy < 0 ? -dy : dy) <= f(aEy + sEy[right])) {
        if (count >= MAX_PAIRS) throw new Error("rotated manifold capacity exceeded");
        pairA[count] = a;
        pairB[count] = order[right];
        count++;
      }
    }
  }
  counters.broadphasePairs += bp;
  return count;
}

export function runRigidBodyOpt(fixture, override = {}, workspace = defaultWorkspace) {
  const view = new DataView(fixture.buffer, fixture.byteOffset, fixture.byteLength);
  const bodies = view.getUint32(12, true);
  const joints = view.getUint32(16, true);
  const timesteps = override.timesteps ?? view.getUint32(20, true);
  const velocityIterations = view.getUint32(24, true);
  const positionIterations = view.getUint32(28, true);
  const checkpointEvery = override.checkpointEvery ?? view.getUint32(32, true);
  const dt = view.getFloat32(40, true);
  const gravityY = view.getFloat32(44, true);
  const restitution = view.getFloat32(48, true);
  const friction = view.getFloat32(52, true);
  const linearDamping = view.getFloat32(60, true);
  const angularDamping = view.getFloat32(64, true);
  const torqueSteps = view.getUint32(68, true);

  const checkpointCount = Math.ceil(timesteps / checkpointEvery);
  const stateValues = bodies * 6;
  const totalCpLen = checkpointCount * stateValues;

  let ws = workspace;
  if (!ws || ws.maxBodies < bodies || ws.maxJoints < joints || ws.checkpoints.length < totalCpLen) {
    ws = createRigidBodyOptWorkspace(
      Math.max(500, bodies),
      Math.max(32, joints),
      Math.max(6, checkpointCount),
    );
    if (!workspace) defaultWorkspace = ws;
  }

  const {
    x, y, angle, vx, vy, omega, invMass, invInertia, halfX, halfY, torque,
    cosine, sine, extentX, extentY, groundRx, groundRy, hSelfU, hSelfV,
    minX, maxX, sMinX, sMaxX, sY, sEy, order, pairA, pairB,
    jointA, jointB, localAx, localAy, localBx, localBy, jointRest, jointStiffness,
    jRax, jRay, jRbx, jRby,
  } = ws;
  const checkpoints = ws.checkpoints.length === totalCpLen
    ? ws.checkpoints
    : ws.checkpoints.subarray(0, totalCpLen);

  for (let id = 0; id < bodies; id++) {
    const off = HEADER_BYTES + id * BODY_WORDS * 4;
    x[id] = view.getFloat32(off, true);
    y[id] = view.getFloat32(off + 4, true);
    angle[id] = view.getFloat32(off + 8, true);
    vx[id] = view.getFloat32(off + 12, true);
    vy[id] = view.getFloat32(off + 16, true);
    omega[id] = view.getFloat32(off + 20, true);
    invMass[id] = view.getFloat32(off + 24, true);
    invInertia[id] = view.getFloat32(off + 28, true);
    halfX[id] = view.getFloat32(off + 32, true);
    halfY[id] = view.getFloat32(off + 36, true);
    torque[id] = view.getFloat32(off + 40, true);
    order[id] = id;
  }

  const jointBase = HEADER_BYTES + bodies * BODY_WORDS * 4;
  for (let id = 0; id < joints; id++) {
    const off = jointBase + id * JOINT_BYTES;
    jointA[id] = view.getUint32(off, true);
    jointB[id] = view.getUint32(off + 4, true);
    localAx[id] = view.getFloat32(off + 8, true);
    localAy[id] = view.getFloat32(off + 12, true);
    localBx[id] = view.getFloat32(off + 16, true);
    localBy[id] = view.getFloat32(off + 20, true);
    jointRest[id] = view.getFloat32(off + 24, true);
    jointStiffness[id] = view.getFloat32(off + 28, true);
  }

  const counters = {
    timesteps: 0,
    broadphasePairs: 0,
    rotatedManifoldTests: 0,
    manifolds: 0,
    contactPoints: 0,
    normalImpulses: 0,
    frictionImpulses: 0,
    angularContactImpulses: 0,
    jointImpulses: 0,
    torqueApplications: 0,
    velocityIterations: 0,
    positionIterations: 0,
    stateValues: totalCpLen,
  };

  const gravDt = f(gravityY * dt);
  const negOnePlusRest = f(-(1 + restitution));
  let checkpoint = 0;

  for (let step = 0; step < timesteps; step++) {
    // Integrate velocities and positions, quantize, and update trig basis ONCE per timestep
    const applyTorque = step < torqueSteps;
    for (let id = 0; id < bodies; id++) {
      let vyi = f(vy[id] + gravDt);
      let om = omega[id];
      if (applyTorque && torque[id] !== 0) {
        om = f(om + f(f(torque[id] * invInertia[id]) * dt));
        counters.torqueApplications++;
      }
      let vxi = f(vx[id] * linearDamping);
      vyi = f(vyi * linearDamping);
      om = f(om * angularDamping);

      let xi = f(x[id] + f(vxi * dt));
      let yi = f(y[id] + f(vyi * dt));
      let ai = wrapAngle(f(angle[id] + f(om * dt)));

      xi = quantize(xi);
      yi = quantize(yi);
      ai = quantize(wrapAngle(ai));
      vxi = quantize(vxi);
      vyi = quantize(vyi);
      om = quantize(om);

      x[id] = xi;
      y[id] = yi;
      angle[id] = ai;
      vx[id] = vxi;
      vy[id] = vyi;
      omega[id] = om;

      // Hoisted updateBasis: angles do not change during velocity or position iterations
      const aw = wrapAngle(ai);
      const a2 = f(aw * aw);
      const c = f(1 + f(a2 * f(C1 + f(a2 * f(C2 + f(a2 * C3))))));
      const s = f(aw + f(f(aw * a2) * f(S1 + f(a2 * f(S2 + f(a2 * S3))))));
      cosine[id] = c;
      sine[id] = s;

      const ac = c < 0 ? -c : c;
      const as = s < 0 ? -s : s;
      const hx = halfX[id];
      const hy = halfY[id];
      extentX[id] = f(f(ac * hx) + f(as * hy));
      extentY[id] = f(f(as * hx) + f(ac * hy));

      const su = s > 0 ? f(-1) : f(1);
      const sv = c > 0 ? f(-1) : f(1);
      groundRx[id] = f(f(f(su * hx) * c) + f(f(sv * hy) * -s));
      groundRy[id] = f(f(f(su * hx) * s) + f(f(sv * hy) * c));

      const r2 = f(f(c * c) + f(s * s));
      hSelfU[id] = f(hx * r2);
      hSelfV[id] = f(hy * r2);
    }

    // Precompute rotated joint local anchors once per timestep (angle invariant)
    for (let j = 0; j < joints; j++) {
      const a = jointA[j], b = jointB[j];
      const ca = cosine[a], sa = sine[a];
      const cb = cosine[b], sb = sine[b];
      jRax[j] = f(f(localAx[j] * ca) + f(localAy[j] * -sa));
      jRay[j] = f(f(localAx[j] * sa) + f(localAy[j] * ca));
      jRbx[j] = f(f(localBx[j] * cb) + f(localBy[j] * -sb));
      jRby[j] = f(f(localBx[j] * sb) + f(localBy[j] * cb));
    }

    let pairCount = buildPairsOpt(
      bodies, x, y, extentX, extentY, minX, maxX, order,
      sMinX, sMaxX, sY, sEy, pairA, pairB, counters,
    );

    // ===== Velocity Iterations =====
    for (let iter = 0; iter < velocityIterations; iter++) {
      counters.velocityIterations++;

      // Ground velocity contacts
      for (let id = 0; id < bodies; id++) {
        const lowest = f(y[id] + groundRy[id]);
        if (lowest >= 0) continue;
        counters.manifolds++;
        counters.contactPoints++;

        const rxA = f(f(x[id] + groundRx[id]) - x[id]);
        const ryA = f(0 - y[id]);
        const vxA = f(vx[id] - f(omega[id] * ryA));
        const vyA = f(vy[id] + f(omega[id] * rxA));
        const imA = invMass[id];
        const iiA = invInertia[id];
        // nx = 0, ny = -1 -> rnA = cross(rxA, ryA, 0, -1) = -rxA
        const rnA = f(f(rxA * -1) - f(ryA * 0));
        const denom = f(imA + f(f(rnA * rnA) * iiA));
        const normalVel = f(f(f(0 - vxA) * 0) + f(f(0 - vyA) * -1));
        if (normalVel >= 0 || denom <= 0) continue;

        const imp = f(f(negOnePlusRest * normalVel) / denom);
        const ix = f(imp * 0);
        const iy = f(imp * -1);
        vx[id] = f(vx[id] - f(ix * imA));
        vy[id] = f(vy[id] - f(iy * imA));
        omega[id] = f(omega[id] - f(f(rnA * imp) * iiA));
        counters.normalImpulses++;
        if (rnA !== 0) counters.angularContactImpulses++;

        // tx = 1, ty = 0 -> rtA = cross(rxA, ryA, 1, 0) = -ryA
        const rtA = f(f(rxA * 0) - f(ryA * 1));
        const tDenom = f(imA + f(f(rtA * rtA) * iiA));
        const tVel = f(f(f(0 - vxA) * 1) + f(f(0 - vyA) * 0));
        const fLim = f(friction * imp);
        let tImp = f(-tVel / tDenom);
        if (tImp < -fLim) tImp = -fLim;
        else if (tImp > fLim) tImp = fLim;
        const fx = f(tImp * 1);
        const fy = f(tImp * 0);
        vx[id] = f(vx[id] - f(fx * imA));
        vy[id] = f(vy[id] - f(fy * imA));
        omega[id] = f(omega[id] - f(f(rtA * tImp) * iiA));
        counters.frictionImpulses++;
      }

      // Pairwise SAT + velocity contacts
      for (let pair = 0; pair < pairCount; pair++) {
        counters.rotatedManifoldTests++;
        const a = pairA[pair];
        const b = pairB[pair];
        const dx = f(x[b] - x[a]);
        const dy = f(y[b] - y[a]);
        const ca = cosine[a], sa = sine[a];
        const cb = cosine[b], sb = sine[b];
        const hxa = halfX[a], hya = halfY[a];
        const hxb = halfX[b], hyb = halfY[b];

        const ccSsRaw = f(f(ca * cb) + f(sa * sb));
        const ccSs = ccSsRaw < 0 ? -ccSsRaw : ccSsRaw;
        const scCsRaw = f(f(ca * -sb) + f(sa * cb));
        const scCs = scCsRaw < 0 ? -scCsRaw : scCsRaw;

        // Axis 0: (ca, sa)
        const d0 = f(f(dx * ca) + f(dy * sa));
        const r0 = f(hSelfU[a] + f(f(hxb * ccSs) + f(hyb * scCs)));
        const ov0 = f(r0 - (d0 < 0 ? -d0 : d0));
        if (ov0 <= 0) continue;

        // Axis 1: (-sa, ca)
        const d1 = f(f(dx * -sa) + f(dy * ca));
        const r1 = f(hSelfV[a] + f(f(hxb * scCs) + f(hyb * ccSs)));
        const ov1 = f(r1 - (d1 < 0 ? -d1 : d1));
        if (ov1 <= 0) continue;

        // Axis 2: (cb, sb)
        const d2 = f(f(dx * cb) + f(dy * sb));
        const r2 = f(f(f(hxa * ccSs) + f(hya * scCs)) + hSelfU[b]);
        const ov2 = f(r2 - (d2 < 0 ? -d2 : d2));
        if (ov2 <= 0) continue;

        // Axis 3: (-sb, cb)
        const d3 = f(f(dx * -sb) + f(dy * cb));
        const r3 = f(f(f(hxa * scCs) + f(hya * ccSs)) + hSelfV[b]);
        const ov3 = f(r3 - (d3 < 0 ? -d3 : d3));
        if (ov3 <= 0) continue;

        counters.manifolds++;
        counters.contactPoints++;

        let minimum = ov0, axB = ca, ayB = sa, dB = d0;
        if (ov1 < minimum) { minimum = ov1; axB = -sa; ayB = ca; dB = d1; }
        if (ov2 < minimum) { minimum = ov2; axB = cb; ayB = sb; dB = d2; }
        if (ov3 < minimum) { minimum = ov3; axB = -sb; ayB = cb; dB = d3; }
        const sgn = dB < 0 ? f(-1) : f(1);
        const nx = f(axB * sgn);
        const ny = f(ayB * sgn);

        const sAu = f(f(nx * ca) + f(ny * sa)) < 0 ? f(-1) : f(1);
        const sAv = f(f(nx * -sa) + f(ny * ca)) < 0 ? f(-1) : f(1);
        const sBu = f(f(-nx * cb) + f(-ny * sb)) < 0 ? f(-1) : f(1);
        const sBv = f(f(-nx * -sb) + f(-ny * cb)) < 0 ? f(-1) : f(1);

        const sax = f(x[a] + f(f(f(sAu * hxa) * ca) + f(f(sAv * hya) * -sa)));
        const say = f(y[a] + f(f(f(sAu * hxa) * sa) + f(f(sAv * hya) * ca)));
        const sbx = f(x[b] + f(f(f(sBu * hxb) * cb) + f(f(sBv * hyb) * -sb)));
        const sby = f(y[b] + f(f(f(sBu * hxb) * sb) + f(f(sBv * hyb) * cb)));
        const cx = f(f(sax + sbx) * F_HALF);
        const cy = f(f(say + sby) * F_HALF);

        const rxA = f(cx - x[a]), ryA = f(cy - y[a]);
        const rxB = f(cx - x[b]), ryB = f(cy - y[b]);
        const vxA = f(vx[a] - f(omega[a] * ryA)), vyA = f(vy[a] + f(omega[a] * rxA));
        const vxB = f(vx[b] - f(omega[b] * ryB)), vyB = f(vy[b] + f(omega[b] * rxB));
        const imA = invMass[a], imB = invMass[b];
        const iiA = invInertia[a], iiB = invInertia[b];
        const invSum = f(imA + imB);
        const rnA = f(f(rxA * ny) - f(ryA * nx));
        const rnB = f(f(rxB * ny) - f(ryB * nx));
        const denom = f(f(invSum + f(f(rnA * rnA) * iiA)) + f(f(rnB * rnB) * iiB));
        const relX = f(vxB - vxA), relY = f(vyB - vyA);
        const normalVel = f(f(relX * nx) + f(relY * ny));
        if (normalVel >= 0 || denom <= 0) continue;

        const imp = f(f(negOnePlusRest * normalVel) / denom);
        const ix = f(imp * nx), iy = f(imp * ny);
        vx[a] = f(vx[a] - f(ix * imA));
        vy[a] = f(vy[a] - f(iy * imA));
        omega[a] = f(omega[a] - f(f(rnA * imp) * iiA));
        vx[b] = f(vx[b] + f(ix * imB));
        vy[b] = f(vy[b] + f(iy * imB));
        omega[b] = f(omega[b] + f(f(rnB * imp) * iiB));
        counters.normalImpulses++;
        if (rnA !== 0) counters.angularContactImpulses++;
        if (rnB !== 0) counters.angularContactImpulses++;

        const tx = -ny, ty = nx;
        const rtA = f(f(rxA * ty) - f(ryA * tx));
        const rtB = f(f(rxB * ty) - f(ryB * tx));
        const tDenom = f(f(invSum + f(f(rtA * rtA) * iiA)) + f(f(rtB * rtB) * iiB));
        const tVel = f(f(relX * tx) + f(relY * ty));
        const fLim = f(friction * imp);
        let tImp = f(-tVel / tDenom);
        if (tImp < -fLim) tImp = -fLim;
        else if (tImp > fLim) tImp = fLim;
        const fx = f(tImp * tx), fy = f(tImp * ty);
        vx[a] = f(vx[a] - f(fx * imA));
        vy[a] = f(vy[a] - f(fy * imA));
        omega[a] = f(omega[a] - f(f(rtA * tImp) * iiA));
        vx[b] = f(vx[b] + f(fx * imB));
        vy[b] = f(vy[b] + f(fy * imB));
        omega[b] = f(omega[b] + f(f(rtB * tImp) * iiB));
        counters.frictionImpulses++;
      }

      // Joint velocity constraints (using precomputed rotated anchors)
      for (let j = 0; j < joints; j++) {
        const a = jointA[j], b = jointB[j];
        const rax = jRax[j], ray = jRay[j], rbx = jRbx[j], rby = jRby[j];
        const dx = f(f(x[b] + rbx) - f(x[a] + rax));
        const dy = f(f(y[b] + rby) - f(y[a] + ray));
        const len = f(Math.sqrt(f(f(dx * dx) + f(dy * dy))));
        const nx = len > F_EPS ? f(dx / len) : f(1);
        const ny = len > F_EPS ? f(dy / len) : f(0);

        const vaX = f(vx[a] - f(omega[a] * ray)), vaY = f(vy[a] + f(omega[a] * rax));
        const vbX = f(vx[b] - f(omega[b] * rby)), vbY = f(vy[b] + f(omega[b] * rbx));
        const rnA = f(f(rax * ny) - f(ray * nx));
        const rnB = f(f(rbx * ny) - f(rby * nx));
        const imA = invMass[a], imB = invMass[b];
        const iiA = invInertia[a], iiB = invInertia[b];
        const denom = f(f(imA + imB) + f(f(f(rnA * rnA) * iiA) + f(f(rnB * rnB) * iiB)));
        if (denom <= 0) continue;
        const rel = f(f(f(vbX - vaX) * nx) + f(f(vbY - vaY) * ny));
        const imp = f(-rel / denom);
        const ix = f(imp * nx), iy = f(imp * ny);
        vx[a] = f(vx[a] - f(ix * imA));
        vy[a] = f(vy[a] - f(iy * imA));
        omega[a] = f(omega[a] - f(f(rnA * imp) * iiA));
        vx[b] = f(vx[b] + f(ix * imB));
        vy[b] = f(vy[b] + f(iy * imB));
        omega[b] = f(omega[b] + f(f(rnB * imp) * iiB));
        counters.jointImpulses++;
      }

      // Only vx, vy, omega changed during velocity iteration
      for (let id = 0; id < bodies; id++) {
        vx[id] = quantize(vx[id]);
        vy[id] = quantize(vy[id]);
        omega[id] = quantize(omega[id]);
      }
    }

    // Position iterations run quantizeState on all fields in Track A; since
    // quantize(-0) normalizes -0 -> +0 (via -0 < 0 being false -> floor(0.5) = +0),
    // normalize -0 -> +0 on angle/vx/vy/omega once before position iterations.
    if (positionIterations > 0) {
      for (let id = 0; id < bodies; id++) {
        angle[id] = angle[id] + 0;
        vx[id] = vx[id] + 0;
        vy[id] = vy[id] + 0;
        omega[id] = omega[id] + 0;
      }
    }

    // ===== Position Iterations =====
    for (let iter = 0; iter < positionIterations; iter++) {
      counters.positionIterations++;
      pairCount = buildPairsOpt(
        bodies, x, y, extentX, extentY, minX, maxX, order,
        sMinX, sMaxX, sY, sEy, pairA, pairB, counters,
      );

      // Ground position pass 1
      for (let id = 0; id < bodies; id++) {
        const lowest = f(y[id] + groundRy[id]);
        if (lowest >= 0) continue;
        counters.manifolds++;
        counters.contactPoints++;
        const depth = -lowest - 0.001;
        if (depth <= 0) continue;
        const imA = invMass[id];
        if (imA <= 0) continue;
        // nx = 0, ny = -1 -> ix = 0, iy = -imp -> y[id] = f(y[id] - f(iy * imA))
        const imp = f(f(depth) / imA);
        const iy = f(imp * -1);
        y[id] = f(y[id] - f(iy * imA));
      }

      // Pairwise SAT + position correction (skips support point cx/cy calculation!)
      for (let pair = 0; pair < pairCount; pair++) {
        counters.rotatedManifoldTests++;
        const a = pairA[pair];
        const b = pairB[pair];
        const dx = f(x[b] - x[a]);
        const dy = f(y[b] - y[a]);
        const ca = cosine[a], sa = sine[a];
        const cb = cosine[b], sb = sine[b];
        const hxa = halfX[a], hya = halfY[a];
        const hxb = halfX[b], hyb = halfY[b];

        const ccSsRaw = f(f(ca * cb) + f(sa * sb));
        const ccSs = ccSsRaw < 0 ? -ccSsRaw : ccSsRaw;
        const scCsRaw = f(f(ca * -sb) + f(sa * cb));
        const scCs = scCsRaw < 0 ? -scCsRaw : scCsRaw;

        const d0 = f(f(dx * ca) + f(dy * sa));
        const r0 = f(hSelfU[a] + f(f(hxb * ccSs) + f(hyb * scCs)));
        const ov0 = f(r0 - (d0 < 0 ? -d0 : d0));
        if (ov0 <= 0) continue;

        const d1 = f(f(dx * -sa) + f(dy * ca));
        const r1 = f(hSelfV[a] + f(f(hxb * scCs) + f(hyb * ccSs)));
        const ov1 = f(r1 - (d1 < 0 ? -d1 : d1));
        if (ov1 <= 0) continue;

        const d2 = f(f(dx * cb) + f(dy * sb));
        const r2 = f(f(f(hxa * ccSs) + f(hya * scCs)) + hSelfU[b]);
        const ov2 = f(r2 - (d2 < 0 ? -d2 : d2));
        if (ov2 <= 0) continue;

        const d3 = f(f(dx * -sb) + f(dy * cb));
        const r3 = f(f(f(hxa * scCs) + f(hya * ccSs)) + hSelfV[b]);
        const ov3 = f(r3 - (d3 < 0 ? -d3 : d3));
        if (ov3 <= 0) continue;

        counters.manifolds++;
        counters.contactPoints++;

        let minimum = ov0, axB = ca, ayB = sa, dB = d0;
        if (ov1 < minimum) { minimum = ov1; axB = -sa; ayB = ca; dB = d1; }
        if (ov2 < minimum) { minimum = ov2; axB = cb; ayB = sb; dB = d2; }
        if (ov3 < minimum) { minimum = ov3; axB = -sb; ayB = cb; dB = d3; }

        const depth = minimum - 0.001;
        if (depth <= 0) continue;
        const imA = invMass[a], imB = invMass[b];
        const denom = f(imA + imB);
        if (denom <= 0) continue;

        const sgn = dB < 0 ? f(-1) : f(1);
        const nx = f(axB * sgn);
        const ny = f(ayB * sgn);
        const clampedDepth = depth < 0.05 ? f(depth) : F_MAX_CORR;
        const imp = f(clampedDepth / denom);
        const ix = f(imp * nx), iy = f(imp * ny);
        x[a] = f(x[a] - f(ix * imA));
        y[a] = f(y[a] - f(iy * imA));
        x[b] = f(x[b] + f(ix * imB));
        y[b] = f(y[b] + f(iy * imB));
      }

      // Joint position constraints
      for (let j = 0; j < joints; j++) {
        const a = jointA[j], b = jointB[j];
        const dx = f(f(x[b] + jRbx[j]) - f(x[a] + jRax[j]));
        const dy = f(f(y[b] + jRby[j]) - f(y[a] + jRay[j]));
        const len = f(Math.sqrt(f(f(dx * dx) + f(dy * dy))));
        const imA = invMass[a], imB = invMass[b];
        const denom = f(imA + imB);
        if (denom <= 0) continue;
        const nx = len > F_EPS ? f(dx / len) : f(1);
        const ny = len > F_EPS ? f(dy / len) : f(0);
        let err = f(len - jointRest[j]);
        if (err < F_NEG_MAX_CORR) err = F_NEG_MAX_CORR;
        else if (err > F_MAX_CORR) err = F_MAX_CORR;
        const imp = f(f(err * jointStiffness[j]) / denom);
        const ix = f(imp * nx), iy = f(imp * ny);
        x[a] = f(x[a] + f(ix * imA));
        y[a] = f(y[a] + f(iy * imA));
        x[b] = f(x[b] - f(ix * imB));
        y[b] = f(y[b] - f(iy * imB));
        counters.jointImpulses++;
      }

      // Ground position pass 2
      for (let id = 0; id < bodies; id++) {
        const lowest = f(y[id] + groundRy[id]);
        if (lowest >= 0) continue;
        counters.manifolds++;
        counters.contactPoints++;
        const depth = -lowest - 0.001;
        if (depth <= 0) continue;
        const imA = invMass[id];
        if (imA <= 0) continue;
        const imp = f(f(depth) / imA);
        const iy = f(imp * -1);
        y[id] = f(y[id] - f(iy * imA));
      }

      // Only x, y changed during position iteration
      for (let id = 0; id < bodies; id++) {
        x[id] = quantize(x[id]);
        y[id] = quantize(y[id]);
      }
    }

    counters.timesteps++;
    if ((step + 1) % checkpointEvery === 0 || step + 1 === timesteps) {
      let at = checkpoint++ * stateValues;
      for (let id = 0; id < bodies; id++) {
        checkpoints[at] = x[id];
        checkpoints[at + 1] = y[id];
        checkpoints[at + 2] = angle[id];
        checkpoints[at + 3] = vx[id];
        checkpoints[at + 4] = vy[id];
        checkpoints[at + 5] = omega[id];
        at += 6;
      }
    }
  }

  return { checkpoints, counters };
}
