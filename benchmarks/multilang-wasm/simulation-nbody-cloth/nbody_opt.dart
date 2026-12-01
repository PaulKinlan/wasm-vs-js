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

Float64List _gm = Float64List(0);
Float64List _px = Float64List(0);
Float64List _py = Float64List(0);
Float64List _pz = Float64List(0);
Float64List _vx = Float64List(0);
Float64List _vy = Float64List(0);
Float64List _vz = Float64List(0);
Float64List _ax = Float64List(0);
Float64List _ay = Float64List(0);
Float64List _az = Float64List(0);

@JSExport()
class NbodyKernels {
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
    final n = count;
    if (_gm.length < n) {
      _gm = Float64List(n);
      _px = Float64List(n);
      _py = Float64List(n);
      _pz = Float64List(n);
      _vx = Float64List(n);
      _vy = Float64List(n);
      _vz = Float64List(n);
      _ax = Float64List(n);
      _ay = Float64List(n);
      _az = Float64List(n);
    }

    final gm = _gm;
    final px = _px, py = _py, pz = _pz;
    final vx = _vx, vy = _vy, vz = _vz;
    final ax = _ax, ay = _ay, az = _az;

    final massRaw = massJs.toDart;
    final pxRaw = pxJs.toDart, pyRaw = pyJs.toDart, pzRaw = pzJs.toDart;
    final vxRaw = vxJs.toDart, vyRaw = vyJs.toDart, vzRaw = vzJs.toDart;
    for (int i = 0; i < n; i++) {
      gm[i] = gravity * massRaw[i];
      px[i] = pxRaw[i];
      py[i] = pyRaw[i];
      pz[i] = pzRaw[i];
      vx[i] = vxRaw[i];
      vy[i] = vyRaw[i];
      vz[i] = vzRaw[i];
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

    final out = outJs.toDart;
    for (int i = 0; i < n; i++) {
      final vpx = px[i], vpy = py[i], vpz = pz[i];
      final vvx = vx[i], vvy = vy[i], vvz = vz[i];
      pxRaw[i] = vpx;
      pyRaw[i] = vpy;
      pzRaw[i] = vpz;
      vxRaw[i] = vvx;
      vyRaw[i] = vvy;
      vzRaw[i] = vvz;
      out[i] = vpx;
      out[n + i] = vpy;
      out[2 * n + i] = vpz;
      out[3 * n + i] = vvx;
      out[4 * n + i] = vvy;
      out[5 * n + i] = vvz;
    }
  }
}

void main() {
  dartKernels = createJSInteropWrapper(NbodyKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
