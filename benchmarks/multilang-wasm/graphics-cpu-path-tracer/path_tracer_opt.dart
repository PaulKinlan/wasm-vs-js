// Track B optimized Dart WasmGC kernel for graphics-cpu-path-tracer.
//
// Eliminates @JS('Math.fround') and @JS('Math.sqrt') interop calls (replacing
// them with a native Float32List(1) rounding slot and dart:math sqrt),
// eliminates all per-ray/per-node heap allocations (Vec3, _Hit, BVH stack,
// and 4 Lists per _hitBox), flattens sphere/BVH tables into typed arrays,
// precomputes per-ray inverse directions, and accumulates counters in local
// ints (100% bit-identical framebuffer and counters).
//
// ABI as path_tracer.dart: stage_render(...) once, render_staged() per timed
// call, read_render_out(...) for the output check; render(...) is the three
// in sequence.

import 'dart:js_interop';
import 'dart:math' as math;
import 'dart:typed_data';

const int _maxWidth = 512;
const int _maxHeight = 512;
const int _maxSpp = 64;
const int _maxBounces = 4;

final Float32List _fBuf = Float32List(1);
double _f(double x) {
  _fBuf[0] = x;
  return _fBuf[0];
}

final double _f0001 = _f(0.001);
final double _f01 = _f(0.1);
final double _f095 = _f(0.95);
final double _f17 = _f(1.7);

final Float32List _spCx = Float32List.fromList([0.0, -1001.0, 1001.0, 0.0, -0.6, 0.65, 0.0]);
final Float32List _spCy = Float32List.fromList([-1001.0, 0.0, 0.0, 0.0, -0.45, -0.55, 2.3]);
final Float32List _spCz = Float32List.fromList([0.0, 0.0, 0.0, -1001.0, 0.3, -0.2, 0.0]);
final Float32List _spR2 = Float32List.fromList([
  _f(_f(1000.0) * _f(1000.0)),
  _f(_f(1000.0) * _f(1000.0)),
  _f(_f(1000.0) * _f(1000.0)),
  _f(_f(1000.0) * _f(1000.0)),
  _f(_f(0.55) * _f(0.55)),
  _f(_f(0.45) * _f(0.45)),
  _f(_f(0.5) * _f(0.5)),
]);
final Float32List _spCr = Float32List.fromList([0.72, 0.72, 0.12, 0.72, 0.75, 0.2, 1.0]);
final Float32List _spCg = Float32List.fromList([0.72, 0.12, 0.72, 0.72, 0.68, 0.38, 1.0]);
final Float32List _spCb = Float32List.fromList([0.72, 0.12, 0.18, 0.72, 0.22, 0.82, 1.0]);
final Float32List _spEmit = Float32List.fromList([0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 8.0]);

final Int32List _nLeft = Int32List.fromList([1, 3, 5, 7, 9, -1, 11, -1, -1, -1, -1, -1, -1]);
final Int32List _nRight = Int32List.fromList([2, 4, 6, 8, 10, -1, 12, -1, -1, -1, -1, -1, -1]);
final Int32List _nPrim = Int32List.fromList([-1, -1, -1, -1, -1, 4, -1, 0, 3, 1, 2, 5, 6]);
final Float32List _nMinX = Float32List.fromList([-2001.0, -2001.0, -1.1500001, -1000.0, -2001.0, -1.1500001, -0.5, -1000.0, -1000.0, -2001.0, 1.0, 0.19999999, -0.5]);
final Float32List _nMinY = Float32List.fromList([-2001.0, -2001.0, -1.0, -2001.0, -1000.0, -1.0, -1.0, -2001.0, -1000.0, -1000.0, -1000.0, -1.0, 1.8]);
final Float32List _nMinZ = Float32List.fromList([-2001.0, -2001.0, -0.65, -2001.0, -1000.0, -0.25, -0.65, -1000.0, -2001.0, -1000.0, -1000.0, -0.65, -0.5]);
final Float32List _nMaxX = Float32List.fromList([2001.0, 2001.0, 1.0999999, 1000.0, 2001.0, -0.050000012, 1.0999999, 1000.0, 1000.0, -1.0, 2001.0, 1.0999999, 0.5]);
final Float32List _nMaxY = Float32List.fromList([1000.0, 1000.0, 2.8, 1000.0, 1000.0, 0.100000024, 2.8, -1.0, 1000.0, 1000.0, 1000.0, -0.100000024, 2.8]);
final Float32List _nMaxZ = Float32List.fromList([1000.0, 1000.0, 0.85, 1000.0, 1000.0, 0.85, 0.5, 1000.0, -1.0, 1000.0, 1000.0, 0.24999999, 0.5]);

final Int32List _bvhStack = Int32List(32);

int _rng(int x) {
  x = (x ^ (x << 13)) & 0xffffffff;
  x = (x ^ (x >>> 17)) & 0xffffffff;
  x = (x ^ (x << 5)) & 0xffffffff;
  return x;
}

int _tone(double value) {
  final denom = _f(1.0 + value);
  final mapped = _f(value / denom);
  final clamped = mapped < 0.0 ? 0.0 : (mapped > 1.0 ? 1.0 : mapped);
  final gamma = _f(math.sqrt(clamped));
  final scaled = _f(gamma * 255.0);
  final rounded = _f(scaled + 0.5);
  int q = rounded.toInt();
  if (q < 0) q = 0;
  if (q > 255) q = 255;
  return q;
}

@JSExport()
class PathTracerKernels {
  // The staged arguments, and the lists the kernel writes.
  static int _width = 0;
  static int _height = 0;
  static int _spp = 0;
  static Uint8List _fb = Uint8List(0);
  static Int32List _ct = Int32List(0);

  // What the last run returned.
  static int _status = 1;

  /// Remembers the frame size and the sample count and allocates the
  /// framebuffer and counter lists. The harness calls this once, before
  /// timing; a linear-memory module has its framebuffer and counters laid out
  /// in its memory. Of the two output arguments only the lengths are used.
  @JSExport('stage_render')
  void stageRender(
    JSAny widthJs,
    JSAny heightJs,
    JSAny sppJs,
    JSUint8Array framebufferJs,
    JSInt32Array countersJs,
  ) {
    _width = (widthJs as JSNumber).toDartInt;
    _height = (heightJs as JSNumber).toDartInt;
    _spp = (sppJs as JSNumber).toDartInt;
    _fb = Uint8List(framebufferJs.toDart.length);
    _ct = Int32List(countersJs.toDart.length);
  }

  /// The timed kernel: renders the staged frame. The kernel has no input
  /// list, and writes every counter itself, so nothing is restored.
  @JSExport('render_staged')
  int renderStaged() {
    final width = _width;
    final height = _height;
    final spp = _spp;
    final fb = _fb;
    final ct = _ct;
    final status = _render(width, height, spp, fb, ct);
    _status = status;
    return status;
  }

  /// Copies the framebuffer and the counters of the last run to the caller,
  /// for the output check. A run that failed wrote neither.
  @JSExport('read_render_out')
  void readRenderOut(JSUint8Array framebufferJs, JSInt32Array countersJs) {
    if (_status != 0) {
      return;
    }
    final fb = _fb;
    final ct = _ct;
    framebufferJs.toDart.setRange(0, fb.length, fb);
    countersJs.toDart.setRange(0, ct.length, ct);
  }

  /// Stages, renders and reads back in one call, for callers that pass the
  /// arrays along.
  @JSExport('render')
  int render(
    JSAny widthJs,
    JSAny heightJs,
    JSAny sppJs,
    JSUint8Array framebufferJs,
    JSInt32Array countersJs,
  ) {
    stageRender(widthJs, heightJs, sppJs, framebufferJs, countersJs);
    final status = renderStaged();
    readRenderOut(framebufferJs, countersJs);
    return status;
  }

  static int _render(int width, int height, int spp, Uint8List fb, Int32List ct) {
    if (width < 1 ||
        height < 1 ||
        spp < 1 ||
        width > _maxWidth ||
        height > _maxHeight ||
        spp > _maxSpp) {
      return 1;
    }

    int cRays = 0;
    int cBounces = 0;
    int cNodeTests = 0;
    int cIntersections = 0;
    int cRngDraws = 0;
    final cSamples = width * height * spp;
    final cOutBytes = width * height * 4;

    final stack = _bvhStack;
    final nLeft = _nLeft;
    final nRight = _nRight;
    final nPrim = _nPrim;
    final nMinX = _nMinX, nMinY = _nMinY, nMinZ = _nMinZ;
    final nMaxX = _nMaxX, nMaxY = _nMaxY, nMaxZ = _nMaxZ;
    final spCx = _spCx, spCy = _spCy, spCz = _spCz, spR2 = _spR2;
    final spCr = _spCr, spCg = _spCg, spCb = _spCb, spEmit = _spEmit;
    final f0001 = _f0001;
    final f01 = _f01;
    final f095 = _f095;
    final f17 = _f17;

    for (int y = 0; y < height; y++) {
      for (int x = 0; x < width; x++) {
        final pixel = y * width + x;
        double ar = 0.0, ag = 0.0, ab = 0.0;
        for (int sample = 0; sample < spp; sample++) {
          int state = (0x6d2b79f5 ^
                  ((pixel * 0x9e3779b9) & 0xffffffff) ^
                  ((sample * 0x85ebca6b) & 0xffffffff)) &
              0xffffffff;
          state = _rng(state);
          final jx = _f((state >> 8) / 16777216.0);
          state = _rng(state);
          final jy = _f((state >> 8) / 16777216.0);
          cRngDraws += 2;

          final pixelX = _f((x + jx) / width);
          final pixelY = _f((y + jy) / height);
          final sxCentered = _f(_f(pixelX * 2.0) - 1.0);
          final syCentered = _f(1.0 - _f(pixelY * 2.0));
          final sx = _f(sxCentered * f17);
          final sy = _f(syCentered * f17);

          double ox = 0.0, oy = 0.0, oz = 4.5;
          // Normalize (sx, sy, -4.5)
          double dx, dy, dz;
          {
            const nz = -4.5;
            final dd = _f(_f(sx * sx) + _f(_f(sy * sy) + _f(nz * nz)));
            if (dd == 0.0) {
              dx = 0.0; dy = 1.0; dz = 0.0;
            } else {
              final l = _f(math.sqrt(dd));
              dx = _f(sx / l);
              dy = _f(sy / l);
              dz = _f(nz / l);
            }
          }
          double tr = 1.0, tg = 1.0, tb = 1.0;
          double rr = 0.0, rg = 0.0, rb = 0.0;
          cRays += 1;

          for (int bounce = 0; bounce < _maxBounces; bounce++) {
            final invDx = _f(1.0 / dx);
            final invDy = _f(1.0 / dy);
            final invDz = _f(1.0 / dz);
            final negX = invDx < 0.0;
            final negY = invDy < 0.0;
            final negZ = invDz < 0.0;

            int sp = 0;
            int bestIndex = -1;
            double best = 1.0e30;
            stack[sp++] = 0;

            while (sp > 0) {
              final ni = stack[--sp];
              cNodeTests += 1;

              // Inline AABB slab test (x, y, z)
              double lo = f0001;
              double hi = best;
              // X
              double t0 = _f(_f(nMinX[ni] - ox) * invDx);
              double t1 = _f(_f(nMaxX[ni] - ox) * invDx);
              if (negX) { final q = t0; t0 = t1; t1 = q; }
              if (t0 > lo) lo = t0;
              if (t1 < hi) hi = t1;
              if (hi < lo) continue;
              // Y
              t0 = _f(_f(nMinY[ni] - oy) * invDy);
              t1 = _f(_f(nMaxY[ni] - oy) * invDy);
              if (negY) { final q = t0; t0 = t1; t1 = q; }
              if (t0 > lo) lo = t0;
              if (t1 < hi) hi = t1;
              if (hi < lo) continue;
              // Z
              t0 = _f(_f(nMinZ[ni] - oz) * invDz);
              t1 = _f(_f(nMaxZ[ni] - oz) * invDz);
              if (negZ) { final q = t0; t0 = t1; t1 = q; }
              if (t0 > lo) lo = t0;
              if (t1 < hi) hi = t1;
              if (hi < lo) continue;

              final prim = nPrim[ni];
              if (prim >= 0) {
                cIntersections += 1;
                final ocx = _f(ox - spCx[prim]);
                final ocy = _f(oy - spCy[prim]);
                final ocz = _f(oz - spCz[prim]);
                final half = _f(_f(ocx * dx) + _f(_f(ocy * dy) + _f(ocz * dz)));
                final originSq = _f(_f(ocx * ocx) + _f(_f(ocy * ocy) + _f(ocz * ocz)));
                final c = _f(originSq - spR2[prim]);
                final disc = _f(_f(half * half) - c);
                if (disc < 0.0) continue;
                final root = _f(math.sqrt(disc));
                double t = _f(-half - root);
                if (t <= f0001) {
                  t = _f(-half + root);
                }
                if (t > f0001 && (t < best || (t == best && prim < bestIndex))) {
                  best = t;
                  bestIndex = prim;
                }
              } else {
                stack[sp++] = nRight[ni];
                stack[sp++] = nLeft[ni];
              }
            }

            if (bestIndex < 0) break;
            cBounces += 1;

            final emit = spEmit[bestIndex];
            if (emit > 0.0) {
              rr = _f(rr + _f(tr * emit));
              rg = _f(rg + _f(tg * emit));
              rb = _f(rb + _f(tb * emit));
              break;
            }
            tr = _f(tr * spCr[bestIndex]);
            tg = _f(tg * spCg[bestIndex]);
            tb = _f(tb * spCb[bestIndex]);

            if (bounce >= 2) {
              double mx = tr > tg ? tr : tg;
              if (tb > mx) mx = tb;
              double prob = mx < f095 ? mx : f095;
              if (prob < f01) prob = f01;
              state = _rng(state);
              cRngDraws += 1;
              if (_f((state >> 8) / 16777216.0) > prob) break;
              tr = _f(tr / prob);
              tg = _f(tg / prob);
              tb = _f(tb / prob);
            }

            // Compute hit point and surface normal
            final px = _f(ox + _f(dx * best));
            final py = _f(oy + _f(dy * best));
            final pz = _f(oz + _f(dz * best));
            double nx = _f(px - spCx[bestIndex]);
            double ny = _f(py - spCy[bestIndex]);
            double nz = _f(pz - spCz[bestIndex]);
            {
              final nd = _f(_f(nx * nx) + _f(_f(ny * ny) + _f(nz * nz)));
              if (nd == 0.0) {
                nx = 0.0; ny = 1.0; nz = 0.0;
              } else {
                final l = _f(math.sqrt(nd));
                nx = _f(nx / l);
                ny = _f(ny / l);
                nz = _f(nz / l);
              }
            }

            state = _rng(state);
            final rx = _f(_f(_f((state >> 8) / 16777216.0) * 2.0) - 1.0);
            state = _rng(state);
            final ry = _f(_f(_f((state >> 8) / 16777216.0) * 2.0) - 1.0);
            state = _rng(state);
            final rz = _f(_f(_f((state >> 8) / 16777216.0) * 2.0) - 1.0);
            cRngDraws += 3;

            double hx, hy, hz;
            {
              final hd = _f(_f(rx * rx) + _f(_f(ry * ry) + _f(rz * rz)));
              if (hd == 0.0) {
                hx = 0.0; hy = 1.0; hz = 0.0;
              } else {
                final l = _f(math.sqrt(hd));
                hx = _f(rx / l);
                hy = _f(ry / l);
                hz = _f(rz / l);
              }
            }
            final hDotN = _f(_f(hx * nx) + _f(_f(hy * ny) + _f(hz * nz)));
            if (hDotN < 0.0) {
              hx = _f(hx * -1.0);
              hy = _f(hy * -1.0);
              hz = _f(hz * -1.0);
            }
            ox = _f(px + _f(nx * f0001));
            oy = _f(py + _f(ny * f0001));
            oz = _f(pz + _f(nz * f0001));
            dx = hx;
            dy = hy;
            dz = hz;
            cRays += 1;
          }
          ar += rr;
          ag += rg;
          ab += rb;
        }
        final off = pixel * 4;
        fb[off] = _tone(_f(ar / spp));
        fb[off + 1] = _tone(_f(ag / spp));
        fb[off + 2] = _tone(_f(ab / spp));
        fb[off + 3] = 255;
      }
    }

    ct[0] = cRays;
    ct[1] = cBounces;
    ct[2] = cNodeTests;
    ct[3] = cIntersections;
    ct[4] = cSamples;
    ct[5] = cRngDraws;
    ct[6] = 0;
    ct[7] = cOutBytes;
    ct[8] = 1;
    return 0;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(PathTracerKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
