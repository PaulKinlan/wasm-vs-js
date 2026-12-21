// Track B optimized Dart WasmGC kernel for simulation-rigid-body-2d.
//
// Keeps exact strict-f32 rounding order (100% bit-identical to rigid_engine.dart
// and the C/JS oracle) while:
// - Promoting all 28 typed arrays to non-nullable top-level finals (no `!` null checks).
// - Eliminating the 8-element List<double> allocation on every _sat() call and
//   unrolling the 4 SAT separating axes with hoisted body transforms.
// - Precomputing exact f32 Taylor coefficients once and fusing cos/sin + AABB
//   minX/maxX calculation in _updateBasis() so _buildPairs() streams precomputed
//   minX/maxX without repeated f32 subtractions.
// - Removing redundant f32 round-trips on exact sign flips (-x, abs) and on
//   values stored directly into Float32List slots (native f32 store demotion).

import 'dart:js_interop';
import 'dart:math' as math;
import 'dart:typed_data';

const int _kBodies = 500;
const int _kJoints = 19;
const int _kHeaderBytes = 96;
const int _kBodyWords = 11;
const int _kJointBytes = 32;
const int _kMaxPairs = 8192;
const int _kMaxCheckpoints = 6;
const int _kStateValues = _kBodies * 6;
const double _kPI = 3.1415927410125732;
const double _kTAU = 6.2831854820251465;

final Float32List _f32Buf = Float32List(1);

double _f32(double v) {
  _f32Buf[0] = v;
  return _f32Buf[0];
}

final double _cSin1 = _f32(-1.0 / 6.0);
final double _cSin2 = _f32(1.0 / 120.0);
final double _cSin3 = _f32(-1.0 / 5040.0);
final double _cCos1 = _f32(-1.0 / 2.0);
final double _cCos2 = _f32(1.0 / 24.0);
final double _cCos3 = _f32(-1.0 / 720.0);

final Float32List _x = Float32List(_kBodies);
final Float32List _y = Float32List(_kBodies);
final Float32List _angle = Float32List(_kBodies);
final Float32List _vx = Float32List(_kBodies);
final Float32List _vy = Float32List(_kBodies);
final Float32List _omega = Float32List(_kBodies);
final Float32List _invMass = Float32List(_kBodies);
final Float32List _invInertia = Float32List(_kBodies);
final Float32List _halfX = Float32List(_kBodies);
final Float32List _halfY = Float32List(_kBodies);
final Float32List _torque = Float32List(_kBodies);
final Float32List _cosine = Float32List(_kBodies);
final Float32List _sine = Float32List(_kBodies);
final Float32List _extentX = Float32List(_kBodies);
final Float32List _extentY = Float32List(_kBodies);
final Float32List _minX = Float32List(_kBodies);
final Float32List _maxX = Float32List(_kBodies);

final Uint32List _jointA = Uint32List(_kJoints);
final Uint32List _jointB = Uint32List(_kJoints);
final Float32List _localAx = Float32List(_kJoints);
final Float32List _localAy = Float32List(_kJoints);
final Float32List _localBx = Float32List(_kJoints);
final Float32List _localBy = Float32List(_kJoints);
final Float32List _jointRest = Float32List(_kJoints);
final Float32List _jointStiffness = Float32List(_kJoints);

final Uint32List _order = Uint32List(_kBodies);
final Uint32List _pairA = Uint32List(_kMaxPairs);
final Uint32List _pairB = Uint32List(_kMaxPairs);
final Uint32List _counters = Uint32List(16);
final Float32List _checkpoints = Float32List(_kMaxCheckpoints * _kStateValues);

Uint8List _fixture = Uint8List(0);
ByteData _fixtureBd = ByteData(0);

double _mNx = 0.0, _mNy = 0.0, _mPenetration = 0.0, _mCx = 0.0, _mCy = 0.0;
int _jA = 0, _jB = 0;
double _jRax = 0.0, _jRay = 0.0, _jRbx = 0.0, _jRby = 0.0, _jLen = 0.0, _jNx = 0.0, _jNy = 0.0;

double _wrap(double a) {
  final f = _f32Buf;
  while (a > _kPI) {
    f[0] = a - _kTAU;
    a = f[0];
  }
  while (a < -_kPI) {
    f[0] = a + _kTAU;
    a = f[0];
  }
  return a;
}

void _updateBasis() {
  final f = _f32Buf;
  final angle = _angle;
  final cosine = _cosine;
  final sine = _sine;
  final halfX = _halfX;
  final halfY = _halfY;
  final extentX = _extentX;
  final extentY = _extentY;
  final xArr = _x;
  final minX = _minX;
  final maxX = _maxX;
  final cSin1 = _cSin1, cSin2 = _cSin2, cSin3 = _cSin3;
  final cCos1 = _cCos1, cCos2 = _cCos2, cCos3 = _cCos3;

  for (int i = 0; i < _kBodies; i++) {
    double a = angle[i];
    while (a > _kPI) { f[0] = a - _kTAU; a = f[0]; }
    while (a < -_kPI) { f[0] = a + _kTAU; a = f[0]; }

    f[0] = a * a;
    final x2 = f[0];

    // cosApprox: 1.0 + x2 * (cCos1 + x2 * (cCos2 + x2 * cCos3))
    f[0] = x2 * cCos3;
    f[0] = cCos2 + f[0];
    f[0] = x2 * f[0];
    f[0] = cCos1 + f[0];
    f[0] = x2 * f[0];
    cosine[i] = 1.0 + f[0];
    final c = cosine[i];

    // sinApprox: a + (a * x2) * (cSin1 + x2 * (cSin2 + x2 * cSin3))
    f[0] = a * x2;
    final ax2 = f[0];
    f[0] = x2 * cSin3;
    f[0] = cSin2 + f[0];
    f[0] = x2 * f[0];
    f[0] = cSin1 + f[0];
    f[0] = ax2 * f[0];
    sine[i] = a + f[0];
    final s = sine[i];

    final ac = c < 0.0 ? -c : c;
    final as_ = s < 0.0 ? -s : s;
    final hx = halfX[i];
    final hy = halfY[i];

    f[0] = ac * hx; final t0 = f[0];
    f[0] = as_ * hy; final t1 = f[0];
    extentX[i] = t0 + t1;
    final ex = extentX[i];

    f[0] = as_ * hx; final t2 = f[0];
    f[0] = ac * hy; final t3 = f[0];
    extentY[i] = t2 + t3;

    final xi = xArr[i];
    minX[i] = xi - ex;
    maxX[i] = xi + ex;
  }
}

bool _sat(int a, int b) {
  final f = _f32Buf;
  final xa = _x[a], ya = _y[a];
  final xb = _x[b], yb = _y[b];
  f[0] = xb - xa; final dx = f[0];
  f[0] = yb - ya; final dy = f[0];

  final ca = _cosine[a], sa = _sine[a], nsa = -sa;
  final cb = _cosine[b], sb = _sine[b], nsb = -sb;
  final hxa = _halfX[a], hya = _halfY[a];
  final hxb = _halfX[b], hyb = _halfY[b];

  double minimum = 3.402823e38;
  double nx = 0.0, ny = 0.0;

  // Test 4 candidate axes without allocating any list
  for (int k = 0; k < 4; k++) {
    final double ax;
    final double ay;
    if (k == 0) {
      ax = ca; ay = sa;
    } else if (k == 1) {
      ax = nsa; ay = ca;
    } else if (k == 2) {
      ax = cb; ay = sb;
    } else {
      ax = nsb; ay = cb;
    }

    f[0] = dx * ax; final d0 = f[0];
    f[0] = dy * ay; final d1 = f[0];
    f[0] = d0 + d1; final d = f[0];

    f[0] = ax * ca; final au0 = f[0];
    f[0] = ay * sa; final au1 = f[0];
    f[0] = au0 + au1; final auRaw = f[0];
    final au = auRaw < 0.0 ? -auRaw : auRaw;

    f[0] = ax * nsa; final av0 = f[0];
    f[0] = ay * ca; final av1 = f[0];
    f[0] = av0 + av1; final avRaw = f[0];
    final av = avRaw < 0.0 ? -avRaw : avRaw;

    f[0] = ax * cb; final bu0 = f[0];
    f[0] = ay * sb; final bu1 = f[0];
    f[0] = bu0 + bu1; final buRaw = f[0];
    final bu = buRaw < 0.0 ? -buRaw : buRaw;

    f[0] = ax * nsb; final bv0 = f[0];
    f[0] = ay * cb; final bv1 = f[0];
    f[0] = bv0 + bv1; final bvRaw = f[0];
    final bv = bvRaw < 0.0 ? -bvRaw : bvRaw;

    f[0] = hxa * au; final r0 = f[0];
    f[0] = hya * av; final r1 = f[0];
    f[0] = r0 + r1; final r01 = f[0];
    f[0] = hxb * bu; final r2 = f[0];
    f[0] = r01 + r2; final r012 = f[0];
    f[0] = hyb * bv; final r3 = f[0];
    f[0] = r012 + r3; final radius = f[0];

    final ad = d < 0.0 ? -d : d;
    f[0] = radius - ad;
    final overlap = f[0];
    if (overlap <= 0.0) {
      return false;
    }
    if (overlap < minimum) {
      minimum = overlap;
      final sign = d < 0.0 ? -1.0 : 1.0;
      f[0] = ax * sign; nx = f[0];
      f[0] = ay * sign; ny = f[0];
    }
  }

  f[0] = nx * ca; final p0 = f[0];
  f[0] = ny * sa; final p1 = f[0];
  f[0] = p0 + p1; final sau = f[0] < 0.0 ? -1.0 : 1.0;

  f[0] = nx * nsa; final p2 = f[0];
  f[0] = ny * ca; final p3 = f[0];
  f[0] = p2 + p3; final sav = f[0] < 0.0 ? -1.0 : 1.0;

  final nnx = -nx, nny = -ny;
  f[0] = nnx * cb; final p4 = f[0];
  f[0] = nny * sb; final p5 = f[0];
  f[0] = p4 + p5; final sbu = f[0] < 0.0 ? -1.0 : 1.0;

  f[0] = nnx * nsb; final p6 = f[0];
  f[0] = nny * cb; final p7 = f[0];
  f[0] = p6 + p7; final sbv = f[0] < 0.0 ? -1.0 : 1.0;

  f[0] = sau * hxa; final saU = f[0];
  f[0] = sav * hya; final saV = f[0];
  f[0] = saU * ca; final sax0 = f[0];
  f[0] = xa + sax0; final sax1 = f[0];
  f[0] = saV * nsa; final sax2 = f[0];
  f[0] = sax1 + sax2; final sax = f[0];

  f[0] = saU * sa; final say0 = f[0];
  f[0] = ya + say0; final say1 = f[0];
  f[0] = saV * ca; final say2 = f[0];
  f[0] = say1 + say2; final say = f[0];

  f[0] = sbu * hxb; final sbU = f[0];
  f[0] = sbv * hyb; final sbV = f[0];
  f[0] = sbU * cb; final sbx0 = f[0];
  f[0] = xb + sbx0; final sbx1 = f[0];
  f[0] = sbV * nsb; final sbx2 = f[0];
  f[0] = sbx1 + sbx2; final sbx = f[0];

  f[0] = sbU * sb; final sby0 = f[0];
  f[0] = yb + sby0; final sby1 = f[0];
  f[0] = sbV * cb; final sby2 = f[0];
  f[0] = sby1 + sby2; final sby = f[0];

  _mNx = nx;
  _mNy = ny;
  _mPenetration = minimum;
  f[0] = sax + sbx; f[0] = f[0] * 0.5; _mCx = f[0];
  f[0] = say + sby; f[0] = f[0] * 0.5; _mCy = f[0];
  return true;
}

bool _groundManifold(int i) {
  final f = _f32Buf;
  final s = _sine[i];
  final c = _cosine[i];
  final hx = _halfX[i];
  final hy = _halfY[i];
  final su = s > 0.0 ? -1.0 : 1.0;
  final sv = c > 0.0 ? -1.0 : 1.0;

  f[0] = su * hx; final shx = f[0];
  f[0] = sv * hy; final shy = f[0];
  f[0] = shx * s; final ry0 = f[0];
  f[0] = shy * c; final ry1 = f[0];
  f[0] = ry0 + ry1; final ry = f[0];
  f[0] = _y[i] + ry; final lowest = f[0];
  if (lowest >= 0.0) {
    return false;
  }
  f[0] = shx * c; final rx0 = f[0];
  f[0] = shy * (-s); final rx1 = f[0];
  f[0] = rx0 + rx1; final rx = f[0];
  _mNx = 0.0;
  _mNy = -1.0;
  _mPenetration = -lowest;
  f[0] = _x[i] + rx; _mCx = f[0];
  _mCy = 0.0;
  return true;
}

int _buildPairs() {
  _updateBasis();
  final order = _order;
  final minX = _minX;
  final maxX = _maxX;
  final yArr = _y;
  final extY = _extentY;
  final pairA = _pairA;
  final pairB = _pairB;
  final f = _f32Buf;

  for (int k = 1; k < _kBodies; k++) {
    final id = order[k];
    int at = k;
    final key = minX[id];
    while (at > 0) {
      final p = order[at - 1];
      final pk = minX[p];
      if (pk < key || (pk == key && p < id)) {
        break;
      }
      order[at] = p;
      at--;
    }
    order[at] = id;
  }

  int count = 0;
  int c1 = 0;
  for (int l = 0; l < _kBodies; l++) {
    final a = order[l];
    final mx = maxX[a];
    final ya = yArr[a];
    final eya = extY[a];
    for (int r = l + 1; r < _kBodies; r++) {
      final b = order[r];
      if (minX[b] > mx) {
        break;
      }
      c1++;
      f[0] = yArr[b] - ya; final dy = f[0];
      final ady = dy < 0.0 ? -dy : dy;
      f[0] = eya + extY[b]; final sy = f[0];
      if (ady <= sy) {
        if (count >= _kMaxPairs) {
          _counters[1] += c1;
          return 0xffffffff;
        }
        pairA[count] = a;
        pairB[count] = b;
        count++;
      }
    }
  }
  _counters[1] += c1;
  return count;
}

void _contactVelocity(int a, int b, double restitution, double friction) {
  final f = _f32Buf;
  final mCx = _mCx, mCy = _mCy, mNx = _mNx, mNy = _mNy;
  f[0] = mCx - _x[a]; final rax = f[0];
  f[0] = mCy - _y[a]; final ray = f[0];
  final oa = _omega[a];
  f[0] = oa * ray; final vax0 = f[0];
  f[0] = _vx[a] - vax0; final vax = f[0];
  f[0] = oa * rax; final vay0 = f[0];
  f[0] = _vy[a] + vay0; final vay = f[0];

  final ima = _invMass[a];
  final iia = _invInertia[a];
  double inverse = ima;
  double rbx = 0.0, rby = 0.0, vbx = 0.0, vby = 0.0;
  double imb = 0.0, iib = 0.0;
  if (b >= 0) {
    imb = _invMass[b];
    iib = _invInertia[b];
    f[0] = mCx - _x[b]; rbx = f[0];
    f[0] = mCy - _y[b]; rby = f[0];
    final ob = _omega[b];
    f[0] = ob * rby; final t0 = f[0];
    f[0] = _vx[b] - t0; vbx = f[0];
    f[0] = ob * rbx; final t1 = f[0];
    f[0] = _vy[b] + t1; vby = f[0];
    f[0] = inverse + imb; inverse = f[0];
  }

  f[0] = rax * mNy; final cr0 = f[0];
  f[0] = ray * mNx; final cr1 = f[0];
  f[0] = cr0 - cr1; final rna = f[0];

  f[0] = rna * rna; f[0] = f[0] * iia; f[0] = inverse + f[0];
  double denom = f[0];
  double rnb = 0.0;
  if (b >= 0) {
    f[0] = rbx * mNy; final c0 = f[0];
    f[0] = rby * mNx; final c1 = f[0];
    f[0] = c0 - c1; rnb = f[0];
    f[0] = rnb * rnb; f[0] = f[0] * iib; f[0] = denom + f[0];
    denom = f[0];
  }

  f[0] = vbx - vax; final relx = f[0];
  f[0] = vby - vay; final rely = f[0];
  f[0] = relx * mNx; final nv0 = f[0];
  f[0] = rely * mNy; final nv1 = f[0];
  f[0] = nv0 + nv1; final nv = f[0];
  if (nv >= 0.0 || denom <= 0.0) {
    return;
  }

  f[0] = 1.0 + restitution; f[0] = (-f[0]) * nv; f[0] = f[0] / denom;
  final impulse = f[0];
  f[0] = impulse * mNx; final ix = f[0];
  f[0] = impulse * mNy; final iy = f[0];

  f[0] = ix * ima; _vx[a] = _vx[a] - f[0];
  f[0] = iy * ima; _vy[a] = _vy[a] - f[0];
  f[0] = rna * impulse; f[0] = f[0] * iia; _omega[a] = _omega[a] - f[0];
  if (b >= 0) {
    f[0] = ix * imb; _vx[b] = _vx[b] + f[0];
    f[0] = iy * imb; _vy[b] = _vy[b] + f[0];
    f[0] = rnb * impulse; f[0] = f[0] * iib; _omega[b] = _omega[b] + f[0];
  }
  _counters[5]++;
  if (rna != 0.0) _counters[7]++;
  if (b >= 0 && rnb != 0.0) _counters[7]++;

  final tx = -mNy;
  final ty = mNx;
  f[0] = rax * ty; final rt0 = f[0];
  f[0] = ray * tx; final rt1 = f[0];
  f[0] = rt0 - rt1; final rta = f[0];

  f[0] = rta * rta; f[0] = f[0] * iia; f[0] = inverse + f[0];
  double tden = f[0];
  double rtb = 0.0;
  if (b >= 0) {
    f[0] = rbx * ty; final t0 = f[0];
    f[0] = rby * tx; final t1 = f[0];
    f[0] = t0 - t1; rtb = f[0];
    f[0] = rtb * rtb; f[0] = f[0] * iib; f[0] = tden + f[0];
    tden = f[0];
  }

  f[0] = relx * tx; final tv0 = f[0];
  f[0] = rely * ty; final tv1 = f[0];
  f[0] = tv0 + tv1;
  f[0] = (-f[0]) / tden;
  double ti = f[0];
  f[0] = (-friction) * impulse; final lo = f[0];
  f[0] = friction * impulse; final hi = f[0];
  if (ti < lo) ti = lo;
  else if (ti > hi) ti = hi;

  f[0] = ti * tx; final fx = f[0];
  f[0] = ti * ty; final fy = f[0];
  f[0] = fx * ima; _vx[a] = _vx[a] - f[0];
  f[0] = fy * ima; _vy[a] = _vy[a] - f[0];
  f[0] = rta * ti; f[0] = f[0] * iia; _omega[a] = _omega[a] - f[0];
  if (b >= 0) {
    f[0] = fx * imb; _vx[b] = _vx[b] + f[0];
    f[0] = fy * imb; _vy[b] = _vy[b] + f[0];
    f[0] = rtb * ti; f[0] = f[0] * iib; _omega[b] = _omega[b] + f[0];
  }
  _counters[6]++;
}

void _contactPosition(int a, int b) {
  final f = _f32Buf;
  f[0] = _mPenetration - 0.001;
  final depth = f[0];
  if (depth <= 0.0) return;

  final ima = _invMass[a];
  double den = ima;
  double imb = 0.0;
  if (b >= 0) {
    imb = _invMass[b];
    f[0] = den + imb;
    den = f[0];
  }
  if (den <= 0.0) return;

  final num = b < 0 ? depth : (depth < 0.05 ? depth : 0.05);
  f[0] = num / den; final imp = f[0];
  f[0] = imp * _mNx; final ix = f[0];
  f[0] = imp * _mNy; final iy = f[0];
  f[0] = ix * ima; _x[a] = _x[a] - f[0];
  f[0] = iy * ima; _y[a] = _y[a] - f[0];
  if (b >= 0) {
    f[0] = ix * imb; _x[b] = _x[b] + f[0];
    f[0] = iy * imb; _y[b] = _y[b] + f[0];
  }
}

void _jointGeometry(int j) {
  final f = _f32Buf;
  final a = _jointA[j], b = _jointB[j];
  final ca = _cosine[a], sa = _sine[a];
  final cb = _cosine[b], sb = _sine[b];
  final lax = _localAx[j], lay = _localAy[j];
  final lbx = _localBx[j], lby = _localBy[j];

  f[0] = lax * ca; final t0 = f[0];
  f[0] = lay * (-sa); final t1 = f[0];
  f[0] = t0 + t1; final rax = f[0];

  f[0] = lax * sa; final t2 = f[0];
  f[0] = lay * ca; final t3 = f[0];
  f[0] = t2 + t3; final ray = f[0];

  f[0] = lbx * cb; final t4 = f[0];
  f[0] = lby * (-sb); final t5 = f[0];
  f[0] = t4 + t5; final rbx = f[0];

  f[0] = lbx * sb; final t6 = f[0];
  f[0] = lby * cb; final t7 = f[0];
  f[0] = t6 + t7; final rby = f[0];

  f[0] = _x[b] + rbx; final pxb = f[0];
  f[0] = _x[a] + rax; final pxa = f[0];
  f[0] = pxb - pxa; final dx = f[0];

  f[0] = _y[b] + rby; final pyb = f[0];
  f[0] = _y[a] + ray; final pya = f[0];
  f[0] = pyb - pya; final dy = f[0];

  f[0] = dx * dx; final dx2 = f[0];
  f[0] = dy * dy; final dy2 = f[0];
  f[0] = dx2 + dy2;
  f[0] = math.sqrt(f[0]);
  final len = f[0];

  _jA = a;
  _jB = b;
  _jRax = rax;
  _jRay = ray;
  _jRbx = rbx;
  _jRby = rby;
  _jLen = len;
  if (len > 0.000001) {
    f[0] = dx / len; _jNx = f[0];
    f[0] = dy / len; _jNy = f[0];
  } else {
    _jNx = 1.0;
    _jNy = 0.0;
  }
}

void _jointVelocity(int j) {
  _jointGeometry(j);
  final f = _f32Buf;
  final a = _jA, b = _jB;
  final jRax = _jRax, jRay = _jRay, jRbx = _jRbx, jRby = _jRby;
  final jNx = _jNx, jNy = _jNy;
  final oa = _omega[a], ob = _omega[b];

  f[0] = oa * jRay; f[0] = _vx[a] - f[0]; final vax = f[0];
  f[0] = oa * jRax; f[0] = _vy[a] + f[0]; final vay = f[0];
  f[0] = ob * jRby; f[0] = _vx[b] - f[0]; final vbx = f[0];
  f[0] = ob * jRbx; f[0] = _vy[b] + f[0]; final vby = f[0];

  f[0] = jRax * jNy; final c0 = f[0];
  f[0] = jRay * jNx; final c1 = f[0];
  f[0] = c0 - c1; final rna = f[0];

  f[0] = jRbx * jNy; final c2 = f[0];
  f[0] = jRby * jNx; final c3 = f[0];
  f[0] = c2 - c3; final rnb = f[0];

  final ima = _invMass[a], imb = _invMass[b];
  final iia = _invInertia[a], iib = _invInertia[b];
  f[0] = ima + imb; final d0 = f[0];
  f[0] = rna * rna; f[0] = f[0] * iia; f[0] = d0 + f[0]; final d1 = f[0];
  f[0] = rnb * rnb; f[0] = f[0] * iib; f[0] = d1 + f[0]; final den = f[0];
  if (den <= 0.0) return;

  f[0] = vbx - vax; f[0] = f[0] * jNx; final n0 = f[0];
  f[0] = vby - vay; f[0] = f[0] * jNy; final n1 = f[0];
  f[0] = n0 + n1; f[0] = (-f[0]) / den; final imp = f[0];
  f[0] = imp * jNx; final ix = f[0];
  f[0] = imp * jNy; final iy = f[0];

  f[0] = ix * ima; _vx[a] = _vx[a] - f[0];
  f[0] = iy * ima; _vy[a] = _vy[a] - f[0];
  f[0] = rna * imp; f[0] = f[0] * iia; _omega[a] = _omega[a] - f[0];
  f[0] = ix * imb; _vx[b] = _vx[b] + f[0];
  f[0] = iy * imb; _vy[b] = _vy[b] + f[0];
  f[0] = rnb * imp; f[0] = f[0] * iib; _omega[b] = _omega[b] + f[0];
  _counters[8]++;
}

void _jointPosition(int j) {
  _jointGeometry(j);
  final f = _f32Buf;
  final a = _jA, b = _jB;
  final ima = _invMass[a], imb = _invMass[b];
  f[0] = ima + imb; final den = f[0];
  if (den <= 0.0) return;

  f[0] = _jLen - _jointRest[j];
  double cl = f[0];
  if (cl < -0.05) cl = -0.05;
  else if (cl > 0.05) cl = 0.05;
  f[0] = cl * _jointStiffness[j];
  f[0] = f[0] / den;
  final imp = f[0];
  f[0] = imp * _jNx; final ix = f[0];
  f[0] = imp * _jNy; final iy = f[0];

  f[0] = ix * ima; _x[a] = _x[a] + f[0];
  f[0] = iy * ima; _y[a] = _y[a] + f[0];
  f[0] = ix * imb; _x[b] = _x[b] - f[0];
  f[0] = iy * imb; _y[b] = _y[b] - f[0];
  _counters[8]++;
}

void _quantizeState() {
  final f = _f32Buf;
  final x = _x, y = _y, angle = _angle, vx = _vx, vy = _vy, omega = _omega;
  for (int i = 0; i < _kBodies; i++) {
    f[0] = x[i] * 1000.0;
    double s = f[0];
    x[i] = (s < 0.0 ? (s - 0.5).truncateToDouble() : (s + 0.5).truncateToDouble()) / 1000.0;

    f[0] = y[i] * 1000.0;
    s = f[0];
    y[i] = (s < 0.0 ? (s - 0.5).truncateToDouble() : (s + 0.5).truncateToDouble()) / 1000.0;

    double a = angle[i];
    while (a > _kPI) { f[0] = a - _kTAU; a = f[0]; }
    while (a < -_kPI) { f[0] = a + _kTAU; a = f[0]; }
    f[0] = a * 1000.0;
    s = f[0];
    angle[i] = (s < 0.0 ? (s - 0.5).truncateToDouble() : (s + 0.5).truncateToDouble()) / 1000.0;

    f[0] = vx[i] * 1000.0;
    s = f[0];
    vx[i] = (s < 0.0 ? (s - 0.5).truncateToDouble() : (s + 0.5).truncateToDouble()) / 1000.0;

    f[0] = vy[i] * 1000.0;
    s = f[0];
    vy[i] = (s < 0.0 ? (s - 0.5).truncateToDouble() : (s + 0.5).truncateToDouble()) / 1000.0;

    f[0] = omega[i] * 1000.0;
    s = f[0];
    omega[i] = (s < 0.0 ? (s - 0.5).truncateToDouble() : (s + 0.5).truncateToDouble()) / 1000.0;
  }
}

void _snapshot(int cp) {
  int at = cp * _kStateValues;
  for (int i = 0; i < _kBodies; i++) {
    _checkpoints[at++] = _x[i];
    _checkpoints[at++] = _y[i];
    _checkpoints[at++] = _angle[i];
    _checkpoints[at++] = _vx[i];
    _checkpoints[at++] = _vy[i];
    _checkpoints[at++] = _omega[i];
  }
}

@JSExport()
class RigidEngine {
  int _stagedSteps = 0;
  int _stagedEvery = 0;

  @JSExport('stage_run')
  void stageRun(JSUint8Array fixtureJs, int timesteps, int checkpointEvery) {
    final fixtureRaw = fixtureJs.toDart;
    final flen = fixtureRaw.length;
    if (_fixture.length < flen) {
      _fixture = Uint8List(flen);
      _fixtureBd = ByteData.view(_fixture.buffer);
    }
    for (int i = 0; i < flen; i++) {
      _fixture[i] = fixtureRaw[i];
    }
    _stagedSteps = timesteps;
    _stagedEvery = checkpointEvery;
  }

  @JSExport('run')
  int run(JSUint8Array fixtureJs, int timesteps, int checkpointEvery) {
    stageRun(fixtureJs, timesteps, checkpointEvery);
    return runStaged();
  }

  @JSExport('run_staged')
  int runStaged() {
    final timesteps = _stagedSteps;
    final checkpointEvery = _stagedEvery;
    final bd = _fixtureBd;
    int u32(int o) => bd.getUint32(o, Endian.little);
    double f32at(int o) => bd.getFloat32(o, Endian.little);

    if (u32(8) != 2 ||
        u32(12) != _kBodies ||
        u32(16) > _kJoints ||
        timesteps == 0 ||
        timesteps > 1800 ||
        checkpointEvery == 0 ||
        (timesteps + checkpointEvery - 1) ~/ checkpointEvery > _kMaxCheckpoints) {
      return 1;
    }

    final jointCount = u32(16);
    final velIters = u32(24);
    final posIters = u32(28);
    final torqueSteps = u32(68);
    final dt = f32at(40);
    final gravity = f32at(44);
    final restitution = f32at(48);
    final friction = f32at(52);
    final linearDamping = f32at(60);
    final angularDamping = f32at(64);
    final gravDt = _f32(gravity * dt);

    for (int i = 0; i < 13; i++) {
      _counters[i] = 0;
    }
    for (int i = 0; i < _kBodies; i++) {
      final o = _kHeaderBytes + i * _kBodyWords * 4;
      _x[i] = f32at(o);
      _y[i] = f32at(o + 4);
      _angle[i] = f32at(o + 8);
      _vx[i] = f32at(o + 12);
      _vy[i] = f32at(o + 16);
      _omega[i] = f32at(o + 20);
      _invMass[i] = f32at(o + 24);
      _invInertia[i] = f32at(o + 28);
      _halfX[i] = f32at(o + 32);
      _halfY[i] = f32at(o + 36);
      _torque[i] = f32at(o + 40);
      _order[i] = i;
    }
    final jb = _kHeaderBytes + _kBodies * _kBodyWords * 4;
    for (int j = 0; j < jointCount; j++) {
      final o = jb + j * _kJointBytes;
      _jointA[j] = u32(o);
      _jointB[j] = u32(o + 4);
      _localAx[j] = f32at(o + 8);
      _localAy[j] = f32at(o + 12);
      _localBx[j] = f32at(o + 16);
      _localBy[j] = f32at(o + 20);
      _jointRest[j] = f32at(o + 24);
      _jointStiffness[j] = f32at(o + 28);
    }

    final f = _f32Buf;
    int cp = 0;
    for (int step = 0; step < timesteps; step++) {
      final applyTorque = step < torqueSteps;
      for (int i = 0; i < _kBodies; i++) {
        _vy[i] = _vy[i] + gravDt;
        if (applyTorque && _torque[i] != 0.0) {
          f[0] = _torque[i] * _invInertia[i];
          f[0] = f[0] * dt;
          _omega[i] = _omega[i] + f[0];
          _counters[9]++;
        }
        _vx[i] = _vx[i] * linearDamping;
        _vy[i] = _vy[i] * linearDamping;
        _omega[i] = _omega[i] * angularDamping;
        f[0] = _vx[i] * dt; _x[i] = _x[i] + f[0];
        f[0] = _vy[i] * dt; _y[i] = _y[i] + f[0];
        f[0] = _omega[i] * dt; f[0] = _angle[i] + f[0];
        _angle[i] = _wrap(f[0]);
      }
      _quantizeState();
      int pairs = _buildPairs();
      if (pairs == 0xffffffff) return 2;

      for (int it = 0; it < velIters; it++) {
        _counters[10]++;
        _updateBasis();
        for (int i = 0; i < _kBodies; i++) {
          if (_groundManifold(i)) {
            _counters[3]++;
            _counters[4]++;
            _contactVelocity(i, -1, restitution, friction);
          }
        }
        for (int p = 0; p < pairs; p++) {
          _counters[2]++;
          final pa = _pairA[p], pb = _pairB[p];
          if (_sat(pa, pb)) {
            _counters[3]++;
            _counters[4]++;
            _contactVelocity(pa, pb, restitution, friction);
          }
        }
        for (int j = 0; j < jointCount; j++) {
          _jointVelocity(j);
        }
        _quantizeState();
      }

      for (int it = 0; it < posIters; it++) {
        _counters[11]++;
        pairs = _buildPairs();
        if (pairs == 0xffffffff) return 2;
        for (int i = 0; i < _kBodies; i++) {
          if (_groundManifold(i)) {
            _counters[3]++;
            _counters[4]++;
            _contactPosition(i, -1);
          }
        }
        for (int p = 0; p < pairs; p++) {
          _counters[2]++;
          final pa = _pairA[p], pb = _pairB[p];
          if (_sat(pa, pb)) {
            _counters[3]++;
            _counters[4]++;
            _contactPosition(pa, pb);
          }
        }
        _updateBasis();
        for (int j = 0; j < jointCount; j++) {
          _jointPosition(j);
        }
        _updateBasis();
        for (int i = 0; i < _kBodies; i++) {
          if (_groundManifold(i)) {
            _counters[3]++;
            _counters[4]++;
            _contactPosition(i, -1);
          }
        }
        _quantizeState();
      }

      _counters[0]++;
      if ((step + 1) % checkpointEvery == 0 || step + 1 == timesteps) {
        _snapshot(cp);
        cp++;
      }
    }
    _counters[12] = cp * _kStateValues;
    return 0;
  }

  @JSExport('result_ptr')
  int resultPtr() => 0;

  @JSExport('counters')
  JSArrayBuffer counters() {
    final bytes = Uint8List(13 * 4);
    final view = ByteData.sublistView(bytes);
    for (int i = 0; i < 13; i++) {
      view.setUint32(i * 4, _counters[i], Endian.little);
    }
    return bytes.buffer.toJS;
  }

  @JSExport('checkpoints')
  JSArrayBuffer checkpoints() {
    final n = _counters[12];
    final bytes = Uint8List(n * 4);
    final view = ByteData.sublistView(bytes);
    for (int i = 0; i < n; i++) {
      view.setFloat32(i * 4, _checkpoints[i], Endian.little);
    }
    return bytes.buffer.toJS;
  }
}

@JS('dartKernels')
external set dartKernels(JSObject value);

void main() {
  dartKernels = createJSInteropWrapper(RigidEngine());
}
