// Track B optimized Dart WasmGC kernel for graphics-gltf-viewer.
//
// Merges the per-frame visibility/pick and rasterization triangle loops into
// one pass, replaces per-pixel edge function evaluations with incremental
// edge stepping, rasterizes packed RGBA Uint32 words directly into the output
// buffer (eliminating 22 MB of per-frame staging copies), and uses bit-exact
// power-of-two shift division for _rotScale (100% bit-identical).
//
// The JSON, the mesh, the texture and the animation table are copied into
// Dart lists before timing (stage_validate_gltf, stage_run); the harness then
// times validate_gltf_staged and run_staged, which take no arguments.

import 'dart:js_interop';
import 'dart:typed_data';

const int _frames = 600;
const int _width = 96;
const int _height = 96;
const int _framePixelsCount = _width * _height;
const int _retainedFrames = 600;
const int _headerWords = 28;
const int _frameWords = 8;
const int _normalScale = 32767;
const int _fixtureBytes = 3083;
const int _fixtureFnv1a = 0xea7d57a4;
const int _framePixelBytes = _width * _height * 4;
const int _pixelBaseOffset = (_headerWords + _frames * _frameWords) * 4;
const int _outputBytes = _pixelBaseOffset + _retainedFrames * _framePixelBytes;
const int _u32 = 0xFFFFFFFF;

Uint8List _json = Uint8List(4096);
int _jp = 0;
int _jend = 0;
int _jdepth = 0;

// The per-vertex scratch lists, allocated when the mesh is staged.
Int32List _sx = Int32List(0);
Int32List _sy = Int32List(0);
Int32List _sz = Int32List(0);
Int32List _rny = Int32List(0);
final Int32List _depthbuf = Int32List(_framePixelsCount);

final Uint8List _out = Uint8List(_outputBytes);
final Uint32List _outHeaderWords = Uint32List.view(_out.buffer, 0, _headerWords);
final Int32List _outFrameWords =
    Int32List.view(_out.buffer, _headerWords * 4, _frames * _frameWords);
final Uint32List _outPixels32 = Uint32List.view(
    _out.buffer, _pixelBaseOffset, _retainedFrames * _framePixelsCount);

int _hashWord(int h, int v) => ((h ^ (v & _u32)) * 16777619) & _u32;

int _divRotScale(int v) => v >= 0 ? (v >> 20) : -((-v) >> 20);

void _jsonWs() {
  final j = _json;
  while (_jp < _jend) {
    final c = j[_jp];
    if (c == 0x20 || c == 0x0a || c == 0x0d || c == 0x09) {
      _jp++;
    } else {
      break;
    }
  }
}

bool _jsonHex(int c) =>
    (c >= 0x30 && c <= 0x39) ||
    (c >= 0x61 && c <= 0x66) ||
    (c >= 0x41 && c <= 0x46);

bool _jsonString() {
  final j = _json;
  if (_jp >= _jend || j[_jp] != 0x22) return false;
  _jp++;
  while (_jp < _jend) {
    var c = j[_jp++];
    if (c == 0x22) return true;
    if (c < 0x20) return false;
    if (c == 0x5c) {
      if (_jp >= _jend) return false;
      c = j[_jp++];
      if (c == 0x75) {
        for (var i = 0; i < 4; i++) {
          if (_jp >= _jend || !_jsonHex(j[_jp++])) return false;
        }
      } else if (!(c == 0x22 ||
          c == 0x5c ||
          c == 0x2f ||
          c == 0x62 ||
          c == 0x66 ||
          c == 0x6e ||
          c == 0x72 ||
          c == 0x74)) {
        return false;
      }
    }
  }
  return false;
}

bool _jsonNumber() {
  final j = _json;
  final start = _jp;
  if (_jp < _jend && j[_jp] == 0x2d) _jp++;
  if (_jp >= _jend) return false;
  if (j[_jp] == 0x30) {
    _jp++;
  } else {
    if (j[_jp] < 0x31 || j[_jp] > 0x39) return false;
    while (_jp < _jend && j[_jp] >= 0x30 && j[_jp] <= 0x39) _jp++;
  }
  if (_jp < _jend && j[_jp] == 0x2e) {
    _jp++;
    if (_jp >= _jend || j[_jp] < 0x30 || j[_jp] > 0x39) return false;
    while (_jp < _jend && j[_jp] >= 0x30 && j[_jp] <= 0x39) _jp++;
  }
  if (_jp < _jend && (j[_jp] == 0x65 || j[_jp] == 0x45)) {
    _jp++;
    if (_jp < _jend && (j[_jp] == 0x2b || j[_jp] == 0x2d)) _jp++;
    if (_jp >= _jend || j[_jp] < 0x30 || j[_jp] > 0x39) return false;
    while (_jp < _jend && j[_jp] >= 0x30 && j[_jp] <= 0x39) _jp++;
  }
  return _jp > start;
}

bool _jsonLiteral(String s) {
  final j = _json;
  for (var i = 0; i < s.length; i++) {
    if (_jp >= _jend || j[_jp++] != s.codeUnitAt(i)) return false;
  }
  return true;
}

bool _jsonArray() {
  final j = _json;
  if (_jdepth++ >= 64 || _jp >= _jend || j[_jp++] != 0x5b) return false;
  _jsonWs();
  if (_jp < _jend && j[_jp] == 0x5d) {
    _jp++;
    _jdepth--;
    return true;
  }
  for (;;) {
    if (!_jsonValue()) return false;
    _jsonWs();
    if (_jp >= _jend) return false;
    if (j[_jp] == 0x5d) {
      _jp++;
      _jdepth--;
      return true;
    }
    if (j[_jp++] != 0x2c) return false;
    _jsonWs();
  }
}

bool _jsonObject() {
  final j = _json;
  if (_jdepth++ >= 64 || _jp >= _jend || j[_jp++] != 0x7b) return false;
  _jsonWs();
  if (_jp < _jend && j[_jp] == 0x7d) {
    _jp++;
    _jdepth--;
    return true;
  }
  for (;;) {
    if (!_jsonString()) return false;
    _jsonWs();
    if (_jp >= _jend || j[_jp++] != 0x3a) return false;
    _jsonWs();
    if (!_jsonValue()) return false;
    _jsonWs();
    if (_jp >= _jend) return false;
    if (j[_jp] == 0x7d) {
      _jp++;
      _jdepth--;
      return true;
    }
    if (j[_jp++] != 0x2c) return false;
    _jsonWs();
  }
}

bool _jsonValue() {
  _jsonWs();
  if (_jp >= _jend) return false;
  final c = _json[_jp];
  if (c == 0x7b) return _jsonObject();
  if (c == 0x5b) return _jsonArray();
  if (c == 0x22) return _jsonString();
  if (c == 0x74) return _jsonLiteral('true');
  if (c == 0x66) return _jsonLiteral('false');
  if (c == 0x6e) return _jsonLiteral('null');
  return _jsonNumber();
}

@JSExport()
class ViewerKernels {
  // The staged JSON and the length validate_gltf was given.
  static Uint8List _gltf = Uint8List(0);
  static int _gltfLen = 0;

  // The staged mesh, texture and animation table, and the numbers run was
  // given.
  static Int32List _pos = Int32List(0);
  static Int32List _norm = Int32List(0);
  static Int32List _uv = Int32List(0);
  static Uint32List _ind = Uint32List(0);
  static Uint8List _texture = Uint8List(0);
  static Int32List _anim = Int32List(0);
  static int _vertexCount = 0;
  static int _indexCount = 0;
  static int _decoderAllocations = 0;
  static int _decoderApiCalls = 0;
  static int _decoderBoundaries = 0;

  /// Copies the JSON into a Dart list and remembers its length. The harness
  /// calls this once, before timing, the way it writes the JSON into a
  /// linear-memory module.
  @JSExport('stage_validate_gltf')
  void stageValidateGltf(JSUint8Array gltfJs, int len) {
    _gltfLen = len;
    if (len < 0) return;
    _gltf = Uint8List(len)..setRange(0, len, gltfJs.toDart);
  }

  /// The first timed entry point: validates the staged JSON. The parser
  /// reads it through `_json`. The kernel does not modify its input, so
  /// nothing is restored.
  @JSExport('validate_gltf_staged')
  int validateGltfStaged() {
    final gltf = _gltf;
    final len = _gltfLen;
    if (len < 0) return -1;
    _json = gltf;
    final j = gltf;
    _jp = 0;
    _jend = len;
    _jdepth = 0;
    if (!_jsonValue()) return -2;
    _jsonWs();
    if (_jp != _jend) return -3;
    int hash = 2166136261;
    for (int i = 0; i < len; i++) {
      hash = ((hash ^ j[i]) * 16777619) & _u32;
    }
    if (len != _fixtureBytes || hash != _fixtureFnv1a) return -4;
    return 0;
  }

  /// Stages and validates in one call, for callers that pass the JSON along.
  /// Nothing times it.
  @JSExport('validate_gltf')
  int validate_gltf(JSUint8Array gltfJs, int len) {
    stageValidateGltf(gltfJs, len);
    return validateGltfStaged();
  }

  @JSExport('output_bytes')
  JSUint8Array output_bytes() => _out.toJS;

  /// Copies the mesh, the texture and the animation table into Dart lists,
  /// remembers the numbers and allocates the per-vertex scratch lists. The
  /// harness calls this once, before timing, the way it writes the inputs
  /// into a linear-memory module.
  @JSExport('stage_run')
  void stageRun(
    JSInt32Array posJs,
    JSInt32Array normJs,
    JSInt32Array uvJs,
    JSUint32Array indJs,
    JSUint8Array textureJs,
    JSInt32Array animJs,
    int vertexCount,
    int indexCount,
    int decoderAllocations,
    int decoderApiCalls,
    int decoderBoundaries,
  ) {
    final v3 = vertexCount * 3;
    final v2 = vertexCount * 2;
    _pos = Int32List(v3)..setRange(0, v3, posJs.toDart);
    _norm = Int32List(v3)..setRange(0, v3, normJs.toDart);
    _uv = Int32List(v2)..setRange(0, v2, uvJs.toDart);
    _ind = Uint32List(indexCount)..setRange(0, indexCount, indJs.toDart);
    _texture = Uint8List(64 * 64 * 4)
      ..setRange(0, 64 * 64 * 4, textureJs.toDart);
    _anim = Int32List(_frames * 3)..setRange(0, _frames * 3, animJs.toDart);
    _sx = Int32List(vertexCount);
    _sy = Int32List(vertexCount);
    _sz = Int32List(vertexCount);
    _rny = Int32List(vertexCount);
    _vertexCount = vertexCount;
    _indexCount = indexCount;
    _decoderAllocations = decoderAllocations;
    _decoderApiCalls = decoderApiCalls;
    _decoderBoundaries = decoderBoundaries;
  }

  /// Stages and runs in one call, for callers that pass their arrays along.
  /// Nothing times it.
  @JSExport('run')
  int run(
    JSInt32Array posJs,
    JSInt32Array normJs,
    JSInt32Array uvJs,
    JSUint32Array indJs,
    JSUint8Array textureJs,
    JSInt32Array animJs,
    int vertexCount,
    int indexCount,
    int decoderAllocations,
    int decoderApiCalls,
    int decoderBoundaries,
  ) {
    stageRun(
      posJs,
      normJs,
      uvJs,
      indJs,
      textureJs,
      animJs,
      vertexCount,
      indexCount,
      decoderAllocations,
      decoderApiCalls,
      decoderBoundaries,
    );
    return runStaged();
  }

  /// The second timed entry point: animates, picks and rasterizes the staged
  /// model. The kernel does not modify its inputs, so nothing is restored.
  @JSExport('run_staged')
  int runStaged() {
    final pos = _pos;
    final norm = _norm;
    final uv = _uv;
    final ind = _ind;
    final texture = _texture;
    final anim = _anim;
    final vertexCount = _vertexCount;
    final indexCount = _indexCount;
    final decoderAllocations = _decoderAllocations;
    final decoderApiCalls = _decoderApiCalls;
    final decoderBoundaries = _decoderBoundaries;

    final sx = _sx;
    final sy = _sy;
    final sz = _sz;
    final rny = _rny;
    final depthbuf = _depthbuf;
    final outPixels32 = _outPixels32;
    final words = _outHeaderWords;
    final frameWords = _outFrameWords;
    final triCount = indexCount ~/ 3;

    // rny[i] = -norm[i*3 + 1] is constant across all 600 frames!
    for (int i = 0; i < vertexCount; i++) {
      rny[i] = -norm[i * 3 + 1];
    }

    int visibleTotal = 0;
    int pickHits = 0;
    int transformHash = 2166136261;
    int drawHash = 2166136261;
    int rasterized = 0;

    for (int frame = 0; frame < _frames; frame++) {
      final aBase = frame * 3;
      final co = anim[aBase];
      final si = anim[aBase + 1];
      final bounce = anim[aBase + 2];
      int minx = 2147483647;
      int miny = 2147483647;
      int maxx = -2147483648;
      int maxy = -2147483648;

      for (int i = 0; i < vertexCount; i++) {
        final p = i * 3;
        final x = -pos[p];
        final y = -pos[p + 1] + bounce;
        final z = pos[p + 2];
        final rx = _divRotScale(x * co - z * si);
        final rz = _divRotScale(x * si + z * co);
        final depth = 2000000 + rz;
        final vx = 48 + (rx * 1000) ~/ depth;
        final vy = 58 - (y * 1000) ~/ depth;
        sx[i] = vx;
        sy[i] = vy;
        sz[i] = depth;
        if (vx < minx) minx = vx;
        if (vy < miny) miny = vy;
        if (vx > maxx) maxx = vx;
        if (vy > maxy) maxy = vy;
        transformHash = _hashWord(transformHash, vx);
        transformHash = _hashWord(transformHash, vy);
        transformHash = _hashWord(transformHash, depth);
      }

      final framePixelBase = frame * _framePixelsCount;
      depthbuf.fillRange(0, _framePixelsCount, 2147483647);
      outPixels32.fillRange(
          framePixelBase, framePixelBase + _framePixelsCount, 0);

      int visible = 0;
      int picked = -1;
      int bestDepth = 2147483647;
      final pick = frame >= 25 && frame <= 575 && ((frame - 25) % 50) == 0;
      final pickx = pick ? 48 + (((frame ~/ 50) % 3) - 1) * 4 : 0;
      final picky = pick ? 70 + ((frame ~/ 50) % 2) * 6 : 0;

      for (int tri = 0; tri < triCount; tri++) {
        final tBase = tri * 3;
        final a = ind[tBase];
        final b = ind[tBase + 1];
        final c = ind[tBase + 2];
        final sxa = sx[a], sya = sy[a];
        final sxb = sx[b], syb = sy[b];
        final sxc = sx[c], syc = sy[c];
        final dx0 = syb - sya;
        final dy0 = sxa - sxb;
        final area = (sxc - sxa) * dx0 + (syc - sya) * dy0;
        if (area >= 0) continue;

        visible++;
        drawHash = _hashWord(drawHash, tri);
        drawHash = _hashWord(drawHash, frame);

        final dx1 = syc - syb;
        final dy1 = sxb - sxc;
        final dx2 = sya - syc;
        final dy2 = sxc - sxa;
        final depth = (sz[a] + sz[b] + sz[c]) ~/ 3;

        if (pick) {
          final pe0 = (pickx - sxa) * dx0 + (picky - sya) * dy0;
          final pe1 = (pickx - sxb) * dx1 + (picky - syb) * dy1;
          final pe2 = (pickx - sxc) * dx2 + (picky - syc) * dy2;
          if (pe0 <= 0 && pe1 <= 0 && pe2 <= 0 && depth < bestDepth) {
            bestDepth = depth;
            picked = tri;
          }
        }

        int lox = sxa < sxb ? sxa : sxb;
        if (sxc < lox) lox = sxc;
        int hix = sxa > sxb ? sxa : sxb;
        if (sxc > hix) hix = sxc;
        int loy = sya < syb ? sya : syb;
        if (syc < loy) loy = syc;
        int hiy = sya > syb ? sya : syb;
        if (syc > hiy) hiy = syc;

        if (lox < 0) lox = 0;
        if (hix > 95) hix = 95;
        if (loy < 0) loy = 0;
        if (hiy > 95) hiy = 95;
        if (lox > hix || loy > hiy) continue;

        int u = (uv[a * 2] * 63) ~/ 65535;
        int v = (uv[a * 2 + 1] * 63) ~/ 65535;
        if (u < 0) u = 0;
        else if (u > 63) u = 63;
        if (v < 0) v = 0;
        else if (v > 63) v = 63;
        final ti = ((v << 6) + u) << 2;
        int light = 128 + (rny[a] * 127) ~/ _normalScale;
        if (light < 64) light = 64;
        else if (light > 255) light = 255;
        final tr = (texture[ti] * light) ~/ 255;
        final tg = (texture[ti + 1] * light) ~/ 255;
        final tb = (texture[ti + 2] * light) ~/ 255;
        final rgba = 0xFF000000 | (tb << 16) | (tg << 8) | tr;

        int e0Row = (lox - sxa) * dx0 + (loy - sya) * dy0;
        int e1Row = (lox - sxb) * dx1 + (loy - syb) * dy1;
        int e2Row = (lox - sxc) * dx2 + (loy - syc) * dy2;

        for (int y = loy; y <= hiy; y++) {
          int e0 = e0Row;
          int e1 = e1Row;
          int e2 = e2Row;
          final rowBase = y * _width;
          for (int x = lox; x <= hix; x++) {
            if (e0 <= 0 && e1 <= 0 && e2 <= 0) {
              final pi = rowBase + x;
              if (depth < depthbuf[pi]) {
                depthbuf[pi] = depth;
                outPixels32[framePixelBase + pi] = rgba;
                rasterized++;
              }
            }
            e0 += dx0;
            e1 += dx1;
            e2 += dx2;
          }
          e0Row += dy0;
          e1Row += dy1;
          e2Row += dy2;
        }
      }

      if (pick && picked >= 0) pickHits++;
      visibleTotal += visible;
      final fo = frame * _frameWords;
      frameWords[fo] = minx;
      frameWords[fo + 1] = miny;
      frameWords[fo + 2] = maxx;
      frameWords[fo + 3] = maxy;
      frameWords[fo + 4] = visible;
      frameWords[fo + 5] = picked;
      frameWords[fo + 6] = transformHash;
      frameWords[fo + 7] = drawHash;
    }

    words[0] = 0x474c5446;
    words[1] = vertexCount;
    words[2] = indexCount;
    words[3] = _frames;
    words[4] = visibleTotal;
    words[5] = pickHits;
    words[6] = transformHash;
    words[7] = drawHash;
    words[8] = rasterized;
    words[9] = vertexCount * _frames;
    words[10] = triCount * _frames * 2;
    words[11] = _frames;
    words[12] = _retainedFrames;
    words[13] = 12;
    words[14] = decoderBoundaries + 4;
    words[15] = decoderAllocations + 5;
    words[16] = vertexCount * 8 * 4 + indexCount * 4 + 64 * 64 * 4;
    words[17] = _outputBytes;
    words[18] = 1;
    words[19] = 1;
    words[20] = decoderAllocations;
    words[21] = decoderApiCalls;
    words[22] = decoderBoundaries;
    words[23] = 4;
    words[24] = 5;
    words[25] = _frames;
    words[26] = _frames;
    words[27] = 0;

    return 0;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(ViewerKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
