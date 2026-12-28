// simulation-nbody-cloth Dart WasmGC kernel — exact mirror of the C
// nbody_step: O(N^2) pairwise gravitational accelerations (IEEE f64, 1/sqrt
// formulation, i-outer / j-inner loop order) plus the leapfrog Kick-Drift-Kick
// integrator. Dart doubles ARE f64 (IEEE-754) and dart2wasm does not contract
// or reassociate them, so with the same operation order the physics is
// bit-identical to the JS oracle natively.

import 'dart:js_interop';
import 'dart:math' as math;
import 'dart:typed_data';

@JSExport()
class NbodyKernels {
  Float64List _mass = Float64List(0);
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
  int _n = 0;
  int _steps = 0;
  double _dt = 0.0;
  double _gravity = 0.0;
  double _soft2 = 0.0;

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
    if (_mass.length < n) {
      _mass = Float64List(n);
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
    final pxRaw = pxJs.toDart;
    final pyRaw = pyJs.toDart;
    final pzRaw = pzJs.toDart;
    final vxRaw = vxJs.toDart;
    final vyRaw = vyJs.toDart;
    final vzRaw = vzJs.toDart;
    for (var i = 0; i < n; i++) {
      _mass[i] = massRaw[i];
      _px0[i] = pxRaw[i];
      _py0[i] = pyRaw[i];
      _pz0[i] = pzRaw[i];
      _vx0[i] = vxRaw[i];
      _vy0[i] = vyRaw[i];
      _vz0[i] = vzRaw[i];
    }
    _n = n;
    _steps = steps;
    _dt = dt;
    _gravity = gravity;
    _soft2 = soft2;
  }

  @JSExport('nbody_step_staged')
  void nbodyStepStaged() {
    final n = _n;
    final steps = _steps;
    final dt = _dt;
    final gravity = _gravity;
    final soft2 = _soft2;
    final mass = _mass;
    final px = _px, py = _py, pz = _pz;
    final vx = _vx, vy = _vy, vz = _vz;
    final ax = _ax, ay = _ay, az = _az;

    for (var i = 0; i < n; i++) {
      px[i] = _px0[i];
      py[i] = _py0[i];
      pz[i] = _pz0[i];
      vx[i] = _vx0[i];
      vy[i] = _vy0[i];
      vz[i] = _vz0[i];
    }

    void accelerations() {
      for (var i = 0; i < n; i++) {
        var sx = 0.0, sy = 0.0, sz = 0.0;
        final x = px[i], y = py[i], z = pz[i];
        for (var j = 0; j < n; j++) {
          if (i == j) continue;
          final dx = px[j] - x, dy = py[j] - y, dz = pz[j] - z;
          final inv = 1.0 / math.sqrt(dx * dx + dy * dy + dz * dz + soft2);
          final scale = gravity * mass[j] * inv * inv * inv;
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
    for (var step = 1; step <= steps; step++) {
      for (var i = 0; i < n; i++) {
        vx[i] += ax[i] * dt * 0.5;
        vy[i] += ay[i] * dt * 0.5;
        vz[i] += az[i] * dt * 0.5;
        px[i] += vx[i] * dt;
        py[i] += vy[i] * dt;
        pz[i] += vz[i] * dt;
      }
      accelerations();
      for (var i = 0; i < n; i++) {
        vx[i] += ax[i] * dt * 0.5;
        vy[i] += ay[i] * dt * 0.5;
        vz[i] += az[i] * dt * 0.5;
      }
    }
    final out = _out;
    var cursor = 0;
    for (final part in [px, py, pz, vx, vy, vz]) {
      for (var i = 0; i < n; i++) {
        out[cursor++] = part[i];
      }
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
    final n = _n;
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
    final axRaw = axJs.toDart;
    final ayRaw = ayJs.toDart;
    final azRaw = azJs.toDart;
    for (var i = 0; i < count; i++) {
      axRaw[i] = _ax[i];
      ayRaw[i] = _ay[i];
      azRaw[i] = _az[i];
    }
  }
}

void main() {
  dartKernels = createJSInteropWrapper(NbodyKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
