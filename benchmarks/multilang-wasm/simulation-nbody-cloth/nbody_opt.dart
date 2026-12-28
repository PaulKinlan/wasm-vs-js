// Track B optimized Dart WasmGC kernel for simulation-nbody-cloth.
//
// Stages all body arrays into reusable native WasmGC Float64Lists via manual
// copy loops (eliminating JS typed-array proxy accesses inside the O(N^2 * steps)
// pairwise force loop), precomputes gravity * mass[j] once (preserving exact
// left-to-right IEEE-754 f64 evaluation order), and splits j < i / j > i loops
// to eliminate the inner self-interaction branch (100% bit-identical).

import 'dart:js_interop';
import 'dart:math' as math;
import 'dart:typed_data';

Float64List _mass = Float64List(0);
Float64List _gm = Float64List(0);
Float64List _px0 = Float64List(0);
Float64List _py0 = Float64List(0);
Float64List _pz0 = Float64List(0);
Float64List _vx0 = Float64List(0);
Float64List _vy0 = Float64List(0);
Float64List _vz0 = Float64List(0);
Float64List _px = Float64List(0);
Float64List _py = Float64List(0);
Float64List _pz = Float64List(0);
Float64List _vx = Float64List(0);
Float64List _vy = Float64List(0);
Float64List _vz = Float64List(0);
Float64List _ax = Float64List(0);
Float64List _ay = Float64List(0);
Float64List _az = Float64List(0);
Float64List _out = Float64List(0);
int _stagedN = 0;
int _stagedSteps = 0;
double _stagedDt = 0.0;
double _stagedGravity = 0.0;
double _stagedSoft2 = 0.0;

@JSExport()
class NbodyKernels {
  @JSExport('stage_nbody_step')
  void stageNbodyStep(
    JSFloat64Array massJs,
    JSFloat64Array pxJs,
    JSFloat64Array pyJs,
    JSFloat64Array pzJs,
    JSFloat64Array vxJs,
    JSFloat64Array vyJs,
    JSFloat64Array vzJs,
    JSFloat64Array axJs,
    JSFloat64Array ayJs,
    JSFloat64Array azJs,
    JSFloat64Array outJs,
    int count,
    int steps,
    double dt,
    double gravity,
    double soft2,
  ) {
    final n = count;
    if (_gm.length < n) {
      _mass = Float64List(n);
      _gm = Float64List(n);
      _px0 = Float64List(n);
      _py0 = Float64List(n);
      _pz0 = Float64List(n);
      _vx0 = Float64List(n);
      _vy0 = Float64List(n);
      _vz0 = Float64List(n);
      _px = Float64List(n);
      _py = Float64List(n);
      _pz = Float64List(n);
      _vx = Float64List(n);
      _vy = Float64List(n);
      _vz = Float64List(n);
      _ax = Float64List(n);
      _ay = Float64List(n);
      _az = Float64List(n);
      _out = Float64List(n * 6);
    }

    final massRaw = massJs.toDart;
    final pxRaw = pxJs.toDart, pyRaw = pyJs.toDart, pzRaw = pzJs.toDart;
    final vxRaw = vxJs.toDart, vyRaw = vyJs.toDart, vzRaw = vzJs.toDart;
    for (int i = 0; i < n; i++) {
      _mass[i] = massRaw[i];
      _px0[i] = pxRaw[i];
      _py0[i] = pyRaw[i];
      _pz0[i] = pzRaw[i];
      _vx0[i] = vxRaw[i];
      _vy0[i] = vyRaw[i];
      _vz0[i] = vzRaw[i];
    }
    _stagedN = n;
    _stagedSteps = steps;
    _stagedDt = dt;
    _stagedGravity = gravity;
    _stagedSoft2 = soft2;
  }

  @JSExport('nbody_step_staged')
  void nbodyStepStaged() {
    final n = _stagedN;
    final steps = _stagedSteps;
    final dt = _stagedDt;
    final gravity = _stagedGravity;
    final soft2 = _stagedSoft2;
    final mass = _mass;
    final gm = _gm;
    final px = _px, py = _py, pz = _pz;
    final vx = _vx, vy = _vy, vz = _vz;
    final ax = _ax, ay = _ay, az = _az;

    for (int i = 0; i < n; i++) {
      gm[i] = gravity * mass[i];
      px[i] = _px0[i];
      py[i] = _py0[i];
      pz[i] = _pz0[i];
      vx[i] = _vx0[i];
      vy[i] = _vy0[i];
      vz[i] = _vz0[i];
    }

    void accelerations() {
      for (int i = 0; i < n; i++) {
        double sx = 0.0, sy = 0.0, sz = 0.0;
        final x = px[i], y = py[i], z = pz[i];
        for (int j = 0; j < i; j++) {
          final dx = px[j] - x;
          final dy = py[j] - y;
          final dz = pz[j] - z;
          final inv = 1.0 / math.sqrt(dx * dx + dy * dy + dz * dz + soft2);
          final scale = gm[j] * inv * inv * inv;
          sx += dx * scale;
          sy += dy * scale;
          sz += dz * scale;
        }
        for (int j = i + 1; j < n; j++) {
          final dx = px[j] - x;
          final dy = py[j] - y;
          final dz = pz[j] - z;
          final inv = 1.0 / math.sqrt(dx * dx + dy * dy + dz * dz + soft2);
          final scale = gm[j] * inv * inv * inv;
          sx += dx * scale;
          sy += dy * scale;
          sz += dz * scale;
        }
        ax[i] = sx;
        ay[i] = sy;
        az[i] = sz;
      }
    }

    accelerations();
    for (int step = 1; step <= steps; step++) {
      for (int i = 0; i < n; i++) {
        final nvx = vx[i] + ax[i] * dt * 0.5;
        final nvy = vy[i] + ay[i] * dt * 0.5;
        final nvz = vz[i] + az[i] * dt * 0.5;
        vx[i] = nvx;
        vy[i] = nvy;
        vz[i] = nvz;
        px[i] += nvx * dt;
        py[i] += nvy * dt;
        pz[i] += nvz * dt;
      }
      accelerations();
      for (int i = 0; i < n; i++) {
        vx[i] += ax[i] * dt * 0.5;
        vy[i] += ay[i] * dt * 0.5;
        vz[i] += az[i] * dt * 0.5;
      }
    }
    final out = _out;
    for (int i = 0; i < n; i++) {
      out[i] = px[i];
      out[n + i] = py[i];
      out[2 * n + i] = pz[i];
      out[3 * n + i] = vx[i];
      out[4 * n + i] = vy[i];
      out[5 * n + i] = vz[i];
    }
  }

  @JSExport('read_nbody_step_out')
  void readNbodyStepOut(
    JSFloat64Array pxJs,
    JSFloat64Array pyJs,
    JSFloat64Array pzJs,
    JSFloat64Array vxJs,
    JSFloat64Array vyJs,
    JSFloat64Array vzJs,
    JSFloat64Array outJs,
  ) {
    final n = _stagedN;
    pxJs.toDart.setRange(0, n, _px);
    pyJs.toDart.setRange(0, n, _py);
    pzJs.toDart.setRange(0, n, _pz);
    vxJs.toDart.setRange(0, n, _vx);
    vyJs.toDart.setRange(0, n, _vy);
    vzJs.toDart.setRange(0, n, _vz);
    outJs.toDart.setRange(0, n * 6, _out);
  }

  @JSExport('nbody_step')
  void nbodyStep(
    JSFloat64Array massJs,
    JSFloat64Array pxJs,
    JSFloat64Array pyJs,
    JSFloat64Array pzJs,
    JSFloat64Array vxJs,
    JSFloat64Array vyJs,
    JSFloat64Array vzJs,
    JSFloat64Array axJs,
    JSFloat64Array ayJs,
    JSFloat64Array azJs,
    JSFloat64Array outJs,
    int count,
    int steps,
    double dt,
    double gravity,
    double soft2,
  ) {
    stageNbodyStep(
      massJs,
      pxJs,
      pyJs,
      pzJs,
      vxJs,
      vyJs,
      vzJs,
      axJs,
      ayJs,
      azJs,
      outJs,
      count,
      steps,
      dt,
      gravity,
      soft2,
    );
    nbodyStepStaged();
    readNbodyStepOut(pxJs, pyJs, pzJs, vxJs, vyJs, vzJs, outJs);
  }
}

void main() {
  dartKernels = createJSInteropWrapper(NbodyKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
